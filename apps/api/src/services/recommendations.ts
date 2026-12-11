/** Loads the stats rows a request needs, then runs the pure engine. */
import { changedChampionIds, listPatches, type Queryable } from '@pick-league/db';
import type {
  BuildRequest,
  BuildResponse,
  CompTrait,
  DraftEvaluationResponse,
  DraftRequest,
  PatchId,
  PicksRequest,
  PicksResponse,
  Position,
} from '@pick-league/shared';
import {
  championPower,
  combinePriors,
  type DraftModel,
  DUO_ROLES,
  draftPairs,
  draftRoles,
  ENGINE_CONFIG,
  evaluateDraft,
  indexPower,
  LANE_ROLES,
  type PatchChoice,
  type PriorSum,
  patchesUsedFor,
  previousWeight,
  recommendBuild,
  recommendPicks,
  roleStyleCuts,
  sideTraits,
  sumWeighted,
  teamPower,
} from '../engine/index.ts';
import { ApiError } from '../errors.ts';
import * as repo from '../stats/repository.ts';
import { statsPatches } from './stats-patches.ts';

export interface PatchContext {
  current: PatchId;
  previous: PatchId | null;
  /** current + previous (when any). */
  patches: PatchId[];
  /**
   * Champions changed (or new) on the current patch per the game files (patch_changes): their own
   * strength takes a smaller previous-patch prior. Empty when the patch is forced (no previous
   * patch) or has no change set yet.
   */
  changedChampions: ReadonlySet<number>;
}

/**
 * Current/previous patch of the stats (see `pickStatsPatches`), or the forced one (`patch` in the
 * body: no previous patch added).
 */
export async function patchContext(q: Queryable, forced?: PatchId): Promise<PatchContext> {
  const kept = (await listPatches(q)).map((p) => p.id);
  if (forced !== undefined) {
    if (!kept.includes(forced)) throw new ApiError('NOT_FOUND', `Unknown patch ${forced}`);
    return { current: forced, previous: null, patches: [forced], changedChampions: new Set() };
  }
  const [stats, changed] = await Promise.all([statsPatches(q, kept), changedChampionIds(q, kept)]);
  if (!stats) throw new ApiError('NO_DATA', 'No patch ingested yet');
  const { current, previous } = stats;
  return {
    current,
    previous,
    patches: previous ? [current, previous] : [current],
    changedChampions: new Set(changed.get(current) ?? []),
  };
}

/**
 * The draft pair model that scores a request for the stats' current patch (`PairModelStore`'s
 * `currentPairModel`), or null: the engine's statistics. Absent: always the statistics
 * (`DRAFT_MODEL_SCORING=off`, tests).
 */
export type DraftModelOf = (patch: PatchId) => DraftModel | null;

/** The `scoring` field of an answer the statistics produced. */
const statisticsScoring = (patch: PatchId) => ({ kind: 'statistics' as const, patch });

export async function picks(
  q: Queryable,
  req: PicksRequest,
  modelOf?: DraftModelOf,
): Promise<PicksResponse> {
  const ctx = await patchContext(q, req.patch);
  const model = modelOf?.(ctx.current) ?? null;
  const enemyIds = req.enemies.filter((e): e is number => e !== null);
  const allyIds = req.allies.flatMap((a) => (a.championId !== null ? [a.championId] : []));
  // Allies in a duo role of the requested one, champion known: their curves go with the
  // candidates' (one query for the role and theirs).
  const partnerAllies = req.allies.flatMap((a): { championId: number; role: Position }[] =>
    a.championId !== null && a.role !== null && DUO_ROLES[req.role].includes(a.role)
      ? [{ championId: a.championId, role: a.role }]
      : [],
  );
  const powerRoles = [req.role, ...new Set(partnerAllies.map((a) => a.role))];
  const [
    roleStats,
    vs,
    withRows,
    compTraits,
    championTraits,
    thresholds,
    lanePhase,
    names,
    mastery,
    experience,
    powerRows,
  ] = await Promise.all([
    repo.loadRoleStats(q, ctx.patches),
    // Still loaded with the model: the reasons' games and the confidence come from them.
    repo.loadVsByEnemies(q, ctx.patches, req.role, enemyIds),
    repo.loadWithByAllies(q, ctx.patches, req.role, allyIds),
    // Composition traits only score with the statistics.
    model ? [] : repo.loadCompTraits(q, ctx.patches, req.role),
    model ? [] : repo.loadChampionTraits(q, ctx.patches, [...enemyIds, ...allyIds]),
    model ? [] : repo.loadThresholds(q, ctx.patches),
    repo.loadLanePhaseByEnemies(q, ctx.patches, req.role, enemyIds),
    repo.loadNames(q, ctx.patches),
    // Only champion select on the desktop sends masteries: nobody else reads the view.
    req.masteries ? repo.loadMasteryRows(q, ctx.patches) : undefined,
    // Same for the recent games: only the desktop's champion select sends them.
    req.experience ? repo.loadExperienceRows(q, ctx.patches) : undefined,
    repo.loadPower(q, ctx.patches, powerRoles),
  ]);
  if (!roleStats.some((r) => r.position === req.role)) {
    throw new ApiError('NO_DATA', `No stats for role ${req.role} yet`);
  }
  const response = recommendPicks(req, {
    currentPatch: ctx.current,
    previousPatch: ctx.previous,
    changedChampions: ctx.changedChampions,
    roleStats,
    vs,
    with: withRows,
    compTraits,
    championTraits,
    thresholds,
    lanePhase,
    mastery,
    experience,
    names,
    model,
  });
  return withPower(
    model ? response : { ...response, scoring: statisticsScoring(ctx.current) },
    powerRows,
    partnerAllies,
  );
}

/**
 * The picks with their power curves: each candidate's, and the duo partners' among the allies.
 * Explains only: the scores and their order are those of `recommendPicks`.
 */
function withPower(
  response: PicksResponse,
  rows: Awaited<ReturnType<typeof repo.loadPower>>,
  partnerAllies: readonly { championId: number; role: Position }[],
): PicksResponse {
  if (rows.length === 0) return response;
  const index = indexPower(rows);
  const cuts = roleStyleCuts(index, response.role);
  const candidates = response.candidates.map((c) => {
    const power = championPower(index, response.role, c.championId, cuts);
    return power ? { ...c, power } : c;
  });
  const partners = partnerAllies.flatMap((a) => {
    const power = championPower(index, a.role, a.championId);
    return power ? [{ championId: a.championId, role: a.role, power }] : [];
  });
  return { ...response, candidates, ...(partners.length ? { partners } : {}) };
}

/**
 * The cross-champion prior sums of a patch as held now (`BuildPriors`), undefined when not loaded
 * (yet): that patch then adds nothing to the priors. Never loads anything.
 */
export type PriorSumsOf = (patch: PatchId) => readonly PriorSum[] | undefined;

export async function build(
  q: Queryable,
  req: BuildRequest,
  priorSumsOf: PriorSumsOf = () => undefined,
): Promise<BuildResponse> {
  const ctx = await patchContext(q, req.patch);
  if (!(await repo.championExists(q, ctx.patches, req.championId))) {
    throw new ApiError('NOT_FOUND', `Unknown champion ${req.championId}`);
  }
  const enemyIds = req.enemies.map((e) => e.championId);
  const allyIds = req.allies.map((a) => a.championId);
  const [roleStats, championTraits, thresholds] = await Promise.all([
    repo.loadRoleStats(q, ctx.patches),
    repo.loadChampionTraits(q, ctx.patches, [req.championId, ...enemyIds, ...allyIds]),
    repo.loadThresholds(q, ctx.patches),
  ]);
  const find = (patch: PatchId | null) =>
    roleStats.find(
      (r) => r.patch === patch && r.championId === req.championId && r.position === req.role,
    );
  const cur = find(ctx.current);
  const prev = find(ctx.previous);
  // One weight for every previous-patch row of the champion+role (its choices, their contexts,
  // its pairs), so the choices stay comparable with each other and with the baseline.
  const curGames = cur?.games ?? 0;
  const prevGames = ctx.previous ? (prev?.games ?? 0) : 0;
  const w = previousWeight(prevGames, ENGINE_CONFIG.previousPatchPrior.build);
  const weights: repo.PatchWeight[] = [
    { patch: ctx.current, weight: 1 },
    ...(ctx.previous && w > 0 ? [{ patch: ctx.previous, weight: w }] : []),
  ];
  const effective = curGames + w * prevGames;
  const games = Math.round(effective);
  // Wins scaled like the loaders' (same win rate on the rounded games).
  const weightedWins = (cur?.wins ?? 0) + w * (prev?.wins ?? 0);
  const roleBaseline = { games, wins: games > 0 ? (weightedWins * games) / effective : 0 };
  if (roleBaseline.games === 0) {
    throw new ApiError('NO_DATA', `No games of champion ${req.championId} as ${req.role} yet`);
  }
  const previousShare = effective > 0 ? (w * prevGames) / effective : 0;
  const pc: PatchChoice = {
    patches: patchesUsedFor({ current: ctx.current, previous: ctx.previous }, previousShare),
    previousWeight: w,
    previousShare,
    currentGames: curGames,
  };
  const patches = weights.map((x) => x.patch);
  const weightOf = (patch: PatchId) => weights.find((x) => x.patch === patch)?.weight ?? 0;
  // Only lane opponents matter for choice matchups; enemies with unknown roles are all candidates.
  const laneRoles = LANE_ROLES[req.role];
  const opponentIds = req.enemies
    .filter((e) => e.role === null || laneRoles.includes(e.role))
    .map((e) => e.championId);
  // Likewise only duo partners matter for item choices with an ally (unknown roles: candidates).
  const duoRoles = DUO_ROLES[req.role];
  const partnerIds = req.allies
    .filter((a) => a.role === null || duoRoles.includes(a.role))
    .map((a) => a.championId);
  const traitData = {
    championTraits,
    thresholds,
    currentPatch: ctx.current,
    previousPatch: ctx.previous,
  };
  const enemyTraits: CompTrait[] = sideTraits(enemyIds, traitData);
  const allyTraits: CompTrait[] = sideTraits(allyIds, traitData);
  const [
    choices,
    choiceMatchups,
    choiceTraits,
    choiceDuos,
    choiceAllyTraits,
    compTraitRows,
    vs,
    withRows,
    lanePhase,
    itemSwaps,
    itemWpa,
    items,
    names,
  ] = await Promise.all([
    repo.loadChoices(q, weights, req.championId, req.role),
    repo.loadChoiceMatchups(q, weights, req.championId, req.role, opponentIds),
    repo.loadChoiceTraits(q, weights, req.championId, req.role, enemyTraits),
    repo.loadChoiceDuos(q, weights, req.championId, req.role, partnerIds),
    repo.loadChoiceAllyTraits(q, weights, req.championId, req.role, allyTraits),
    repo.loadCompTraits(q, patches, req.role, req.championId),
    repo.loadVsForChampion(q, weights, req.championId, req.role, opponentIds),
    repo.loadWithForChampion(q, weights, req.championId, req.role, partnerIds),
    repo.loadLanePhaseOfChampion(q, patches, req.role, req.championId, opponentIds),
    // Both kept patches summed as they are (thin samples), whatever the build's patch weighting.
    repo.loadItemSwaps(q, ctx.patches, req.role, req.championId),
    // Per patch: the engine centres each patch apart, then weights the previous one like the rows above.
    repo.loadItemWpa(q, patches, req.role, req.championId),
    repo.loadItems(q, ctx.current),
    repo.loadNames(q, ctx.patches),
  ]);
  const compTraits = sumWeighted(compTraitRows, weightOf, (r) => `${r.side}|${r.trait}`);
  // The baseline from the choices' own sums (every participant has one keystone row). The role
  // stats count the matches still stored; the choice sums also count those the disk guard
  // deleted since, so a choice's share of the role's games could pass 100%.
  const keystones = choices.filter((r) => r.kind === 'keystone');
  const pooled = {
    games: keystones.reduce((t, r) => t + r.games, 0),
    wins: keystones.reduce((t, r) => t + r.wins, 0),
  };
  const baseline = pooled.games > 0 ? pooled : roleBaseline;
  const result = recommendBuild(req, {
    currentPatch: ctx.current,
    previousPatch: ctx.previous,
    patch: pc,
    baseline,
    roleStats,
    choices,
    choiceMatchups,
    choiceTraits,
    choiceDuos,
    choiceAllyTraits,
    compTraits,
    vs,
    with: withRows,
    championTraits,
    thresholds,
    items,
    lanePhase,
    itemSwaps,
    itemWpa,
    priors: combinePriors(
      weights.map((x) => ({ weight: x.weight, sums: priorSumsOf(x.patch) ?? [] })),
    ),
    names,
  });
  if (!result)
    throw new ApiError('NO_DATA', `No build data for champion ${req.championId} as ${req.role}`);
  return result;
}

/** Win probability and damage profile of a draft in any state. */
export async function draft(
  q: Queryable,
  req: DraftRequest,
  modelOf?: DraftModelOf,
): Promise<DraftEvaluationResponse> {
  const ctx = await patchContext(q, req.patch);
  const model = modelOf?.(ctx.current) ?? null;
  const roleStats = await repo.loadRoleStats(q, ctx.patches);
  if (roleStats.length === 0) throw new ApiError('NO_DATA', 'No stats yet');
  const roles = draftRoles(req, roleStats);
  const pairs = draftPairs(roles);
  const ids = [...req.allies, ...req.enemies].map((p) => p.championId);
  const [vs, withRows, championTraits, sides, names, gameLength, powerRows] = await Promise.all([
    repo.loadVsPairs(q, ctx.patches, pairs.vs),
    repo.loadWithPairs(q, ctx.patches, pairs.with),
    repo.loadChampionTraits(q, ctx.patches, ids),
    repo.loadSideWins(q, ctx.patches),
    repo.loadNames(q, ctx.patches),
    repo.loadGameLength(q, ctx.patches),
    repo.loadPower(q, ctx.patches),
  ]);
  const evaluation = evaluateDraft(
    req,
    {
      currentPatch: ctx.current,
      previousPatch: ctx.previous,
      changedChampions: ctx.changedChampions,
      roleStats,
      vs,
      with: withRows,
      championTraits,
      sides,
      names,
      gameLength,
      model,
    },
    roles,
  );
  if (!model) evaluation.scoring = statisticsScoring(ctx.current);
  // Each team's early / mid / late power: explains, never changes the probability.
  if (powerRows.length === 0) return evaluation;
  const index = indexPower(powerRows);
  return {
    ...evaluation,
    power: { allies: teamPower(index, roles.allies), enemies: teamPower(index, roles.enemies) },
  };
}

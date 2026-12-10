/**
 * The draft pair model as the scorer of picks and drafts (docs/architecture.md, Draft pair model):
 * its additive terms read from a team's point of view, with the roles the engine gives or guesses.
 *
 * - Roles: the engine's own inference (`assignRoles`: given roles kept, the others the most likely
 *   joint assignment by play rates), the same roles the reasons call "likely". A champion guessed
 *   into a role it never plays (play rate 0), or left without a role, has no usable role and
 *   contributes 0, like a champion not picked yet.
 * - Side: the model's logit is blue's. A team whose side is unknown (every picks request, drafts
 *   with `side: null`) reads the average of its blue and red views: the constant and the side term
 *   cancel, own strengths and pairs are the mean of both sides' values. With a side, the side term
 *   is the constant plus the platform's side value, or their mean over the model's platforms when
 *   the platform is not given (the statistics' "every platform").
 * - Unit: the responses speak in win probability; a logit term is converted with the slope of σ at
 *   0.5 (× 0.25), the specification's "25 × term = points".
 */
import {
  type DraftSide,
  type PatchId,
  type Platform,
  POSITIONS,
  type Position,
  type ScoringSource,
} from '@pick-league/shared';
import {
  candidateScore,
  draftTerms,
  PLATFORMS as MODEL_PLATFORMS,
  type PairDraft,
  type PairModelDecomposition,
} from './pair-model/index.ts';
import type { RoleGuess } from './roles.ts';

/** Logit → win probability near 0.5 (σ'(0) = 0.25). */
export const LOGIT_TO_PROBABILITY = 0.25;

/** A fitted model handed to the engine (`PairModelStore.currentPairModel`'s answer). */
export interface DraftModel {
  model: PairModelDecomposition;
  /** The patch it was fitted on. */
  patch: PatchId;
  kind: 'scratch' | 'finetune';
  games: number;
  fittedAt: Date;
  /** An earlier patch's model applied as is. */
  previousPatch: boolean;
}

/** The `scoring` field of an answer scored by `m`. */
export function modelScoring(m: DraftModel): ScoringSource {
  return {
    kind: 'model',
    patch: m.patch,
    games: m.games,
    fittedAt: m.fittedAt.toISOString(),
    previousPatch: m.previousPatch,
  };
}

/** The model's role index (TOP 0 … UTILITY 4, the order of `POSITIONS`). */
export function roleIndex(role: Position): number {
  return POSITIONS.indexOf(role);
}

/** Given, or guessed with a non-zero play rate: the model can read the champion in that role. */
export function usableRole(g: RoleGuess): boolean {
  return g.known || g.probability > 0;
}

/** Whether the model has a key for the champion (a champion new on the patch has none). */
export function modelKnows(m: PairModelDecomposition, championId: number): boolean {
  return m.index.has(championId);
}

export type ModelTerm =
  | { kind: 'side'; value: number }
  | { kind: 'own'; team: 'allies' | 'enemies'; championId: number; role: Position; value: number }
  | {
      kind: 'teammates';
      team: 'allies' | 'enemies';
      championIds: [number, number];
      roles: [Position, Position];
      value: number;
    }
  | {
      kind: 'versus';
      /** Ally, enemy. */
      championIds: [number, number];
      roles: [Position, Position];
      value: number;
    };

/** Riot ids by role index, null where no usable champion. */
function byRole(team: readonly RoleGuess[]): (number | null)[] {
  const out: (number | null)[] = [null, null, null, null, null];
  for (const g of team) if (usableRole(g)) out[roleIndex(g.role)] = g.championId;
  return out;
}

const termKey = (t: ModelTerm): string =>
  t.kind === 'side'
    ? 'side'
    : t.kind === 'own'
      ? `own|${t.team}|${t.role}|${t.championId}`
      : t.kind === 'teammates'
        ? `with|${t.team}|${t.roles.join(',')}|${t.championIds.join(',')}`
        : `vs|${t.roles.join(',')}|${t.championIds.join(',')}`;

/** The model's terms with the allies on one side, from the allies' point of view (no side term). */
function orientedTerms(
  m: PairModelDecomposition,
  allies: (number | null)[],
  enemies: (number | null)[],
  alliesBlue: boolean,
): ModelTerm[] {
  const draft: PairDraft = alliesBlue
    ? { blue: allies, red: enemies, platform: null }
    : { blue: enemies, red: allies, platform: null };
  const sign = alliesBlue ? 1 : -1;
  const pos = (r: number) => POSITIONS[r] as Position;
  return draftTerms(m, draft).flatMap((t): ModelTerm[] => {
    switch (t.kind) {
      case 'own':
        return [
          {
            kind: 'own',
            team: (t.team === 'blue') === alliesBlue ? 'allies' : 'enemies',
            championId: t.championId,
            role: pos(t.role),
            value: sign * t.value,
          },
        ];
      case 'ally':
        return [
          {
            kind: 'teammates',
            team: (t.team === 'blue') === alliesBlue ? 'allies' : 'enemies',
            championIds: t.championIds,
            roles: [pos(t.roles[0]), pos(t.roles[1])],
            value: sign * t.value,
          },
        ];
      case 'enemy': {
        const [b, r] = t.championIds;
        const [rb, rr] = t.roles;
        return [
          alliesBlue
            ? { kind: 'versus', championIds: [b, r], roles: [pos(rb), pos(rr)], value: t.value }
            : { kind: 'versus', championIds: [r, b], roles: [pos(rr), pos(rb)], value: -t.value },
        ];
      }
      default:
        // The constant and the side term: `draftModelTerms` adds them for a known side only.
        return [];
    }
  });
}

/**
 * The model's terms of a draft from the allies' point of view (positive helps the allies): the
 * side term (only with a side), each usable champion's own strength, each pair of teammates and
 * each ally–enemy pair. Their sum is the allies' logit; champions the model does not know
 * contribute nothing.
 */
export function draftModelTerms(
  m: PairModelDecomposition,
  allies: readonly RoleGuess[],
  enemies: readonly RoleGuess[],
  side: DraftSide | null,
  platform: Platform | null,
): ModelTerm[] {
  const A = byRole(allies);
  const E = byRole(enemies);
  if (side) {
    const p = platform ? MODEL_PLATFORMS.indexOf(platform as (typeof MODEL_PLATFORMS)[number]) : -1;
    const sideValue =
      p >= 0 && p < m.side.length
        ? (m.side[p] as number)
        : m.side.reduce((s, v) => s + v, 0) / Math.max(1, m.side.length);
    const blue = side === 'blue';
    return [
      { kind: 'side', value: (blue ? 1 : -1) * (m.constant + sideValue) },
      ...orientedTerms(m, A, E, blue),
    ];
  }
  // Side unknown: the mean of both views (the constant and the side cancel).
  const out = new Map<string, ModelTerm>();
  for (const t of [...orientedTerms(m, A, E, true), ...orientedTerms(m, A, E, false)]) {
    const key = termKey(t);
    const have = out.get(key);
    out.set(key, { ...t, value: (have?.value ?? 0) + t.value / 2 });
  }
  return [...out.values()];
}

/** A candidate's terms for its team, side unknown (mean of both sides), logit units. */
export interface CandidateModelTerms {
  own: number;
  /** Per ally of the input, in order (0 without a usable role or unknown to the model). */
  allies: number[];
  /** Per enemy of the input, in order (same). */
  enemies: number[];
  /** own + Σ allies + Σ enemies. */
  total: number;
}

/**
 * The model's terms of `championId` picked in `role` by a team whose side is unknown, given its
 * known allies and enemies (roles given or guessed): its own strength and its pair with each.
 * Null when the model does not know the champion (new on the patch).
 */
export function candidateModelTerms(
  m: PairModelDecomposition,
  role: Position,
  championId: number,
  allies: readonly RoleGuess[],
  enemies: readonly RoleGuess[],
): CandidateModelTerms | null {
  if (!modelKnows(m, championId)) return null;
  const r = roleIndex(role);
  const mean = (f: (team: 'blue' | 'red') => number) => (f('blue') + f('red')) / 2;
  const own = mean((team) => candidateScore(m, team, r, championId, [], [])?.own ?? 0);
  const one = (g: RoleGuess) => [{ role: roleIndex(g.role), championId: g.championId }];
  const al = allies.map((g) =>
    usableRole(g)
      ? mean((team) => candidateScore(m, team, r, championId, one(g), [])?.allies ?? 0)
      : 0,
  );
  const en = enemies.map((g) =>
    usableRole(g)
      ? mean((team) => candidateScore(m, team, r, championId, [], one(g))?.enemies ?? 0)
      : 0,
  );
  const total = own + al.reduce((s, v) => s + v, 0) + en.reduce((s, v) => s + v, 0);
  return { own, allies: al, enemies: en, total };
}

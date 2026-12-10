/**
 * The draft pair model's training job (X3 specification; docs/architecture.md, Engine, Draft pair
 * model), run by apps/api/scripts/fit-draft-model.ts, which the API starts once a day in a child
 * process (`draft-model-refit.ts`).
 *
 * For a patch: its games in time order (from the database or a games file), then the recipe:
 *   - a stored set of an earlier patch (the newest one) and fewer than 600,000 games: each seed is
 *     fine-tuned from that set's parameters (never from this patch's own earlier fine-tune);
 *   - 600,000 games or more: also from scratch, and the better of the two on the latest held-out
 *     day is kept;
 *   - no earlier set and fewer than 600,000 games: nothing is stored (the engine's statistics stay
 *     the fallback).
 * The candidates are compared with seed 1 fitted on the games before the held-out day (the last
 * 24 hours of games, at most a third of them); the chosen recipe is then fitted with the three
 * seeds on all the games. The report compares, on that held-out day, the candidates, the earlier
 * patch's set as is and a constant.
 */
import {
  type Db,
  type DraftModelKind,
  type DraftModelSet,
  listDraftModelSets,
  loadDraftModelSet,
} from '@pick-league/db';
import { comparePatches, POSITIONS, type Position } from '@pick-league/shared';
import {
  averageDecompositions,
  bce,
  championsOf,
  type DraftGames,
  decompose,
  deserializeParams,
  emptyGames,
  fineTune,
  fit,
  gamesLogits,
  logLoss,
  type PairModelDecomposition,
  type PairModelParams,
  PLATFORMS,
  reserveGames,
  serializeParams,
  sliceGames,
  toTrainingSet,
} from '../engine/pair-model/index.ts';

/** pg advisory lock held by a fit for its whole run: one draft model fit at a time. */
export const DRAFT_MODEL_FIT_LOCK_KEY = 7_316_221_906;

/** From this many games of the patch, a fit from scratch is a candidate too. */
export const MIN_SCRATCH_GAMES = 600_000;
export const DRAFT_MODEL_SEEDS = [1, 2, 3] as const;
/** Held out to compare the candidates: the latest day of games... */
const HOLDOUT_HOURS = 24;
/** ...but never more than this share of them. */
const HOLDOUT_MAX_SHARE = 1 / 3;

export interface DraftModelRecipe {
  /** Scratch fit: epochs and batch size (spec: 15, 8,192). */
  epochs?: number;
  batchSize?: number;
  /** Fine-tune: minimum steps (spec: 300). */
  steps?: number;
}

export interface DraftModelJobOptions {
  patch: string;
  games: DraftGames;
  /** The newest stored set of an earlier patch, or null. */
  previous: DraftModelSet | null;
  seeds?: readonly number[];
  minScratchGames?: number;
  recipe?: DraftModelRecipe;
  log?: (line: string) => void;
  now?: () => Date;
}

export interface DraftModelJobResult {
  /** The set to store, or null (with the reason). */
  set: DraftModelSet | null;
  reason: string;
  games: number;
  recipe: DraftModelKind | null;
  /** Held-out log-loss of everything compared (absent when there was nothing to hold out). */
  holdout: {
    games: number;
    constant: number;
    previous: number | null;
    finetune: number | null;
    scratch: number | null;
  } | null;
  seconds: number;
}

/** The decomposition of a stored set (the average of its seeds). */
export function setDecomposition(set: DraftModelSet): PairModelDecomposition {
  return averageDecompositions(set.models.map((m) => decompose(deserializeParams(m.params))));
}

/** Index of the first held-out game (games after it are the latest day, capped). */
export function holdoutStart(games: DraftGames): number {
  const n = games.n;
  if (n < 3) return n;
  const last = games.start[n - 1] as number;
  let at = n;
  while (at > 0 && (games.start[at - 1] as number) >= last - HOLDOUT_HOURS * 3600) at--;
  return Math.max(at, n - Math.floor(n * HOLDOUT_MAX_SHARE));
}

/** Runs the recipe on the games: compares the candidates, fits the chosen one with every seed. */
export function runDraftModelJob(options: DraftModelJobOptions): DraftModelJobResult {
  const t0 = performance.now();
  const log = options.log ?? (() => {});
  const seeds = options.seeds ?? DRAFT_MODEL_SEEDS;
  const minScratch = options.minScratchGames ?? MIN_SCRATCH_GAMES;
  const recipe = options.recipe ?? {};
  const { games, previous, patch } = options;
  const n = games.n;
  const seconds = () => Math.round((performance.now() - t0) / 100) / 10;
  const done = (
    set: DraftModelSet | null,
    reason: string,
    kind: DraftModelKind | null,
    holdout: DraftModelJobResult['holdout'],
  ): DraftModelJobResult => ({ set, reason, games: n, recipe: kind, holdout, seconds: seconds() });

  const candidates: DraftModelKind[] = [];
  if (previous) candidates.push('finetune');
  if (n >= minScratch) candidates.push('scratch');
  log(
    `patch ${patch}: ${n} games; previous set: ${previous ? `${previous.patch} (${previous.kind}, ${previous.games} games)` : 'none'}`,
  );
  if (candidates.length === 0) {
    return done(
      null,
      `no earlier patch's set and ${n} < ${minScratch} games: nothing stored, the engine's statistics stay the fallback`,
      null,
      null,
    );
  }
  const prevParams = previous ? previous.models.map((m) => deserializeParams(m.params)) : [];
  const prevFor = (seed: number): PairModelParams => {
    const i = previous?.models.findIndex((m) => m.seed === seed) ?? -1;
    return prevParams[Math.max(i, 0)] as PairModelParams;
  };
  const fitOne = (kind: DraftModelKind, part: DraftGames, seed: number): PairModelParams => {
    const ids =
      kind === 'finetune'
        ? unionIds(prevFor(seed).championIds, championsOf(part))
        : championsOf(part);
    const set = toTrainingSet(part, ids);
    const t = performance.now();
    const p =
      kind === 'scratch'
        ? fit(set, { seed, epochs: recipe.epochs, batchSize: recipe.batchSize })
        : fineTune(prevFor(seed), set, { seed, steps: recipe.steps, batchSize: recipe.batchSize });
    log(
      `  ${kind} seed ${seed} on ${part.n} games: ${((performance.now() - t) / 1000).toFixed(1)} s`,
    );
    return p;
  };

  // Held-out comparison (seed 1 of each candidate on the games before the held-out day).
  const cut = holdoutStart(games);
  let holdout: DraftModelJobResult['holdout'] = null;
  let chosen: DraftModelKind = candidates[0] as DraftModelKind;
  if (cut > 0 && cut < n) {
    const head = sliceGames(games, 0, cut);
    const tail = sliceGames(games, cut, n);
    let wins = 0;
    for (let g = 0; g < cut; g++) wins += head.blueWin[g] as number;
    const zc = Math.log(Math.max(wins, 1) / Math.max(cut - wins, 1));
    let constant = 0;
    for (let g = 0; g < tail.n; g++) constant += bce(zc, tail.blueWin[g] as number);
    holdout = {
      games: tail.n,
      constant: constant / tail.n,
      previous: previous
        ? logLoss(gamesLogits(setDecomposition(previous), tail), tail.blueWin)
        : null,
      finetune: null,
      scratch: null,
    };
    for (const kind of candidates) {
      // A fit from scratch below the threshold on the head is still the candidate the full fit is.
      const p = fitOne(kind, head, seeds[0] ?? 1);
      holdout[kind] = logLoss(gamesLogits(decompose(p), tail), tail.blueWin);
    }
    if (holdout.scratch !== null && holdout.finetune !== null) {
      chosen = holdout.scratch < holdout.finetune ? 'scratch' : 'finetune';
    }
    const f = (x: number | null) => (x === null ? '-' : x.toFixed(5));
    log(
      `held out: the latest ${tail.n} games; log-loss constant ${f(holdout.constant)}, previous set ${f(holdout.previous)}, finetune ${f(holdout.finetune)}, scratch ${f(holdout.scratch)}`,
    );
  } else {
    log('held out: too few games to hold any out');
  }
  log(`recipe: ${chosen}`);

  const models = seeds.map((seed) => {
    const p = fitOne(chosen, games, seed);
    return { seed, championIds: Array.from(p.championIds), params: serializeParams(p) };
  });
  const metrics = {
    holdout,
    candidates,
    chosen,
    seconds: seconds(),
  };
  const set: DraftModelSet = {
    patch,
    kind: chosen,
    basePatch: chosen === 'finetune' ? (previous?.patch ?? null) : null,
    games: n,
    fittedAt: (options.now ?? (() => new Date()))(),
    metrics,
    models,
  };
  return done(set, `${chosen} on ${n} games`, chosen, holdout);
}

function unionIds(a: Int32Array, b: Int32Array): Int32Array {
  return Int32Array.from(new Set([...a, ...b])).sort();
}

/** The newest stored set of a patch older than `patch`, or null. */
export async function previousDraftModelSet(db: Db, patch: string): Promise<DraftModelSet | null> {
  const older = (await listDraftModelSets(db)).find((s) => comparePatches(s.patch, patch) < 0);
  return older ? loadDraftModelSet(db, older.patch) : null;
}

/**
 * The ranked games (queue 420, not remakes) of `patch` with ten distinct (team, position) slots, in
 * (start time, match id) order: champions, platform, outcome and start only (no player is read).
 * Read in `chunks` time ranges, each a short read-only transaction with a cursor.
 */
export async function loadPatchGames(
  db: Db,
  patch: string,
  log: (line: string) => void = () => {},
  chunks = 24,
): Promise<DraftGames> {
  const [range] = await db<{ lo: number | null; hi: number | null; n: number }[]>`
    SELECT extract(epoch FROM min(started_at))::float8 lo, extract(epoch FROM max(started_at))::float8 hi,
           count(*)::int n
    FROM matches WHERE patch = ${patch} AND NOT is_remake AND queue_id = 420`;
  let games = emptyGames(Math.ceil((range?.n ?? 0) * 1.01) + 16);
  if (!range || range.lo === null || range.hi === null || range.n === 0) return games;
  const { lo, hi } = range;
  const step = (hi - lo + 1) / chunks;
  const platformOf = new Map<string, number>(PLATFORMS.map((p, i) => [p, i]));
  let dropped = 0;
  for (let c = 0; c < chunks; c++) {
    const from = lo + c * step;
    const to = c === chunks - 1 ? hi + 1 : lo + (c + 1) * step;
    await db.begin('read only', async (tx) => {
      const rows = tx<
        {
          started: number;
          platform: string;
          winning_team: number;
          teams: number[];
          pos: (string | null)[];
          champs: number[];
        }[]
      >`
        SELECT extract(epoch FROM m.started_at)::float8 started, m.platform::text platform,
               m.winning_team, pp.teams, pp.pos, pp.champs
        FROM matches m
        CROSS JOIN LATERAL (
          SELECT array_agg(p.team_id::int ORDER BY p.participant_id) teams,
                 array_agg(p.position::text ORDER BY p.participant_id) pos,
                 array_agg(p.champion_id::int ORDER BY p.participant_id) champs
          FROM participants p WHERE p.match_id = m.id) pp
        WHERE m.patch = ${patch} AND NOT m.is_remake AND m.queue_id = 420
          AND m.started_at >= to_timestamp(${from}) AND m.started_at < to_timestamp(${to})
        ORDER BY m.started_at, m.id`;
      const slot = new Int16Array(10);
      for await (const batch of rows.cursor(5000)) {
        games = reserveGames(games, games.n + batch.length);
        for (const r of batch) {
          const plat = platformOf.get(r.platform);
          if (plat === undefined || r.champs?.length !== 10) {
            dropped++;
            continue;
          }
          const taken = new Uint8Array(10);
          let broken = false;
          for (let k = 0; k < 10; k++) {
            const side = r.teams[k] === 100 ? 0 : r.teams[k] === 200 ? 1 : -1;
            const role = POSITIONS.indexOf(r.pos[k] as Position);
            const s = side * 5 + role;
            if (side < 0 || role < 0 || taken[s]) {
              broken = true;
              break;
            }
            taken[s] = 1;
            slot[k] = s;
          }
          if (broken) {
            dropped++;
            continue;
          }
          const g = games.n;
          for (let k = 0; k < 10; k++)
            games.champions[g * 10 + (slot[k] as number)] = r.champs[k] as number;
          games.platform[g] = plat;
          games.blueWin[g] = r.winning_team === 100 ? 1 : 0;
          games.start[g] = r.started;
          games.n++;
        }
      }
    });
  }
  log(`patch ${patch}: ${games.n} games read, ${dropped} without ten distinct slots left out`);
  return games;
}

/**
 * Fits the draft pair model of a patch (docs/architecture.md, Engine, Draft pair model; the recipe
 * is in apps/api/src/stats/draft-model-job.ts) and stores the set of three seeds in draft_models
 * (0049_draft_model.sql). The API runs it once a day (`DRAFT_MODEL_REFIT_HOURS`) with `--apply`.
 *
 *   DATABASE_URL=postgres://… bun run apps/api/scripts/fit-draft-model.ts [--apply]
 *     [--patch <id>] [--games-file <path>]
 *
 * Dry run unless `--apply`: fits and prints the report, stores nothing. Without `--patch`: the
 * newest kept patch that has a ranked match. The games are read from the database (ranked, not
 * remakes, ten distinct (team, position) slots; champions, platform, outcome and start time only,
 * no player id), or from `--games-file` (format in apps/api/src/engine/pair-model/games.ts), which
 * is how a patch whose raw matches are deleted gets its model (then `--patch` is required). One fit
 * at a time: a Postgres advisory lock is held for the whole run; when another run holds it, this
 * one exits with code 3. Prints no player id. The last line is `result {json}` (read by the API).
 * Exit codes: 0 done (stored, or nothing to store), 1 error, 2 usage, 3 another fit is running.
 * For tests only: --seeds 1,2,3 --epochs <n> --batch-size <n> --steps <n> --min-scratch-games <n>.
 * Memory: ~0.2 GB for 1.1M games; one seed from scratch takes ~2.6 min, a fine-tune ~0.3 min.
 */
import { createDb, listPatches, saveDraftModelSet } from '@pick-league/db';
import { readGamesFile } from '../src/engine/pair-model/index.ts';
import {
  DRAFT_MODEL_FIT_LOCK_KEY,
  type DraftModelRecipe,
  loadPatchGames,
  previousDraftModelSet,
  runDraftModelJob,
} from '../src/stats/draft-model-job.ts';

const USAGE =
  'usage: fit-draft-model.ts [--apply] [--patch <id>] [--games-file <path>] (tests: --seeds 1,2,3 --epochs <n> --batch-size <n> --steps <n> --min-scratch-games <n>)';

let apply = false;
let patch: string | null = null;
let gamesFile: string | null = null;
let seeds: number[] | undefined;
let minScratchGames: number | undefined;
const recipe: DraftModelRecipe = {};
const args = process.argv.slice(2);
const usage = () => {
  console.error(USAGE);
  process.exit(2);
};
for (let i = 0; i < args.length; i++) {
  const value = args[i + 1];
  const n = Number(value);
  const whole = value !== undefined && Number.isInteger(n) && n > 0;
  switch (args[i]) {
    case '--apply':
      apply = true;
      continue;
    case '--patch':
      if (!value || !/^\d+\.\d+$/.test(value)) usage();
      patch = value as string;
      break;
    case '--games-file':
      if (!value) usage();
      gamesFile = value as string;
      break;
    case '--seeds':
      seeds = (value ?? '').split(',').map(Number);
      if (seeds.length === 0 || seeds.some((s) => !Number.isInteger(s) || s < 0)) usage();
      break;
    case '--epochs':
      if (!whole) usage();
      recipe.epochs = n;
      break;
    case '--batch-size':
      if (!whole) usage();
      recipe.batchSize = n;
      break;
    case '--steps':
      if (!whole) usage();
      recipe.steps = n;
      break;
    case '--min-scratch-games':
      if (!whole) usage();
      minScratchGames = n;
      break;
    default:
      usage();
  }
  i++;
}
if (gamesFile && !patch) usage();
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}

const log = (s: string) => console.log(s);
const db = createDb(url, { max: 2 });
let code = 0;
try {
  const lock = await db.reserve();
  try {
    const [got] = await lock<
      { ok: boolean }[]
    >`SELECT pg_try_advisory_lock(${DRAFT_MODEL_FIT_LOCK_KEY}) AS ok`;
    if (!got?.ok) {
      log('another draft model fit is running');
      log(`result ${JSON.stringify({ outcome: 'locked' })}`);
      code = 3;
    } else {
      try {
        code = await run();
      } finally {
        await lock`SELECT pg_advisory_unlock(${DRAFT_MODEL_FIT_LOCK_KEY})`;
      }
    }
  } finally {
    lock.release();
  }
} catch (err) {
  console.error(`fit-draft-model failed: ${(err as Error).message}`);
  console.log(`result ${JSON.stringify({ outcome: 'error', error: (err as Error).message })}`);
  code = 1;
} finally {
  await db.end();
}
process.exit(code);

async function run(): Promise<number> {
  const t0 = performance.now();
  let target = patch;
  if (!target) {
    for (const p of await listPatches(db)) {
      const [m] = await db`
        SELECT 1 FROM matches WHERE patch = ${p.id} AND queue_id = 420 AND NOT is_remake LIMIT 1`;
      if (m) {
        target = p.id;
        break;
      }
    }
  }
  if (!target) {
    log('no patch with a ranked match');
    log(`result ${JSON.stringify({ outcome: 'nothing', reason: 'no patch with a ranked match' })}`);
    return 0;
  }
  if (!gamesFile) {
    const [row] = await db<{ frozen: boolean }[]>`
      SELECT frozen_at IS NOT NULL AS frozen FROM patches WHERE id = ${target}`;
    if (row?.frozen) {
      throw new Error(`patch ${target} is frozen: its raw matches are deleted (use --games-file)`);
    }
  }
  const games = gamesFile ? await readGamesFile(gamesFile) : await loadPatchGames(db, target, log);
  const loadSeconds = (performance.now() - t0) / 1000;
  log(
    `games of ${target}: ${games.n} (${gamesFile ? `file ${gamesFile}` : 'database'}, ${loadSeconds.toFixed(1)} s)`,
  );
  const previous = await previousDraftModelSet(db, target);
  const result = runDraftModelJob({
    patch: target,
    games,
    previous,
    seeds,
    minScratchGames,
    recipe,
    log,
  });
  let stored = false;
  if (result.set && apply) {
    await saveDraftModelSet(db, result.set);
    stored = true;
  }
  const seconds = Math.round((performance.now() - t0) / 100) / 10;
  log(
    result.set
      ? `${stored ? 'stored' : 'dry run, not stored'}: ${target} ${result.reason} (${seconds} s)`
      : `${result.reason} (${seconds} s)`,
  );
  log(
    `result ${JSON.stringify({
      outcome: result.set ? (stored ? 'stored' : 'dry-run') : 'nothing',
      patch: target,
      games: result.games,
      recipe: result.recipe,
      basePatch: result.set?.basePatch ?? null,
      holdout: result.holdout,
      reason: result.reason,
      seconds,
    })}`,
  );
  return 0;
}

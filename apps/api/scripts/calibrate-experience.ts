/**
 * Calibration check of a possible "experience" term of the picks: how much more a player wins on
 * a champion they played recently, measured on the stored matches with a time split, alone and
 * next to the mastery term. Statistics come from every match of the previous patch and the
 * earlier matches of the latest one; the latest 20 % (`--test-share`) by start time are held out.
 * A frozen patch's raw matches are deleted (0041), so the previous patch only contributes while
 * it is not frozen.
 *
 * Experience of a participant = the number of games the same player has on the same champion in
 * the `--window-days` before the game (any patch, remakes left out). Only "listed" players
 * are counted (`players.matches_synced_until IS NOT NULL`): the worker reads their match lists, so
 * their stored history is close to complete. The other participants only have a few random games
 * stored, and comparing the two groups would measure who is listed, not experience.
 *
 * Each held-out participant is one observation: logit P(win) = a + w · delta / (m (1 − m)), m the
 * training win rate of the scored population, so w = 1 is a calibrated term. Per
 * window: experience alone, on every held-out listed participant; then, next to mastery, on the held-out listed participants whose mastery was fetched before the
 *      game (`champion_masteries.last_played_at < started_at`, the points do not include the
 *      game): mastery alone, experience alone, both in one fit.
 * Read-only (one read-only transaction, SELECTs only, hash joins like the views' refresh).
 *   docker compose run --rm api bun run apps/api/scripts/calibrate-experience.ts
 *   DATABASE_URL=postgres://… bun run apps/api/scripts/calibrate-experience.ts [--patch 16.23]
 *     [--test-share 0.2] [--no-previous] [--window-days 14] [--all-windows]
 * Without `--patch`, uses the latest patch with matches. `--all-windows` runs 14, 21 and 28 days.
 */
import { createDb } from '@pick-league/db';
import { EXPERIENCE_WINDOW_DAYS, type Position } from '@pick-league/shared';
import { fitLogistic } from '../src/engine/calibration.ts';
import { ENGINE_CONFIG } from '../src/engine/config.ts';

const USAGE =
  'usage: calibrate-experience.ts [--patch <id>] [--test-share <0–1>] [--no-previous] [--window-days <n>] [--all-windows]';
const E = ENGINE_CONFIG.experience;
const MASTERY_EDGES = ENGINE_CONFIG.mastery.bucketEdges;
const EXP_BUCKETS = E.bucketEdges.length + 1;
const MASTERY_BUCKETS = MASTERY_EDGES.length + 1;
const ALL_WINDOWS = [14, 21, 28];

let patch: string | null = null;
let testShare = 0.2;
let previous = true;
let windowDays: number = EXPERIENCE_WINDOW_DAYS;
let allWindows = false;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const value = args[i + 1];
  const n = Number(value);
  if (args[i] === '--patch' && value) {
    patch = value;
    i++;
  } else if (args[i] === '--test-share' && value && n > 0 && n < 1) {
    testShare = n;
    i++;
  } else if (args[i] === '--window-days' && value && Number.isInteger(n) && n > 0) {
    windowDays = n;
    i++;
  } else if (args[i] === '--no-previous') {
    previous = false;
  } else if (args[i] === '--all-windows') {
    allWindows = true;
  } else {
    console.error(USAGE);
    process.exit(1);
  }
}

const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}

interface Group {
  test: boolean;
  position: Position;
  championId: number;
  expBucket: number;
  /** Null: no mastery row fetched before the game. */
  masteryBucket: number | null;
  games: number;
  wins: number;
}

const windows = allWindows ? ALL_WINDOWS : [windowDays];
const db = createDb(url, { max: 1 });
const byWindow = new Map<number, Group[]>();
let used: { patch: string; patches: string[]; cutoff: Date } | null = null;
try {
  used = await db.begin('read only', async (tx) => {
    // Like the views' refresh (STATS_REFRESH_ORDER): hash joins, no parallel workers.
    await tx.unsafe('SET LOCAL enable_nestloop = off');
    await tx.unsafe('SET LOCAL max_parallel_workers_per_gather = 0');
    // Patches with matches, newest first (by their latest match: '16.10' sorts before '16.9').
    const recent = await tx<{ patch: string }[]>`
      SELECT patch FROM matches GROUP BY patch ORDER BY max(started_at) DESC`;
    const chosen = patch ?? recent[0]?.patch;
    if (!chosen) return null;
    const index = recent.findIndex((r) => r.patch === chosen);
    const prev = previous && index >= 0 ? recent[index + 1]?.patch : undefined;
    const patches = prev ? [chosen, prev] : [chosen];
    const [cut] = await tx<{ cutoff: Date | null }[]>`
      SELECT percentile_disc(${1 - testShare}::float8) WITHIN GROUP (ORDER BY started_at) AS cutoff
      FROM matches WHERE patch = ${chosen} AND NOT is_remake`;
    if (!cut?.cutoff) return null;
    for (const days of windows) {
      // The window counts every earlier stored game of the player (any patch), so the count is
      // what a user would see; the patch filter only picks which games are scored.
      const rows = await tx<
        {
          test: boolean;
          position: Position;
          champion_id: number;
          exp_bucket: number;
          mastery_bucket: number | null;
          games: number;
          wins: number;
        }[]
      >`
        WITH g AS (
          SELECT m.patch, m.started_at, p.puuid, p.champion_id, p.position, p.win
          FROM participants p
          JOIN matches m ON m.id = p.match_id
          JOIN players pl ON pl.puuid = p.puuid
          WHERE NOT m.is_remake AND p.position IS NOT NULL AND pl.matches_synced_until IS NOT NULL
        ), e AS (
          SELECT g.*, count(*) OVER (
            PARTITION BY puuid, champion_id ORDER BY started_at
            RANGE BETWEEN make_interval(days => ${days}::int) PRECEDING
              AND interval '1 microsecond' PRECEDING
          ) AS prior
          FROM g
        )
        SELECT e.started_at >= ${cut.cutoff} AS test, e.position, e.champion_id,
               width_bucket(e.prior, ${tx.array([...E.bucketEdges])}::int[])::int AS exp_bucket,
               CASE WHEN cm.last_played_at < e.started_at
                    THEN width_bucket(cm.points, ${tx.array([...MASTERY_EDGES])}::int[])::int END
                 AS mastery_bucket,
               count(*)::int AS games, count(*) FILTER (WHERE e.win)::int AS wins
        FROM e
        LEFT JOIN champion_masteries cm ON cm.puuid = e.puuid AND cm.champion_id = e.champion_id
        WHERE e.patch IN ${tx(patches)}
        GROUP BY 1, 2, 3, 4, 5`;
      byWindow.set(
        days,
        rows.map((r) => ({
          test: r.test,
          position: r.position,
          championId: r.champion_id,
          expBucket: r.exp_bucket,
          masteryBucket: r.mastery_bucket,
          games: r.games,
          wins: r.wins,
        })),
      );
    }
    return { patch: chosen, patches, cutoff: cut.cutoff };
  });
} finally {
  await db.end();
}
if (!used) {
  console.error('no patch with matches');
  process.exit(1);
}

const pct = (x: number) => `${x >= 0 ? '+' : ''}${(100 * x).toFixed(1)}`;
const sum = (gs: readonly Group[], f: (g: Group) => number) => gs.reduce((s, g) => s + f(g), 0);
const f2 = (v: number | undefined) => (v ?? 0).toFixed(2).padStart(6);

/**
 * Curve of all champions, the same algorithm as the mastery model with every champion on the
 * curve: wins above each champion+role's own average, per game of the bucket.
 */
function curveOf(
  gs: readonly Group[],
  bucketOf: (g: Group) => number | null,
  buckets: number,
): { delta: number[]; games: number[] } {
  const own = new Map<string, { games: number[]; wins: number[] }>();
  for (const g of gs) {
    const b = bucketOf(g);
    if (b === null || !Number.isInteger(b) || b < 0 || b >= buckets) continue;
    const k = `${g.championId}:${g.position}`;
    let c = own.get(k);
    if (!c) {
      c = { games: new Array<number>(buckets).fill(0), wins: new Array<number>(buckets).fill(0) };
      own.set(k, c);
    }
    c.games[b] = (c.games[b] ?? 0) + g.games;
    c.wins[b] = (c.wins[b] ?? 0) + g.wins;
  }
  const excess = new Array<number>(buckets).fill(0);
  const games = new Array<number>(buckets).fill(0);
  for (const c of own.values()) {
    const n = c.games.reduce((s, x) => s + x, 0);
    const w = c.wins.reduce((s, x) => s + x, 0);
    const rate = n > 0 ? w / n : 0;
    for (let b = 0; b < buckets; b++) {
      excess[b] = (excess[b] ?? 0) + (c.wins[b] ?? 0) - (c.games[b] ?? 0) * rate;
      games[b] = (games[b] ?? 0) + (c.games[b] ?? 0);
    }
  }
  return { delta: excess.map((x, b) => ((games[b] ?? 0) > 0 ? x / (games[b] ?? 1) : 0)), games };
}

/** Held-out observations of `gs` (one per game) with each column of `columns`. */
function design(
  gs: readonly Group[],
  columns: readonly ((g: Group) => number)[],
): { x: Float64Array; y: Uint8Array; p: number } {
  const n = sum(gs, (g) => g.games);
  const p = columns.length + 1;
  const x = new Float64Array(n * p);
  const y = new Uint8Array(n);
  let r = 0;
  for (const g of gs) {
    const values = columns.map((f) => f(g));
    for (let i = 0; i < g.games; i++, r++) {
      x[r * p] = 1;
      for (let j = 0; j < values.length; j++) x[r * p + j + 1] = values[j] ?? 0;
      y[r] = i < g.wins ? 1 : 0;
    }
  }
  return { x, y, p };
}

/** Mean log-loss of the fitted coefficients. */
function logLoss(x: Float64Array, y: Uint8Array, p: number, beta: readonly number[]): number {
  let s = 0;
  for (let r = 0; r < y.length; r++) {
    let z = 0;
    for (let j = 0; j < p; j++) z += (beta[j] ?? 0) * (x[r * p + j] ?? 0);
    const q = 1 / (1 + Math.exp(-z));
    s -= y[r] ? Math.log(q) : Math.log(1 - q);
  }
  return s / y.length;
}

const expRange = (b: number) => {
  const e: readonly number[] = E.bucketEdges;
  if (b >= e.length) return `${e[e.length - 1]}+`;
  const lo = b === 0 ? 0 : (e[b - 1] ?? 0);
  const hi = (e[b] ?? 0) - 1;
  return lo === hi ? `${lo}` : `${lo}–${hi}`;
};
const masteryName = (b: number) => {
  const e: readonly number[] = MASTERY_EDGES;
  const k = (x: number | undefined) => `${(x ?? 0) / 1000}k`;
  return b === 0
    ? `<${k(e[0])}`
    : b >= e.length
      ? `${k(e[e.length - 1])}+`
      : `${k(e[b - 1])}–${k(e[b])}`;
};

interface Fit {
  weights: number[];
  ses: number[];
  gain: number;
}

/** One logistic fit of `columns` on the held-out `scored` groups, gain vs intercept only. */
function fit(scored: readonly Group[], columns: readonly ((g: Group) => number)[]): Fit {
  const base = design(scored, []);
  const nullFit = fitLogistic(base.x, base.p, base.y);
  const nullLoss = logLoss(base.x, base.y, base.p, nullFit.coefficients);
  const d = design(scored, columns);
  const r = fitLogistic(d.x, d.p, d.y);
  return {
    weights: columns.map((_, j) => r.coefficients[j + 1] ?? 0),
    ses: columns.map((_, j) => r.standardErrors[j + 1] ?? 0),
    gain: nullLoss - logLoss(d.x, d.y, d.p, r.coefficients),
  };
}

function report(label: string, f: Fit, columnNames: readonly string[]) {
  const cols = f.weights
    .map((w, j) => `${columnNames[j]} ${f2(w)} ± ${f2(f.ses[j]).trim()}`)
    .join('   ');
  console.log(`  ${label.padEnd(18)} ${cols}   log-loss gain ${(1e4 * f.gain).toFixed(2)}e-4`);
}

console.log(
  `patches ${used.patches.join(' + ')}; held out: matches of ${used.patch} from ${used.cutoff.toISOString()}`,
);

for (const days of windows) {
  const groups = byWindow.get(days) ?? [];
  console.log(`\n=== window ${days} days ===`);
  const train = groups.filter((g) => !g.test);
  const test = groups.filter((g) => g.test);
  const trainGames = sum(train, (g) => g.games);
  const testGames = sum(test, (g) => g.games);
  console.log(
    `listed participants: ${trainGames} training, ${testGames} held out; with a pre-game mastery: ${sum(
      train.filter((g) => g.masteryBucket !== null),
      (g) => g.games,
    )} training, ${sum(
      test.filter((g) => g.masteryBucket !== null),
      (g) => g.games,
    )} held out`,
  );
  if (trainGames === 0 || testGames === 0) {
    console.log('no listed participant in the training or held-out matches: nothing to fit');
    continue;
  }

  // The experience curve of all champions (games on the champion in the window vs its average).
  const expCurve = curveOf(train, (g) => g.expBucket, EXP_BUCKETS);
  console.log('\nexperience curve of all champions (training, listed participants):');
  for (let b = 0; b < EXP_BUCKETS; b++) {
    console.log(
      `  ${expRange(b).padEnd(6)} games  ${pct(expCurve.delta[b] ?? 0).padStart(6)} points  (${expCurve.games[b] ?? 0} games)`,
    );
  }

  // 1. Experience alone, every held-out listed participant.
  const m1 = sum(train, (g) => g.wins) / trainGames;
  const scale1 = 1 / (m1 * (1 - m1));
  const exp1 = (g: Group) => (expCurve.delta[g.expBucket] ?? 0) * scale1;
  console.log(`\nexperience alone, ${testGames} held-out listed participants:`);
  report('experience', fit(test, [exp1]), ['weight']);

  // 2. Next to mastery, held-out participants with a mastery fetched before the game.
  const trainPre = train.filter((g) => g.masteryBucket !== null);
  const testPre = test.filter((g) => g.masteryBucket !== null);
  const trainPreGames = sum(trainPre, (g) => g.games);
  const testPreGames = sum(testPre, (g) => g.games);
  if (trainPreGames === 0 || testPreGames === 0) {
    console.log('\nno participant with a pre-game mastery: skipping the joint fits');
    continue;
  }
  const masteryCurve = curveOf(trainPre, (g) => g.masteryBucket, MASTERY_BUCKETS);
  console.log('\nmastery curve of all champions (training, same participants):');
  for (let b = 0; b < MASTERY_BUCKETS; b++) {
    console.log(
      `  ${masteryName(b).padEnd(10)} ${pct(masteryCurve.delta[b] ?? 0).padStart(6)} points  (${masteryCurve.games[b] ?? 0} games)`,
    );
  }
  const m2 = sum(trainPre, (g) => g.wins) / trainPreGames;
  const scale2 = 1 / (m2 * (1 - m2));
  const expPre = curveOf(trainPre, (g) => g.expBucket, EXP_BUCKETS);
  const expJoint = (g: Group) => (expPre.delta[g.expBucket] ?? 0) * scale2;
  const mastery = (g: Group) =>
    g.masteryBucket === null ? 0 : (masteryCurve.delta[g.masteryBucket] ?? 0) * scale2;
  console.log(`\nnext to mastery, ${testPreGames} held-out participants with a pre-game mastery:`);
  report('mastery alone', fit(testPre, [mastery]), ['weight']);
  report('experience alone', fit(testPre, [expJoint]), ['weight']);
  report('both', fit(testPre, [mastery, expJoint]), ['mastery', 'experience']);
}

console.log(
  `\nENGINE_CONFIG.experience.bucketEdges ${JSON.stringify(E.bucketEdges)}; window used: ${windows.join(', ')} days`,
);

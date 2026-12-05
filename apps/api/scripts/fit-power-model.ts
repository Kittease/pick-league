/**
 * Power curve model fit: fits the champion-blind win-probability model behind the power curves
 * (stats_wp_model) on the stored matches of a patch and measures what the served curves need.
 * One read-only pass, in time chunks (one short read-only transaction each), aggregates per match
 * in SQL the TEAM gold and XP difference (blue − red) per minute and each participant's level per
 * minute (derived from `xp_by_minute`): raw per-participant arrays never leave Postgres.
 * Then, on the earliest 80 % by start time (the latest 20 % is held out):
 *   - a logistic per minute 1–35 of the blue win on gold, XP (thousands) and their cubes / 100
 *     (minute 0 = intercept only), with its held-out log-loss;
 *   - power curves on both axes (minute 0–35, level 1–18) and their split-half stability (even /
 *     odd matches), shrinkage constants by the method of moments, a check of the level derivation
 *     and the held-out draft swing (allies late − early minus enemies late − early).
 * Writes `<out>/wp-model.sql` (the 36 rows of stats_wp_model) and `<out>/fit-report.txt` (all
 * that is printed). Prints no player id.
 *   DATABASE_URL=postgres://… bun run apps/api/scripts/fit-power-model.ts --out <dir>
 *     [--patch 16.23] [--sample 600000] [--chunks 24]
 * Without `--patch`, uses the patch with the most matches that is not frozen (0041). `--sample N`
 * keeps the latest N matches (memory: ~0.6 GB per million matches); the default takes all.
 */
import { mkdir } from 'node:fs/promises';
import { createDb } from '@pick-league/db';
import { POSITIONS, POWER_BAND_MINUTES, type Position } from '@pick-league/shared';
import { fitLogistic } from '../src/engine/calibration.ts';
import { shrink } from '../src/engine/math.ts';
import { bandSum, LEVEL_XP } from '../src/engine/power.ts';

const USAGE = 'usage: fit-power-model.ts --out <dir> [--patch <id>] [--sample <n>] [--chunks <n>]';
/** Minutes 0..35 are modelled; WP(36) is the outcome. */
const T = 36;
/** Team diffs read per match: minutes 0..36. */
const M = T + 1;
const LEVELS = 18;
const TEST_SHARE = 0.2;
/** Split-half and served-curve threshold: champion+role games (a curve's `power.minGames`). */
const MIN_GAMES = 1000;

let patch: string | null = null;
let sample = 0;
let chunks = 24;
let outDir: string | null = null;
const args = process.argv.slice(2);
for (let i = 0; i < args.length; i++) {
  const value = args[i + 1];
  const n = Number(value);
  if (args[i] === '--patch' && value) {
    patch = value;
    i++;
  } else if (args[i] === '--sample' && value && Number.isInteger(n) && n > 0) {
    sample = n;
    i++;
  } else if (args[i] === '--chunks' && value && Number.isInteger(n) && n > 0) {
    chunks = n;
    i++;
  } else if (args[i] === '--out' && value) {
    outDir = value;
    i++;
  } else {
    console.error(USAGE);
    process.exit(1);
  }
}
if (!outDir) {
  console.error(USAGE);
  process.exit(1);
}
const url = process.env.DATABASE_URL;
if (!url) {
  console.error('DATABASE_URL is not set');
  process.exit(1);
}
await mkdir(outDir, { recursive: true });

const report: string[] = [];
const log = (s = '') => {
  console.log(s);
  report.push(s);
};
/** a[i] += v on a typed array (indexes are in range by construction). */
const inc = (a: Float64Array, i: number, v = 1) => {
  a[i] = (a[i] as number) + v;
};
const f3 = (x: number) => x.toFixed(3);
const f4 = (x: number) => x.toFixed(4);
const pts = (x: number) => (100 * x).toFixed(2);

// ---------- extraction ----------

interface MatchRow {
  started: number;
  winning_team: number;
  frames: number;
  teams: number[];
  pos: (string | null)[];
  champs: number[];
  levels: string | null;
  gd: number[] | null;
  xd: number[] | null;
}

const db = createDb(url, { max: 1 });
let n = 0;
let dropped = 0;
let usedPatch = '';
let startedAt = new Float64Array(0);
let blueWin = new Uint8Array(0);
let nFrames = new Uint8Array(0);
/** Champion per slot (side·5 + role index), 10 per match. */
let champs = new Int16Array(0);
/** Team diffs blue − red per minute 0..36, M per match. */
let gd = new Int32Array(0);
let xd = new Int32Array(0);
/** Level per slot and minute 0..35 (0 = no frame at that minute), 10·T per match. */
let levels = new Uint8Array(0);
try {
  if (patch) {
    const [row] = await db<{ frozen: boolean }[]>`
      SELECT frozen_at IS NOT NULL AS frozen FROM patches WHERE id = ${patch}`;
    if (!row) {
      console.error(`unknown patch ${patch}`);
      process.exit(1);
    }
    if (row.frozen) {
      console.error(`patch ${patch} is frozen: its raw matches are deleted, nothing to fit`);
      process.exit(1);
    }
  }
  const chosen =
    patch ??
    (
      await db<{ patch: string }[]>`
      SELECT s.patch FROM stats_patch_matches s JOIN patches p ON p.id = s.patch
      WHERE p.frozen_at IS NULL
      ORDER BY s.matches DESC, s.patch DESC LIMIT 1`
    )[0]?.patch;
  if (!chosen) {
    console.error('no patch in stats_patch_matches');
    process.exit(1);
  }
  usedPatch = chosen;
  const [range] = await db<{ lo: number | null; hi: number | null; n: number }[]>`
    SELECT extract(epoch FROM min(started_at))::float8 lo, extract(epoch FROM max(started_at))::float8 hi,
           count(*)::int n
    FROM matches WHERE patch = ${chosen} AND NOT is_remake AND queue_id = 420`;
  if (!range || range.lo === null || range.hi === null || range.n === 0) {
    console.error(`no match of patch ${chosen}`);
    process.exit(1);
  }
  let lo = range.lo;
  const hi = range.hi;
  let cap = range.n;
  if (sample && sample < range.n) {
    // The latest `sample` matches: from the start time of the sample-th latest one.
    const [edge] = await db<{ t: number }[]>`
      SELECT extract(epoch FROM started_at)::float8 t FROM matches
      WHERE patch = ${chosen} AND NOT is_remake AND queue_id = 420
      ORDER BY started_at DESC OFFSET ${sample - 1} LIMIT 1`;
    if (edge) {
      lo = edge.t;
      const [count] = await db<{ n: number }[]>`
        SELECT count(*)::int n FROM matches
        WHERE patch = ${chosen} AND NOT is_remake AND queue_id = 420
          AND started_at >= to_timestamp(${lo})`;
      cap = count?.n ?? sample;
    }
  }
  log(
    `patch ${chosen}: ${range.n} matches, extracting ${cap}${sample ? ` (latest ${sample})` : ''}`,
  );
  // Room for the matches stored while the pass runs (the patch may be live).
  cap = Math.ceil(cap * 1.01) + 100;

  startedAt = new Float64Array(cap);
  blueWin = new Uint8Array(cap);
  nFrames = new Uint8Array(cap);
  champs = new Int16Array(cap * 10);
  gd = new Int32Array(cap * M);
  xd = new Int32Array(cap * M);
  levels = new Uint8Array(cap * 10 * T);
  const thresholds = `{${LEVEL_XP.join(',')}}`;
  const slotOf = new Int16Array(10);
  const step = (hi - lo + 1) / chunks;
  const t0 = Date.now();
  for (let c = 0; c < chunks && n < cap; c++) {
    const from = lo + c * step;
    const to = c === chunks - 1 ? hi + 1 : lo + (c + 1) * step;
    await db.begin('read only', async (tx) => {
      // The four participant arrays share one order (participant_id). Levels: one character per
      // minute 0..35 and participant, '@' + level ('@' = no frame at that minute).
      const rows = tx<MatchRow[]>`
        SELECT extract(epoch FROM m.started_at)::float8 started, m.winning_team,
               pp.frames, pp.teams, pp.pos, pp.champs, pp.levels, f.gd, f.xd
        FROM matches m
        CROSS JOIN LATERAL (
          SELECT max(cardinality(p.gold_by_minute))::int frames,
                 array_agg(p.team_id::int ORDER BY p.participant_id) teams,
                 array_agg(p.position::text ORDER BY p.participant_id) pos,
                 array_agg(p.champion_id::int ORDER BY p.participant_id) champs,
                 string_agg(l.lv, '' ORDER BY p.participant_id) levels
          FROM participants p
          CROSS JOIN LATERAL (
            SELECT string_agg(
                     chr(64 + coalesce(width_bucket(p.xp_by_minute[i], ${thresholds}::int[]) + 1, 0)),
                     '' ORDER BY i) lv
            FROM generate_series(1, ${T}) i) l
          WHERE p.match_id = m.id) pp
        CROSS JOIN LATERAL (
          SELECT array_agg(s.gd ORDER BY s.i) gd, array_agg(s.xd ORDER BY s.i) xd FROM (
            SELECT u.i, sum(CASE WHEN p.team_id = 100 THEN u.g ELSE -u.g END)::int gd,
                        sum(CASE WHEN p.team_id = 100 THEN u.x ELSE -u.x END)::int xd
            FROM participants p, unnest(p.gold_by_minute, p.xp_by_minute) WITH ORDINALITY u(g, x, i)
            WHERE p.match_id = m.id AND u.i <= ${M}
            GROUP BY u.i) s) f
        WHERE m.patch = ${chosen} AND NOT m.is_remake AND m.queue_id = 420
          AND m.started_at >= to_timestamp(${from}) AND m.started_at < to_timestamp(${to})`;
      for await (const batch of rows.cursor(5000)) {
        for (const r of batch) {
          if (n >= cap) break;
          if (r.champs?.length !== 10 || !r.gd || !r.xd || r.levels?.length !== 10 * T) {
            dropped++;
            continue;
          }
          // Ten distinct (team, position) slots, else the match is not counted.
          const taken = new Uint8Array(10);
          let broken = false;
          for (let k = 0; k < 10; k++) {
            const side = r.teams[k] === 100 ? 0 : r.teams[k] === 200 ? 1 : -1;
            const role = POSITIONS.indexOf(r.pos[k] as Position);
            const slot = side * 5 + role;
            if (side < 0 || role < 0 || taken[slot]) {
              broken = true;
              break;
            }
            taken[slot] = 1;
            slotOf[k] = slot;
          }
          if (broken) {
            dropped++;
            continue;
          }
          for (let k = 0; k < 10; k++) {
            const slot = slotOf[k] as number;
            champs[n * 10 + slot] = r.champs[k] as number;
            for (let t = 0; t < T; t++) {
              levels[(n * 10 + slot) * T + t] = r.levels.charCodeAt(k * T + t) - 64;
            }
          }
          startedAt[n] = r.started;
          blueWin[n] = r.winning_team === 100 ? 1 : 0;
          nFrames[n] = Math.min(255, r.frames);
          const len = Math.min(M, r.gd.length);
          for (let i = 0; i < len; i++) {
            gd[n * M + i] = r.gd[i] as number;
            xd[n * M + i] = r.xd[i] as number;
          }
          n++;
        }
      }
    });
    console.log(
      `chunk ${c + 1}/${chunks}: kept ${n}, dropped ${dropped}, ${((Date.now() - t0) / 1000).toFixed(0)} s`,
    );
  }
} finally {
  await db.end();
}
log(`matches kept ${n}, dropped ${dropped} (incomplete or duplicate team/position slots)`);
if (n < 1000) {
  console.error('too few matches to fit');
  process.exit(1);
}

// ---------- time split ----------

const sorted = Float64Array.from(startedAt.subarray(0, n)).sort();
const cutoff = sorted[Math.floor(n * (1 - TEST_SHARE))] as number;
const trainIdx: number[] = [];
const testIdx: number[] = [];
for (let m = 0; m < n; m++) ((startedAt[m] as number) >= cutoff ? testIdx : trainIdx).push(m);
const isTest = new Uint8Array(n);
for (const m of testIdx) isTest[m] = 1;
log(
  `train ${trainIdx.length}, held out ${testIdx.length} (the latest ${100 * TEST_SHARE} % by start time, from ${new Date(cutoff * 1000).toISOString()})`,
);

// ---------- level derivation check ----------

{
  let atZero = 0;
  let levelOneAtZero = 0;
  let maxLevel = 0;
  const hist = new Float64Array(5 * 2 * (LEVELS + 1)); // role × (minute 10, 20) × level
  for (let m = 0; m < n; m++) {
    for (let s = 0; s < 10; s++) {
      const o = (m * 10 + s) * T;
      const l0 = levels[o] as number;
      if (l0 > 0) {
        atZero++;
        if (l0 === 1) levelOneAtZero++;
      }
      for (let t = 0; t < T; t++) maxLevel = Math.max(maxLevel, levels[o + t] as number);
      const role = s % 5;
      for (const [j, t] of [10, 20].entries()) {
        const l = levels[o + t] as number;
        if (l > 0) inc(hist, (role * 2 + j) * (LEVELS + 1) + l);
      }
    }
  }
  const median = (role: number, j: number) => {
    const o = (role * 2 + j) * (LEVELS + 1);
    let total = 0;
    for (let l = 1; l <= LEVELS; l++) total += hist[o + l] as number;
    let acc = 0;
    for (let l = 1; l <= LEVELS; l++) {
      acc += hist[o + l] as number;
      if (acc >= total / 2) return l;
    }
    return 0;
  };
  const share = atZero ? levelOneAtZero / atZero : 0;
  log('\nLevel derivation (from xp_by_minute)');
  log(
    `  level 1 at minute 0: ${(100 * share).toFixed(2)} % of ${atZero} participants (expect ~100 %)`,
  );
  log(`  maximum level seen: ${maxLevel} (expect 18)`);
  for (let role = 0; role < 5; role++) {
    log(
      `  ${POSITIONS[role]} median level: minute 10 → ${median(role, 0)}, minute 20 → ${median(role, 1)}`,
    );
  }
  const ok = share >= 0.99 && maxLevel === LEVELS;
  log(`  level derivation check: ${ok ? 'PASSED' : 'FAILED'}`);
}

// ---------- B. champion-blind WP model ----------

const alive = (m: number, t: number) => t <= (nFrames[m] as number) - 2;
const P = 5;
const featInto = (m: number, t: number, out: Float64Array, o: number) => {
  const g = (gd[m * M + t] as number) / 1000;
  const x = (xd[m * M + t] as number) / 1000;
  out[o] = 1;
  out[o + 1] = g;
  out[o + 2] = x;
  out[o + 3] = (g * g * g) / 100;
  out[o + 4] = (x * x * x) / 100;
};
const sigmoid = (z: number) => 1 / (1 + Math.exp(-z));
const logLoss = (y: number, p: number) => {
  const q = Math.min(1 - 1e-12, Math.max(1e-12, p));
  return -(y ? Math.log(q) : Math.log(1 - q));
};
const wpCoef: number[][] = [];
for (let t = 0; t < T; t++) {
  const rows = trainIdx.filter((m) => alive(m, t));
  if (t === 0) {
    const w = rows.reduce((s, m) => s + (blueWin[m] as number), 0) / rows.length;
    wpCoef.push([Math.log(w / (1 - w)), 0, 0, 0, 0]);
    continue;
  }
  const x = new Float64Array(rows.length * P);
  const y = new Uint8Array(rows.length);
  rows.forEach((m, r) => {
    featInto(m, t, x, r * P);
    y[r] = blueWin[m] as number;
  });
  wpCoef.push(fitLogistic(x, P, y).coefficients);
}
const featBuf = new Float64Array(P);
const wpAt = (m: number, t: number) => {
  const c = wpCoef[t] as number[];
  featInto(m, t, featBuf, 0);
  let z = 0;
  for (let j = 0; j < P; j++) z += (c[j] as number) * (featBuf[j] as number);
  return sigmoid(z);
};
log(
  '\nWP model: held-out log-loss per minute (games alive at that minute; constant = blue win rate)',
);
for (const t of [5, 10, 15, 20, 25, 30, 35]) {
  const rows = testIdx.filter((m) => alive(m, t));
  const base = rows.reduce((s, m) => s + (blueWin[m] as number), 0) / rows.length;
  let l0 = 0;
  let l1 = 0;
  for (const m of rows) {
    l0 += logLoss(blueWin[m] as number, base);
    l1 += logLoss(blueWin[m] as number, wpAt(m, t));
  }
  const c = wpCoef[t] as number[];
  log(
    `  m${t} (n=${rows.length}): ${f4(l1 / rows.length)} vs constant ${f4(l0 / rows.length)}; gold ${f3(c[1] as number)} xp ${f3(c[2] as number)}`,
  );
}

// ---------- C. power curves ----------

// Dense key per (role, champion).
const dense = new Map<number, number>();
for (let i = 0; i < n * 10; i++) {
  const c = champs[i] as number;
  if (!dense.has(c)) dense.set(c, dense.size);
}
const D = dense.size;
const NK = 5 * D;
const keyOf = new Int32Array(n * 10);
for (let i = 0; i < n * 10; i++)
  keyOf[i] = (i % 5) * D + (dense.get(champs[i] as number) as number);
const BANDS = [POWER_BAND_MINUTES.early, POWER_BAND_MINUTES.mid, POWER_BAND_MINUTES.late];
const bandOfMinute = new Int8Array(T);
BANDS.forEach(([a, b], i) => {
  for (let t = a; t <= b; t++) bandOfMinute[t] = i;
});

interface Sums {
  /** Minute axis: Σ ΔWP and Σ ΔWP² per key and minute; games per key (= steps at every minute). */
  sum: Float64Array;
  sq: Float64Array;
  games: Float64Array;
  roleSum: Float64Array;
  roleGames: Float64Array;
  /** Per key and band (early, mid, late): Σ and Σ² of a game's band sum. */
  bandSum: Float64Array;
  bandSq: Float64Array;
  /** Level axis (x = level − 1): Σ ΔWP, Σ ΔWP², steps, games per key and level; role Σ / steps. */
  lSum: Float64Array;
  lSq: Float64Array;
  lSteps: Float64Array;
  lGames: Float64Array;
  roleLSum: Float64Array;
  roleLSteps: Float64Array;
}

/** Own side's ΔWP(t → t+1) of every step, both axes, over the matches `sel` keeps. */
function accumulate(sel: (m: number) => boolean): Sums {
  const s: Sums = {
    sum: new Float64Array(NK * T),
    sq: new Float64Array(NK * T),
    games: new Float64Array(NK),
    roleSum: new Float64Array(5 * T),
    roleGames: new Float64Array(5),
    bandSum: new Float64Array(NK * 3),
    bandSq: new Float64Array(NK * 3),
    lSum: new Float64Array(NK * LEVELS),
    lSq: new Float64Array(NK * LEVELS),
    lSteps: new Float64Array(NK * LEVELS),
    lGames: new Float64Array(NK * LEVELS),
    roleLSum: new Float64Array(5 * LEVELS),
    roleLSteps: new Float64Array(5 * LEVELS),
  };
  const wp = new Float64Array(T + 1);
  const dv = new Float64Array(T);
  const band = new Float64Array(3);
  const seen = new Uint8Array(LEVELS);
  for (let m = 0; m < n; m++) {
    if (!sel(m)) continue;
    const y = blueWin[m] as number;
    for (let t = 0; t <= T; t++) wp[t] = t < T && alive(m, t) ? wpAt(m, t) : y;
    for (let t = 0; t < T; t++) dv[t] = (wp[t + 1] as number) - (wp[t] as number);
    const lastAlive = Math.min(T - 1, (nFrames[m] as number) - 2);
    for (let slot = 0; slot < 10; slot++) {
      const k = keyOf[m * 10 + slot] as number;
      const role = slot % 5;
      const sign = slot < 5 ? 1 : -1;
      inc(s.games, k);
      inc(s.roleGames, role);
      band.fill(0);
      for (let t = 0; t < T; t++) {
        const v = sign * (dv[t] as number);
        inc(s.sum, k * T + t, v);
        inc(s.sq, k * T + t, v * v);
        inc(s.roleSum, role * T + t, v);
        inc(band, bandOfMinute[t] as number, v);
      }
      for (let b = 0; b < 3; b++) {
        inc(s.bandSum, k * 3 + b, band[b] as number);
        inc(s.bandSq, k * 3 + b, (band[b] as number) ** 2);
      }
      seen.fill(0);
      const lo = (m * 10 + slot) * T;
      for (let t = 0; t <= lastAlive; t++) {
        const level = levels[lo + t] as number;
        if (level === 0) continue;
        const x = level - 1;
        const v = sign * (dv[t] as number);
        inc(s.lSum, k * LEVELS + x, v);
        inc(s.lSq, k * LEVELS + x, v * v);
        inc(s.lSteps, k * LEVELS + x);
        inc(s.roleLSum, role * LEVELS + x, v);
        inc(s.roleLSteps, role * LEVELS + x);
        if (!seen[x]) {
          seen[x] = 1;
          inc(s.lGames, k * LEVELS + x);
        }
      }
    }
  }
  return s;
}

/** Point deltas vs the role: minute axis (NK·T) and level axis (NK·LEVELS, 0 without steps). */
function points(s: Sums) {
  const minute = new Float64Array(NK * T);
  const level = new Float64Array(NK * LEVELS);
  for (let k = 0; k < NK; k++) {
    const role = Math.floor(k / D);
    const g = s.games[k] as number;
    if (g > 0) {
      for (let t = 0; t < T; t++) {
        minute[k * T + t] =
          (s.sum[k * T + t] as number) / g -
          (s.roleSum[role * T + t] as number) / (s.roleGames[role] as number);
      }
    }
    for (let x = 0; x < LEVELS; x++) {
      const st = s.lSteps[k * LEVELS + x] as number;
      if (st === 0) continue;
      level[k * LEVELS + x] =
        (s.lSum[k * LEVELS + x] as number) / st -
        (s.roleLSum[role * LEVELS + x] as number) / (s.roleLSteps[role * LEVELS + x] as number);
    }
  }
  return { minute, level };
}

function pearson(a: number[], b: number[]): number {
  const len = a.length;
  let ma = 0;
  let mb = 0;
  for (let i = 0; i < len; i++) {
    ma += a[i] as number;
    mb += b[i] as number;
  }
  ma /= len;
  mb /= len;
  let sab = 0;
  let saa = 0;
  let sbb = 0;
  for (let i = 0; i < len; i++) {
    const da = (a[i] as number) - ma;
    const dbv = (b[i] as number) - mb;
    sab += da * dbv;
    saa += da * da;
    sbb += dbv * dbv;
  }
  return sab / Math.sqrt(saa * sbb);
}

const full = accumulate((m) => !isTest[m]);
const halfA = accumulate((m) => !isTest[m] && m % 2 === 0);
const halfB = accumulate((m) => !isTest[m] && m % 2 === 1);
const pFull = points(full);
const pA = points(halfA);
const pB = points(halfB);

const minuteCurve = (p: Float64Array, k: number) => p.subarray(k * T, (k + 1) * T);
const levelCurve = (p: Float64Array, k: number) => p.subarray(k * LEVELS, (k + 1) * LEVELS);
const E = (p: Float64Array, k: number) => bandSum(minuteCurve(p, k), ...POWER_BAND_MINUTES.early);
const Mid = (p: Float64Array, k: number) => bandSum(minuteCurve(p, k), ...POWER_BAND_MINUTES.mid);
const L = (p: Float64Array, k: number) => bandSum(minuteCurve(p, k), ...POWER_BAND_MINUTES.late);
// Level bands, x = level − 1: levels 1–5, 6–10, 11–18.
const LE1 = (p: Float64Array, k: number) => bandSum(levelCurve(p, k), 0, 4);
const LE2 = (p: Float64Array, k: number) => bandSum(levelCurve(p, k), 5, 9);
const LE3 = (p: Float64Array, k: number) => bandSum(levelCurve(p, k), 10, 17);

{
  const sel: number[] = [];
  for (let k = 0; k < NK; k++) {
    if ((halfA.games[k] as number) >= MIN_GAMES && (halfB.games[k] as number) >= MIN_GAMES)
      sel.push(k);
  }
  const r = (f: (p: Float64Array, k: number) => number, axis: 'minute' | 'level') =>
    f3(
      pearson(
        sel.map((k) => f(pA[axis], k)),
        sel.map((k) => f(pB[axis], k)),
      ),
    );
  log(
    `\nSplit-half stability (training part, even vs odd matches): Pearson r over ${sel.length} (champion, role) with >= ${MIN_GAMES} games in each half`,
  );
  log(
    `  minute bands: E(0–13) ${r(E, 'minute')}, M(14–23) ${r(Mid, 'minute')}, L(24–35) ${r(L, 'minute')}, L − E ${r((p, k) => L(p, k) - E(p, k), 'minute')}`,
  );
  log(
    `  level bands: 1–5 ${r(LE1, 'level')}, 6–10 ${r(LE2, 'level')}, 11–18 ${r(LE3, 'level')}, (11–18) − (1–5) ${r((p, k) => LE3(p, k) - LE1(p, k), 'level')}`,
  );
  log(
    `  single points: minute 5 ${r((p, k) => p[k * T + 5] as number, 'minute')}, minute 10 ${r((p, k) => p[k * T + 10] as number, 'minute')}, minute 20 ${r((p, k) => p[k * T + 20] as number, 'minute')}; level 3 ${r((p, k) => p[k * LEVELS + 2] as number, 'level')}, level 6 ${r((p, k) => p[k * LEVELS + 5] as number, 'level')}, level 11 ${r((p, k) => p[k * LEVELS + 10] as number, 'level')}`,
  );
}

// ---------- shrinkage constants (method of moments) ----------

/**
 * k = σ² / τ²: σ² = pooled within-cell variance of one step (or one game's band sum), τ² = spread
 * of the true deltas = (step-weighted variance of the cell deltas) − (step-weighted mean of their
 * sampling variance σ²/steps). Cells: (key, x) of the keys `keep` selects. The noise term uses each
 * x's own σ² (the step variance grows a lot late in the game); σ² reported is pooled over x.
 */
function momentK(
  xs: number,
  keep: (k: number) => boolean,
  cell: (k: number, x: number) => { steps: number; sum: number; sq: number; delta: number },
) {
  let ssWithin = 0;
  let df = 0;
  let wd2 = 0;
  let noise = 0;
  let w = 0;
  for (let x = 0; x < xs; x++) {
    let ss = 0;
    let dfx = 0;
    const cells: { steps: number; delta: number }[] = [];
    for (let k = 0; k < NK; k++) {
      if (!keep(k)) continue;
      const c = cell(k, x);
      if (c.steps < 2) continue;
      ss += c.sq - (c.sum * c.sum) / c.steps;
      dfx += c.steps - 1;
      cells.push({ steps: c.steps, delta: c.delta });
    }
    if (dfx <= 0) continue;
    const sigma2 = ss / dfx;
    ssWithin += ss;
    df += dfx;
    for (const c of cells) {
      wd2 += c.steps * c.delta * c.delta;
      noise += sigma2;
      w += c.steps;
    }
  }
  if (df === 0 || w === 0) return { sigma2: Number.NaN, tau2: Number.NaN, k: Number.NaN };
  const sigma2 = ssWithin / df;
  const tau2 = (wd2 - noise) / w;
  return { sigma2, tau2, k: tau2 > 0 ? sigma2 / tau2 : Number.POSITIVE_INFINITY };
}

const served = (k: number) => (full.games[k] as number) >= MIN_GAMES;
const everyKey = (k: number) => (full.games[k] as number) > 0;
const minuteCell = (k: number, t: number) => ({
  steps: full.games[k] as number,
  sum: full.sum[k * T + t] as number,
  sq: full.sq[k * T + t] as number,
  delta: pFull.minute[k * T + t] as number,
});
const levelCell = (k: number, x: number) => ({
  steps: full.lSteps[k * LEVELS + x] as number,
  sum: full.lSum[k * LEVELS + x] as number,
  sq: full.lSq[k * LEVELS + x] as number,
  delta: pFull.level[k * LEVELS + x] as number,
});
const bandDelta = (k: number, b: number) =>
  b === 0 ? E(pFull.minute, k) : b === 1 ? Mid(pFull.minute, k) : L(pFull.minute, k);
const bandCell = (k: number, b: number) => ({
  steps: full.games[k] as number,
  sum: full.bandSum[k * 3 + b] as number,
  sq: full.bandSq[k * 3 + b] as number,
  delta: bandDelta(k, b),
});
const fmtK = (r: { sigma2: number; tau2: number; k: number }) =>
  Number.isNaN(r.k)
    ? 'no champion+role qualifies'
    : `k = ${Number.isFinite(r.k) ? Math.round(r.k) : 'Infinity (τ² <= 0: no measurable spread)'} (σ² ${r.sigma2.toExponential(3)}, τ² ${r.tau2.toExponential(3)})`;
const pointKMinute = momentK(T, served, minuteCell);
const pointKLevel = momentK(LEVELS, served, levelCell);
const bandK = momentK(3, served, bandCell);
log(
  `\nShrinkage constants (method of moments, training part, champion+role with >= ${MIN_GAMES} games)`,
);
log(`  pointK minute: ${fmtK(pointKMinute)}`);
log(`  pointK level:  ${fmtK(pointKLevel)}`);
log(`  bandK (minute bands, pooled over E/M/L): ${fmtK(bandK)}`);
for (const [b, name] of ['E', 'M', 'L'].entries()) {
  log(`    band ${name} alone: ${fmtK(momentK(1, served, (k) => bandCell(k, b)))}`);
}
log('  same over every champion+role (off-role included), for comparison:');
log(`    pointK minute ${fmtK(momentK(T, everyKey, minuteCell))}`);
log(`    pointK level  ${fmtK(momentK(LEVELS, everyKey, levelCell))}`);
log(`    bandK         ${fmtK(momentK(3, everyKey, bandCell))}`);

// ---------- draft swing ----------

{
  // Bands as served: from the training part, each shrunk once on the champion's games with bandK;
  // a champion+role under MIN_GAMES has no curve and counts 0.
  const scaleShrunk = new Float64Array(NK);
  const scaleRaw = new Float64Array(NK);
  for (let k = 0; k < NK; k++) {
    if (!served(k)) continue;
    const g = full.games[k] as number;
    scaleShrunk[k] =
      shrink(L(pFull.minute, k), g, bandK.k) - shrink(E(pFull.minute, k), g, bandK.k);
    scaleRaw[k] = L(pFull.minute, k) - E(pFull.minute, k);
  }
  const quantiles = (scale: Float64Array) => {
    const swings = testIdx
      .map((m) => {
        let s = 0;
        for (let slot = 0; slot < 10; slot++) {
          s += (slot < 5 ? 1 : -1) * (scale[keyOf[m * 10 + slot] as number] as number);
        }
        return Math.abs(s);
      })
      .sort((a, b) => a - b);
    const q = (p: number) => f4(swings[Math.floor(p * (swings.length - 1))] as number);
    return `50 % ${q(0.5)}, 75 % ${q(0.75)}, 90 % ${q(0.9)}`;
  };
  log(
    `\nDraft swing |(allies L − E) − (enemies L − E)| over ${testIdx.length} held-out drafts (win-probability units)`,
  );
  log(`  bands shrunk with bandK (as served): ${quantiles(scaleShrunk)}`);
  log(`  raw bands, for comparison:          ${quantiles(scaleRaw)}`);
}

// ---------- sanity: champions with the largest late − early per role ----------

{
  log(
    '\nLargest and smallest minute L − E per role (training part, >= 3000 games; champion id, points)',
  );
  const champOf = new Int32Array(D);
  for (const [c, j] of dense) champOf[j] = c;
  for (let role = 0; role < 5; role++) {
    const ks: number[] = [];
    for (let c = 0; c < D; c++)
      if ((full.games[role * D + c] as number) >= 3000) ks.push(role * D + c);
    const scale = (k: number) => L(pFull.minute, k) - E(pFull.minute, k);
    ks.sort((a, b) => scale(b) - scale(a));
    const fmt = (k: number) => `${champOf[k % D]} ${pts(scale(k))}`;
    log(`  ${POSITIONS[role]} late: ${ks.slice(0, 5).map(fmt).join(', ')}`);
    log(`  ${POSITIONS[role]} early: ${ks.slice(-5).reverse().map(fmt).join(', ')}`);
  }
}

// ---------- outputs ----------

const values = wpCoef
  .map(
    (c, t) =>
      `  (${t}, ${c.map((v) => (t === 0 && v === 0 ? '0' : v.toPrecision(17))).join(', ')})`,
  )
  .join(',\n');
await Bun.write(
  `${outDir}/wp-model.sql`,
  `-- Champion-blind win-probability model fitted on patch ${usedPatch} (${trainIdx.length} matches, fit-power-model.ts)\nINSERT INTO stats_wp_model (minute, intercept, gold, xp, gold3, xp3) VALUES\n${values};\n`,
);
await Bun.write(`${outDir}/fit-report.txt`, `${report.join('\n')}\n`);
console.log(`\nwrote ${outDir}/wp-model.sql and ${outDir}/fit-report.txt`);

/**
 * The power curve sums (0045_power_curves.sql) against a TypeScript computation of the same
 * method from the same stored frames: after every refresh, stats_champion_power_sums must hold
 * what a full recomputation over the counted matches gives (each participant-minute rounded to
 * millionths), whatever the batches, with a dirty patch filled again and a frozen one left alone;
 * matches trimmed by the disk guard stay counted (0047_trimmed_matches_stay_counted.sql).
 * Needs DATABASE_URL_TEST; uses its own database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDb, type Db, deleteOldestMatchesOfPatch } from '@pick-league/db';
import { LEVEL_XP, levelFromXp } from '../engine/power.ts';
import { resetApiTestDb, seedSyntheticPatch, withDatabase } from '../testing/seed.ts';
import { refreshStats, type StatsRefreshStep } from './refresh.ts';

const BASE = process.env.DATABASE_URL_TEST;
const URL_ = BASE ? withDatabase(BASE, 'pickleague_api_power_test') : undefined;

const PREV = '15.21';
const CUR = '15.22';
const STEPS: readonly StatsRefreshStep[] = [{ incremental: true }, { power: true }];
/** A model with every term, so that the SQL formula is checked whole. */
const MODEL = { intercept: 0.01, gold: 0.5, xp: 0.2, gold3: 0.05, xp3: -0.03 };
const T = 36;

interface Row {
  patch: string;
  position: string;
  champion_id: number;
  axis: number;
  x: number;
  games: number;
  steps: number;
  dwp_sum: string;
}

const keyOf = (r: Pick<Row, 'patch' | 'position' | 'champion_id' | 'axis' | 'x'>) =>
  `${r.patch}|${r.position}|${r.champion_id}|${r.axis}|${r.x}`;

/** The model's win probability of the blue side at minute t (gold and XP diffs in units). */
function wpAt(t: number, goldDiff: number, xpDiff: number): number {
  if (t === 0) return 1 / (1 + Math.exp(-MODEL.intercept));
  const g = goldDiff / 1000;
  const x = xpDiff / 1000;
  const z =
    MODEL.intercept +
    MODEL.gold * g +
    MODEL.xp * x +
    MODEL.gold3 * ((g * g * g) / 100) +
    MODEL.xp3 * ((x * x * x) / 100);
  return 1 / (1 + Math.exp(-z));
}

/** The sums a full recomputation gives over the matches of `patches` that the table counted. */
async function expectedRows(db: Db, patches: string[]): Promise<Map<string, Row>> {
  const parts = await db<
    {
      match_id: string;
      patch: string;
      is_remake: boolean;
      winning_team: number;
      participant_id: number;
      team_id: number;
      position: string | null;
      champion_id: number;
      gold: number[];
      xp: number[];
    }[]
  >`
    SELECT m.id AS match_id, m.patch, m.is_remake, m.winning_team, p.participant_id, p.team_id,
           p.position::text AS position, p.champion_id::int AS champion_id,
           p.gold_by_minute AS gold, p.xp_by_minute AS xp
    FROM matches m
    JOIN stats_power_matches s ON s.match_id = m.id
    JOIN participants p ON p.match_id = m.id
    WHERE m.patch IN ${db(patches)}
    ORDER BY m.id, p.participant_id`;
  const byMatch = new Map<string, (typeof parts)[number][]>();
  for (const p of parts) {
    const list = byMatch.get(p.match_id) ?? [];
    list.push(p);
    byMatch.set(p.match_id, list);
  }
  const out = new Map<string, Row>();
  const add = (
    base: Omit<Row, 'games' | 'steps' | 'dwp_sum'>,
    games: number,
    steps: number,
    v: number,
  ) => {
    const k = keyOf(base);
    const row = out.get(k) ?? { ...base, games: 0, steps: 0, dwp_sum: '0' };
    row.games += games;
    row.steps += steps;
    row.dwp_sum = String(Number(row.dwp_sum) + v);
    out.set(k, row);
  };
  for (const list of byMatch.values()) {
    const first = list[0];
    if (!first || first.is_remake || list.length !== 10) continue;
    const slots = new Set(list.map((p) => `${p.team_id}|${p.position}`));
    if (slots.size !== 10 || list.some((p) => p.position === null)) continue;
    const frames = Math.max(...list.map((p) => p.gold.length));
    const outcome = first.winning_team === 100 ? 1 : 0;
    const wp: number[] = [];
    for (let t = 0; t <= T; t++) {
      if (t === T || t > frames - 2) {
        wp.push(outcome);
        continue;
      }
      let g = 0;
      let x = 0;
      for (const p of list) {
        const sign = p.team_id === 100 ? 1 : -1;
        g += sign * (p.gold[t] ?? 0);
        x += sign * (p.xp[t] ?? 0);
      }
      wp.push(wpAt(t, g, x));
    }
    for (const p of list) {
      const sign = p.team_id === 100 ? 1 : -1;
      const base = {
        patch: first.patch,
        position: p.position as string,
        champion_id: p.champion_id,
      };
      const levelSteps = new Map<number, { steps: number; v: number }>();
      for (let t = 0; t < T; t++) {
        const v = Math.round(sign * ((wp[t + 1] as number) - (wp[t] as number)) * 1e6);
        add({ ...base, axis: 0, x: t }, 1, 1, v);
        const xp = p.xp[t];
        if (t <= frames - 2 && xp !== undefined) {
          const level = levelFromXp(xp);
          const s = levelSteps.get(level) ?? { steps: 0, v: 0 };
          s.steps++;
          s.v += v;
          levelSteps.set(level, s);
        }
      }
      for (const [level, s] of levelSteps) add({ ...base, axis: 1, x: level }, 1, s.steps, s.v);
    }
  }
  return out;
}

async function storedRows(db: Db, patches: string[]): Promise<Map<string, Row>> {
  const rows = await db<Row[]>`
    SELECT patch, position, champion_id, axis, x, games, steps, dwp_sum::text AS dwp_sum
    FROM stats_champion_power_sums WHERE patch IN ${db(patches)}`;
  return new Map(rows.map((r) => [keyOf(r), { ...r }]));
}

/** Every row equal, but dwp_sum within the rounding of one millionth per step. */
async function expectFullRecomputation(db: Db, patches: string[]): Promise<number> {
  const [expected, stored] = await Promise.all([
    expectedRows(db, patches),
    storedRows(db, patches),
  ]);
  expect([...stored.keys()].sort()).toEqual([...expected.keys()].sort());
  let off = 0;
  for (const [k, e] of expected) {
    const s = stored.get(k) as Row;
    expect(`${k} ${s.games} ${s.steps}`).toBe(`${k} ${e.games} ${e.steps}`);
    const diff = Math.abs(Number(s.dwp_sum) - Number(e.dwp_sum));
    if (diff > 0) off++;
    expect(diff).toBeLessThanOrEqual(e.steps);
  }
  return off;
}

describe.skipIf(!URL_)('power curve sums (Postgres)', () => {
  let db: Db;

  beforeAll(async () => {
    await resetApiTestDb(URL_);
    db = createDb(URL_ as string, { max: 4 });
    await seedSyntheticPatch(db, { patch: PREV, count: 40, seed: 51, idPrefix: 'SYN_POW_A' });
    await seedSyntheticPatch(db, { patch: CUR, count: 60, seed: 52, idPrefix: 'SYN_POW_B' });
    await db`
      UPDATE stats_wp_model SET intercept = ${MODEL.intercept}::float8,
        gold = CASE WHEN minute = 0 THEN 0 ELSE ${MODEL.gold}::float8 END,
        xp = CASE WHEN minute = 0 THEN 0 ELSE ${MODEL.xp}::float8 END,
        gold3 = CASE WHEN minute = 0 THEN 0 ELSE ${MODEL.gold3}::float8 END,
        xp3 = CASE WHEN minute = 0 THEN 0 ELSE ${MODEL.xp3}::float8 END`;
    // A participant whose XP crosses 280 (level 2) at minute 2, alone on its champion.
    const [target] = await db<{ match_id: string; participant_id: number }[]>`
      SELECT p.match_id, p.participant_id FROM participants p JOIN matches m ON m.id = p.match_id
      WHERE m.patch = ${CUR} AND NOT m.is_remake AND p.position = 'TOP'
        AND cardinality(p.xp_by_minute) >= 8
      ORDER BY p.match_id LIMIT 1`;
    if (!target) throw new Error('no participant for the level case');
    await db`
      UPDATE participants
      SET champion_id = 999,
          xp_by_minute = ${[0, 150, 300, 500, 700, 1000, 1200]}::int[]
            || xp_by_minute[8:cardinality(xp_by_minute)]
      WHERE match_id = ${target.match_id} AND participant_id = ${target.participant_id}`;
  }, 180_000);

  afterAll(async () => {
    await db?.end();
  });

  test('the model rows of the migration are there', async () => {
    const [m] = await db<{ n: number }[]>`SELECT count(*)::int AS n FROM stats_wp_model`;
    expect(m?.n).toBe(36);
    expect(LEVEL_XP).toHaveLength(17);
  });

  test('the first refresh counts every match, equal to a full recomputation', async () => {
    const result = await refreshStats(db, { force: true, views: STEPS });
    expect(result.matchesPowered).toBe(100);
    // Neither patch had been counted: the first call takes the first dirty one, empties it
    // (nothing yet) and adds new matches of both, which leaves the other one counted, not dirty.
    expect(result.patchesRepowered).toEqual([PREV]);
    expect(result.views).toHaveProperty('stats_champion_power_sums');
    const off = await expectFullRecomputation(db, [PREV, CUR]);
    expect(off).toBe(0);
    const [counts] = await db<{ rows: number; minute0: number }[]>`
      SELECT count(*)::int AS rows,
             (SELECT sum(games)::int FROM stats_champion_power_sums
              WHERE patch = ${CUR} AND axis = 0 AND x = 0) AS minute0
      FROM stats_champion_power_sums`;
    expect(counts?.rows).toBeGreaterThan(0);
    // Minute 0: ten participants per counted (not remade) match.
    const [valid] = await db<{ n: number }[]>`
      SELECT count(*)::int AS n FROM matches WHERE patch = ${CUR} AND NOT is_remake`;
    expect(counts?.minute0).toBe(10 * (valid?.n ?? 0));
  }, 120_000);

  test('a participant whose XP reaches 280 at minute 2 is at level 2 from step 2', async () => {
    const rows = await db<{ x: number; steps: number }[]>`
      SELECT x, steps FROM stats_champion_power_sums
      WHERE patch = ${CUR} AND champion_id = 999 AND axis = 1 ORDER BY x`;
    // XP 0, 150 (level 1), 300, 500 (level 2), 700, 1000 (level 3), 1200 (level 4).
    expect(rows.slice(0, 2).map((r) => ({ ...r }))).toEqual([
      { x: 1, steps: 2 },
      { x: 2, steps: 2 },
    ]);
    expect(rows[2]?.x).toBe(3);
  });

  test('a refresh without new matches changes nothing', async () => {
    const before = await storedRows(db, [PREV, CUR]);
    const result = await refreshStats(db, { force: true, views: STEPS });
    expect(result.matchesPowered).toBe(0);
    expect(result.patchesRepowered).toEqual([]);
    expect(await storedRows(db, [PREV, CUR])).toEqual(before);
  }, 120_000);

  test('new matches are added in batches, equal to a full recomputation', async () => {
    await seedSyntheticPatch(db, { patch: CUR, count: 23, seed: 53, idPrefix: 'SYN_POW_C' });
    const result = await refreshStats(db, { force: true, views: STEPS, powerBatchMatches: 7 });
    expect(result.matchesPowered).toBe(23);
    expect(result.patchesRepowered).toEqual([]);
    await expectFullRecomputation(db, [PREV, CUR]);
  }, 120_000);

  test('a deleted match makes its patch dirty: emptied and filled again', async () => {
    await db`
      DELETE FROM matches WHERE id IN (
        SELECT id FROM matches WHERE patch = ${PREV} AND NOT is_remake ORDER BY id LIMIT 3)`;
    const result = await refreshStats(db, { force: true, views: STEPS, powerBatchMatches: 10 });
    expect(result.patchesRepowered).toEqual([PREV]);
    expect(result.matchesPowered).toBe(37);
    await expectFullRecomputation(db, [PREV, CUR]);
  }, 120_000);

  test('a frozen patch is never recomputed, even once its matches are deleted', async () => {
    const before = await storedRows(db, [PREV]);
    await db`UPDATE patches SET frozen_at = now() WHERE id = ${PREV}`;
    await db`DELETE FROM matches WHERE patch = ${PREV}`;
    await seedSyntheticPatch(db, { patch: CUR, count: 5, seed: 54, idPrefix: 'SYN_POW_D' });
    const result = await refreshStats(db, { force: true, views: STEPS });
    expect(result.patchesRepowered).toEqual([]);
    expect(result.matchesPowered).toBe(5);
    expect(await storedRows(db, [PREV])).toEqual(before);
    await expectFullRecomputation(db, [CUR]);
  }, 120_000);

  test('matches trimmed by the disk guard stay in the sums: their patch is not emptied', async () => {
    const before = await storedRows(db, [CUR]);
    expect(await deleteOldestMatchesOfPatch(db, CUR, 4)).toBe(4);
    const [counts] = await db<{ counted: number; rows: number }[]>`
      SELECT s.matches::int AS counted,
             (SELECT count(*)::int FROM stats_power_matches a WHERE a.patch = s.patch) AS rows
      FROM stats_power_patches s WHERE s.patch = ${CUR}`;
    expect(counts?.rows).toBeGreaterThan(0);
    expect(counts?.counted).toBe(counts?.rows ?? -1);
    const result = await refreshStats(db, { force: true, views: STEPS, powerBatchMatches: 10 });
    expect(result.patchesRepowered).toEqual([]);
    expect(result.matchesPowered).toBe(0);
    expect(await storedRows(db, [CUR])).toEqual(before);
  }, 120_000);

  test('a patch that loses counted matches while it is filled ends the step', async () => {
    // Every call of pl_stats_power loses a counted match of the patch (what the disk guard did
    // on 2026-12-08, 0047): dirty at each call, emptied each time. The refresh must end anyway.
    await db.unsafe(`
      CREATE FUNCTION test_lose_a_counted_match() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        DELETE FROM stats_power_matches WHERE match_id = (
          SELECT max(match_id) FROM stats_power_matches WHERE patch = '${CUR}');
        RETURN NULL;
      END $$;
      CREATE TRIGGER test_lose_a_counted_match AFTER INSERT ON stats_power_matches
        FOR EACH STATEMENT EXECUTE FUNCTION test_lose_a_counted_match();
      DELETE FROM stats_power_matches WHERE match_id = (
        SELECT min(match_id) FROM stats_power_matches WHERE patch = '${CUR}')`);
    const logged: string[] = [];
    try {
      const result = await refreshStats(db, {
        force: true,
        views: STEPS,
        powerBatchMatches: 10,
        log: (msg) => logged.push(msg),
      });
      expect(result.patchesRepowered).toEqual([CUR]);
      expect(logged.some((m) => m.includes('emptied twice'))).toBe(true);
    } finally {
      await db.unsafe(`
        DROP TRIGGER test_lose_a_counted_match ON stats_power_matches;
        DROP FUNCTION test_lose_a_counted_match()`);
    }
    // Left dirty: the next refresh fills it, equal to a full recomputation over what is stored.
    const result = await refreshStats(db, { force: true, views: STEPS, powerBatchMatches: 10 });
    expect(result.patchesRepowered).toEqual([CUR]);
    await expectFullRecomputation(db, [CUR]);
  }, 120_000);
});

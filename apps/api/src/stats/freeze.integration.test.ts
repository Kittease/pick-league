/**
 * Frozen patches (0041_frozen_patches.sql): once a patch is frozen, every served statistic of it
 * is the copy taken at the freeze, its raw matches can be deleted, and nothing the API serves
 * changes, for the frozen patch or for the current one (whose experience curve reads the frozen
 * patch's games through stats_experience_history).
 * Needs DATABASE_URL_TEST; uses its own database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDb, type Db } from '@pick-league/db';
import { API_ROUTES, TIER_LIST_ROUTE } from '@pick-league/shared';
import { createApp } from '../http/app.ts';
import { TtlCache } from '../http/cache.ts';
import { silentLogger } from '../logger.ts';
import { resetApiTestDb, seedSyntheticPatch, withDatabase } from '../testing/seed.ts';
import { freezeOldPatches } from './freeze.ts';
import { refreshStats, STATS_AGGREGATE_TABLES, STATS_FROZEN_VIEWS } from './refresh.ts';

const BASE = process.env.DATABASE_URL_TEST;
const URL_ = BASE ? withDatabase(BASE, 'pickleague_api_freeze_test') : undefined;

const PREV = '15.21';
const CUR = '15.22';

/** Every served relation: the frozen views, the aggregate tables and the views over them. */
const COMPARED = [
  ...STATS_FROZEN_VIEWS,
  ...STATS_AGGREGATE_TABLES,
  'stats_choices',
  'stats_champion_lane_phase',
];

type Checksums = Record<string, { rows: number; checksum: string }>;

/** Rows and checksum of every compared relation, for one patch. */
async function checksums(q: Db, patch: string): Promise<Checksums> {
  const out: Checksums = {};
  for (const name of COMPARED) {
    const [row] = await q.unsafe<{ rows: number; checksum: string }[]>(
      `SELECT count(*)::int AS rows,
              COALESCE(sum(hashtextextended(t::text, 0)), 0)::text AS checksum
       FROM ${name} t WHERE t.patch = $1`,
      [patch],
    );
    if (row) out[name] = { rows: row.rows, checksum: row.checksum };
  }
  return out;
}

describe.skipIf(!URL_)('frozen patches (Postgres)', () => {
  let db: Db;
  let before: { prev: Checksums; cur: Checksums };
  let apiBefore: unknown;
  let apiAfter: unknown;

  /** What the API serves on the current patch, each request with a fresh app and cache. */
  const apiOutputs = async () => {
    const request = async (path: string, body?: unknown) => {
      const app = createApp({
        db,
        cache: new TtlCache(60_000),
        limiter: null,
        log: silentLogger,
      });
      const res = await app.request(
        path,
        body === undefined
          ? undefined
          : {
              method: 'POST',
              body: JSON.stringify(body),
              headers: { 'content-type': 'application/json' },
            },
      );
      expect(res.status).toBe(200);
      return res.json();
    };
    return {
      tierList: await request(`${TIER_LIST_ROUTE}?role=MIDDLE`),
      tierListRank: await request(`${TIER_LIST_ROUTE}?role=MIDDLE&rank=GRANDMASTER`),
      picks: await request(API_ROUTES.picks, {
        role: 'MIDDLE',
        allies: [{ championId: 89, role: 'UTILITY' }],
        enemies: [222, null],
      }),
    };
  };

  beforeAll(async () => {
    await resetApiTestDb(URL_);
    db = createDb(URL_ as string, { max: 8 });
    await seedSyntheticPatch(db, { patch: PREV, count: 90, seed: 41, idPrefix: 'SYN_FRZ_A' });
    await seedSyntheticPatch(db, { patch: CUR, count: 130, seed: 42, idPrefix: 'SYN_FRZ_B' });
    // The previous patch's games end just before the current one's start: 12 to 5 days ago, then
    // 4 days ago to now.
    await db`
      UPDATE matches m SET started_at = now() - interval '12 days' + x.rn * interval '7 days' / 91
      FROM (SELECT id, row_number() OVER (ORDER BY id) AS rn FROM matches WHERE patch = ${PREV}) x
      WHERE m.id = x.id`;
    await db`
      UPDATE matches m SET started_at = now() - interval '4 days' + x.rn * interval '4 days' / 131
      FROM (SELECT id, row_number() OVER (ORDER BY id) AS rn FROM matches WHERE patch = ${CUR}) x
      WHERE m.id = x.id`;
    await db`UPDATE patches SET detected_at = now() - interval '4 days' WHERE id = ${CUR}`;
    await db`UPDATE patches SET detected_at = now() - interval '12 days' WHERE id = ${PREV}`;
    // Ranks for the tier list filters.
    await db`
      UPDATE players SET solo_tier = (ARRAY['CHALLENGER', 'GRANDMASTER', 'MASTER', 'DIAMOND', NULL])[
        1 + abs(hashtext(puuid)) % 5]::solo_tier`;
    // Five listed players of the previous patch play their champion again on the current one: the
    // windows of those games reach into the previous patch.
    const chosen = await db<{ puuid: string; champion_id: number }[]>`
      SELECT DISTINCT ON (p.match_id) p.puuid, p.champion_id
      FROM participants p JOIN matches m ON m.id = p.match_id
      WHERE m.patch = ${PREV} AND NOT m.is_remake AND p.position = 'MIDDLE'
      ORDER BY p.match_id LIMIT 5`;
    expect(chosen).toHaveLength(5);
    const used = new Set<string>();
    for (const player of chosen) {
      await db`UPDATE players SET matches_synced_until = now() WHERE puuid = ${player.puuid}`;
      const targets = await db<{ match_id: string; participant_id: number }[]>`
        SELECT p.match_id, p.participant_id
        FROM participants p JOIN matches m ON m.id = p.match_id
        WHERE m.patch = ${CUR} AND NOT m.is_remake AND p.position = 'MIDDLE'
          AND NOT EXISTS (
            SELECT 1 FROM participants o
            WHERE o.match_id = p.match_id AND o.champion_id = ${player.champion_id})
        ORDER BY p.match_id`;
      let moved = 0;
      for (const t of targets) {
        if (moved === 4) break;
        if (used.has(t.match_id)) continue;
        used.add(t.match_id);
        await db`
          UPDATE participants SET puuid = ${player.puuid}, champion_id = ${player.champion_id}
          WHERE match_id = ${t.match_id} AND participant_id = ${t.participant_id}`;
        moved++;
      }
      expect(moved).toBe(4);
    }
    // Masteries fetched before the games, for the mastery curve.
    await db`
      INSERT INTO champion_masteries (puuid, champion_id, level, points, last_played_at)
      SELECT DISTINCT ON (p.puuid, p.champion_id) p.puuid, p.champion_id, 5,
             abs(hashtext('points' || p.puuid)) % 700000, timestamptz '2020-01-01'
      FROM participants p`;
  }, 180_000);

  afterAll(async () => {
    await db?.end();
  });

  test('baseline: both patches computed, the experience fixture reaches the previous patch', async () => {
    const result = await refreshStats(db, { force: true, freezeAfterHours: null });
    expect(result.patchesFrozen).toEqual([]);
    before = { prev: await checksums(db, PREV), cur: await checksums(db, CUR) };
    for (const [patch, sums] of Object.entries(before)) {
      for (const [name, sum] of Object.entries(sums)) {
        expect(`${patch} ${name}: ${sum.rows > 0}`).toBe(`${patch} ${name}: true`);
      }
    }
    const [reached] = await db<{ n: number }[]>`
      SELECT count(*)::int AS n FROM stats_champion_experience WHERE patch = ${CUR} AND bucket > 0`;
    expect(reached?.n).toBeGreaterThan(0);
    apiBefore = await apiOutputs();
  }, 120_000);

  test('the freeze copies the previous patch, served once, and only once', async () => {
    expect(await freezeOldPatches(db, new Date(), 72)).toEqual([PREV]);
    const [patch] = await db<{ frozen_at: Date | null }[]>`
      SELECT frozen_at FROM patches WHERE id = ${PREV}`;
    expect(patch?.frozen_at).not.toBeNull();
    expect(await checksums(db, PREV)).toEqual(before.prev);
    expect(await checksums(db, CUR)).toEqual(before.cur);
    const [history] = await db<{ n: number }[]>`
      SELECT count(*)::int AS n FROM stats_experience_history WHERE patch = ${PREV}`;
    expect(history?.n).toBeGreaterThan(0);
    expect(await freezeOldPatches(db, new Date(), 72)).toEqual([]);
  }, 120_000);

  test('the raw matches of the frozen patch deleted: the same statistics', async () => {
    await db`DELETE FROM matches WHERE patch = ${PREV}`;
    const result = await refreshStats(db, { force: true, freezeAfterHours: null });
    expect(result.patchesReaggregated).not.toContain(PREV);
    expect(await checksums(db, PREV)).toEqual(before.prev);
    expect(await checksums(db, CUR)).toEqual(before.cur);
    const [left] = await db<{ participants: number; tierlist: number; roles: number }[]>`
      SELECT (SELECT count(*)::int FROM stats_participants WHERE patch = ${PREV}) AS participants,
             (SELECT count(*)::int FROM stats_tierlist_participants WHERE patch = ${PREV}) AS tierlist,
             (SELECT count(*)::int FROM stats_champion_roles_live WHERE patch = ${PREV}) AS roles`;
    expect(left).toEqual({ participants: 0, tierlist: 0, roles: 0 });
    apiAfter = await apiOutputs();
  }, 120_000);

  test('the API serves the same tier list and picks before the freeze and after the deletion', () => {
    expect(apiBefore).toBeDefined();
    expect(apiAfter).toEqual(apiBefore);
  });

  test("without the history, the current patch's experience curve would change", async () => {
    const rollback = new Error('rollback');
    let without: Checksums | undefined;
    await db
      .begin(async (tx) => {
        await tx`DELETE FROM stats_experience_history`;
        await tx`REFRESH MATERIALIZED VIEW stats_champion_experience_live`;
        const [row] = await tx<{ rows: number; checksum: string }[]>`
          SELECT count(*)::int AS rows,
                 COALESCE(sum(hashtextextended(t::text, 0)), 0)::text AS checksum
          FROM stats_champion_experience t WHERE t.patch = ${CUR}`;
        if (row) without = { stats_champion_experience: row };
        throw rollback;
      })
      .catch((err: unknown) => {
        if (err !== rollback) throw err;
      });
    expect(without?.stats_champion_experience).toBeDefined();
    expect(without?.stats_champion_experience).not.toEqual(before.cur.stats_champion_experience);
    // Rolled back: the served curve is the one with the history.
    expect(await checksums(db, CUR)).toEqual(before.cur);
  }, 120_000);

  test('new matches of the current patch leave the frozen patch alone', async () => {
    await seedSyntheticPatch(db, {
      patch: CUR,
      count: 20,
      seed: 43,
      idPrefix: 'SYN_FRZ_C',
      startedAt: new Date(Date.now() - 86_400_000),
    });
    const result = await refreshStats(db, { force: true, freezeAfterHours: null });
    expect(result.matchesComputed).toBe(20);
    expect(result.patchesReaggregated).toEqual([]);
    expect(await checksums(db, PREV)).toEqual(before.prev);
    expect(await checksums(db, CUR)).not.toEqual(before.cur);
  }, 120_000);

  test('deleting the patch deletes its frozen rows and its history', async () => {
    await db`DELETE FROM patches WHERE id = ${PREV}`;
    for (const v of STATS_FROZEN_VIEWS) {
      const [row] = await db.unsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM ${v}_frozen WHERE patch = $1`,
        [PREV],
      );
      expect(`${v}: ${row?.n}`).toBe(`${v}: 0`);
    }
    const [history] = await db<{ n: number }[]>`
      SELECT count(*)::int AS n FROM stats_experience_history WHERE patch = ${PREV}`;
    expect(history?.n).toBe(0);
  }, 120_000);
});

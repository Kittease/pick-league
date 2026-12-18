/**
 * 0037_incremental_aggregates.sql on a database refreshed by the previous version: the seven
 * additive aggregates keep their rows through the migration (copied, or summed from the
 * per-participant tables), and the first refresh after it recomputes every patch to the same rows.
 * Needs DATABASE_URL_TEST; uses its own database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { copyFile, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createDb, type Db, listMigrationFiles, migrate } from '@pick-league/db';
import { resetApiTestDb, seedSyntheticPatch, withDatabase } from '../testing/seed.ts';
import { refreshStats } from './refresh.ts';

const BASE = process.env.DATABASE_URL_TEST;
const URL_ = BASE ? withDatabase(BASE, 'pickleague_api_aggregates_migration_test') : undefined;

/** The database is first migrated up to the migration before this one. */
const MIGRATION = '0037';

/** The materialized views the refresh of 0036 refreshed, in its order. */
const REFRESH_0036 = [
  'stats_champion_traits',
  'stats_team_comp',
  'stats_comp_thresholds',
  'stats_team_traits',
  'stats_champion_roles',
  'stats_champion_vs',
  'stats_champion_with',
  'stats_champion_comp_traits',
  'stats_choices',
  'stats_choice_matchups',
  'stats_choice_traits',
  'stats_choice_duos',
  'stats_choice_ally_traits',
  'stats_champion_lane_phase',
  'stats_patch_matches',
  'stats_champion_bans',
  'stats_side_wins',
  'stats_champion_mastery',
  'stats_tierlist_participants',
  'stats_champion_game_length',
  'stats_item_swaps',
  'stats_tierlist_roles',
  'stats_tierlist_vs',
  'stats_tierlist_with',
  'stats_tierlist_bans',
  'stats_tierlist_totals',
];

/** The seven aggregates the migration turns into tables, by the names requests read. */
const AGGREGATES = [
  'stats_champion_vs',
  'stats_champion_with',
  'stats_choices',
  'stats_choice_matchups',
  'stats_choice_duos',
  'stats_champion_lane_phase',
  'stats_champion_bans',
];

type Checksums = Record<string, { rows: number; checksum: string }>;

async function checksums(db: Db): Promise<Checksums> {
  const out: Checksums = {};
  for (const name of AGGREGATES) {
    const [row] = await db.unsafe<{ rows: number; checksum: string }[]>(
      `SELECT count(*)::int AS rows,
              COALESCE(sum(hashtextextended(v::text, 0)), 0)::text AS checksum
       FROM ${name} v`,
    );
    if (row) out[name] = { rows: row.rows, checksum: row.checksum };
  }
  return out;
}

describe.skipIf(!URL_)('0037: the additive aggregates become tables (Postgres)', () => {
  let db: Db;

  beforeAll(async () => {
    await resetApiTestDb(URL_);
    db = createDb(URL_ as string, { max: 8 });
    const before = await mkdtemp(join(tmpdir(), 'pickleague-aggregates-'));
    try {
      for (const f of await listMigrationFiles()) {
        if (f.version < MIGRATION) await copyFile(f.path, join(before, f.name));
      }
      await db.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
      await migrate(db, { dir: before });
      // The seed fills these columns (0038, 0050), which this database does not have yet: they
      // are added for the seeding and dropped again before the later migrations run.
      await db.unsafe('ALTER TABLE participants ADD COLUMN pre_game_mastery_points integer');
      await db.unsafe('ALTER TABLE runes ADD COLUMN col smallint NOT NULL DEFAULT 0');
    } finally {
      await rm(before, { recursive: true, force: true });
    }
    try {
      await seedSyntheticPatch(db, { patch: '15.21', count: 60, seed: 37, idPrefix: 'SYN_AGG_1' });
      await seedSyntheticPatch(db, { patch: '15.22', count: 80, seed: 38, idPrefix: 'SYN_AGG_2' });
    } catch (err) {
      // The seed writes today's columns: one added by a later migration needs adding by hand.
      if ((err as { code?: string }).code !== '42703') throw err;
      throw new Error(
        `this database is migrated only up to ${MIGRATION} (excluded): add the column next to the others above, and drop it before the later migrations (${(err as Error).message})`,
        { cause: err },
      );
    }
  }, 180_000);

  afterAll(async () => {
    await db?.end();
  });

  test('the rows are kept through the migration and the first refresh recomputes every patch', async () => {
    // The refresh of the previous version, by hand.
    for (;;) {
      const steps = await db<{ step: string; row_count: string }[]>`
        SELECT step, row_count FROM pl_stats_fill(100000)`;
      if (Number(steps.find((s) => s.step === 'stats_matches')?.row_count) === 0) break;
    }
    for (const view of REFRESH_0036) await db.unsafe(`REFRESH MATERIALIZED VIEW ${view}`);
    const before = await checksums(db);
    for (const [name, sum] of Object.entries(before)) {
      expect(`${name}: ${sum.rows > 0}`).toBe(`${name}: true`);
    }

    await db.unsafe('ALTER TABLE participants DROP COLUMN pre_game_mastery_points');
    await db.unsafe('ALTER TABLE runes DROP COLUMN col');
    expect((await migrate(db)).applied).toEqual(
      (await listMigrationFiles()).filter((f) => f.version >= MIGRATION).map((f) => f.name),
    );
    expect(await checksums(db)).toEqual(before);
    const [empty] = await db<{ patches: number; matches: number }[]>`
      SELECT (SELECT count(*)::int FROM stats_aggregate_patches) AS patches,
             (SELECT count(*)::int FROM stats_aggregated_matches) AS matches`;
    expect(empty).toEqual({ patches: 0, matches: 0 });

    const result = await refreshStats(db, { force: true });
    expect([...result.patchesReaggregated].sort()).toEqual(['15.21', '15.22']);
    expect(result.matchesAggregated).toBe(0);
    expect(await checksums(db)).toEqual(before);
    const counted = await db<{ patch: string; matches: number; computed: number }[]>`
      SELECT s.patch, s.matches,
             (SELECT count(*)::int FROM stats_matches sm JOIN matches m ON m.id = sm.match_id
              WHERE m.patch = s.patch) AS computed
      FROM stats_aggregate_patches s ORDER BY s.patch`;
    expect(counted.map((r) => ({ ...r }))).toEqual([
      { patch: '15.21', matches: 60, computed: 60 },
      { patch: '15.22', matches: 80, computed: 80 },
    ]);
  }, 180_000);
});

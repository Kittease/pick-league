/**
 * Stats refresh: GET /stats/status, the timer-driven refresh, failures and locking.
 * Needs DATABASE_URL_TEST (bun run db:test:up); uses its own database so it never races
 * the endpoint tests.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDb, type Db } from '@pick-league/db';
import type { CompTrait, Position, StatsStatusResponse } from '@pick-league/shared';
import { createApp } from '../http/app.ts';
import { TtlCache } from '../http/cache.ts';
import { silentLogger } from '../logger.ts';
import { resetApiTestDb, seedSyntheticPatch, withDatabase } from '../testing/seed.ts';
import {
  isPopulated,
  refreshStats,
  STATS_REFRESH_LOCK_KEY,
  type STATS_REFRESH_ORDER,
  StatsRefreshError,
  StatsRefresher,
} from './refresh.ts';
import { loadShardTraits } from './repository.ts';

const BASE = process.env.DATABASE_URL_TEST;
const URL_ = BASE
  ? withDatabase(BASE, process.env.API_REFRESH_TEST_DATABASE ?? 'pickleague_api_refresh_test')
  : undefined;
const PATCH = '15.22';

describe.skipIf(!URL_)('stats refresh (Postgres)', () => {
  let db: Db;
  let batch = 0;

  /** Adds `count` new matches (fresh id prefix each time). */
  const addMatches = (count: number) =>
    seedSyntheticPatch(db, {
      patch: PATCH,
      count,
      seed: 100 + ++batch,
      idPrefix: `SYN_REFRESH_${batch}`,
    });
  const setup = () => {
    const cache = new TtlCache<unknown>(60_000);
    let refreshed = 0;
    const refresher = new StatsRefresher(db, {
      intervalMs: 60_000,
      onRefreshed: () => {
        refreshed++;
        cache.clear();
      },
    });
    const app = createApp({ db, cache, limiter: null, log: silentLogger, stats: refresher });
    return { cache, refresher, app, refreshed: () => refreshed };
  };

  const status = async (app: ReturnType<typeof createApp>) =>
    (await (await app.request('/stats/status')).json()) as StatsStatusResponse;

  beforeAll(async () => {
    await resetApiTestDb(URL_);
    db = createDb(URL_ as string, { max: 6 });
    await addMatches(120);
    await refreshStats(db, { force: true });
  }, 120_000);

  afterAll(async () => {
    await db?.end();
  });

  test('status reports what the views include and what is pending', async () => {
    const { app } = setup();
    const before = await status(app);
    expect(before).toMatchObject({
      refreshing: false,
      matchesIncluded: 120,
      matchesStored: 120,
      pendingMatches: 0,
    });
    expect(before.lastRefreshedAt).not.toBeNull();
    expect(before.lastRefreshDurationMs).toBeGreaterThanOrEqual(0);

    await addMatches(30);
    expect(await status(app)).toMatchObject({
      matchesIncluded: 120,
      matchesStored: 150,
      pendingMatches: 30,
    });
  }, 60_000);

  test('a tick refreshes the views and clears the cache, then finds them up to date', async () => {
    const { app, cache, refresher, refreshed } = setup();
    await addMatches(20);
    cache.set('stale', 1);

    const run = refresher.tick();
    expect((await status(app)).refreshing).toBe(true);
    expect((await run)?.reason).toBe('refreshed');
    const after = await status(app);
    expect(after.refreshing).toBe(false);
    expect(after.pendingMatches).toBe(0);
    expect(after.matchesIncluded).toBe(after.matchesStored);
    expect(refreshed()).toBe(1);
    expect(cache.size).toBe(0);

    expect((await refresher.tick())?.reason).toBe('unchanged');
    expect(refreshed()).toBe(1);
  }, 60_000);

  test('concurrent ticks share a single refresh', async () => {
    const { refresher, refreshed } = setup();
    await addMatches(10);
    const runs = await Promise.all([refresher.tick(), refresher.tick(), refresher.tick()]);
    expect(runs.map((r) => r?.reason)).toEqual(['refreshed', 'refreshed', 'refreshed']);
    expect(refreshed()).toBe(1);
  }, 60_000);

  test('a refresh failing after some views were refreshed still clears the cache', async () => {
    const cache = new TtlCache<unknown>(60_000);
    const errors: unknown[] = [];
    let refreshed = 0;
    const failing = (views: typeof STATS_REFRESH_ORDER) =>
      new StatsRefresher(db, {
        intervalMs: 60_000,
        views,
        onRefreshed: () => {
          refreshed++;
          cache.clear();
        },
        onError: (err) => errors.push(err),
      });
    const missing = { view: 'stats_no_such_view', concurrent: false };

    // Fails before any view was refreshed: nothing changed, the cache stays.
    cache.set('kept', 1);
    expect(await failing([missing]).tick(true)).toBeNull();
    expect(refreshed).toBe(0);
    expect(cache.get('kept')).toBe(1);

    // Fails after stats_champion_traits_live was refreshed: responses may mix old and new data.
    expect(
      await failing([{ view: 'stats_champion_traits_live', concurrent: true }, missing]).tick(true),
    ).toBeNull();
    expect(refreshed).toBe(1);
    expect(cache.size).toBe(0);
    expect(errors).toHaveLength(2);
    const last = errors[1] as StatsRefreshError;
    expect(last).toBeInstanceOf(StatsRefreshError);
    expect(last.refreshedViews).toEqual(['stats_champion_traits_live']);
    expect(last.message).toContain('stats_no_such_view');
  }, 60_000);

  test('a refresh holding the advisory lock elsewhere counts as running', async () => {
    const { app } = setup();
    await addMatches(10);
    const other = await db.reserve();
    try {
      await other`SELECT pg_advisory_lock(${STATS_REFRESH_LOCK_KEY})`;
      expect((await status(app)).refreshing).toBe(true);
      expect((await setup().refresher.tick())?.reason).toBe('locked');
    } finally {
      await other`SELECT pg_advisory_unlock(${STATS_REFRESH_LOCK_KEY})`;
      other.release();
    }
    expect((await status(app)).refreshing).toBe(false);
  }, 60_000);

  test('the shard traits are filled by the first refresh and count every page once per row', async () => {
    // Created WITH NO DATA by 0046, refreshed without CONCURRENTLY the first time.
    expect(await isPopulated(db, 'stats_shard_traits_live')).toBe(true);
    // Each participant brings one shard per row and one items_done row per enemy trait.
    const [counts] = await db<{ rows: number; shards: number; done: number }[]>`
      SELECT (SELECT count(DISTINCT split_part(choice, ':', 1))::int FROM stats_shard_traits) AS rows,
             (SELECT sum(games)::int FROM stats_shard_traits) AS shards,
             (SELECT sum(games)::int FROM stats_choice_traits WHERE kind = 'items_done') AS done`;
    expect(counts?.rows).toBe(3);
    expect(counts?.done).toBeGreaterThan(0);
    expect(counts?.shards).toBe((counts?.done ?? 0) * 3);
    const [some] = await db<{ champion_id: number; position: Position; trait: CompTrait }[]>`
      SELECT champion_id, position, trait FROM stats_shard_traits LIMIT 1`;
    if (!some) throw new Error('no shard traits');
    const rows = await loadShardTraits(
      db,
      [{ patch: PATCH, weight: 1 }],
      some.champion_id,
      some.position,
      [some.trait],
    );
    expect(rows.length).toBeGreaterThan(0);
    expect(rows.every((r) => r.kind === 'shard' && /^[012]:\d+$/.test(r.choice))).toBe(true);
  }, 60_000);

  test('a concurrent view never filled is refreshed without CONCURRENTLY', async () => {
    await db.unsafe(`
      CREATE MATERIALIZED VIEW IF NOT EXISTS stats_test_empty AS SELECT 1 AS id WITH NO DATA`);
    await db.unsafe(
      'CREATE UNIQUE INDEX IF NOT EXISTS stats_test_empty_pk ON stats_test_empty (id)',
    );
    const views = [{ view: 'stats_test_empty', concurrent: true }];
    expect((await refreshStats(db, { force: true, views })).reason).toBe('refreshed');
    expect(await isPopulated(db, 'stats_test_empty')).toBe(true);
    // Populated now: the next refresh is concurrent and works too.
    expect((await refreshStats(db, { force: true, views })).reason).toBe('refreshed');
  }, 60_000);

  test('a view marked noNestedLoops is planned without nested loops, the next ones as usual', async () => {
    // The views record the planner setting they were refreshed with.
    for (const name of ['stats_test_plan_a', 'stats_test_plan_b']) {
      await db.unsafe(`
        CREATE MATERIALIZED VIEW IF NOT EXISTS ${name} AS
        SELECT current_setting('enable_nestloop') AS nested_loops WITH NO DATA`);
    }
    const result = await refreshStats(db, {
      force: true,
      views: [
        { view: 'stats_test_plan_a', concurrent: false, noNestedLoops: true },
        { view: 'stats_test_plan_b', concurrent: false },
      ],
    });
    expect(result.reason).toBe('refreshed');
    const [a] = await db<{ nested_loops: string }[]>`SELECT nested_loops FROM stats_test_plan_a`;
    const [b] = await db<{ nested_loops: string }[]>`SELECT nested_loops FROM stats_test_plan_b`;
    expect(a?.nested_loops).toBe('off');
    expect(b?.nested_loops).toBe('on');
  }, 60_000);

  test('a view marked serial is refreshed without parallel workers, the next ones with them', async () => {
    for (const name of ['stats_test_workers_a', 'stats_test_workers_b']) {
      await db.unsafe(`
        CREATE MATERIALIZED VIEW IF NOT EXISTS ${name} AS
        SELECT current_setting('max_parallel_workers_per_gather') AS workers WITH NO DATA`);
    }
    const result = await refreshStats(db, {
      force: true,
      parallelWorkers: 2,
      views: [
        { view: 'stats_test_workers_a', concurrent: false, serial: true },
        { view: 'stats_test_workers_b', concurrent: false },
      ],
    });
    expect(result.reason).toBe('refreshed');
    const [a] = await db<{ workers: string }[]>`SELECT workers FROM stats_test_workers_a`;
    const [b] = await db<{ workers: string }[]>`SELECT workers FROM stats_test_workers_b`;
    expect(a?.workers).toBe('0');
    expect(b?.workers).toBe('2');
  }, 60_000);

  test('a view that runs out of shared memory with workers is refreshed without them, and reported', async () => {
    // What Postgres raises when its parallel workers' shared hash tables outgrow /dev/shm.
    await db.unsafe(`
      CREATE OR REPLACE FUNCTION stats_test_shm() RETURNS text LANGUAGE plpgsql AS $$
      BEGIN
        IF current_setting('max_parallel_workers_per_gather') <> '0' THEN
          RAISE EXCEPTION 'could not resize shared memory segment "/PostgreSQL.1" to 268435456 bytes: No space left on device'
            USING ERRCODE = '53100';
        END IF;
        RETURN 'filled';
      END $$`);
    await db.unsafe(`
      CREATE MATERIALIZED VIEW IF NOT EXISTS stats_test_shm AS
      SELECT stats_test_shm() AS state WITH NO DATA`);
    await db.unsafe(`
      CREATE MATERIALIZED VIEW IF NOT EXISTS stats_test_workers_after AS
      SELECT current_setting('max_parallel_workers_per_gather') AS workers WITH NO DATA`);
    const steps = [
      { view: 'stats_test_shm', concurrent: false },
      { view: 'stats_test_workers_after', concurrent: false },
    ];
    const reported: string[] = [];
    const result = await refreshStats(db, {
      force: true,
      parallelWorkers: 2,
      views: steps,
      onSerialFallback: (view, err) => reported.push(`${view}: ${err.message}`),
    });
    expect(result.reason).toBe('refreshed');
    expect(result.serialFallbacks).toEqual(['stats_test_shm']);
    expect(reported).toHaveLength(1);
    expect(reported[0]).toContain('stats_test_shm: could not resize shared memory segment');
    const [filled] = await db<{ state: string }[]>`SELECT state FROM stats_test_shm`;
    expect(filled?.state).toBe('filled');
    // The views after it have their workers back.
    const [after] = await db<{ workers: string }[]>`SELECT workers FROM stats_test_workers_after`;
    expect(after?.workers).toBe('2');

    // Without workers to give up, the error is the refresh's.
    await db.unsafe(`
      CREATE OR REPLACE FUNCTION stats_test_shm() RETURNS text LANGUAGE plpgsql AS $$
      BEGIN
        RAISE EXCEPTION 'could not resize shared memory segment "/PostgreSQL.1" to 268435456 bytes: No space left on device'
          USING ERRCODE = '53100';
      END $$`);
    const failure = await refreshStats(db, { force: true, parallelWorkers: 2, views: steps }).catch(
      (err: unknown) => err,
    );
    expect(failure).toBeInstanceOf(StatsRefreshError);
    expect((failure as StatsRefreshError).message).toContain('shared memory segment');
  }, 60_000);

  test('the experience curve is planned for the matches of the patches not frozen', async () => {
    type PlanNode = {
      'Relation Name'?: string;
      'Plan Rows': number;
      Plans?: PlanNode[];
    };
    const nodes = (n: PlanNode): PlanNode[] => [n, ...(n.Plans ?? []).flatMap(nodes)];
    const reads = (n: PlanNode, table: string) =>
      nodes(n).some((c) => c['Relation Name'] === table);
    // Rolled back: the frozen patches are this test's alone.
    class Undo extends Error {}
    let seen = { rows: 0, found: 0, matches: 0 };
    await db
      .begin(async (tx) => {
        // Production's usual state: every stored match on the current patch, older patches
        // frozen (their matches deleted). From distinct counts alone, a planner takes "not of a
        // frozen patch" for "no match at all" and plans the view for one game.
        await tx`
          INSERT INTO patches (id, ddragon_version, detected_at, frozen_at)
          VALUES ('15.20', '15.20.1', now() - interval '60 days', now()),
                 ('15.21', '15.21.1', now() - interval '30 days', now())`;
        await tx`ANALYZE matches`;
        await tx`ANALYZE patches`;
        const [{ definition } = { definition: '' }] = await tx<{ definition: string }[]>`
          SELECT pg_get_viewdef('stats_champion_experience_live'::regclass) AS definition`;
        const [row] = await tx.unsafe<{ 'QUERY PLAN': { Plan: PlanNode }[] }[]>(
          `EXPLAIN (FORMAT JSON) ${definition}`,
        );
        const [{ n } = { n: 0 }] = await tx<{ n: number }[]>`
          SELECT count(*)::int AS n FROM matches WHERE NOT is_remake`;
        const plan = row?.['QUERY PLAN'][0]?.Plan;
        // The matches as the plan expects them once filtered, before they meet their participants.
        const filtered = plan
          ? nodes(plan).filter((c) => reads(c, 'matches') && !reads(c, 'participants'))
          : [];
        seen = {
          rows: Math.min(...filtered.map((c) => c['Plan Rows'])),
          found: filtered.length,
          matches: n,
        };
        throw new Undo();
      })
      .catch((err: unknown) => {
        if (!(err instanceof Undo)) throw err;
      });
    expect(seen.found).toBeGreaterThan(0);
    expect(seen.matches).toBeGreaterThan(100);
    expect(seen.rows).toBeGreaterThan(seen.matches / 2);
  }, 60_000);

  test('a view running past the statement timeout fails the refresh and frees the lock', async () => {
    await db.unsafe(`
      CREATE MATERIALIZED VIEW IF NOT EXISTS stats_test_slow AS
      SELECT pg_sleep(5)::text AS slept WITH NO DATA`);
    const slow = [{ view: 'stats_test_slow', concurrent: false }];
    const started = performance.now();
    const failure = await refreshStats(db, {
      force: true,
      views: slow,
      statementTimeout: '200ms',
    }).catch((err: unknown) => err);
    expect(failure).toBeInstanceOf(StatsRefreshError);
    expect((failure as StatsRefreshError).message).toContain('statement timeout');
    expect(performance.now() - started).toBeLessThan(4_000);
    const [log] = await db<{ error: string | null; finished_at: Date | null }[]>`
      SELECT error, finished_at FROM stats_refresh_log ORDER BY id DESC LIMIT 1`;
    expect(log?.error).toContain('statement timeout');
    expect(log?.finished_at).not.toBeNull();

    // The lock is free and the session's timeout is back to its default: a refresh works again.
    const { app, refresher } = setup();
    expect((await status(app)).refreshing).toBe(false);
    expect((await refresher.tick(true))?.reason).toBe('refreshed');
  }, 120_000);

  test('an interval of 0 switches the refresh off', async () => {
    await addMatches(5);
    const refresher = new StatsRefresher(db, { intervalMs: 0 });
    refresher.start();
    await refresher.idle();
    const status = await refresher.status();
    expect(status.refreshing).toBe(false);
    expect(status.pendingMatches).toBe(5);
    await refresher.stop();
  }, 60_000);

  test('there is no manual refresh endpoint', async () => {
    const { app } = setup();
    expect((await app.request('/stats/refresh', { method: 'POST' })).status).toBe(404);
  });
});

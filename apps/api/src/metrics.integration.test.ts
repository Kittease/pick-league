/**
 * The database gauges against a real Postgres: app users by platform, recency and tier, the last
 * stats refresh, the newest draft model, the workers' heartbeats. Needs DATABASE_URL_TEST; uses
 * its own database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDb, type Db } from '@pick-league/db';
import { ApiMetrics, readDbGauges } from './metrics.ts';
import { resetApiTestDb, withDatabase } from './testing/seed.ts';

const BASE_URL = process.env.DATABASE_URL_TEST;
const URL_ = BASE_URL ? withDatabase(BASE_URL, 'pickleague_api_metrics') : undefined;

describe.skipIf(!URL_)('database gauges (Postgres)', () => {
  let db: Db;

  beforeAll(async () => {
    await resetApiTestDb(URL_);
    db = createDb(URL_ as string, { max: 2 });
    // Three fake desktop users on two platforms: active today, this week, two months ago.
    await db`
      INSERT INTO app_users (puuid, platform, game_name, tag_line, registered_at, last_active_at)
      VALUES
        ('fake-metrics-puuid-1', 'EUW1', 'Fake One', 'TEST', now() - interval '90 days', now() - interval '1 hour'),
        ('fake-metrics-puuid-2', 'EUW1', 'Fake Two', 'TEST', now() - interval '90 days', now() - interval '3 days'),
        ('fake-metrics-puuid-3', 'KR', 'Fake Three', 'TEST', now() - interval '90 days', now() - interval '60 days')`;
    // User 1 climbed from Diamond to Master (the latest solo snapshot counts, flex does not);
    // user 2 is in placements (no tier); user 3 has no snapshot at all.
    await db`
      INSERT INTO rank_snapshots (puuid, queue, taken_at, tier, division, lp, wins, losses, source)
      VALUES
        ('fake-metrics-puuid-1', 420, now() - interval '2 days', 'DIAMOND', 1, 90, 50, 40, 'poll'),
        ('fake-metrics-puuid-1', 420, now() - interval '1 day', 'MASTER', NULL, 10, 52, 40, 'poll'),
        ('fake-metrics-puuid-1', 440, now(), 'GOLD', 2, 10, 5, 5, 'poll'),
        ('fake-metrics-puuid-2', 420, now(), NULL, NULL, NULL, 3, 2, 'poll')`;
    await db`
      INSERT INTO stats_refresh_log (started_at, finished_at, signature, match_count, duration_ms, error)
      VALUES
        ('2026-12-18T09:58:30Z', '2026-12-18T10:00:00Z', 'a', 10, 90000, NULL),
        ('2026-12-18T11:00:00Z', '2026-12-18T11:00:05Z', 'b', 10, 5000, 'failed')`;
    await db`
      INSERT INTO worker_status (platform, heartbeat_at, auth_rejected_since)
      VALUES ('EUW1', '2026-12-18T10:00:30Z', NULL), ('KR', '2026-12-18T10:00:00Z', '2026-12-18T09:00:00Z')`;
  });

  afterAll(async () => {
    await db?.end();
  });

  test('app users by platform, recency and latest solo tier; refresh and workers', async () => {
    const v = await readDbGauges(db);
    expect(v.appUsers).toEqual([
      { platform: 'EUW1', total: 2, active: { '1d': 1, '7d': 2, '30d': 2 } },
      { platform: 'KR', total: 1, active: { '1d': 0, '7d': 0, '30d': 0 } },
    ]);
    expect(v.tiers).toEqual([
      { tier: 'MASTER', n: 1 },
      { tier: 'UNRANKED', n: 2 },
    ]);
    expect(v.statsRefreshRunning).toBe(false);
    // The last refresh that completed, not the failed one after it.
    expect(v.lastRefresh).toEqual({
      endedAt: new Date('2026-12-18T10:00:00Z'),
      durationMs: 90000,
    });
    expect(v.draftModelFittedAt).toBeNull();
    expect(v.workers).toEqual([
      { platform: 'EUW1', heartbeatAt: new Date('2026-12-18T10:00:30Z'), authRejected: false },
      { platform: 'KR', heartbeatAt: new Date('2026-12-18T10:00:00Z'), authRejected: true },
    ]);
  });

  test('rendered as gauges; a database that fails keeps the last values', async () => {
    const own = createDb(URL_ as string, { max: 1 });
    let now = Date.UTC(2026, 11, 18, 12);
    const metrics = new ApiMetrics({ now: () => now, readDb: () => readDbGauges(own) });
    let text = await metrics.render();
    for (const line of [
      'pickleague_app_users{platform="EUW1"} 2',
      'pickleague_app_users{platform="KR"} 1',
      'pickleague_app_users_active{platform="EUW1",window="1d"} 1',
      'pickleague_app_users_active{platform="EUW1",window="7d"} 2',
      'pickleague_app_users_active{platform="KR",window="30d"} 0',
      'pickleague_app_users_by_tier{tier="MASTER"} 1',
      'pickleague_app_users_by_tier{tier="UNRANKED"} 2',
      'pickleague_stats_refresh_last_duration_seconds 90',
      'pickleague_worker_auth_rejected{platform="KR"} 1',
      'pickleague_db_gauges_failed_total 0',
    ]) {
      expect(text).toContain(`${line}\n`);
    }
    // Nothing that names a player.
    expect(text).not.toContain('Fake');
    expect(text).not.toContain('fake-metrics');

    await own.end();
    now += 60_000;
    text = await metrics.render();
    expect(text).toContain('pickleague_app_users{platform="EUW1"} 2\n');
    expect(text).toContain('pickleague_app_users_by_tier{tier="MASTER"} 1\n');
    expect(text).toContain('pickleague_db_gauges_failed_total 1\n');
  });
});

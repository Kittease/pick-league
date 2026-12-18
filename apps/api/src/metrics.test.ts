import { describe, expect, test } from 'bun:test';
import { ApiMetrics, DbGauges, type DbGaugeValues, serveMetrics } from './metrics.ts';

const values = (n: number): DbGaugeValues => ({
  appUsers: [{ platform: 'EUW1', total: n, active: { '1d': 1, '7d': n, '30d': n } }],
  tiers: [{ tier: 'UNRANKED', n }],
  statsRefreshRunning: false,
  lastRefresh: { endedAt: new Date('2026-12-18T10:00:00Z'), durationMs: 90_000 },
  draftModelFittedAt: new Date('2026-12-17T00:00:00Z'),
  workers: [
    { platform: 'EUW1', heartbeatAt: new Date('2026-12-18T10:00:30Z'), authRejected: false },
  ],
});

describe('DbGauges', () => {
  test('read at most once a minute, one read shared by concurrent scrapes', async () => {
    let now = 0;
    let reads = 0;
    const g = new DbGauges(
      async () => values(++reads),
      () => {},
      () => now,
    );
    const [a, b] = await Promise.all([g.values(), g.values()]);
    expect(reads).toBe(1);
    expect(a).toBe(b);
    now = 59_000;
    await g.values();
    expect(reads).toBe(1);
    now = 60_000;
    expect((await g.values())?.appUsers[0]?.total).toBe(2);
  });

  test('a failed read keeps the previous values and is reported', async () => {
    let now = 0;
    let fail = false;
    const failures: unknown[] = [];
    const g = new DbGauges(
      async () => {
        if (fail) throw new Error('database down');
        return values(3);
      },
      (err) => failures.push(err),
      () => now,
    );
    await g.values();
    fail = true;
    now = 60_000;
    expect((await g.values())?.appUsers[0]?.total).toBe(3);
    expect(failures).toHaveLength(1);
  });
});

describe('ApiMetrics', () => {
  test('database gauges, caches, matches and the process', async () => {
    let fail = false;
    let now = Date.UTC(2026, 11, 18, 12);
    const m = new ApiMetrics({
      now: () => now,
      caches: { main: { size: 4, bytes: 1234 }, history: { size: 0, bytes: 0 } },
      healthCounts: { last: () => ({ patch: '16.24', counts: { n: 900, onPatch: 300 } }) },
      readDb: async () => {
        if (fail) throw new Error('database down');
        return values(5);
      },
    });
    let t = await m.render();
    for (const line of [
      'pickleague_app_users{platform="EUW1"} 5',
      'pickleague_app_users_active{platform="EUW1",window="1d"} 1',
      'pickleague_app_users_active{platform="EUW1",window="30d"} 5',
      'pickleague_app_users_by_tier{tier="UNRANKED"} 5',
      'pickleague_stats_refresh_running 0',
      'pickleague_stats_refresh_last_duration_seconds 90',
      `pickleague_stats_refresh_last_end_timestamp_seconds ${Date.UTC(2026, 11, 18, 10) / 1000}`,
      `pickleague_draft_model_last_fit_timestamp_seconds ${Date.UTC(2026, 11, 17) / 1000}`,
      'pickleague_worker_auth_rejected{platform="EUW1"} 0',
      'pickleague_cache_bytes{cache="main"} 1234',
      'pickleague_cache_entries{cache="main"} 4',
      'pickleague_matches{patch="16.24"} 300',
      'pickleague_matches{patch="all"} 900',
      'pickleague_db_gauges_failed_total 0',
      'pickleague_usage_sets_capped 0',
    ]) {
      expect(t).toContain(`${line}\n`);
    }
    expect(t).toMatch(/pickleague_process_resident_memory_bytes\{app="api"\} \d+\n/);
    expect(t).toMatch(/pickleague_process_start_time_seconds\{app="api"\} [\d.]+\n/);

    fail = true;
    now += 60_000;
    t = await m.render();
    expect(t).toContain('pickleague_app_users{platform="EUW1"} 5\n');
    expect(t).toContain('pickleague_db_gauges_failed_total 1\n');
  });

  test('the listener serves /metrics on its own port, and nothing else; 0 is none', async () => {
    const m = new ApiMetrics();
    expect(serveMetrics(0, m.registry)).toBeNull();
    // A free port, from the system.
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = probe.port as number;
    await probe.stop(true);
    const server = serveMetrics(port, m.registry);
    try {
      const res = await fetch(`http://localhost:${port}/metrics`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('# TYPE pickleague_http_requests_total counter');
      expect((await fetch(`http://localhost:${port}/health`)).status).toBe(404);
    } finally {
      await server?.stop(true);
    }
  });
});

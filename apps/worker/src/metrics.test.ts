import { describe, expect, test } from 'bun:test';
import { ProgressReader, serveMetrics, WorkerMetrics } from './metrics.ts';
import type { HostStats } from './riot/client.ts';
import type { PlatformProgress } from './scheduler/platform-worker.ts';

function progress(platform: 'EUW1' | 'KR', matchesAdded: number): PlatformProgress {
  return {
    platform,
    masterTracked: 900,
    masterTotal: 3000,
    playedToList: 12,
    pendingMatches: 40,
    enrichmentQueue: 7,
    latestPatchLive: platform === 'EUW1',
    matchesAdded,
    playersPolled: 500,
    matchesSkipped: 3,
    matchesFailed: 2,
    matchesRetried: 1,
    enriched: 100,
    enrichedRankFresh: 50,
    dailyRefreshed: 20,
    outsideMasterChecks: 30,
    extraPlayersPolled: 10,
    listingsSkipped: 60,
    listingSkipMisses: 0,
    outsideMasters:
      platform === 'EUW1'
        ? {
            followed: 150,
            checkedLastHour: 140,
            neverChecked: 0,
            oldestCheckMinutes: 55,
            toList: 2,
            matchesWaiting: 4,
          }
        : null,
    diamond:
      platform === 'EUW1'
        ? {
            seen: [800, 700, 600, 500],
            tracked: 1200,
            trackedWithMaster: 300,
            target: 1500,
            cap: null,
            cycles: 'KKW',
            keptCycles: 2,
            settleCyclesLeft: 0,
            lastChange: null,
          }
        : null,
    lobby: {} as PlatformProgress['lobby'],
    history: {} as PlatformProgress['history'],
  };
}

const host = (name: string, grantedLastMinute: number, waiting: number): HostStats => ({
  host: name,
  granted: 1000,
  grantedLastMinute,
  waiting,
  appLimits: '20:1,100:120',
  rateLimited: 0,
  serverErrors: 0,
});

function setup(read: () => Promise<PlatformProgress[]>) {
  let now = Date.UTC(2026, 11, 18, 12);
  const reader = new ProgressReader(read, () => now);
  const metrics = new WorkerMetrics({
    progress: reader,
    hosts: () => [host('euw1.api.riotgames.com', 120, 3), host('europe.api.riotgames.com', 95, 0)],
    patches: { latest: '16.24', previous: '16.23' },
    freeDiskBytes: () => 50 * 2 ** 30,
    now: () => now,
  });
  return {
    reader,
    metrics,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

describe('WorkerMetrics', () => {
  test('the series of each platform and Riot host', async () => {
    const { metrics } = setup(async () => [progress('EUW1', 1234), progress('KR', 56)]);
    metrics.riotAnswer('europe.api.riotgames.com', '200');
    metrics.riotAnswer('europe.api.riotgames.com', '200');
    metrics.riotAnswer('euw1.api.riotgames.com', '429');
    const text = await metrics.render();
    for (const line of [
      'pickleague_worker_tracked_players{platform="EUW1",group="masters"} 900',
      'pickleague_worker_tracked_players{platform="EUW1",group="outside_masters"} 150',
      'pickleague_worker_tracked_players{platform="EUW1",group="diamond"} 1200',
      'pickleague_worker_tracked_players{platform="KR",group="masters"} 900',
      'pickleague_worker_master_tier_players{platform="EUW1"} 3000',
      'pickleague_worker_queue{platform="EUW1",queue="matches"} 40',
      'pickleague_worker_queue{platform="EUW1",queue="enrichment"} 7',
      'pickleague_worker_queue{platform="EUW1",queue="to_list"} 12',
      'pickleague_worker_matches_added_total{platform="EUW1"} 1234',
      'pickleague_worker_matches_added_total{platform="KR"} 56',
      'pickleague_worker_players_listed_total{platform="EUW1"} 500',
      'pickleague_worker_listings_skipped_total{platform="EUW1"} 60',
      'pickleague_worker_matches_failed_total{platform="EUW1"} 2',
      'pickleague_worker_diamond_target{platform="EUW1"} 1500',
      'pickleague_worker_latest_patch_live{platform="EUW1"} 1',
      'pickleague_worker_latest_patch_live{platform="KR"} 0',
      'pickleague_riot_requests_total{host="europe.api.riotgames.com",status="200"} 2',
      'pickleague_riot_requests_total{host="euw1.api.riotgames.com",status="429"} 1',
      'pickleague_riot_requests_last_minute{host="euw1.api.riotgames.com"} 120',
      'pickleague_riot_waiting{host="euw1.api.riotgames.com"} 3',
      'pickleague_patch_info{latest="16.24",previous="16.23"} 1',
      `pickleague_disk_free_bytes ${50 * 2 ** 30}`,
    ]) {
      expect(text).toContain(`${line}\n`);
    }
    expect(text).not.toContain('group="outside_masters"} 0');
    expect(text).not.toContain('pickleague_worker_diamond_target{platform="KR"}');
    expect(text).toMatch(/pickleague_process_resident_memory_bytes\{app="worker"\} \d+\n/);
  });

  test('a progress() that throws leaves the previous values', async () => {
    let fail = false;
    let added = 10;
    const { metrics, advance } = setup(async () => {
      if (fail) throw new Error('database down');
      return [progress('EUW1', added)];
    });
    expect(await metrics.render()).toContain(
      'pickleague_worker_matches_added_total{platform="EUW1"} 10\n',
    );
    fail = true;
    added = 20;
    advance(120_000);
    const text = await metrics.render();
    expect(text).toContain('pickleague_worker_matches_added_total{platform="EUW1"} 10\n');
    // The other sources still render.
    expect(text).toContain('pickleague_riot_waiting{host="euw1.api.riotgames.com"} 3\n');
  });

  test("a scrape reuses the progress line's recent read: no query of its own", async () => {
    let reads = 0;
    const { metrics, reader, advance } = setup(async () => {
      reads++;
      return [progress('EUW1', reads)];
    });
    await reader.fresh();
    advance(30_000);
    await metrics.render();
    await metrics.render();
    expect(reads).toBe(1);
    advance(60_000);
    expect(await metrics.render()).toContain(
      'pickleague_worker_matches_added_total{platform="EUW1"} 2\n',
    );
    expect(reads).toBe(2);
  });

  test('the listener serves /metrics on its own port; 0 is none', async () => {
    const { metrics } = setup(async () => [progress('EUW1', 1)]);
    expect(serveMetrics(0, metrics.registry)).toBeNull();
    const probe = Bun.serve({ port: 0, fetch: () => new Response() });
    const port = probe.port as number;
    await probe.stop(true);
    const server = serveMetrics(port, metrics.registry);
    try {
      const res = await fetch(`http://localhost:${port}/metrics`);
      expect(res.status).toBe(200);
      expect(await res.text()).toContain('pickleague_worker_queue{');
      expect((await fetch(`http://localhost:${port}/`)).status).toBe(404);
    } finally {
      await server?.stop(true);
    }
  });
});

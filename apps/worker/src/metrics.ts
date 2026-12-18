/**
 * The worker's metrics (docs/monitoring.md), served on their own port (`METRICS_PORT`): what the
 * minute's progress line already reads (per platform: tracked players, queues, counters since the
 * start), the Riot hosts' answers and budgets, the patches, the disk. No query of its own: the
 * platforms' progress is the one the progress line reads, reused while it is recent.
 */
import { type Counter, MetricsRegistry, metricsFetchHandler } from '@pick-league/shared';
import type { HostStats } from './riot/client.ts';
import type { PlatformProgress } from './scheduler/platform-worker.ts';

/** A scrape reuses the progress read for the log line while it is younger than this. */
export const PROGRESS_MAX_AGE_MS = 90_000;

/**
 * The platforms' progress, shared by the log line (a fresh read each minute) and the scrapes
 * (the last read while it is recent). A failed read keeps the last values.
 */
export class ProgressReader {
  private last: { at: number; value: PlatformProgress[] } | null = null;
  private inFlight: Promise<PlatformProgress[]> | null = null;

  constructor(
    private readonly read: () => Promise<PlatformProgress[]>,
    private readonly now: () => number = Date.now,
    private readonly maxAgeMs = PROGRESS_MAX_AGE_MS,
  ) {}

  /** Reads now (one read shared by concurrent callers); rejects when the read fails. */
  fresh(): Promise<PlatformProgress[]> {
    this.inFlight ??= this.read()
      .then((value) => {
        this.last = { at: this.now(), value };
        return value;
      })
      .finally(() => {
        this.inFlight = null;
      });
    return this.inFlight;
  }

  /** The last read while it is recent, else a new one; the last values when that fails. */
  async recent(): Promise<PlatformProgress[] | null> {
    if (this.last && this.now() - this.last.at < this.maxAgeMs) return this.last.value;
    try {
      return await this.fresh();
    } catch {
      return this.last?.value ?? null;
    }
  }
}

export interface WorkerMetricsSources {
  progress: ProgressReader;
  hosts: () => HostStats[];
  patches: { readonly latest: string | null; readonly previous: string | null };
  /** Free bytes of the disk the database lives on (absent: not shown). */
  freeDiskBytes?: () => number;
  now?: () => number;
  onCollectError?: (err: unknown) => void;
}

export class WorkerMetrics {
  readonly registry: MetricsRegistry;
  private readonly riotAnswers: Counter;

  constructor(sources: WorkerMetricsSources) {
    const now = sources.now ?? Date.now;
    const r = new MetricsRegistry(sources.onCollectError);
    this.registry = r;

    const tracked = r.gauge(
      'pickleague_worker_tracked_players',
      'Players whose games are collected, by platform and group (masters, outside_masters, diamond).',
      ['platform', 'group'],
    );
    const masterTier = r.gauge(
      'pickleague_worker_master_tier_players',
      "Players in the platform's whole Master tier, as its last ladder read said.",
      ['platform'],
    );
    const queue = r.gauge(
      'pickleague_worker_queue',
      'Work waiting, by platform and queue (matches to fetch, players to enrich, players to list).',
      ['platform', 'queue'],
    );
    const matchesAdded = r.counter(
      'pickleague_worker_matches_added_total',
      'Matches stored since the worker started.',
      ['platform'],
    );
    const playersListed = r.counter(
      'pickleague_worker_players_listed_total',
      'Players whose match ids were listed since the worker started.',
      ['platform'],
    );
    const listingsSkipped = r.counter(
      'pickleague_worker_listings_skipped_total',
      'Listings not made since the worker started: the new games were all stored.',
      ['platform'],
    );
    const matchesFailed = r.counter(
      'pickleague_worker_matches_failed_total',
      'Matches given up since the worker started.',
      ['platform'],
    );
    const diamondTarget = r.gauge(
      'pickleague_worker_diamond_target',
      'Diamond players the worker aims to track.',
      ['platform'],
    );
    const latestLive = r.gauge(
      'pickleague_worker_latest_patch_live',
      '1 once the platform has stored a match of the latest patch.',
      ['platform'],
    );
    this.riotAnswers = r.counter(
      'pickleague_riot_requests_total',
      'Riot API answers by host and status (200, 404, 429, 401, 403, 2xx, 4xx, 5xx, network), each try.',
      ['host', 'status'],
    );
    const lastMinute = r.gauge(
      'pickleague_riot_requests_last_minute',
      'Requests sent to the Riot host in the last minute.',
      ['host'],
    );
    const waiting = r.gauge(
      'pickleague_riot_waiting',
      "Requests waiting for the Riot host's rate budget.",
      ['host'],
    );
    const patchInfo = r.gauge(
      'pickleague_patch_info',
      'The latest and previous patches the worker collects (always 1).',
      ['latest', 'previous'],
    );
    const diskFree = r.gauge('pickleague_disk_free_bytes', "Free bytes of the worker's disk.");
    const rss = r.gauge(
      'pickleague_process_resident_memory_bytes',
      'Resident memory of the process.',
      ['app'],
    );
    const started = r.gauge(
      'pickleague_process_start_time_seconds',
      'When the process started, Unix time.',
      ['app'],
    );
    const startedAt = (now() - performance.now()) / 1000;

    r.onCollect(async () => {
      const platforms = await sources.progress.recent();
      for (const p of platforms ?? []) {
        const platform = p.platform;
        tracked.set(p.masterTracked, { platform, group: 'masters' });
        if (p.outsideMasters) {
          tracked.set(p.outsideMasters.followed, { platform, group: 'outside_masters' });
        }
        if (p.diamond) {
          tracked.set(p.diamond.tracked, { platform, group: 'diamond' });
          diamondTarget.set(p.diamond.target, { platform });
        }
        masterTier.set(p.masterTotal, { platform });
        queue.set(p.pendingMatches, { platform, queue: 'matches' });
        queue.set(p.enrichmentQueue, { platform, queue: 'enrichment' });
        queue.set(p.playedToList, { platform, queue: 'to_list' });
        matchesAdded.set(p.matchesAdded, { platform });
        playersListed.set(p.playersPolled, { platform });
        listingsSkipped.set(p.listingsSkipped, { platform });
        matchesFailed.set(p.matchesFailed, { platform });
        latestLive.set(p.latestPatchLive ? 1 : 0, { platform });
      }
    });
    r.onCollect(() => {
      for (const h of sources.hosts()) {
        lastMinute.set(h.grantedLastMinute, { host: h.host });
        waiting.set(h.waiting, { host: h.host });
      }
    });
    r.onCollect(() => {
      patchInfo.reset();
      const { latest, previous } = sources.patches;
      if (latest) patchInfo.set(1, { latest, previous: previous ?? '' });
      if (sources.freeDiskBytes) diskFree.set(sources.freeDiskBytes());
      rss.set(process.memoryUsage().rss, { app: 'worker' });
      started.set(startedAt, { app: 'worker' });
    });
  }

  /** The Riot client's `onResponse`. */
  riotAnswer(host: string, status: string): void {
    this.riotAnswers.inc({ host, status });
  }

  render(): Promise<string> {
    return this.registry.render();
  }
}

/** The metrics listener on its own port (0: none). Every path but GET /metrics is a 404. */
export function serveMetrics(
  port: number,
  registry: MetricsRegistry,
): ReturnType<typeof Bun.serve> | null {
  if (port <= 0) return null;
  return Bun.serve({ port, fetch: metricsFetchHandler(registry) });
}

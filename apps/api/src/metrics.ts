/**
 * The API's metrics (docs/monitoring.md), served on their own port (`METRICS_PORT`), never by the
 * public app: requests by route and client, the response caches, distinct visitors and players
 * of the day (aggregate counts, see `http/usage.ts`), and a few counts read from the database at
 * most once a minute.
 */
import type { Db } from '@pick-league/db';
import {
  type Counter,
  type Histogram,
  MetricsRegistry,
  metricsFetchHandler,
  WEB_PAGES,
  type WebPage,
} from '@pick-league/shared';
import type { TtlCache } from './http/cache.ts';
import {
  CLIENT_KINDS,
  type ObservedRequest,
  type UsageObserver,
  UsageToday,
} from './http/usage.ts';
import type { HealthCounts } from './services/meta.ts';
import { STATS_REFRESH_LOCK_KEY } from './stats/refresh.ts';

/** Request durations, 5 ms to 10 s. */
const DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10];
const METHODS = new Set(['GET', 'POST', 'HEAD', 'OPTIONS', 'PUT', 'PATCH', 'DELETE']);

/** How often the database gauges are read at most, and how long one read may take. */
export const DB_GAUGES_TTL_MS = 60_000;
export const DB_GAUGES_STATEMENT_TIMEOUT_MS = 5_000;

const ACTIVE_WINDOWS = [
  ['1d', 1],
  ['7d', 7],
  ['30d', 30],
] as const;

export interface DbGaugeValues {
  appUsers: { platform: string; total: number; active: Record<string, number> }[];
  /** Latest solo queue tier of each app user, `UNRANKED` without one. */
  tiers: { tier: string; n: number }[];
  statsRefreshRunning: boolean;
  lastRefresh: { endedAt: Date; durationMs: number | null } | null;
  draftModelFittedAt: Date | null;
  workers: { platform: string; heartbeatAt: Date; authRejected: boolean }[];
}

/** pg_locks shows a bigint advisory key as classid = high 32 bits, objid = low 32 bits. */
const LOCK_CLASSID = Math.floor(STATS_REFRESH_LOCK_KEY / 2 ** 32);
const LOCK_OBJID = STATS_REFRESH_LOCK_KEY % 2 ** 32;

/** One short transaction of small, indexed reads (app_users is one row per desktop user). */
export async function readDbGauges(db: Db): Promise<DbGaugeValues> {
  return db.begin(async (tx) => {
    await tx.unsafe(`SET LOCAL statement_timeout = ${DB_GAUGES_STATEMENT_TIMEOUT_MS}`);
    const users = await tx<
      { platform: string; total: number; d1: number; d7: number; d30: number }[]
    >`
      SELECT platform::text AS platform, count(*)::int AS total,
        count(*) FILTER (WHERE last_active_at > now() - interval '1 day')::int AS d1,
        count(*) FILTER (WHERE last_active_at > now() - interval '7 days')::int AS d7,
        count(*) FILTER (WHERE last_active_at > now() - interval '30 days')::int AS d30
      FROM app_users GROUP BY platform ORDER BY platform`;
    const tiers = await tx<{ tier: string; n: number }[]>`
      SELECT coalesce(r.tier::text, 'UNRANKED') AS tier, count(*)::int AS n
      FROM app_users u
      LEFT JOIN LATERAL (
        SELECT tier FROM rank_snapshots s
        WHERE s.puuid = u.puuid AND s.queue = 420
        ORDER BY s.taken_at DESC LIMIT 1
      ) r ON true
      GROUP BY 1 ORDER BY 1`;
    const [state] = await tx<
      {
        locked: boolean;
        finished_at: Date | null;
        duration_ms: number | null;
        fitted_at: Date | null;
      }[]
    >`
      SELECT
        EXISTS (
          SELECT 1 FROM pg_locks
          WHERE locktype = 'advisory' AND granted AND objsubid = 1
            AND classid = ${LOCK_CLASSID}::oid AND objid = ${LOCK_OBJID}::oid
        ) AS locked,
        ok.finished_at, ok.duration_ms,
        (SELECT max(fitted_at) FROM draft_models) AS fitted_at
      FROM (SELECT 1) one
      LEFT JOIN LATERAL (
        SELECT finished_at, duration_ms FROM stats_refresh_log
        WHERE finished_at IS NOT NULL AND error IS NULL
        ORDER BY id DESC LIMIT 1
      ) ok ON true`;
    const workers = await tx<
      { platform: string; heartbeat_at: Date; auth_rejected_since: Date | null }[]
    >`
      SELECT platform::text AS platform, heartbeat_at, auth_rejected_since
      FROM worker_status ORDER BY platform`;
    return {
      appUsers: users.map((u) => ({
        platform: u.platform,
        total: u.total,
        active: { '1d': u.d1, '7d': u.d7, '30d': u.d30 },
      })),
      tiers: tiers.map((t) => ({ tier: t.tier, n: t.n })),
      statsRefreshRunning: state?.locked ?? false,
      lastRefresh: state?.finished_at
        ? { endedAt: state.finished_at, durationMs: state.duration_ms }
        : null,
      draftModelFittedAt: state?.fitted_at ?? null,
      workers: workers.map((w) => ({
        platform: w.platform,
        heartbeatAt: w.heartbeat_at,
        authRejected: w.auth_rejected_since !== null,
      })),
    };
  });
}

/**
 * The database gauges, read at most once every `ttlMs` (concurrent scrapes share one read). A
 * failed read keeps the previous values and is counted; it is not retried before `ttlMs` either.
 */
export class DbGauges {
  private last: DbGaugeValues | null = null;
  private readAt = Number.NEGATIVE_INFINITY;
  private inFlight: Promise<void> | null = null;

  constructor(
    private readonly read: () => Promise<DbGaugeValues>,
    private readonly onFailure: (err: unknown) => void,
    private readonly now: () => number = Date.now,
    private readonly ttlMs = DB_GAUGES_TTL_MS,
  ) {}

  async values(): Promise<DbGaugeValues | null> {
    if (this.now() - this.readAt >= this.ttlMs) {
      this.inFlight ??= this.read()
        .then(
          (values) => {
            this.last = values;
          },
          (err) => this.onFailure(err),
        )
        .finally(() => {
          this.readAt = this.now();
          this.inFlight = null;
        });
      await this.inFlight;
    }
    return this.last;
  }
}

const seconds = (d: Date) => d.getTime() / 1000;
const bool = (b: boolean) => (b ? 1 : 0);

export interface ApiMetricsDeps {
  /** The response caches by name (`main`, `history`). */
  caches?: Record<string, Pick<TtlCache<unknown>, 'size' | 'bytes'>>;
  healthCounts?: Pick<HealthCounts, 'last'>;
  /** The database gauges' source (absent: none). */
  readDb?: () => Promise<DbGaugeValues>;
  now?: () => number;
  onCollectError?: (err: unknown) => void;
}

/** The API's registry, and the observer the HTTP layer reports to. */
export class ApiMetrics implements UsageObserver {
  readonly registry: MetricsRegistry;
  private readonly usage: UsageToday;
  private readonly requests: Counter;
  private readonly durations: Histogram;
  private readonly cacheResults: Counter;
  private readonly limited: Counter;
  private readonly pageViews: Counter;
  private readonly dbFailures: Counter;

  constructor(deps: ApiMetricsDeps = {}) {
    const now = deps.now ?? Date.now;
    const r = new MetricsRegistry(deps.onCollectError);
    this.registry = r;
    this.usage = new UsageToday(now);

    this.requests = r.counter(
      'pickleague_http_requests_total',
      'Requests answered, but /health, by route pattern, method, status class and client.',
      ['route', 'method', 'status', 'client'],
    );
    this.durations = r.histogram(
      'pickleague_http_request_duration_seconds',
      'Time to answer a request, by route pattern.',
      DURATION_BUCKETS,
      ['route'],
    );
    this.cacheResults = r.counter(
      'pickleague_http_cache_total',
      'Response cache lookups by route pattern: hit or miss.',
      ['route', 'result'],
    );
    const cacheBytes = r.gauge('pickleague_cache_bytes', 'Bytes held by a response cache.', [
      'cache',
    ]);
    const cacheEntries = r.gauge('pickleague_cache_entries', 'Entries held by a response cache.', [
      'cache',
    ]);
    this.limited = r.counter(
      'pickleague_rate_limited_total',
      'Requests refused with 429, by limiter: visitor (per visitor IP) or gateway (the web pages).',
      ['limiter'],
    );
    const visitors = r.gauge(
      'pickleague_visitors_today',
      'Distinct daily visitor ids since 00:00 UTC, by client.',
      ['client'],
    );
    const versions = r.gauge(
      'pickleague_desktop_visitors_today',
      'Distinct daily visitor ids of the desktop app since 00:00 UTC, by app version.',
      ['version'],
    );
    const countries = r.gauge(
      'pickleague_visitors_today_by_country',
      'Distinct daily visitor ids since 00:00 UTC, by client and country.',
      ['client', 'country'],
    );
    const accounts = r.gauge(
      'pickleague_riot_accounts_today',
      'Distinct players named by a lobby, game end or history register request since 00:00 UTC.',
      ['platform'],
    );
    const capped = r.gauge(
      'pickleague_usage_sets_capped',
      '1 when a set of the day reached its cap: the distinct counts under-report.',
    );
    this.pageViews = r.counter('pickleague_page_views_total', 'Web app page views, by view.', [
      'page',
    ]);
    const appUsers = r.gauge(
      'pickleague_app_users',
      'Players registered by the desktop app (app_users rows), by platform.',
      ['platform'],
    );
    const activeUsers = r.gauge(
      'pickleague_app_users_active',
      'Registered players whose desktop app called the API within the window, by platform.',
      ['platform', 'window'],
    );
    const tiers = r.gauge(
      'pickleague_app_users_by_tier',
      'Registered players by their latest solo queue tier (UNRANKED: none).',
      ['tier'],
    );
    const refreshRunning = r.gauge(
      'pickleague_stats_refresh_running',
      '1 while a stats refresh holds its lock.',
    );
    const refreshDuration = r.gauge(
      'pickleague_stats_refresh_last_duration_seconds',
      'Duration of the last completed stats refresh.',
    );
    const refreshEnd = r.gauge(
      'pickleague_stats_refresh_last_end_timestamp_seconds',
      'End of the last completed stats refresh, Unix time.',
    );
    const modelFit = r.gauge(
      'pickleague_draft_model_last_fit_timestamp_seconds',
      'When the newest stored draft model was fitted, Unix time.',
    );
    const heartbeat = r.gauge(
      'pickleague_worker_heartbeat_timestamp_seconds',
      "The worker's last heartbeat per platform (worker_status), Unix time.",
      ['platform'],
    );
    const authRejected = r.gauge(
      'pickleague_worker_auth_rejected',
      '1 while Riot rejects the API key on the platform (worker_status).',
      ['platform'],
    );
    const matches = r.gauge(
      'pickleague_matches',
      'Stored matches as /health last read them: patch="all", and on the patch the stats are served from.',
      ['patch'],
    );
    this.dbFailures = r.counter(
      'pickleague_db_gauges_failed_total',
      'Failed reads of the database gauges (their previous values are kept).',
    );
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
    for (const limiter of ['visitor', 'gateway']) this.limited.init({ limiter });
    for (const page of WEB_PAGES) this.pageViews.init({ page });

    r.onCollect(() => {
      rss.set(process.memoryUsage().rss, { app: 'api' });
      started.set(startedAt, { app: 'api' });
      for (const [name, cache] of Object.entries(deps.caches ?? {})) {
        cacheBytes.set(cache.bytes, { cache: name });
        cacheEntries.set(cache.size, { cache: name });
      }
      const counts = deps.healthCounts?.last();
      matches.reset();
      if (counts) {
        matches.set(counts.counts.n, { patch: 'all' });
        if (counts.patch) matches.set(counts.counts.onPatch, { patch: counts.patch });
      }
    });

    r.onCollect(() => {
      const today = this.usage.snapshot();
      for (const g of [visitors, versions, countries, accounts]) g.reset();
      // Every client shows, at 0 when nobody came: a series that vanishes reads as a gap.
      for (const client of CLIENT_KINDS) visitors.set(0, { client });
      for (const v of today.visitors) visitors.set(v.n, { client: v.client });
      for (const v of today.desktopVersions) versions.set(v.n, { version: v.version });
      for (const v of today.countries) countries.set(v.n, { client: v.client, country: v.country });
      for (const a of today.riotAccounts) accounts.set(a.n, { platform: a.platform });
      capped.set(bool(today.capped));
    });

    const readDb = deps.readDb;
    if (readDb) {
      const db = new DbGauges(readDb, () => this.dbFailures.inc(), now);
      r.onCollect(async () => {
        const v = await db.values();
        if (!v) return;
        for (const g of [appUsers, activeUsers, tiers, heartbeat, authRejected]) g.reset();
        for (const u of v.appUsers) {
          appUsers.set(u.total, { platform: u.platform });
          for (const [window] of ACTIVE_WINDOWS) {
            activeUsers.set(u.active[window] ?? 0, { platform: u.platform, window });
          }
        }
        for (const t of v.tiers) tiers.set(t.n, { tier: t.tier });
        refreshRunning.set(bool(v.statsRefreshRunning));
        if (v.lastRefresh) {
          refreshEnd.set(seconds(v.lastRefresh.endedAt));
          if (v.lastRefresh.durationMs !== null) {
            refreshDuration.set(v.lastRefresh.durationMs / 1000);
          }
        }
        if (v.draftModelFittedAt) modelFit.set(seconds(v.draftModelFittedAt));
        for (const w of v.workers) {
          heartbeat.set(seconds(w.heartbeatAt), { platform: w.platform });
          authRejected.set(bool(w.authRejected), { platform: w.platform });
        }
      });
    }
  }

  request(r: ObservedRequest): void {
    const method = METHODS.has(r.method) ? r.method : 'other';
    const status = `${Math.min(5, Math.max(1, Math.floor(r.status / 100)))}xx`;
    this.requests.inc({ route: r.route, method, status, client: r.client.kind });
    this.durations.observe(r.seconds, { route: r.route });
    if (r.cache) this.cacheResults.inc({ route: r.route, result: r.cache });
    if (r.visitor) this.usage.visitor(r.visitor, r.client);
  }

  rateLimited(limiter: 'visitor' | 'gateway'): void {
    this.limited.inc({ limiter });
  }

  pageView(page: WebPage): void {
    this.pageViews.inc({ page });
  }

  riotAccount(platform: string, key: string): void {
    this.usage.riotAccount(platform, key);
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

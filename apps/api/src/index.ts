/**
 * PickLeague API: migrations at startup, Hono app on Bun, stats views refreshed in the background.
 */
import { createDb, listDraftModelSets, migrate } from '@pick-league/db';
import { loadConfig } from './config.ts';
import { createApp, HISTORY_CACHE_MAX_BYTES, HISTORY_CACHE_TTL_MS } from './http/app.ts';
import { answerBudget, TtlCache } from './http/cache.ts';
import { TokenBucketLimiter } from './http/rate-limit.ts';
import { createLogger } from './logger.ts';
import { ApiMetrics, readDbGauges, serveMetrics } from './metrics.ts';
import { BuildPriors, dbPriorSource } from './services/build-priors.ts';
import { HealthCounts } from './services/meta.ts';
import { PairModelStore } from './services/pair-model.ts';
import { DraftModelRefitter } from './stats/draft-model-refit.ts';
import { StatsRefresher } from './stats/refresh.ts';

const config = (() => {
  try {
    return loadConfig();
  } catch (err) {
    console.error(`[api] ${(err as Error).message}`);
    process.exit(1);
  }
})();
const log = createLogger(config.logLevel);

const db = createDb(config.databaseUrl, { max: 10 });
const { applied } = await migrate(db, { log: (m) => log.info(m) });
log.info('migrations ok', { applied: applied.length });

// Tier lists and static data are large: the byte budget, not the entry count, bounds the cache.
const cache = new TtlCache<unknown>(
  config.cacheTtlMs,
  undefined,
  undefined,
  answerBudget(config.cacheMaxBytes),
);
// The build's cross-champion prior sums: loaded in the background now and after every refresh,
// never by a request (a load reads every rune page of a patch: seconds to tens of seconds).
const buildPriors = new BuildPriors(dbPriorSource(db), (err, patch) =>
  log.error('build priors load failed', { patch, error: (err as Error).message }),
);
// The cached answers are dropped when a load ends: those computed during it used the previous
// sums, or none (`reload()` never rejects).
const reloadBuildPriors = () => void buildPriors.reload().then(() => cache.clear());
reloadBuildPriors();
const limiter =
  config.rateLimitPerMinute > 0
    ? new TokenBucketLimiter({ burst: config.rateLimitBurst, perMinute: config.rateLimitPerMinute })
    : null;
// The web app's own cached reads carry no visitor IP: one bucket for all of them.
const gatewayLimiter =
  config.gatewayReadsPerMinute > 0
    ? new TokenBucketLimiter({
        burst: Math.max(1, Math.round(config.gatewayReadsPerMinute / 3)),
        perMinute: config.gatewayReadsPerMinute,
      })
    : null;
const sweep = setInterval(() => {
  limiter?.sweep();
  gatewayLimiter?.sweep();
}, 60_000);

// The draft pair models (they score picks and drafts unless DRAFT_MODEL_SCORING=off), and their
// refit after a completed refresh, in a child process (stats/draft-model-refit.ts). The cached
// answers are dropped after each load: a new model changes them.
const pairModels = new PairModelStore(db, (msg, fields) => log.info(msg, fields));
const reloadPairModels = () =>
  void pairModels
    .reload()
    .then(() => cache.clear())
    .catch((err) => log.error('draft model load failed', { error: (err as Error).message }));
reloadPairModels();
const refitter = new DraftModelRefitter({
  intervalHours: config.draftModelRefitHours,
  log,
  lastFittedAt: async () => (await listDraftModelSets(db))[0]?.fittedAt ?? null,
  onStored: reloadPairModels,
});

// The refresh uses its own small pool so it never starves request queries.
const refreshDb = createDb(config.databaseUrl, { max: 2 });
const refresher = new StatsRefresher(refreshDb, {
  intervalMs: config.statsRefreshIntervalMs,
  parallelWorkers: config.statsRefreshParallelWorkers,
  workMem: config.statsRefreshWorkMem,
  statusDb: db,
  log: (msg, fields) => log.info(msg, fields),
  onSerialFallback: (view, err) =>
    log.error('stats view refreshed without parallel workers: out of shared memory', {
      view,
      error: err.message,
    }),
  onRefreshed: () => {
    cache.clear();
    reloadBuildPriors();
  },
  // A set stored by a manual run is picked up here (only the sets fitted since are loaded).
  onCompleted: () => {
    reloadPairModels();
    void refitter.maybeRefit();
  },
  onError: (err) => log.error('stats refresh failed', { error: (err as Error).message }),
});
refresher.start();

// Aggregate metrics on their own port (unset: none). The database gauges read the request pool,
// at most once a minute.
const historyCache = new TtlCache<unknown>(
  HISTORY_CACHE_TTL_MS,
  undefined,
  undefined,
  answerBudget(HISTORY_CACHE_MAX_BYTES),
);
const healthCounts = new HealthCounts();
const metrics = new ApiMetrics({
  caches: { main: cache, history: historyCache },
  healthCounts,
  readDb: () => readDbGauges(db),
  onCollectError: (err) => log.warn('metrics collect failed', { error: (err as Error).message }),
});
const metricsServer = serveMetrics(config.metricsPort, metrics.registry);

const app = createApp({
  db,
  cache,
  historyCache,
  healthCounts,
  usage: metrics,
  buildPriors,
  limiter,
  gatewayLimiter,
  log,
  stats: refresher,
  trustProxy: config.trustProxy,
  apiToken: config.apiToken,
  ...(config.draftModelScoring
    ? { draftModel: (patch: string) => pairModels.currentPairModel(patch) }
    : {}),
});
const server = Bun.serve({ port: config.port, fetch: app.fetch });
log.info('listening', {
  port: server.port,
  auth: config.apiToken ? 'token' : 'none',
  draftModelScoring: config.draftModelScoring,
  metricsPort: metricsServer?.port ?? null,
});

const shutdown = async () => {
  log.info('shutting down');
  clearInterval(sweep);
  await server.stop();
  await metricsServer?.stop();
  await refresher.stop();
  await refitter.stop();
  await Promise.all([db.end(), refreshDb.end()]);
  process.exit(0);
};
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

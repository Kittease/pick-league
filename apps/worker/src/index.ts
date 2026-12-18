/**
 * PickLeague worker: crawls high-elo ranked games from the Riot API into Postgres.
 * See docs/architecture.md ("Worker"). Config via env: RIOT_API_KEY, DATABASE_URL, PLATFORMS,
 * LOG_LEVEL, COLLECT_PREVIOUS_PATCH, LISTING_SKIP,
 * OUTSIDE_MASTER_CHECKS_PER_HOUR, MASTERY_REFRESH_DAYS, MASTERY_IDLE_REFRESH_DAYS,
 * PATCH_CHANGES, STATS_FROZEN_PATCHES, METRICS_PORT.
 */
import { createDb, migrate } from '@pick-league/db';
import { createDdragonClient } from '@pick-league/shared';
import { ConfigError, loadConfig } from './config.ts';
import { DiskGuard, freeDiskBytes } from './disk-guard.ts';
import { createLogger, errorMessage } from './log.ts';
import { ProgressReader, serveMetrics, WorkerMetrics } from './metrics.ts';
import { createCdragonClient } from './patch-changes/cdragon.ts';
import { PatchChangesJob } from './patch-changes/job.ts';
import { PatchTracker } from './patches.ts';
import { RiotClient } from './riot/client.ts';
import { NO_DIAMOND_CEILING, PlatformWorker } from './scheduler/platform-worker.ts';

const PROGRESS_INTERVAL_MS = 60_000;
const SHUTDOWN_TIMEOUT_MS = 30_000;

let config: ReturnType<typeof loadConfig>;
try {
  config = loadConfig(process.env);
} catch (err) {
  if (err instanceof ConfigError) {
    console.error(`[worker] ${err.message}`);
    process.exit(1);
  }
  throw err;
}

const log = createLogger(config.logLevel, { service: 'worker' });
const db = createDb(config.databaseUrl, { max: 10 });

const { applied } = await migrate(db, { log: (m) => log.info(m) });
log.info('migrations ok', { applied: applied.length, platforms: config.platforms });
if (config.collectPreviousPatch) {
  log.warn('COLLECT_PREVIOUS_PATCH is on: the previous patch stays collected');
}
log.info('collection settings', {
  listingSkip: config.listingSkip,
  outsideMasterChecksPerHour: config.outsideMasterChecksPerHour,
  masteryRefreshDays: config.masteryRefreshDays,
  masteryIdleRefreshDays: config.masteryIdleRefreshDays,
  patchChanges: config.patchChanges,
  statsFrozenPatches: config.statsFrozenPatches,
});

// The Riot answers are counted for the metrics (created below, once the workers exist).
let metrics: WorkerMetrics | null = null;
const riot = new RiotClient({
  apiKey: config.riotApiKey,
  log,
  onResponse: (host, status) => metrics?.riotAnswer(host, status),
});
const patches = new PatchTracker(db, createDdragonClient(), {
  log,
  // The newest patch, and the frozen ones whose statistics are still served.
  keptPatches: 1 + config.statsFrozenPatches,
});
const workers = config.platforms.map(
  (platform) =>
    new PlatformWorker({
      platform,
      db,
      riot,
      patches,
      log,
      requestCount: () => riot.requestsFor(platform),
      options: {
        collectPreviousPatch: config.collectPreviousPatch,
        listingSkip: config.listingSkip,
        diamondMaxTracked: NO_DIAMOND_CEILING,
        outsideCheckMaxPerHour: config.outsideMasterChecksPerHour,
        masteryRefreshIntervalMs: config.masteryRefreshDays * 86_400_000,
        masteryIdleRefreshIntervalMs: config.masteryIdleRefreshDays * 86_400_000,
      },
    }),
);

// The minute's progress line and the metrics read the same progress: a scrape adds no query.
const progress = new ProgressReader(() => Promise.all(workers.map((w) => w.progress())));
metrics = new WorkerMetrics({
  progress,
  hosts: () => riot.hostStats(),
  patches,
  freeDiskBytes: () => freeDiskBytes('/'),
  onCollectError: (err) => log.warn('metrics collect failed', { error: errorMessage(err) }),
});
const metricsServer = serveMetrics(config.metricsPort, metrics.registry);
if (metricsServer) log.info('metrics listening', { port: metricsServer.port });

const controller = new AbortController();
const { signal } = controller;

let shuttingDown = false;
const shutdown = (reason: string) => {
  if (shuttingDown) return;
  shuttingDown = true;
  log.info('shutting down: finishing in-flight work', { reason });
  controller.abort();
  riot.close();
  setTimeout(() => {
    log.error('shutdown timed out, exiting');
    process.exit(1);
  }, SHUTDOWN_TIMEOUT_MS).unref();
};
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));

// Patches first: matches can't be classified (kept/old/too new) without them.
try {
  await patches.refresh();
} catch (err) {
  log.error('initial patch refresh failed, will retry', { error: errorMessage(err) });
}

const progressTimer = setInterval(async () => {
  try {
    const platforms = await progress.fresh();
    log.info('progress', {
      patches: { latest: patches.latest, previous: patches.previous },
      platforms,
      hosts: riot.hostStats().map((h) => ({
        host: h.host,
        rpm: h.grantedLastMinute,
        total: h.granted,
        waiting: h.waiting,
        rateLimited: h.rateLimited,
        serverErrors: h.serverErrors,
        appLimits: h.appLimits,
      })),
    });
  } catch (err) {
    log.warn('progress report failed', { error: errorMessage(err) });
  }
}, PROGRESS_INTERVAL_MS);

// Patch changes: a side job on Community Dragon. Its failures are logged, never stop the crawl.
const patchChanges = config.patchChanges
  ? new PatchChangesJob(db, createCdragonClient(), createDdragonClient(), { log })
      .run(signal)
      .catch((err) => log.error('patch changes job stopped', { error: errorMessage(err) }))
  : Promise.resolve();

// The disk: the oldest games of the previous patch make room for the newest ones.
const diskGuard = new DiskGuard(db, patches, () => freeDiskBytes('/'), log);

let exitCode = 0;
await Promise.all(
  [patches.run(signal), diskGuard.run(signal), ...workers.map((w) => w.start(signal))].map((task) =>
    task.catch((err) => {
      log.error('worker crashed', { error: errorMessage(err) });
      exitCode = 1;
      shutdown('crash');
    }),
  ),
);

await patchChanges;
clearInterval(progressTimer);
await metricsServer?.stop();
await db.end({ timeout: 5 });
log.info('stopped');
process.exit(exitCode);

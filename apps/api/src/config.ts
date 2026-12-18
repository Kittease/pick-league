import { API_DEFAULT_PORT } from '@pick-league/shared';
import type { LogLevel } from './logger.ts';
import { DEFAULT_DRAFT_MODEL_REFIT_HOURS } from './stats/draft-model-refit.ts';

export interface ApiConfig {
  port: number;
  databaseUrl: string;
  logLevel: LogLevel;
  /** Response cache TTL. */
  cacheTtlMs: number;
  /** The response cache's byte budget (`CACHE_MAX_MB`, default 128): the container has 1 GB. */
  cacheMaxBytes: number;
  /** Token bucket per client IP; 0 disables rate limiting. */
  rateLimitPerMinute: number;
  rateLimitBurst: number;
  /**
   * Token bucket shared by the web app's own cached reads (gateway token, no visitor IP): they
   * are served to every visitor, so they are limited together, as one caller; 0 disables it.
   */
  gatewayReadsPerMinute: number;
  trustProxy: boolean;
  /**
   * Bearer token every route but `GET /health` requires (the gateway's), which then also gives
   * the visitor IP in `X-Client-IP`. Unset (local dev): no auth; with `NODE_ENV=production`
   * (the Docker images) the API refuses to start unless `API_ALLOW_NO_TOKEN=true`.
   */
  apiToken: string | undefined;
  /** How often to check whether the stats views need a refresh. */
  statsRefreshIntervalMs: number;
  /** Parallel workers per stats refresh query (0 = serial, for a small /dev/shm). */
  statsRefreshParallelWorkers: number;
  /** work_mem of the stats refresh session. */
  statsRefreshWorkMem: string;
  /**
   * Minimum hours between two refits of the draft pair model, each started after a completed
   * stats refresh (`stats/draft-model-refit.ts`); 0 disables them.
   */
  draftModelRefitHours: number;
  /**
   * Whether the draft pair model scores picks and drafts when one exists for the patch (or an
   * earlier one); off: the engine's statistics always (`DRAFT_MODEL_SCORING=off`, default on).
   */
  draftModelScoring: boolean;
  /**
   * Port of the metrics listener (`GET /metrics`, docs/monitoring.md), apart from the public one;
   * 0 (default): no listener.
   */
  metricsPort: number;
}

function int(env: Record<string, string | undefined>, name: string, fallback: number): number {
  const raw = env[name];
  if (raw === undefined || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < 0) throw new Error(`${name} must be a non-negative number`);
  return n;
}

export function loadConfig(env: Record<string, string | undefined> = process.env): ApiConfig {
  const databaseUrl = env.DATABASE_URL;
  if (!databaseUrl) throw new Error('DATABASE_URL is not set');
  const level = (env.LOG_LEVEL ?? 'info') as LogLevel;
  const apiToken = env.API_TOKEN?.trim() || undefined;
  // A production image without the token would serve every route to anyone: refuse, unless
  // that is asked for explicitly (a private machine).
  if (env.NODE_ENV === 'production' && !apiToken && env.API_ALLOW_NO_TOKEN !== 'true') {
    throw new Error(
      'API_TOKEN is not set: the API would serve every route without authentication. Set it (openssl rand -hex 32), or API_ALLOW_NO_TOKEN=true to run open on purpose.',
    );
  }
  return {
    port: int(env, 'PORT', API_DEFAULT_PORT),
    databaseUrl,
    logLevel: ['debug', 'info', 'warn', 'error'].includes(level) ? level : 'info',
    cacheTtlMs: int(env, 'CACHE_TTL_SECONDS', 600) * 1000,
    cacheMaxBytes: int(env, 'CACHE_MAX_MB', 128) * 1024 * 1024,
    rateLimitPerMinute: int(env, 'RATE_LIMIT_PER_MINUTE', 120),
    rateLimitBurst: int(env, 'RATE_LIMIT_BURST', 30),
    gatewayReadsPerMinute: int(env, 'GATEWAY_READS_PER_MINUTE', 600),
    trustProxy: env.TRUST_PROXY === '1' || env.TRUST_PROXY === 'true',
    apiToken,
    statsRefreshIntervalMs: int(env, 'STATS_REFRESH_MINUTES', 60) * 60_000,
    statsRefreshParallelWorkers: int(env, 'STATS_REFRESH_PARALLEL_WORKERS', 0),
    statsRefreshWorkMem: /^\d+(kB|MB|GB)$/.test(env.STATS_REFRESH_WORK_MEM ?? '')
      ? (env.STATS_REFRESH_WORK_MEM as string)
      : '256MB',
    draftModelRefitHours: int(env, 'DRAFT_MODEL_REFIT_HOURS', DEFAULT_DRAFT_MODEL_REFIT_HOURS),
    draftModelScoring: !['off', '0', 'false'].includes(
      (env.DRAFT_MODEL_SCORING ?? '').trim().toLowerCase(),
    ),
    metricsPort: int(env, 'METRICS_PORT', 0),
  };
}

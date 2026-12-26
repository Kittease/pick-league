import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { Db } from '@pick-league/db';
import {
  API_ROUTES,
  buildRequestSchema,
  CLIENT_COUNTRY_HEADER,
  CLIENT_HEADER,
  draftRequestSchema,
  GAME_ENDED_ROUTE,
  gameEndedRequestSchema,
  HISTORY_REGISTER_ROUTE,
  HISTORY_ROUTE,
  historyPlayerSchema,
  historyQuerySchema,
  historyRegisterRequestSchema,
  LOBBY_ROUTE,
  lobbyRequestSchema,
  MAX_REQUEST_BODY_BYTES,
  PATCH_CHANGES_INDEX_ROUTE,
  PATCH_CHANGES_ROUTE,
  PATCH_NOTES_ROUTE,
  type Platform,
  patchChangesQuerySchema,
  patchNotesQuerySchema,
  picksRequestSchema,
  type RiotId,
  TIER_LIST_CHAMPION_ROUTE,
  TIER_LIST_ROUTE,
  tierListChampionQuerySchema,
  tierListQuerySchema,
  VISIT_ROUTE,
  type VisitResponse,
  visitRequestSchema,
} from '@pick-league/shared';
import { type Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { matchedRoutes } from 'hono/route';
import type { z } from 'zod';
import { ApiError } from '../errors.ts';
import type { Logger } from '../logger.ts';
import type { BuildPriors } from '../services/build-priors.ts';
import * as history from '../services/history.ts';
import * as lobby from '../services/lobby.ts';
import * as meta from '../services/meta.ts';
import * as patchChanges from '../services/patch-changes.ts';
import * as patchNotes from '../services/patch-notes.ts';
import * as reco from '../services/recommendations.ts';
import * as tiers from '../services/tierlist.ts';
import type { StatsRefresher } from '../stats/refresh.ts';
import {
  answerBudget,
  buildCacheKey,
  draftCacheKey,
  picksCacheKey,
  TtlCache,
  tierListCacheKey,
} from './cache.ts';
import type { TokenBucketLimiter } from './rate-limit.ts';
import { requestClient, type UsageObserver } from './usage.ts';
import { VisitorIds } from './visitor.ts';

/** What the HTTP layer needs from the stats refresher. */
export type StatsControl = Pick<StatsRefresher, 'status'>;

export interface AppDeps {
  db: Db;
  cache: TtlCache<unknown>;
  limiter: TokenBucketLimiter | null;
  /**
   * The one bucket of the gateway's shared reads (token, no `X-Client-IP`); null or absent: not
   * limited.
   */
  gatewayLimiter?: TokenBucketLimiter | null;
  log: Logger;
  /** Serves GET /stats/status (404 when absent). */
  stats?: StatsControl;
  /** Use the first X-Forwarded-For address as client IP (behind a reverse proxy). */
  trustProxy?: boolean;
  /**
   * When set, every route but `GET /health` needs `Authorization: Bearer <apiToken>` (the
   * gateway's), and the client IP is the visitor's the gateway sends in `X-Client-IP`.
   */
  apiToken?: string;
  /** Ranked history answers (default: kept `HISTORY_CACHE_TTL_MS`). */
  historyCache?: TtlCache<unknown>;
  /** The build's cross-champion prior sums, loaded in the background (absent: priors of 0). */
  buildPriors?: Pick<BuildPriors, 'get'>;
  /**
   * The draft pair model scoring picks and drafts of a patch (`PairModelStore.currentPairModel`),
   * null for none. Absent (`DRAFT_MODEL_SCORING=off`, tests): the statistics always.
   */
  draftModel?: reco.DraftModelOf;
  /** The request log's daily visitor ids (default: a new key, replaced each UTC day). */
  visitors?: VisitorIds;
  /** Told about every request but `/health`, for the aggregate metrics (absent: none). */
  usage?: UsageObserver;
  /** The match counts of /health, read at most once a minute (default: the app's own). */
  healthCounts?: meta.HealthCounts;
}

/**
 * Ranked history answers change after each game of the player: kept a minute, and only once the
 * worker has nothing left to fetch for the player (`sync.state` done), so the desktop sees a
 * sync progress at each poll.
 */
export const HISTORY_CACHE_TTL_MS = 60_000;
/** The ranked history cache's byte budget (its answers are kept a minute only). */
export const HISTORY_CACHE_MAX_BYTES = 32 * 1024 * 1024;

interface BunServerLike {
  requestIP?: (req: Request) => { address: string } | null;
}

type Env = {
  Bindings: BunServerLike | undefined;
  Variables: { cache: 'hit' | 'miss' | undefined };
};

export function clientIp(c: Context<Env>, trustProxy: boolean): string {
  if (trustProxy) {
    const fwd = c.req.header('x-forwarded-for')?.split(',')[0]?.trim();
    if (fwd) return fwd;
  }
  try {
    return c.env?.requestIP?.(c.req.raw)?.address ?? 'unknown';
  } catch {
    return 'unknown';
  }
}

const digest = (value: string) => createHash('sha256').update(value).digest();

/** Constant-time check of an `Authorization: Bearer <token>` header. */
export function hasBearerToken(header: string | undefined, token: string): boolean {
  const match = /^Bearer (.+)$/.exec(header ?? '');
  // Both sides hashed to the same length: neither the length nor the content leaks by timing.
  return match?.[1] !== undefined && timingSafeEqual(digest(match[1]), digest(token));
}

/**
 * The pattern of the route that answers the request (`/history/:platform/:gameName/:tagLine`),
 * or `(unmatched)`: logged instead of the path, which may hold a Riot ID.
 */
function routeOf(c: Context<Env>): string {
  // The middlewares are registered for every method; the handlers for one.
  return matchedRoutes(c).findLast((r) => r.method !== 'ALL')?.path ?? '(unmatched)';
}

async function parseBody<S extends z.ZodType>(c: Context<Env>, schema: S): Promise<z.infer<S>> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    throw new ApiError('BAD_REQUEST', 'Body must be valid JSON');
  }
  const parsed = schema.safeParse(body);
  if (!parsed.success)
    throw new ApiError('BAD_REQUEST', 'Invalid request body', parsed.error.issues);
  return parsed.data;
}

export function createApp(deps: AppDeps): Hono<Env> {
  const { db, cache, limiter, log } = deps;
  const apiToken = deps.apiToken || undefined;
  const visitors = deps.visitors ?? new VisitorIds();
  const app = new Hono<Env>();

  /**
   * The visitor's IP. Behind the gateway (token set, so the request carried it) that is the
   * `X-Client-IP` the gateway sends; otherwise the socket's, or `X-Forwarded-For` with
   * `trustProxy`.
   */
  const ipOf = (c: Context<Env>): string => {
    if (apiToken) {
      const visitor = c.req.header('x-client-ip')?.trim();
      if (visitor && hasBearerToken(c.req.header('authorization'), apiToken)) return visitor;
    }
    return clientIp(c, deps.trustProxy ?? false);
  };
  const trusted = (c: Context<Env>): boolean =>
    apiToken !== undefined && hasBearerToken(c.req.header('authorization'), apiToken);

  // The request log holds no IP and no path (the ranked history's holds a Riot ID): the route
  // pattern, and a visitor id that only links the same visitor's requests of one day.
  // The same route and visitor id feed the aggregate metrics.
  app.use('*', async (c, next) => {
    const started = performance.now();
    await next();
    const seconds = (performance.now() - started) / 1000;
    const route = routeOf(c);
    const visitor = visitors.idOf(ipOf(c));
    const cache = c.get('cache');
    log.info('request', {
      method: c.req.method,
      route,
      status: c.res.status,
      ms: Math.round(seconds * 10_000) / 10,
      visitor,
      ...(cache ? { cache } : {}),
    });
    if (!deps.usage || c.req.path === API_ROUTES.health) return;
    const isTrusted = trusted(c);
    const forwarded = isTrusted && Boolean(c.req.header('x-client-ip')?.trim());
    deps.usage.request({
      route,
      method: c.req.method,
      status: c.res.status,
      seconds,
      client: requestClient({
        trusted: isTrusted,
        header: c.req.header(CLIENT_HEADER),
        hasVisitorIp: forwarded,
        country: c.req.header(CLIENT_COUNTRY_HEADER),
      }),
      // A visitor is the person the gateway serves (its X-Client-IP), or any caller of an API
      // without a gateway token (local development). The web pages' shared reads have none.
      visitor: (forwarded || apiToken === undefined) && visitor !== 'unknown' ? visitor : null,
      cache,
    });
  });
  // No CORS: browsers never call the API, only the web app's server (the gateway) does.
  app.use('*', async (c, next) => {
    const open = c.req.method === 'GET' && c.req.path === API_ROUTES.health;
    if (apiToken && !open && !hasBearerToken(c.req.header('authorization'), apiToken)) {
      throw new ApiError('UNAUTHORIZED', 'Missing or invalid API token');
    }
    await next();
  });
  app.use('*', async (c, next) => {
    // The gateway's shared, cached reads (token, no visitor IP) are served to every visitor of
    // the web app, so they are limited as one caller: they all come from the gateway's address.
    const gatewayShared =
      apiToken !== undefined &&
      !c.req.header('x-client-ip')?.trim() &&
      hasBearerToken(c.req.header('authorization'), apiToken);
    const bucket = gatewayShared ? (deps.gatewayLimiter ?? null) : limiter;
    if (bucket && c.req.path !== API_ROUTES.health) {
      const decision = bucket.take(gatewayShared ? 'gateway' : ipOf(c));
      if (!decision.allowed) {
        deps.usage?.rateLimited(gatewayShared ? 'gateway' : 'visitor');
        c.header('Retry-After', String(decision.retryAfterS));
        throw new ApiError('RATE_LIMITED', `Too many requests, retry in ${decision.retryAfterS}s`);
      }
    }
    await next();
  });
  // Bodies are read whole before validation: cap them (Content-Length, else while streaming).
  const limitBody = bodyLimit({
    maxSize: MAX_REQUEST_BODY_BYTES,
    onError: () => {
      throw new ApiError(
        'PAYLOAD_TOO_LARGE',
        `Request body over ${MAX_REQUEST_BODY_BYTES / 1024} KB`,
      );
    },
  });
  app.use('*', (c, next) => (c.req.method === 'POST' ? limitBody(c, next) : next()));

  const historyCache =
    deps.historyCache ??
    new TtlCache<unknown>(
      HISTORY_CACHE_TTL_MS,
      undefined,
      undefined,
      answerBudget(HISTORY_CACHE_MAX_BYTES),
    );
  // The caches hold the serialized answer: its size is known (for the byte budget), and a hit is
  // sent as it is, without serializing it again.
  const cached = async <T>(
    c: Context<Env>,
    key: string,
    compute: () => Promise<T>,
    from: TtlCache<unknown> = cache,
    keep?: (value: T) => boolean,
  ) => {
    // Set by this call's own compute (a joined or cached one never asks `keep`).
    let kept = true;
    const { value, hit } = await from.getOrCompute(
      key,
      async () => {
        const answer = await compute();
        kept = keep?.(answer) ?? true;
        return JSON.stringify(answer);
      },
      () => kept,
    );
    c.set('cache', hit ? 'hit' : 'miss');
    // The header `c.json` sends.
    c.header('Content-Type', 'application/json');
    return c.body(value as string);
  };

  // The match counts are read at most once a minute: Docker's health check calls this every 30 s.
  const healthCounts = deps.healthCounts ?? new meta.HealthCounts();
  app.get(API_ROUTES.health, async (c) => {
    const h = await meta.health(db, healthCounts);
    return c.json(h, h.ok ? 200 : 503);
  });
  app.get(API_ROUTES.patches, (c) => cached(c, 'patches', () => meta.patches(db)));
  app.get('/static/:patch', (c) => {
    const patch = c.req.param('patch');
    return cached(c, `static|${patch}`, () => meta.staticData(db, patch));
  });
  app.post(API_ROUTES.picks, async (c) => {
    const req = await parseBody(c, picksRequestSchema);
    return cached(c, picksCacheKey(req), () => reco.picks(db, req, deps.draftModel));
  });
  app.post(API_ROUTES.build, async (c) => {
    const req = await parseBody(c, buildRequestSchema);
    return cached(c, buildCacheKey(req), () =>
      reco.build(db, req, (patch) => deps.buildPriors?.get(patch)),
    );
  });
  app.post(API_ROUTES.draft, async (c) => {
    const req = await parseBody(c, draftRequestSchema);
    return cached(c, draftCacheKey(req), () => reco.draft(db, req, deps.draftModel));
  });
  app.get(TIER_LIST_ROUTE, (c) => {
    const parsed = tierListQuerySchema.safeParse(c.req.query());
    if (!parsed.success)
      throw new ApiError('BAD_REQUEST', 'Invalid query string', parsed.error.issues);
    const query = parsed.data;
    return cached(c, tierListCacheKey(query), () => tiers.tierList(db, query));
  });
  app.get(TIER_LIST_CHAMPION_ROUTE, (c) => {
    const parsed = tierListChampionQuerySchema.safeParse(c.req.query());
    if (!parsed.success)
      throw new ApiError('BAD_REQUEST', 'Invalid query string', parsed.error.issues);
    const query = parsed.data;
    // Every parsed field is in the key, so filters added to the query schema are too.
    return cached(c, `tierlist-champion|${JSON.stringify(query)}`, () =>
      tiers.tierListChampion(db, query),
    );
  });

  app.get(PATCH_CHANGES_INDEX_ROUTE, (c) =>
    cached(c, 'patch-changes-index', () => patchChanges.patchChangesIndex(db)),
  );
  app.get(PATCH_CHANGES_ROUTE, (c) => {
    const parsed = patchChangesQuerySchema.safeParse(c.req.query());
    if (!parsed.success)
      throw new ApiError('BAD_REQUEST', 'Invalid query string', parsed.error.issues);
    const query = parsed.data;
    return cached(c, `patch-changes|${JSON.stringify(query)}`, () =>
      patchChanges.patchChanges(db, query),
    );
  });
  app.get(PATCH_NOTES_ROUTE, (c) => {
    const parsed = patchNotesQuerySchema.safeParse(c.req.query());
    if (!parsed.success)
      throw new ApiError('BAD_REQUEST', 'Invalid query string', parsed.error.issues);
    const query = parsed.data;
    return cached(c, `patch-notes|${JSON.stringify(query)}`, () =>
      patchNotes.patchNotes(db, query),
    );
  });

  // Ranked history, public by Riot ID (matched case-insensitively: so is the cache key).
  const historyKey = (p: { platform: string; gameName: string; tagLine: string }) =>
    JSON.stringify([p.platform, p.gameName.toLowerCase(), p.tagLine.toLowerCase()]);
  const syncDone = (value: { sync: { state: string } }) => value.sync.state === 'done';
  const historyPlayer = (c: Context<Env>) => {
    const parsed = historyPlayerSchema.safeParse({
      platform: c.req.param('platform'),
      gameName: c.req.param('gameName'),
      tagLine: c.req.param('tagLine'),
    });
    if (!parsed.success) throw new ApiError('BAD_REQUEST', 'Invalid Riot ID', parsed.error.issues);
    const p = parsed.data;
    return { player: p, key: historyKey(p) };
  };
  app.get(`${HISTORY_ROUTE}/:platform/:gameName/:tagLine/ranks`, (c) => {
    const { player, key } = historyPlayer(c);
    return cached(
      c,
      `history-ranks|${key}`,
      () => history.historyRanks(db, player),
      historyCache,
      syncDone,
    );
  });
  app.get(`${HISTORY_ROUTE}/:platform/:gameName/:tagLine/champions`, (c) => {
    const { player, key } = historyPlayer(c);
    return cached(
      c,
      `history-champions|${key}`,
      () => history.historyChampions(db, player),
      historyCache,
      syncDone,
    );
  });
  app.get(`${HISTORY_ROUTE}/:platform/:gameName/:tagLine`, (c) => {
    const { player, key } = historyPlayer(c);
    const parsed = historyQuerySchema.safeParse(c.req.query());
    if (!parsed.success)
      throw new ApiError('BAD_REQUEST', 'Invalid query string', parsed.error.issues);
    const query = parsed.data;
    return cached(
      c,
      `history|${key}|${JSON.stringify(query)}`,
      () => history.history(db, player, query),
      historyCache,
      syncDone,
    );
  });

  // Lobby lookups: never cached (the desktop polls until the worker is done). The client IP is
  // only kept as a keyed hash, to count the Riot IDs an IP brings.
  // Without a gateway token (local dev) the hashes only need to hold while the process runs.
  const ipKey = apiToken ?? randomBytes(32).toString('hex');
  // Distinct players a day, for the metrics: a keyed hash of the Riot ID that changes each day.
  const countAccount = (platform: Platform, me: RiotId) =>
    deps.usage?.riotAccount(
      platform,
      visitors.hash(`riot|${platform}|${me.gameName.toLowerCase()}|${me.tagLine.toLowerCase()}`),
    );
  app.post(LOBBY_ROUTE, async (c) => {
    const req = await parseBody(c, lobbyRequestSchema);
    countAccount(req.platform, req.me);
    return c.json(await lobby.lobby(db, req, lobby.ipHash(ipOf(c), ipKey)));
  });
  app.post(GAME_ENDED_ROUTE, async (c) => {
    const req = await parseBody(c, gameEndedRequestSchema);
    countAccount(req.platform, req.me);
    return c.json(await lobby.gameEnded(db, req));
  });
  // The History tab opened: never cached. A refresh makes the player's cached answers stale.
  app.post(HISTORY_REGISTER_ROUTE, async (c) => {
    const req = await parseBody(c, historyRegisterRequestSchema);
    countAccount(req.platform, req.me);
    const { response, refreshed } = await history.registerHistory(
      db,
      req,
      lobby.ipHash(ipOf(c), ipKey),
    );
    if (refreshed) {
      const key = historyKey({ ...req.me, platform: req.platform });
      historyCache.deleteWhere((k) => k.includes(`|${key}`));
    }
    return c.json(response);
  });

  // A view of the web app opened: counted, nothing stored.
  app.post(VISIT_ROUTE, async (c) => {
    const { page } = await parseBody(c, visitRequestSchema);
    deps.usage?.pageView(page);
    return c.json({ ok: true } satisfies VisitResponse);
  });

  if (deps.stats) {
    const stats = deps.stats;
    // Never cached: the desktop polls it while a refresh runs.
    app.get(API_ROUTES.statsStatus, async (c) => c.json(await stats.status()));
  }

  app.notFound(() => {
    throw new ApiError('NOT_FOUND', 'Unknown route');
  });
  app.onError((err, c) => {
    if (err instanceof ApiError) return c.json(err.toBody(), err.status as 400);
    log.error('unhandled error', {
      route: routeOf(c),
      error: (err as Error).message,
      stack: (err as Error).stack,
    });
    return c.json(new ApiError('INTERNAL', 'Internal error').toBody(), 500);
  });
  return app;
}

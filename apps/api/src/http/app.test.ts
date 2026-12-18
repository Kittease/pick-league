/**
 * Request limits, gateway auth and the request log, enforced before any database access (no
 * Postgres needed).
 */
import { describe, expect, test } from 'bun:test';
import type { Db } from '@pick-league/db';
import {
  type ApiErrorResponse,
  MAX_AVAILABLE_CHAMPION_IDS,
  MAX_MASTERIES,
  MAX_REQUEST_BODY_BYTES,
  type StatsStatusResponse,
} from '@pick-league/shared';
import { createLogger, silentLogger } from '../logger.ts';
import { createApp, hasBearerToken } from './app.ts';
import { TtlCache } from './cache.ts';
import { TokenBucketLimiter } from './rate-limit.ts';

/** Any query fails: these requests must be refused before reaching the database. */
const db = new Proxy({} as Db, {
  get: () => {
    throw new Error('the database must not be used');
  },
});
const app = createApp({ db, cache: new TtlCache(60_000), limiter: null, log: silentLogger });

const errorCode = async (res: Response) => ((await res.json()) as ApiErrorResponse).error.code;

describe('request limits', () => {
  const big = JSON.stringify({ role: 'UTILITY', pad: 'x'.repeat(MAX_REQUEST_BODY_BYTES) });

  test('POST bodies over the limit get 413 PAYLOAD_TOO_LARGE', async () => {
    for (const path of ['/recommendations/picks', '/recommendations/build']) {
      const res = await app.request(path, {
        method: 'POST',
        body: big,
        headers: { 'content-type': 'application/json' },
      });
      expect(res.status).toBe(413);
      expect(await errorCode(res)).toBe('PAYLOAD_TOO_LARGE');
    }
  });

  test('a streamed body without Content-Length is cut at the limit too', async () => {
    const bytes = new TextEncoder().encode(big);
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        for (let i = 0; i < bytes.length; i += 8192) controller.enqueue(bytes.slice(i, i + 8192));
        controller.close();
      },
    });
    const res = await app.request('/recommendations/picks', {
      method: 'POST',
      body,
      headers: { 'content-type': 'application/json' },
      duplex: 'half',
    } as RequestInit);
    expect(res.status).toBe(413);
    expect(await errorCode(res)).toBe('PAYLOAD_TOO_LARGE');
  });

  test('availableChampionIds is capped', async () => {
    const ids = Array.from({ length: MAX_AVAILABLE_CHAMPION_IDS + 1 }, (_, i) => i + 1);
    const res = await app.request('/recommendations/picks', {
      method: 'POST',
      body: JSON.stringify({ role: 'UTILITY', availableChampionIds: ids }),
      headers: { 'content-type': 'application/json' },
    });
    expect(JSON.stringify({ availableChampionIds: ids }).length).toBeLessThan(
      MAX_REQUEST_BODY_BYTES,
    );
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('BAD_REQUEST');
  });

  test('masteries are capped', async () => {
    const masteries = Array.from({ length: MAX_MASTERIES + 1 }, (_, i) => ({
      championId: i + 1,
      points: 1000,
    }));
    const res = await app.request('/recommendations/picks', {
      method: 'POST',
      body: JSON.stringify({ role: 'UTILITY', masteries }),
      headers: { 'content-type': 'application/json' },
    });
    expect(JSON.stringify({ masteries }).length).toBeLessThan(MAX_REQUEST_BODY_BYTES);
    expect(res.status).toBe(400);
    expect(await errorCode(res)).toBe('BAD_REQUEST');
  });
});

describe('gateway token (API_TOKEN)', () => {
  const TOKEN = 'test-token-not-a-real-secret';
  const status: StatsStatusResponse = {
    refreshing: false,
    lastRefreshedAt: null,
    lastRefreshDurationMs: null,
    matchesIncluded: 0,
    matchesStored: 0,
    pendingMatches: 0,
    collection: { state: 'unknown', platforms: [] },
  };
  /** A database that is down: every query rejects. */
  const downDb = (() => Promise.reject(new Error('database down'))) as unknown as Db;
  const make = (apiToken?: string, burst = 0, gatewayBurst = 0) =>
    createApp({
      db: downDb,
      cache: new TtlCache(60_000),
      limiter: burst > 0 ? new TokenBucketLimiter({ burst, perMinute: 1 }) : null,
      gatewayLimiter:
        gatewayBurst > 0 ? new TokenBucketLimiter({ burst: gatewayBurst, perMinute: 1 }) : null,
      log: silentLogger,
      stats: { status: async () => status },
      apiToken,
    });
  const get = (app: ReturnType<typeof createApp>, path: string, headers: Record<string, string>) =>
    app.request(path, { headers });
  const bearer = (token: string) => ({ authorization: `Bearer ${token}` });

  test('missing or wrong token: 401 UNAUTHORIZED on every route but GET /health', async () => {
    const app = make(TOKEN);
    for (const headers of [
      {},
      bearer('wrong'),
      bearer(`${TOKEN}x`),
      { authorization: TOKEN },
      { authorization: `Basic ${TOKEN}` },
    ]) {
      for (const path of ['/stats/status', '/patches', '/no/such/route']) {
        const res = await get(app, path, headers);
        expect(res.status).toBe(401);
        expect(await errorCode(res)).toBe('UNAUTHORIZED');
      }
      const post = await app.request('/recommendations/picks', {
        method: 'POST',
        body: '{}',
        headers: { ...headers, 'content-type': 'application/json' },
      });
      expect(post.status).toBe(401);
    }
  });

  test('GET /health needs no token', async () => {
    const res = await get(make(TOKEN), '/health', {});
    expect(res.status).not.toBe(401);
    // The database is down: health answers, and says so.
    expect(res.status).toBe(503);
  });

  test('the right token goes through', async () => {
    const res = await get(make(TOKEN), '/stats/status', bearer(TOKEN));
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual(status);
  });

  test('without API_TOKEN there is no auth', async () => {
    expect((await get(make(), '/stats/status', {})).status).toBe(200);
    expect((await get(make(''), '/stats/status', {})).status).toBe(200);
  });

  test('no CORS headers', async () => {
    const res = await get(make(), '/stats/status', { origin: 'https://example.test' });
    expect(res.headers.get('access-control-allow-origin')).toBeNull();
  });

  test('with the token, the rate limit is per X-Client-IP (the visitor the gateway serves)', async () => {
    const app = make(TOKEN, 1);
    const visitor = (ip: string) =>
      get(app, '/stats/status', { ...bearer(TOKEN), 'x-client-ip': ip });
    expect((await visitor('203.0.113.1')).status).toBe(200);
    expect((await visitor('203.0.113.1')).status).toBe(429);
    // Same gateway, another visitor: their own bucket.
    expect((await visitor('203.0.113.2')).status).toBe(200);
  });

  test("the gateway's shared reads (token, no X-Client-IP) skip the per-IP bucket", async () => {
    const app = make(TOKEN, 1);
    for (let i = 0; i < 3; i++)
      expect((await get(app, '/stats/status', bearer(TOKEN))).status).toBe(200);
  });

  test("the gateway's shared reads share one bucket; visitors and /health are not affected", async () => {
    const app = make(TOKEN, 5, 2);
    const shared = () => get(app, '/stats/status', bearer(TOKEN));
    expect((await shared()).status).toBe(200);
    expect((await shared()).status).toBe(200);
    const refused = await shared();
    expect(refused.status).toBe(429);
    expect(await errorCode(refused)).toBe('RATE_LIMITED');
    expect(Number(refused.headers.get('retry-after'))).toBeGreaterThan(0);
    // A visitor the gateway forwards keeps their own bucket.
    const visitor = await get(app, '/stats/status', {
      ...bearer(TOKEN),
      'x-client-ip': '203.0.113.7',
    });
    expect(visitor.status).toBe(200);
    // Health is never limited (the database is down here: 503, not 429).
    for (let i = 0; i < 3; i++) expect((await get(app, '/health', bearer(TOKEN))).status).toBe(503);
  });

  test('a wrong token without X-Client-IP is still refused', async () => {
    expect((await get(make(TOKEN, 1), '/stats/status', bearer('nope'))).status).toBe(401);
  });

  test('without the token, X-Client-IP is ignored', async () => {
    const app = make(undefined, 1);
    const call = (ip: string) => get(app, '/stats/status', { 'x-client-ip': ip });
    expect((await call('203.0.113.1')).status).toBe(200);
    // Same socket: the header does not buy a new bucket.
    expect((await call('203.0.113.2')).status).toBe(429);
  });

  test('hasBearerToken', () => {
    expect(hasBearerToken(`Bearer ${TOKEN}`, TOKEN)).toBe(true);
    expect(hasBearerToken(undefined, TOKEN)).toBe(false);
    expect(hasBearerToken('Bearer ', TOKEN)).toBe(false);
    expect(hasBearerToken('Bearer short', TOKEN)).toBe(false);
    expect(hasBearerToken(`bearer ${TOKEN}`, TOKEN)).toBe(false);
  });
});

describe('request log', () => {
  const TOKEN = 'test-token-not-a-real-secret';
  const IP = '203.0.113.7';
  const logged = () => {
    const lines: Record<string, unknown>[] = [];
    const app = createApp({
      db: (() => Promise.reject(new Error('database down'))) as unknown as Db,
      cache: new TtlCache(60_000),
      limiter: null,
      log: createLogger('info', (line) => lines.push(JSON.parse(line))),
      apiToken: TOKEN,
    });
    const get = (path: string) =>
      app.request(path, { headers: { authorization: `Bearer ${TOKEN}`, 'x-client-ip': IP } });
    return { lines, get };
  };

  test('holds the route pattern and a visitor id, never the Riot ID or the IP', async () => {
    const { lines, get } = logged();
    const res = await get('/history/EUW1/Fake%20Me/TEST');
    const request = lines.find((l) => l.msg === 'request');
    expect(request?.status).toBe(res.status);
    expect(request?.route).toBe('/history/:platform/:gameName/:tagLine');
    expect(request?.visitor).toMatch(/^[0-9a-f]{12}$/);
    expect(lines.length).toBeGreaterThan(0);
    for (const line of lines) {
      const text = JSON.stringify(line);
      expect(text).not.toContain('Fake');
      expect(text).not.toContain(IP);
      expect(line).not.toHaveProperty('path');
      expect(line).not.toHaveProperty('ip');
    }
  });

  test('the same visitor keeps their id; the pattern of other routes', async () => {
    const { lines, get } = logged();
    await get('/static/16.24');
    await get('/tierlist?role=MIDDLE');
    const [a, b] = lines.filter((l) => l.msg === 'request');
    expect(a?.route).toBe('/static/:patch');
    expect(b?.route).toBe('/tierlist');
    expect(a?.visitor).toBe(b?.visitor);
  });

  test('an unknown path logs (unmatched)', async () => {
    const { lines, get } = logged();
    expect((await get('/no/such/Fake/route')).status).toBe(404);
    const request = lines.find((l) => l.msg === 'request');
    expect(request?.route).toBe('(unmatched)');
    expect(JSON.stringify(lines)).not.toContain('Fake');
  });

  test('a refused request still logs its route', async () => {
    const lines: Record<string, unknown>[] = [];
    const app = createApp({
      db: {} as Db,
      cache: new TtlCache(60_000),
      limiter: null,
      log: createLogger('info', (line) => lines.push(JSON.parse(line))),
      apiToken: TOKEN,
    });
    expect((await app.request('/history/EUW1/Fake%20Me/TEST/ranks')).status).toBe(401);
    expect(lines.find((l) => l.msg === 'request')?.route).toBe(
      '/history/:platform/:gameName/:tagLine/ranks',
    );
  });
});

describe('response cache', () => {
  /** The two queries of `/patches`, answered from memory. */
  const patchesDb = () => {
    let queries = 0;
    const db = ((strings: TemplateStringsArray) => {
      queries++;
      if (strings.join('?').includes('FROM patches'))
        return Promise.resolve([
          {
            id: '16.24',
            ddragon_version: '16.24.1',
            detected_at: new Date('2026-12-01T00:00:00Z'),
          },
        ]);
      return Promise.resolve([{ patch: '16.24', platform: 'EUW1', n: 3 }]);
    }) as unknown as Db;
    return { db, queries: () => queries };
  };

  test('a repeated request is a hit: the same body, byte for byte, and the same JSON header', async () => {
    const lines: Record<string, unknown>[] = [];
    const { db, queries } = patchesDb();
    const app = createApp({
      db,
      cache: new TtlCache(60_000),
      limiter: null,
      log: createLogger('info', (line) => lines.push(JSON.parse(line))),
    });
    const first = await app.request('/patches');
    const second = await app.request('/patches');
    expect([first.status, second.status]).toEqual([200, 200]);
    // What `c.json` sends.
    expect(first.headers.get('content-type')).toBe('application/json');
    expect(second.headers.get('content-type')).toBe('application/json');
    const body = await first.text();
    expect(await second.text()).toBe(body);
    expect(JSON.parse(body).patches[0]).toMatchObject({ patch: '16.24', matchCount: 3 });
    expect(lines.filter((l) => l.msg === 'request').map((l) => l.cache)).toEqual(['miss', 'hit']);
    expect(queries()).toBe(2);
  });

  test('the cache holds the serialized answer, counted in bytes', async () => {
    const cache = new TtlCache<unknown>(60_000, 2000, Date.now, {
      maxBytes: 1024 * 1024,
      sizeOf: (v) => (v as string).length * 2,
    });
    const app = createApp({ db: patchesDb().db, cache, limiter: null, log: silentLogger });
    const body = await (await app.request('/patches')).text();
    expect(cache.get('patches')).toBe(body);
    expect(cache.bytes).toBe(body.length * 2);
  });
});

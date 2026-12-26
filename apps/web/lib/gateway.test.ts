import { describe, expect, test } from 'bun:test';
import { MAX_REQUEST_BODY_BYTES } from '@pick-league/shared';
import {
  errorBody,
  gatewayAnswer,
  gatewayRoute,
  readCapped,
  VERSION_REFUSAL_MESSAGE,
  versionFloorApplies,
  versionRefusal,
} from './gateway.ts';

const seg = (path: string) => path.split('/').filter(Boolean);

describe('gatewayRoute', () => {
  test('allows the public GET routes with their query', () => {
    expect(gatewayRoute('GET', seg('health'), '')).toEqual({
      method: 'GET',
      path: '/health',
      maxAge: 60,
    });
    expect(gatewayRoute('GET', seg('patches'), '')?.path).toBe('/patches');
    expect(gatewayRoute('GET', seg('stats/status'), '')?.path).toBe('/stats/status');
    expect(gatewayRoute('GET', seg('tierlist'), '?role=MIDDLE&platform=KR')).toEqual({
      method: 'GET',
      path: '/tierlist?role=MIDDLE&platform=KR',
      maxAge: 600,
    });
    expect(
      gatewayRoute('GET', seg('tierlist/champion'), '?role=UTILITY&championId=111')?.path,
    ).toBe('/tierlist/champion?role=UTILITY&championId=111');
  });

  test('allows the patch changes and patch notes with their query', () => {
    expect(gatewayRoute('GET', seg('patch-changes/index'), '')).toEqual({
      method: 'GET',
      path: '/patch-changes/index',
      maxAge: 600,
    });
    expect(gatewayRoute('GET', seg('patch-changes'), '?patch=16.23')?.path).toBe(
      '/patch-changes?patch=16.23',
    );
    expect(gatewayRoute('GET', seg('patch-notes'), '?patch=16.23&build=16.23.8418428')?.path).toBe(
      '/patch-notes?patch=16.23&build=16.23.8418428',
    );
    expect(gatewayRoute('POST', seg('patch-notes'), '')).toBeNull();
  });

  test('allows static data of the latest patch or a patch id only', () => {
    expect(gatewayRoute('GET', seg('static/latest'), '')?.path).toBe('/static/latest');
    expect(gatewayRoute('GET', seg('static/16.22'), '')?.maxAge).toBe(21600);
    expect(gatewayRoute('GET', seg('static/abc'), '')).toBeNull();
    expect(gatewayRoute('GET', seg('static'), '')).toBeNull();
    expect(gatewayRoute('GET', ['static', '16.22', 'x'], '')).toBeNull();
  });

  test('allows the recommendation POSTs without their query', () => {
    expect(gatewayRoute('POST', seg('recommendations/picks'), '?x=1')).toEqual({
      method: 'POST',
      path: '/recommendations/picks',
      maxAge: null,
    });
    expect(gatewayRoute('POST', seg('recommendations/build'), '')?.path).toBe(
      '/recommendations/build',
    );
    expect(gatewayRoute('POST', seg('recommendations/draft'), '')?.path).toBe(
      '/recommendations/draft',
    );
  });

  test("allows the desktop's lobby lookup and game end POSTs, never cached", () => {
    expect(gatewayRoute('POST', seg('lobby'), '')).toEqual({
      method: 'POST',
      path: '/lobby',
      maxAge: null,
    });
    expect(gatewayRoute('POST', seg('games/ended'), '')?.path).toBe('/games/ended');
    expect(gatewayRoute('GET', seg('lobby'), '')).toBeNull();
    expect(gatewayRoute('GET', seg('games/ended'), '')).toBeNull();
  });

  test('allows the ranked history of a Riot ID, encoded again for the API', () => {
    expect(gatewayRoute('GET', ['history', 'EUW1', 'Fake Me', 'TEST'], '?queue=420')).toEqual({
      method: 'GET',
      path: '/history/EUW1/Fake%20Me/TEST?queue=420',
      maxAge: 5,
    });
    expect(gatewayRoute('GET', ['history', 'EUW1', 'Fäke/Ñame', 'TÉST', 'ranks'], '')?.path).toBe(
      `/history/EUW1/${encodeURIComponent('Fäke/Ñame')}/${encodeURIComponent('TÉST')}/ranks`,
    );
    expect(gatewayRoute('GET', ['history', 'EUW1', 'Fake Me', 'TEST', 'champions'], '')?.path).toBe(
      '/history/EUW1/Fake%20Me/TEST/champions',
    );
    expect(gatewayRoute('POST', ['history', 'EUW1', 'Fake Me', 'TEST'], '')).toBeNull();
    expect(gatewayRoute('GET', ['history', 'XX', 'Fake Me', 'TEST'], '')).toBeNull();
    expect(gatewayRoute('GET', ['history', 'EUW1', 'Fake Me'], '')).toBeNull();
    expect(gatewayRoute('GET', ['history', 'EUW1', 'Fake Me', 'TEST', 'other'], '')).toBeNull();
    expect(
      gatewayRoute('GET', ['history', 'EUW1', 'Fake Me', 'TEST', 'ranks', 'x'], ''),
    ).toBeNull();
    expect(gatewayRoute('GET', ['history', 'EUW1', 'x'.repeat(65), 'TEST'], '')).toBeNull();
  });

  test('rejects other paths and wrong methods', () => {
    expect(gatewayRoute('GET', [], '')).toBeNull();
    expect(gatewayRoute('GET', seg('admin'), '')).toBeNull();
    expect(gatewayRoute('GET', seg('recommendations/picks'), '')).toBeNull();
    expect(gatewayRoute('POST', seg('health'), '')).toBeNull();
    expect(gatewayRoute('DELETE', seg('patches'), '')).toBeNull();
    expect(gatewayRoute('GET', ['..', 'health'], '')).toBeNull();
    expect(gatewayRoute('GET', ['health%2F..'], '')).toBeNull();
    expect(gatewayRoute('GET', ['stats/status'], '')).toBeNull();
  });

  test("the web app's page views are not a desktop route", () => {
    expect(gatewayRoute('POST', seg('visit'), '')).toBeNull();
    expect(gatewayRoute('GET', seg('visit'), '')).toBeNull();
  });
});

describe('gatewayAnswer', () => {
  const get = { method: 'GET', path: '/tierlist?role=MIDDLE', maxAge: 600 } as const;
  const post = { method: 'POST', path: '/recommendations/picks', maxAge: null } as const;

  test('passes a successful GET through with a CDN lifetime', () => {
    const a = gatewayAnswer(get, { status: 200, retryAfter: null, text: '{"role":"MIDDLE"}' });
    expect(a.status).toBe(200);
    expect(a.body).toBe('{"role":"MIDDLE"}');
    expect(a.headers['Cache-Control']).toBe(
      'public, max-age=0, s-maxage=600, stale-while-revalidate=600',
    );
  });

  test('keeps the stats status 5 s, for the desktop polling it during a refresh', () => {
    const status = gatewayRoute('GET', seg('stats/status'), '');
    expect(status?.maxAge).toBe(5);
    if (!status) throw new Error('stats status route not allowed');
    const a = gatewayAnswer(status, { status: 200, retryAfter: null, text: '{"running":false}' });
    expect(a.headers['Cache-Control']).toContain('s-maxage=5');
  });

  test('never caches POSTs or errors, and keeps Retry-After', () => {
    expect(gatewayAnswer(post, { status: 200, retryAfter: null, text: '{}' }).headers).toEqual({
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
    });
    const limited = gatewayAnswer(get, {
      status: 429,
      retryAfter: '12',
      text: errorBody('RATE_LIMITED', 'slow down'),
    });
    expect(limited.status).toBe(429);
    expect(limited.headers['Retry-After']).toBe('12');
    expect(limited.headers['Cache-Control']).toBe('no-store');
    expect(JSON.parse(limited.body)).toEqual({
      error: { code: 'RATE_LIMITED', message: 'slow down' },
    });
  });

  test('a ranked history still syncing is never cached; one done is, briefly', () => {
    const history = { method: 'GET', path: '/history/EUW1/Fake%20Me/TEST', maxAge: 5 } as const;
    const answer = (state: string) =>
      gatewayAnswer(history, {
        status: 200,
        retryAfter: null,
        text: JSON.stringify({ games: [], sync: { state, games: 0, seasonGames: null } }),
      }).headers['Cache-Control'];
    for (const state of ['first_page', 'updating', 'season'])
      expect(answer(state)).toBe('no-store');
    expect(answer('done')).toBe('public, max-age=0, s-maxage=5, stale-while-revalidate=5');
  });

  test('allows the History tab registration as a POST only', () => {
    expect(gatewayRoute('POST', ['history', 'register'], '')).toEqual({
      method: 'POST',
      path: '/history/register',
      maxAge: null,
    });
    expect(gatewayRoute('GET', ['history', 'register'], '')).toBeNull();
  });

  test('turns a non-JSON upstream answer into a 502', () => {
    const a = gatewayAnswer(get, { status: 200, retryAfter: null, text: '<html>' });
    expect(a.status).toBe(502);
    expect(JSON.parse(a.body).error.code).toBe('INTERNAL');
  });
});

describe('readCapped', () => {
  const stream = (...parts: string[]) =>
    new ReadableStream<Uint8Array>({
      start(c) {
        for (const p of parts) c.enqueue(new TextEncoder().encode(p));
        c.close();
      },
    });

  test('reads a body under the cap', async () => {
    const r = await readCapped(stream('{"a":', '1}'), MAX_REQUEST_BODY_BYTES);
    expect(r.ok && new TextDecoder().decode(r.bytes)).toBe('{"a":1}');
  });

  test('gives up past the cap', async () => {
    expect((await readCapped(stream('x'.repeat(40), 'y'.repeat(40)), 64)).ok).toBe(false);
  });

  test('an absent body is empty', async () => {
    const r = await readCapped(null, 64);
    expect(r.ok && r.bytes.byteLength).toBe(0);
  });
});

describe('desktop version floor', () => {
  const HEADERS = [null, '', 'garbage', 'desktop/0.13.3', 'desktop/0.14.0', 'web/1.0.0'];

  test('no minimum, an empty or an invalid one: everybody is allowed', () => {
    for (const min of [undefined, '', '  ', 'garbage', '0.14', 'v0.14.0']) {
      for (const header of HEADERS) expect(versionRefusal(min, header)).toBeNull();
    }
  });

  test('a minimum refuses callers without a version, or below it', () => {
    for (const header of [null, '', 'garbage', 'desktop/0.13.3', 'desktop/0.9.9', 'web/1.0.0']) {
      expect(versionRefusal('0.14.0', header)).toBe(VERSION_REFUSAL_MESSAGE);
    }
    for (const header of [
      'desktop/0.14.0',
      'desktop/0.14.1',
      'desktop/0.14.0-beta.1',
      'desktop/1.0.0',
    ]) {
      expect(versionRefusal('0.14.0', header)).toBeNull();
    }
  });

  test('the refusal names where to get the update', () => {
    expect(VERSION_REFUSAL_MESSAGE).toContain(
      'https://github.com/Kittease/pick-league/releases/latest',
    );
  });

  test('applies to every route but GET /health', () => {
    const health = gatewayRoute('GET', seg('health'), '');
    const picks = gatewayRoute('POST', seg('recommendations/picks'), '');
    const tierList = gatewayRoute('GET', seg('tierlist'), '?role=MIDDLE');
    if (!health || !picks || !tierList) throw new Error('routes expected');
    expect(versionFloorApplies(health)).toBe(false);
    expect(versionFloorApplies(picks)).toBe(true);
    expect(versionFloorApplies(tierList)).toBe(true);
  });
});

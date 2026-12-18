import { describe, expect, test } from 'bun:test';
import type { GameEndedRequest, LobbyRequest, LobbyResponse } from '@pick-league/shared';
import { ApiClientError, createApiClient } from './api-client.ts';

type Sent = { url: string; method: string; body: unknown; headers: Record<string, string> };

/** A fetch that records each request and answers `respond`'s status and body. */
function fakeFetch(respond: (url: string) => { status: number; body: unknown }) {
  const sent: Sent[] = [];
  const doFetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    sent.push({
      url,
      method: init?.method ?? 'GET',
      body: init?.body ? JSON.parse(String(init.body)) : undefined,
      headers: (init?.headers ?? {}) as Record<string, string>,
    });
    const { status, body } = respond(url);
    return new Response(JSON.stringify(body), { status });
  }) as typeof fetch;
  return { sent, doFetch };
}

const LOBBY: LobbyRequest = {
  platform: 'EUW1',
  gameId: 7_000_000_001,
  me: { gameName: 'Fake Me', tagLine: 'TEST' },
  players: [
    { championId: 1, team: 'ally' },
    { championId: 6, team: 'enemy' },
  ],
};

describe('API client: lobby lookups', () => {
  test('POST /lobby sends the request as is and returns the answer', async () => {
    const answer: LobbyResponse = {
      status: 'found',
      worker: 'ok',
      queueId: 420,
      players: [
        { index: 0, matched: true, loaded: false, rank: null },
        {
          index: 1,
          matched: true,
          loaded: true,
          rank: {
            solo: { tier: 'GOLD', division: 2, lp: 10, wins: 3, losses: 1, winRate: 0.75 },
            flex: null,
          },
        },
      ],
    };
    const { sent, doFetch } = fakeFetch(() => ({ status: 200, body: answer }));
    const api = createApiClient('https://gateway.test/api/v1/', doFetch);
    expect(await api.lobby(LOBBY)).toEqual(answer);
    expect(sent).toEqual([
      {
        url: 'https://gateway.test/api/v1/lobby',
        method: 'POST',
        body: LOBBY,
        headers: { 'Content-Type': 'application/json' },
      },
    ]);
  });

  test('POST /games/ended', async () => {
    const { sent, doFetch } = fakeFetch(() => ({ status: 200, body: { status: 'scheduled' } }));
    const api = createApiClient('https://gateway.test/api/v1', doFetch);
    const req: GameEndedRequest = { platform: 'EUW1', gameId: 7_000_000_001, me: LOBBY.me };
    expect(await api.gameEnded(req)).toEqual({ status: 'scheduled' });
    expect(sent.map((s) => [s.method, s.url, s.body])).toEqual([
      ['POST', 'https://gateway.test/api/v1/games/ended', req],
    ]);
  });

  test('an error answer is an ApiClientError with its contract code', async () => {
    const { doFetch } = fakeFetch(() => ({
      status: 429,
      body: { error: { code: 'RATE_LIMITED', message: 'Too many requests, retry in 3s' } },
    }));
    const api = createApiClient('https://gateway.test/api/v1', doFetch);
    const err = await api.lobby(LOBBY).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err).toMatchObject({ code: 'RATE_LIMITED', status: 429 });
  });
});

describe('API client: ranked history', () => {
  test('GET /history and /ranks with the Riot ID encoded', async () => {
    const { sent, doFetch } = fakeFetch(() => ({ status: 200, body: {} }));
    const api = createApiClient('https://gateway.test/api/v1', doFetch);
    const player = { platform: 'EUW1' as const, gameName: 'Fake Me', tagLine: 'TÉST' };
    await api.history(player, { queue: 'all', limit: 20 });
    await api.history(player, { queue: '420', before: 'EUW1_7', limit: 20 });
    await api.historyRanks(player);
    expect(sent.map((s) => [s.method, s.url])).toEqual([
      ['GET', 'https://gateway.test/api/v1/history/EUW1/Fake%20Me/T%C3%89ST?queue=all&limit=20'],
      [
        'GET',
        'https://gateway.test/api/v1/history/EUW1/Fake%20Me/T%C3%89ST?queue=420&limit=20&before=EUW1_7',
      ],
      ['GET', 'https://gateway.test/api/v1/history/EUW1/Fake%20Me/T%C3%89ST/ranks'],
    ]);
  });
});

describe('API client: health', () => {
  const DOWN = { ok: false, db: false, latestPatch: null, matchCount: 0, patchMatchCount: 0 };

  test('a 503 health answer of an API without its database is returned', async () => {
    const { doFetch } = fakeFetch(() => ({ status: 503, body: DOWN }));
    const api = createApiClient('https://gateway.test/api/v1', doFetch);
    expect(await api.health()).toEqual(DOWN);
  });

  test('a 503 error answer on /health still rejects with its code', async () => {
    const { doFetch } = fakeFetch(() => ({
      status: 503,
      body: { error: { code: 'NO_DATA', message: 'No patch ingested yet' } },
    }));
    const api = createApiClient('https://gateway.test/api/v1', doFetch);
    const err = await api.health().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err).toMatchObject({ code: 'NO_DATA', status: 503 });
  });

  test('a 503 with a health body on another route rejects', async () => {
    const { doFetch } = fakeFetch(() => ({ status: 503, body: DOWN }));
    const api = createApiClient('https://gateway.test/api/v1', doFetch);
    const err = await api.statsStatus().catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err).toMatchObject({ code: 'INTERNAL', status: 503 });
  });
});

describe('API client: version header', () => {
  test('with a version, every request names the app and its version', async () => {
    const { sent, doFetch } = fakeFetch(() => ({ status: 200, body: {} }));
    const api = createApiClient('https://gateway.test/api/v1', doFetch, { version: '1.2.3' });
    await api.statsStatus();
    await api.lobby(LOBBY);
    expect(sent.map((s) => [s.method, s.headers])).toEqual([
      ['GET', { 'X-PickLeague-Client': 'desktop/1.2.3' }],
      ['POST', { 'X-PickLeague-Client': 'desktop/1.2.3', 'Content-Type': 'application/json' }],
    ]);
  });

  test('without one, no such header', async () => {
    const { sent, doFetch } = fakeFetch(() => ({ status: 200, body: {} }));
    const api = createApiClient('https://gateway.test/api/v1', doFetch);
    await api.statsStatus();
    await api.lobby(LOBBY);
    expect(sent.map((s) => s.headers)).toEqual([{}, { 'Content-Type': 'application/json' }]);
  });

  test('a refused version rejects with UPDATE_REQUIRED', async () => {
    const { doFetch } = fakeFetch(() => ({
      status: 426,
      body: {
        error: { code: 'UPDATE_REQUIRED', message: 'This version of PickLeague is too old.' },
      },
    }));
    const api = createApiClient('https://gateway.test/api/v1', doFetch, { version: '0.13.3' });
    const err = await api.lobby(LOBBY).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiClientError);
    expect(err).toMatchObject({ code: 'UPDATE_REQUIRED', status: 426 });
  });
});

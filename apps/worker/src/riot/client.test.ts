import { describe, expect, test } from 'bun:test';
import { FakeClock, flushMicrotasks } from '../clock.ts';
import { createLogger } from '../log.ts';
import { classifyError } from '../scheduler/errors.ts';
import {
  PRIORITY,
  RiotAuthError,
  RiotClient,
  RiotHttpError,
  RiotNetworkError,
  redactPuuid,
  redactRiotId,
  riotStatusLabel,
} from './client.ts';

const KEY = 'RGAPI-00000000-0000-0000-0000-000000000000';

type Handler = (url: string, init: RequestInit) => Response | Promise<Response>;

function setup(handler: Handler, opts: { appLimit?: string } = {}) {
  const clock = new FakeClock();
  const calls: { url: string; init: RequestInit; at: number }[] = [];
  const answers: string[] = [];
  const client = new RiotClient({
    apiKey: KEY,
    clock,
    onResponse: (host, status) => answers.push(`${host} ${status}`),
    limiter: {
      marginMs: 0,
      appLimits: opts.appLimit ? [{ limit: 1, windowMs: 1000 }] : undefined,
    },
    fetch: async (url, init) => {
      calls.push({ url, init, at: clock.now() });
      return handler(url, init);
    },
  });
  return { clock, calls, client, answers };
}

const json = (body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json', ...headers },
  });

describe('RiotClient', () => {
  test('routes each endpoint to the right host and sends the key in a header only', async () => {
    const { client, calls } = setup(() => json({ entries: [] }));
    await client.getLeague('EUW1', 'CHALLENGER');
    await client.getMatchIds('EUW1', 'fake-puuid', { startTime: 1700000000 });
    await client.getMasteries('VN2', 'fake-puuid', PRIORITY.DAILY_REFRESH);
    await client.getMatch('VN2', 'VN2_123');
    const urls = calls.map((c) => c.url);
    expect(urls[0]).toBe(
      'https://euw1.api.riotgames.com/lol/league/v4/challengerleagues/by-queue/RANKED_SOLO_5x5',
    );
    expect(urls[1]).toStartWith(
      'https://europe.api.riotgames.com/lol/match/v5/matches/by-puuid/fake-puuid/ids?',
    );
    expect(urls[1]).toContain('queue=420');
    expect(urls[1]).toContain('type=ranked');
    expect(urls[1]).toContain('startTime=1700000000');
    expect(urls[2]).toStartWith('https://vn2.api.riotgames.com/lol/champion-mastery/v4/');
    expect(urls[3]).toStartWith('https://sea.api.riotgames.com/lol/match/v5/matches/VN2_123');
    for (const c of calls) {
      expect(c.url).not.toContain(KEY);
      expect((c.init.headers as Record<string, string>)['X-Riot-Token']).toBe(KEY);
    }
    expect(client.requestsFor('EUW1')).toBe(2);
  });

  test('a listing of every ranked queue sends no queue', async () => {
    const { client, calls } = setup(() => json([]));
    await client.getMatchIds('EUW1', 'fake-puuid', { queue: null, count: 20 });
    const url = new URL(calls[0]?.url ?? '');
    expect(url.searchParams.get('queue')).toBeNull();
    expect(url.searchParams.get('type')).toBe('ranked');
    expect(url.searchParams.get('count')).toBe('20');
  });

  test('puuids never reach an error message or a log line', async () => {
    const puuid = 'fake-puuid/with+special=chars';
    const encoded = encodeURIComponent(puuid);
    const lines: string[] = [];
    const log = createLogger('debug', {}, (line) => lines.push(line));
    const errors: Error[] = [];
    const call = async (status: number | 'network', run: (c: RiotClient) => Promise<unknown>) => {
      const clock = new FakeClock();
      const client = new RiotClient({
        apiKey: KEY,
        clock,
        log,
        limiter: { marginMs: 0 },
        fetch: async (url) => {
          if (status === 'network') throw new TypeError(`Unable to connect: ${url}`);
          return new Response('', { status });
        },
      });
      const done = run(client).catch((e: Error) => errors.push(e));
      for (let i = 0; i < 10; i++) await clock.advance(10_000);
      await done;
    };
    await call(400, (c) => c.getMatchIds('EUW1', puuid, {}));
    await call(400, (c) => c.getMasteries('EUW1', puuid, PRIORITY.DAILY_REFRESH));
    await call(503, (c) => c.getMasteries('EUW1', puuid, PRIORITY.DAILY_REFRESH));
    await call(403, (c) => c.getLeagueEntries('EUW1', puuid, PRIORITY.ENRICHMENT));
    await call('network', (c) => c.getMasteries('EUW1', puuid, PRIORITY.DAILY_REFRESH));
    await call(403, (c) => c.getActiveGame('EUW1', puuid, PRIORITY.LOBBY));
    expect(errors).toHaveLength(6);
    expect(errors[0]).toBeInstanceOf(RiotHttpError);
    expect((errors[0] as RiotHttpError).path).toStartWith(
      '/lol/match/v5/matches/by-puuid/<puuid>/ids?',
    );
    expect(errors[0]?.message).toContain('by-puuid/<puuid>/ids');
    expect(errors[4]).toBeInstanceOf(RiotNetworkError);
    expect(errors[4]?.message).toContain(
      '/lol/champion-mastery/v4/champion-masteries/by-puuid/<puuid>',
    );
    expect(lines.length).toBeGreaterThan(0);
    for (const text of [
      ...errors.map((e) => `${e.message} ${(e as RiotHttpError).path}`),
      ...lines,
    ]) {
      expect(text).not.toContain(puuid);
      expect(text).not.toContain(encoded);
    }
  });

  test('lobby lookups: account-v1 on the regional host (asia for VN2), spectator-v5 on the platform host', async () => {
    const { client, calls } = setup((url) =>
      url.includes('/accounts/')
        ? json({ puuid: 'fake-api-puuid', gameName: 'Fake Name', tagLine: 'EUW' })
        : json({ gameId: 42, mapId: 11, gameQueueConfigId: 420, participants: [] }),
    );
    const account = await client.getAccountByRiotId('EUW1', 'Fake Name', 'EUW', PRIORITY.LOBBY);
    expect(account?.puuid).toBe('fake-api-puuid');
    await client.getAccountByRiotId('VN2', 'Fake/Name', 'VN2', PRIORITY.LOBBY);
    await client.getAccountByPuuid('EUW1', 'fake-api-puuid', PRIORITY.LOBBY);
    const game = await client.getActiveGame('EUW1', 'fake-api-puuid', PRIORITY.LOBBY);
    expect(game?.gameId).toBe(42);
    expect(calls.map((c) => c.url)).toEqual([
      'https://europe.api.riotgames.com/riot/account/v1/accounts/by-riot-id/Fake%20Name/EUW',
      'https://asia.api.riotgames.com/riot/account/v1/accounts/by-riot-id/Fake%2FName/VN2',
      'https://europe.api.riotgames.com/riot/account/v1/accounts/by-puuid/fake-api-puuid',
      'https://euw1.api.riotgames.com/lol/spectator/v5/active-games/by-summoner/fake-api-puuid',
    ]);
  });

  test('a player not in a game: spectator-v5 answers 404, the client null', async () => {
    const { client } = setup(() => new Response('', { status: 404 }));
    expect(await client.getActiveGame('EUW1', 'fake-api-puuid', PRIORITY.LOBBY)).toBeNull();
    expect(await client.getAccountByRiotId('EUW1', 'Nobody', 'NONE', PRIORITY.LOBBY)).toBeNull();
  });

  test('redactPuuid removes the raw and the URL-encoded puuid', () => {
    const puuid = 'fake-puuid/with+special=chars';
    const encoded = encodeURIComponent(puuid);
    expect(redactPuuid(`HTTP 400 (/by-puuid/${encoded}) for ${puuid}`, puuid)).toBe(
      'HTTP 400 (/by-puuid/<puuid>) for <puuid>',
    );
    expect(redactPuuid('nothing to hide', puuid)).toBe('nothing to hide');
  });

  test('redactRiotId removes everything up to the next whitespace, keeping the closing parenthesis', () => {
    expect(redactRiotId("HTTP 500 (/riot/account/v1/accounts/by-riot-id/Fake)Na(me'!/T)G)")).toBe(
      'HTTP 500 (/riot/account/v1/accounts/by-riot-id/<riot-id>)',
    );
    expect(redactRiotId('/riot/account/v1/accounts/by-riot-id/Fake%20Name/EUW')).toBe(
      '/riot/account/v1/accounts/by-riot-id/<riot-id>',
    );
    expect(
      redactRiotId(
        'Unable to connect: https://europe.api.riotgames.com/riot/account/v1/accounts/by-riot-id/Fake)Name/T)G then more words',
      ),
    ).toBe(
      'Unable to connect: https://europe.api.riotgames.com/riot/account/v1/accounts/by-riot-id/<riot-id> then more words',
    );
    expect(redactRiotId('(by-riot-id/Fake/ONE) and (by-riot-id/Other)Fake/TWO)')).toBe(
      '(by-riot-id/<riot-id>) and (by-riot-id/<riot-id>)',
    );
    expect(redactRiotId('nothing to hide')).toBe('nothing to hide');
  });

  test('a Riot ID holding characters URLs leave as they are is redacted whole', async () => {
    const lines: string[] = [];
    const lookup = async (fail: 'http' | 'network') => {
      const clock = new FakeClock();
      const client = new RiotClient({
        apiKey: KEY,
        clock,
        log: createLogger('debug', {}, (line) => lines.push(line)),
        limiter: { marginMs: 0 },
        fetch: async (url) => {
          if (fail === 'network') throw new TypeError(`Unable to connect: ${url}`);
          return new Response('', { status: 500 });
        },
      });
      let error: unknown;
      const done = client
        .getAccountByRiotId('EUW1', "Fake)Na(me'!", 'T)G', PRIORITY.LOBBY)
        .catch((e) => {
          error = e;
        });
      for (let i = 0; i < 10; i++) await clock.advance(10_000);
      await done;
      return error as RiotHttpError | RiotNetworkError;
    };
    const http = await lookup('http');
    const network = await lookup('network');
    expect(http).toBeInstanceOf(RiotHttpError);
    expect(http.message).toEndWith('by-riot-id/<riot-id>)');
    expect(network).toBeInstanceOf(RiotNetworkError);
    expect(network.message).toContain('by-riot-id/<riot-id>');
    expect(lines.length).toBeGreaterThan(0);
    for (const text of [http.message, http.path, network.message, network.path, ...lines]) {
      for (const part of ['Na(me', "me'", 'T)G', 'Fake']) expect(text).not.toContain(part);
    }
  });

  test('the Riot ID of an account lookup never reaches an error message or a log line', async () => {
    const lines: string[] = [];
    const urls: string[] = [];
    const lookup = async (fail: 'http' | 'network') => {
      const clock = new FakeClock();
      const client = new RiotClient({
        apiKey: KEY,
        clock,
        log: createLogger('debug', {}, (line) => lines.push(line)),
        limiter: { marginMs: 0 },
        fetch: async (url) => {
          urls.push(url);
          if (fail === 'network') throw new TypeError(`Unable to connect: ${url}`);
          return new Response('', { status: 500 });
        },
      });
      let error: unknown;
      const done = client
        .getAccountByRiotId('EUW1', 'Fake Name', 'EUW', PRIORITY.LOBBY)
        .catch((e) => {
          error = e;
        });
      for (let i = 0; i < 10; i++) await clock.advance(10_000);
      await done;
      return error as Error;
    };
    const http = await lookup('http');
    const network = await lookup('network');
    expect(http).toBeInstanceOf(RiotHttpError);
    expect((http as RiotHttpError).status).toBe(500);
    expect((http as RiotHttpError).path).toBe('/riot/account/v1/accounts/by-riot-id/<riot-id>');
    expect(network).toBeInstanceOf(RiotNetworkError);
    expect((network as RiotNetworkError).path).toContain('by-riot-id/<riot-id>');
    // The request itself still asks for the real account.
    expect(urls[0]).toBe(
      'https://europe.api.riotgames.com/riot/account/v1/accounts/by-riot-id/Fake%20Name/EUW',
    );
    expect(lines.length).toBeGreaterThan(0);
    for (const error of [http, network]) {
      expect(error.message).toContain('by-riot-id/<riot-id>');
    }
    for (const text of [
      http.message,
      (http as RiotHttpError).path,
      network.message,
      (network as RiotNetworkError).path,
      ...lines,
    ]) {
      expect(text).not.toContain('Fake');
      expect(text).not.toContain('EUW');
    }
  });

  test('404 resolves to null', async () => {
    const { client } = setup(() => new Response('{}', { status: 404 }));
    expect(await client.getMatch('EUW1', 'EUW1_1')).toBeNull();
  });

  test('429 with Retry-After blocks the host, then retries', async () => {
    let n = 0;
    const { client, clock, calls } = setup(() =>
      n++ === 0
        ? new Response('', {
            status: 429,
            headers: { 'retry-after': '3', 'x-rate-limit-type': 'application' },
          })
        : json({ ok: true }),
    );
    let result: unknown;
    client.getMatch('EUW1', 'EUW1_1').then((r) => {
      result = r;
    });
    // Another request on the same host must also wait for the block.
    let other: unknown;
    client.getTimeline('EUW1', 'EUW1_1').then((r) => {
      other = r;
    });
    await flushMicrotasks(50);
    expect(calls).toHaveLength(2);
    await clock.advance(2999);
    expect(result).toBeUndefined();
    await clock.advance(1);
    await flushMicrotasks(50);
    expect(result).toEqual({ ok: true });
    expect(other).toEqual({ ok: true });
    expect(client.hostStats()[0]?.rateLimited).toBe(1);
  });

  test('429 without Retry-After (service limit) backs off exponentially', async () => {
    let n = 0;
    const { client, clock, calls } = setup(() =>
      n++ < 2 ? new Response('', { status: 429 }) : json([]),
    );
    let done = false;
    client.getMatch('EUW1', 'EUW1_1').then(() => {
      done = true;
    });
    await flushMicrotasks(50);
    expect(calls).toHaveLength(1);
    await clock.advance(1000);
    await flushMicrotasks(50);
    expect(calls).toHaveLength(2);
    await clock.advance(1999);
    expect(calls).toHaveLength(2);
    await clock.advance(1);
    await flushMicrotasks(50);
    expect(calls).toHaveLength(3);
    expect(done).toBe(true);
  });

  test('5xx is retried with backoff, then fails', async () => {
    const { client, clock, calls } = setup(() => new Response('', { status: 503 }));
    let error: unknown;
    client.getMatch('EUW1', 'EUW1_1').catch((e) => {
      error = e;
    });
    for (let i = 0; i < 10; i++) await clock.advance(10_000);
    expect(calls).toHaveLength(5);
    expect(error).toBeInstanceOf(RiotHttpError);
    expect((error as RiotHttpError).status).toBe(503);
  });

  test('network errors are retried, then fail as RiotNetworkError', async () => {
    const { client, clock, calls } = setup(() => {
      throw new TypeError('fetch failed');
    });
    let error: unknown;
    client.getMatch('EUW1', 'EUW1_1').catch((e) => {
      error = e;
    });
    for (let i = 0; i < 10; i++) await clock.advance(10_000);
    expect(calls).toHaveLength(5);
    expect(error).toBeInstanceOf(RiotNetworkError);
    expect((error as Error).message).toContain('fetch failed');
  });

  test('a body that breaks while it is read is retried like a failed fetch', async () => {
    const broken = () =>
      new Response(
        new ReadableStream({
          pull(c) {
            c.error(new TypeError('connection reset'));
          },
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    let n = 0;
    const { client, clock, calls } = setup(() => (n++ === 0 ? broken() : json({ fine: 2 })));
    let result: unknown;
    client.getMatch('EUW1', 'EUW1_1').then((r) => {
      result = r;
    });
    await clock.advance(1000);
    await flushMicrotasks(50);
    expect(result).toEqual({ fine: 2 });
    expect(calls).toHaveLength(2);
  });

  test('a truncated body every time fails as a transient RiotNetworkError after the retries', async () => {
    const { client, clock, calls } = setup(
      () => new Response('{"metadata":{"matchId":', { status: 200 }),
    );
    let error: unknown;
    client.getMatch('EUW1', 'EUW1_1').catch((e) => {
      error = e;
    });
    for (let i = 0; i < 10; i++) await clock.advance(10_000);
    expect(calls).toHaveLength(5);
    expect(error).toBeInstanceOf(RiotNetworkError);
    expect(classifyError(error)).toBe('transient');
  });

  test('a truncated body of a request about a player does not show their puuid', async () => {
    const puuid = 'fake-puuid/with+special=chars';
    const lines: string[] = [];
    const clock = new FakeClock();
    const client = new RiotClient({
      apiKey: KEY,
      clock,
      log: createLogger('debug', {}, (line) => lines.push(line)),
      limiter: { marginMs: 0 },
      fetch: async () => new Response('[{"puuid":', { status: 200 }),
    });
    let error: unknown;
    client.getMasteries('EUW1', puuid, PRIORITY.DAILY_REFRESH).catch((e) => {
      error = e;
    });
    for (let i = 0; i < 10; i++) await clock.advance(10_000);
    expect(error).toBeInstanceOf(RiotNetworkError);
    expect((error as Error).message).toContain('by-puuid/<puuid>');
    expect(lines.length).toBeGreaterThan(0);
    for (const text of [(error as Error).message, ...lines]) {
      expect(text).not.toContain(puuid);
      expect(text).not.toContain(encodeURIComponent(puuid));
    }
  });

  test('5xx then success', async () => {
    let n = 0;
    const { client, clock } = setup(() =>
      n++ === 0 ? new Response('', { status: 500 }) : json({ fine: 1 }),
    );
    let result: unknown;
    client.getMatch('EUW1', 'EUW1_1').then((r) => {
      result = r;
    });
    await clock.advance(1000);
    await flushMicrotasks(50);
    expect(result).toEqual({ fine: 1 });
  });

  test('403 is an auth error and is not retried', async () => {
    const { client, calls } = setup(() => new Response('', { status: 403 }));
    await expect(client.getMatch('EUW1', 'EUW1_1')).rejects.toBeInstanceOf(RiotAuthError);
    expect(calls).toHaveLength(1);
  });

  test('adapts to rate-limit headers', async () => {
    const { client, clock, calls } = setup(() =>
      json([], { 'x-app-rate-limit': '1:5', 'x-app-rate-limit-count': '1:5' }),
    );
    await client.getMasteries('EUW1', 'p', PRIORITY.ENRICHMENT);
    client.getMasteries('EUW1', 'p', PRIORITY.ENRICHMENT);
    await flushMicrotasks(50);
    expect(calls).toHaveLength(1);
    await clock.advance(5000);
    await flushMicrotasks(50);
    expect(calls).toHaveLength(2);
  });

  test('waiting requests go out by priority', async () => {
    const { client, clock, calls } = setup(() => json([]), { appLimit: '1:1' });
    await client.getMasteries('EUW1', 'first', PRIORITY.ENRICHMENT);
    client.getMasteries('EUW1', 'enrich', PRIORITY.ENRICHMENT);
    client.getLeagueEntries('EUW1', 'daily', PRIORITY.DAILY_REFRESH);
    client.getLeague('EUW1', 'GRANDMASTER');
    for (let i = 0; i < 4; i++) await clock.advance(1000);
    expect(calls.map((c) => c.url.split('/').slice(-1)[0])).toEqual([
      'first',
      'RANKED_SOLO_5x5',
      'daily',
      'enrich',
    ]);
  });

  test('match host: the three tiers in order, listings before matches for the tracked players', async () => {
    const { client, clock, calls } = setup(() => json([]), { appLimit: '1:1' });
    await client.getMatch('EUW1', 'EUW1_1');
    // Asked for in the reverse order.
    client.getMatch('EUW1', 'EUW1_11', undefined, PRIORITY.DIAMOND_ONE_MATCH);
    client.getMatchIds('EUW1', 'diamond-one', { priority: PRIORITY.DIAMOND_ONE_MATCH_IDS });
    client.getMatch('EUW1', 'EUW1_9', undefined, PRIORITY.DIAMOND_MATCH);
    client.getMatchIds('EUW1', 'diamond', { priority: PRIORITY.DIAMOND_MATCH_IDS });
    client.getMatchIds('EUW1', 'outside', { priority: PRIORITY.EXTRA_MATCH_IDS });
    client.getMatch('EUW1', 'EUW1_5', undefined, PRIORITY.EXTRA_MATCH);
    client.getTimeline('EUW1', 'EUW1_2');
    client.getMatch('EUW1', 'EUW1_3');
    // A history game's timeline goes with its match, above the crawl.
    client.getTimeline('EUW1', 'EUW1_4', undefined, PRIORITY.HISTORY);
    client.getMatchIds('EUW1', 'apex', {});
    for (let i = 0; i < 10; i++) await clock.advance(1000);
    expect(calls.map((c) => c.url.split('/matches/')[1]?.split('?')[0])).toEqual([
      'EUW1_1',
      'EUW1_4/timeline',
      'by-puuid/apex/ids',
      'EUW1_2/timeline',
      'EUW1_3',
      'EUW1_5',
      'by-puuid/outside/ids',
      // The Diamond players seen in a Master+ game, then the other Diamond I players.
      'by-puuid/diamond/ids',
      'EUW1_9',
      'by-puuid/diamond-one/ids',
      'EUW1_11',
    ]);
  });

  test('platform host: lobby lookups, ladder lists, Diamond pages, mastery refresh, enrichment, checks of outside Masters', async () => {
    const { client, clock, calls } = setup(() => json([]), { appLimit: '1:1' });
    await client.getMasteries('EUW1', 'first', PRIORITY.ENRICHMENT);
    // Asked for in the reverse order.
    client.getLeagueEntries('EUW1', 'enrich-rank', PRIORITY.ENRICHMENT);
    client.getMasteries('EUW1', 'refresh', PRIORITY.DAILY_REFRESH);
    client.getLeagueEntries('EUW1', 'outside-check', PRIORITY.OUTSIDE_MASTER_CHECK);
    client.getDiamondEntries('EUW1', 'I', 1);
    client.getLeague('EUW1', 'MASTER');
    // A list and a page asked for later still go before what was already waiting.
    client.getLeague('EUW1', 'CHALLENGER');
    client.getDiamondEntries('EUW1', 'I', 2);
    // A lobby player's rank goes before all of them.
    client.getLeagueEntries('EUW1', 'lobby-player', PRIORITY.LOBBY);
    for (let i = 0; i < 8; i++) await clock.advance(1000);
    expect(calls.map((c) => c.url.split('/').slice(-1)[0])).toEqual([
      'first',
      'lobby-player',
      'RANKED_SOLO_5x5',
      'RANKED_SOLO_5x5',
      'I?page=1',
      'I?page=2',
      'refresh',
      'enrich-rank',
      'outside-check',
    ]);
  });

  test('a Diamond division page is asked on the platform host, by division and page', async () => {
    const { client, calls } = setup(() => json([]));
    expect(await client.getDiamondEntries('KR', 'II', 3)).toEqual([]);
    expect(calls.map((c) => c.url)).toEqual([
      'https://kr.api.riotgames.com/lol/league/v4/entries/RANKED_SOLO_5x5/DIAMOND/II?page=3',
    ]);
  });

  test('a missing Diamond page is an error, not the end of the division', async () => {
    const { client } = setup(() => new Response('{}', { status: 404 }));
    await expect(client.getDiamondEntries('KR', 'I', 1)).rejects.toThrow(RiotHttpError);
  });

  test('Diamond pages go out after the apex ladders and before masteries and rank lookups', async () => {
    const { client, clock, calls } = setup(() => json([]), { appLimit: '1:1' });
    await client.getMasteries('EUW1', 'first', PRIORITY.ENRICHMENT);
    client.getMasteries('EUW1', 'enrich', PRIORITY.ENRICHMENT);
    client.getMasteries('EUW1', 'daily', PRIORITY.DAILY_REFRESH);
    client.getDiamondEntries('EUW1', 'I', 1);
    client.getLeague('EUW1', 'MASTER');
    for (let i = 0; i < 5; i++) await clock.advance(1000);
    expect(calls.map((c) => c.url.split('/').slice(-1)[0])).toEqual([
      'first',
      'RANKED_SOLO_5x5',
      'I?page=1',
      'daily',
      'enrich',
    ]);
  });

  describe('answers counted for the metrics', () => {
    test('each try: its status by host, or network', async () => {
      let n = 0;
      const { client, clock, answers } = setup(() => {
        n++;
        if (n === 1) throw new TypeError('fetch failed');
        if (n === 2) return new Response('', { status: 503 });
        if (n === 3) return new Response('', { status: 429, headers: { 'retry-after': '1' } });
        return json({ fine: 1 });
      });
      let result: unknown;
      client.getMatch('EUW1', 'EUW1_1').then((r) => {
        result = r;
      });
      // The first try failing on the way, the host's warm-up probe waits 20 s before the next.
      for (let i = 0; i < 10; i++) await clock.advance(10_000);
      await flushMicrotasks(50);
      expect(result).toEqual({ fine: 1 });
      expect(answers).toEqual([
        'europe.api.riotgames.com network',
        'europe.api.riotgames.com 5xx',
        'europe.api.riotgames.com 429',
        'europe.api.riotgames.com 200',
      ]);
    });

    test('404 and 403 on the platform host', async () => {
      const { client, answers } = setup((url) =>
        url.includes('active-games')
          ? new Response('', { status: 404 })
          : new Response('', { status: 403 }),
      );
      expect(await client.getActiveGame('EUW1', 'fake-puuid', PRIORITY.LOBBY)).toBeNull();
      await expect(client.getMatch('EUW1', 'EUW1_1')).rejects.toBeInstanceOf(RiotAuthError);
      expect(answers).toEqual(['euw1.api.riotgames.com 404', 'europe.api.riotgames.com 403']);
    });

    test('the labels are bounded', () => {
      expect([200, 404, 429, 401, 403].map(riotStatusLabel)).toEqual([
        '200',
        '404',
        '429',
        '401',
        '403',
      ]);
      expect([204, 400, 418, 500, 503, 504].map(riotStatusLabel)).toEqual([
        '2xx',
        '4xx',
        '4xx',
        '5xx',
        '5xx',
        '5xx',
      ]);
    });
  });
});

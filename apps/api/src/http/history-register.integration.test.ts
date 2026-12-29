/**
 * POST /history/register and the `sync` block of GET /history/... against a real Postgres (the
 * worker's part is played by the database functions it uses). Needs DATABASE_URL_TEST; uses its
 * own database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  createDb,
  type Db,
  finishHistoryRegistration,
  type ParsedHistoryMatch,
  registerAppUser,
  storeHistoryMatch,
  storeRankSnapshots,
  touchWorkerStatus,
} from '@pick-league/db';
import {
  type HistoryRanksResponse,
  type HistoryRegisterResponse,
  type HistoryResponse,
  type LobbyResponse,
  POSITIONS,
} from '@pick-league/shared';
import { silentLogger } from '../logger.ts';
import { resetApiTestDb, withDatabase } from '../testing/seed.ts';
import { createApp } from './app.ts';
import { TtlCache } from './cache.ts';

const BASE_URL = process.env.DATABASE_URL_TEST;
const URL_ = BASE_URL ? withDatabase(BASE_URL, 'pickleague_api_history_register') : undefined;

const ME = 'fake-api-puuid-me';
const MIN = 60_000;
const IP = '203.0.113.7';

function game(n: number): ParsedHistoryMatch {
  const matchId = `EUW1_${7_300_000_000 + n}`;
  return {
    match: {
      matchId,
      platform: 'EUW1',
      gameId: 7_300_000_000 + n,
      queueId: 420,
      startedAt: new Date(Date.now() - n * 60 * MIN),
      durationS: 1800,
      gameVersion: '16.23.841.8428',
      remake: false,
    },
    participants: Array.from({ length: 10 }, (_, i) => ({
      participantId: i + 1,
      puuid: i === 0 ? ME : `fake-api-puuid-${n}-${i + 1}`,
      gameName: i === 0 ? 'Fake Me' : `Fake Player ${i + 1}`,
      tagLine: 'TEST',
      teamId: i < 5 ? 100 : 200,
      win: i < 5,
      championId: 10 + i,
      position: POSITIONS[i % 5] ?? null,
      champLevel: 14,
      spell1Id: 4,
      spell2Id: 14,
      keystoneId: 8010,
      primaryStyleId: 8000,
      subStyleId: 8400,
      items: [3078, 0, 0, 0, 0, 0, 3340],
      kills: 1,
      deaths: 2,
      assists: 3,
      damageToChampions: 1000,
      goldEarned: 9000,
      cs: 150,
      visionScore: 20,
      wardsPlaced: 9,
      wardsKilled: 3,
      controlWardsPlaced: 2,
      controlWardsBought: 2,
      impactStats: null,
    })),
  };
}

describe.skipIf(!URL_)('POST /history/register and the sync block (Postgres)', () => {
  let db: Db;
  let app: ReturnType<typeof createApp>;

  const post = async <T>(path: string, payload: unknown, ip = IP) => {
    const res = await app.request(path, {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    });
    return { status: res.status, json: (await res.json()) as T };
  };
  const get = async <T>(path: string) => {
    const res = await app.request(path, { headers: { 'x-forwarded-for': IP } });
    return { status: res.status, json: (await res.json()) as T };
  };
  const register = (gameName = 'Fake Me', ip = IP, platform = 'EUW1') =>
    post<HistoryRegisterResponse>(
      '/history/register',
      { platform, me: { gameName, tagLine: 'TEST' } },
      ip,
    );
  const user = async () =>
    (
      await db<
        {
          next_rank_poll_at: Date;
          history_sync_at: Date | null;
          refresh_asked_at: Date | null;
          season_asked_at: Date | null;
          season_next_at: Date | null;
        }[]
      >`SELECT next_rank_poll_at, history_sync_at, refresh_asked_at, season_asked_at, season_next_at
        FROM app_users WHERE puuid = ${ME}`
    )[0];
  /** What the worker does: the user registered, their first 20 games listed. */
  const registered = async (opts: { seasonDone: boolean }) => {
    await registerAppUser(
      db,
      { puuid: ME, platform: 'EUW1', gameName: 'Fake Me', tagLine: 'TEST' },
      new Date(),
      new Date(Date.now() + 30 * MIN),
    );
    await db`
      UPDATE app_users SET backfilled_at = now(), matches_synced_until = now(),
        season_done_at = ${opts.seasonDone ? new Date() : null}
      WHERE puuid = ${ME}`;
  };

  beforeAll(async () => {
    await resetApiTestDb(URL_);
    db = createDb(URL_ as string, { max: 4 });
  });

  beforeEach(async () => {
    await db`TRUNCATE app_users, lobby_lookups, history_registrations, rank_snapshots,
      history_matches, worker_status CASCADE`;
    await touchWorkerStatus(db, 'EUW1', new Date());
    app = createApp({
      db,
      cache: new TtlCache(60_000),
      limiter: null,
      log: silentLogger,
      trustProxy: true,
    });
  });

  afterAll(async () => {
    await db?.end();
  });

  test('a new Riot ID is queued once; the reads stay 404 until the worker registered it', async () => {
    for (let i = 0; i < 3; i++) {
      expect((await register()).json).toEqual({
        status: 'pending',
        sync: { state: 'registering', games: 0, seasonGames: null },
      });
    }
    const rows = await db`SELECT game_name, status, ip_hash FROM history_registrations`;
    expect(rows).toHaveLength(1);
    expect(rows[0]?.ip_hash).toMatch(/^[0-9a-f]{32}$/);
    expect(rows[0]?.ip_hash).not.toContain(IP);
    expect((await get('/history/EUW1/Fake%20Me/TEST')).status).toBe(404);

    await registered({ seasonDone: false });
    await finishHistoryRegistration(
      db,
      { platform: 'EUW1', gameName: 'Fake Me', tagLine: 'TEST' },
      'registered',
    );
    const { json } = await register();
    expect(json.status).toBe('registered');
  });

  test('an unknown Riot ID is failed; a platform without a worker is unsupported', async () => {
    await register('Nobody');
    await finishHistoryRegistration(
      db,
      { platform: 'EUW1', gameName: 'Nobody', tagLine: 'TEST' },
      'failed',
      'not_found: no account with this Riot ID',
    );
    expect((await register('Nobody')).json).toEqual({ status: 'failed', sync: null });
    expect((await register('Fake Me', IP, 'KR')).json).toEqual({
      status: 'unsupported',
      sync: null,
    });
    const [row] = await db`SELECT count(*)::int AS n FROM history_registrations`;
    expect(row?.n).toBe(1);
  });

  test('an IP brings at most 3 new Riot IDs a day, lobby lookups and registrations together', async () => {
    for (const [i, gameName] of ['Fake Smurf 1', 'Fake Smurf 2'].entries()) {
      const lobby = await post<LobbyResponse>('/lobby', {
        platform: 'EUW1',
        gameId: i + 1,
        me: { gameName, tagLine: 'TEST' },
        players: [{ championId: 1, team: 'ally' }],
      });
      expect(lobby.json.status).toBe('finding');
    }
    expect((await register('Fake Smurf 3')).json.status).toBe('pending');
    // A Riot ID it brought already is fine.
    expect((await register('fake smurf 1')).json.status).toBe('pending');
    expect((await register('Fake Smurf 4')).json).toEqual({ status: 'refused', sync: null });
    const lobby = await post<LobbyResponse>('/lobby', {
      platform: 'EUW1',
      gameId: 9,
      me: { gameName: 'Fake Smurf 5', tagLine: 'TEST' },
      players: [{ championId: 1, team: 'ally' }],
    });
    expect(lobby.json.status).toBe('refused');
    // Another IP is not concerned; a registered user is never refused.
    expect((await register('Fake Smurf 4', '198.51.100.9')).json.status).toBe('pending');
    await registered({ seasonDone: true });
    expect((await register('Fake Me')).json.status).toBe('registered');
  });

  test('a registered user opening the tab makes a rank poll and a listing due, once per 5 minutes', async () => {
    await registered({ seasonDone: true });
    const first = await register();
    expect(first.json).toMatchObject({ status: 'registered', sync: { state: 'updating' } });
    const after = await user();
    expect(after?.next_rank_poll_at.getTime()).toBeLessThanOrEqual(Date.now());
    expect(after?.history_sync_at).not.toBeNull();

    // What the worker does: the poll and the listing ran.
    await db`
      UPDATE app_users SET next_rank_poll_at = now() + interval '30 minutes',
        history_sync_at = NULL WHERE puuid = ${ME}`;
    const again = await register();
    expect(again.json).toMatchObject({ status: 'registered', sync: { state: 'done' } });
    expect((await user())?.history_sync_at).toBeNull();

    // Five minutes later: due again.
    await db`
      UPDATE app_users SET refresh_asked_at = now() - interval '6 minutes' WHERE puuid = ${ME}`;
    expect((await register()).json.sync?.state).toBe('updating');
  });

  test('the sync block follows the worker; only a finished sync is cached', async () => {
    await registered({ seasonDone: false });
    await db`UPDATE app_users SET backfilled_at = NULL WHERE puuid = ${ME}`;
    const path = '/history/EUW1/Fake%20Me/TEST';
    expect((await get<HistoryResponse>(path)).json.sync).toEqual({
      state: 'first_page',
      games: 0,
      seasonGames: null,
    });
    await storeHistoryMatch(db, game(1), ME);
    await db`UPDATE app_users SET backfilled_at = now() WHERE puuid = ${ME}`;
    await storeRankSnapshots(db, ME, new Date(), 'register', [
      {
        queue: 420,
        rank: { tier: 'GOLD', division: 2, lp: 10, wins: 30, losses: 20 },
        mode: 'always',
      },
      {
        queue: 440,
        rank: { tier: 'SILVER', division: 1, lp: 5, wins: 3, losses: 2 },
        mode: 'always',
      },
    ]);
    // Not cached while syncing: the next read shows the progress.
    const seasonal = await get<HistoryResponse>(path);
    expect(seasonal.json.sync).toEqual({ state: 'season', games: 1, seasonGames: 55 });
    expect(seasonal.json.games).toHaveLength(1);
    expect((await get<HistoryRanksResponse>(`${path}/ranks`)).json.sync.state).toBe('season');

    await db`UPDATE app_users SET season_done_at = now() WHERE puuid = ${ME}`;
    expect((await get<HistoryResponse>(path)).json.sync.state).toBe('done');
    // Done: cached, until a refresh from the tab drops it.
    await storeHistoryMatch(db, game(2), ME);
    expect((await get<HistoryResponse>(path)).json.games).toHaveLength(1);
    await register();
    const fresh = await get<HistoryResponse>(path);
    expect(fresh.json.games).toHaveLength(2);
    expect(fresh.json.sync.state).toBe('updating');
  });

  test('a page past the last stored game during the season backfill makes the next page due, throttled', async () => {
    await registered({ seasonDone: false });
    await db`UPDATE app_users SET season_next_at = now() + interval '10 minutes' WHERE puuid = ${ME}`;
    await storeHistoryMatch(db, game(1), ME);
    await storeHistoryMatch(db, game(2), ME);
    const path = '/history/EUW1/Fake%20Me/TEST';

    // A first page, and a page that still has games after it: nothing asked.
    await get(`${path}?limit=1`);
    expect((await user())?.season_asked_at).toBeNull();
    await get(path);
    expect((await user())?.season_asked_at).toBeNull();

    const end = await get<HistoryResponse>(`${path}?before=${game(2).match.matchId}`);
    expect(end.json).toMatchObject({ games: [], nextBefore: null, sync: { state: 'season' } });
    const asked = await user();
    expect(asked?.season_asked_at).not.toBeNull();
    expect(asked?.season_next_at?.getTime()).toBeLessThanOrEqual(Date.now());

    // Within a minute: the same ask stays.
    await get(`${path}?before=${game(2).match.matchId}`);
    expect((await user())?.season_asked_at).toEqual(asked?.season_asked_at ?? null);

    // A finished backfill asks for nothing.
    await db`UPDATE app_users SET season_done_at = now(), season_asked_at = NULL WHERE puuid = ${ME}`;
    await get(`${path}?before=${game(2).match.matchId}`);
    expect((await user())?.season_asked_at).toBeNull();
  });

  test('invalid bodies are 400', async () => {
    for (const payload of [
      {},
      { platform: 'XX', me: { gameName: 'Fake Me', tagLine: 'TEST' } },
      { platform: 'EUW1', me: { gameName: '', tagLine: 'TEST' } },
    ]) {
      expect((await post('/history/register', payload)).status).toBe(400);
    }
  });
});

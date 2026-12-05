/**
 * POST /lobby and POST /games/ended against a real Postgres (the worker's part is played by the
 * database functions it uses). Needs DATABASE_URL_TEST; uses its own database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  createDb,
  type Db,
  storeLobbyGame,
  storeLobbyPlayerRanks,
  touchWorkerStatus,
} from '@pick-league/db';
import type {
  ApiErrorResponse,
  GameEndedResponse,
  LobbyRequest,
  LobbyResponse,
} from '@pick-league/shared';
import { silentLogger } from '../logger.ts';
import { resetApiTestDb, withDatabase } from '../testing/seed.ts';
import { createApp } from './app.ts';
import { TtlCache } from './cache.ts';

const BASE_URL = process.env.DATABASE_URL_TEST;
const URL_ = BASE_URL ? withDatabase(BASE_URL, 'pickleague_api_lobby') : undefined;

const GAME_ID = 7_000_000_001;
const ME = 'fake-api-puuid-me';
const player = (n: number) => `fake-api-puuid-${n}`;

/** The user (champion 1) and four allies on team 200, five enemies on team 100. */
const PARTICIPANTS = [
  { puuid: ME, teamId: 200, championId: 1, gameName: 'Fake Me', tagLine: 'TEST' },
  ...[2, 3, 4, 5].map((c) => ({
    puuid: player(c),
    teamId: 200,
    championId: c,
    gameName: null,
    tagLine: null,
  })),
  ...[2, 6, 7, 8, 9].map((c) => ({
    puuid: player(100 + c),
    teamId: 100,
    championId: c,
    // Another user of the app, on the other team.
    gameName: c === 6 ? 'Fake Rival' : null,
    tagLine: c === 6 ? 'TEST' : null,
  })),
];

const body = (over: Partial<LobbyRequest> = {}): LobbyRequest => ({
  platform: 'EUW1',
  gameId: GAME_ID,
  me: { gameName: 'Fake Me', tagLine: 'TEST' },
  players: [
    { championId: 1, team: 'ally' },
    { championId: 2, team: 'ally' },
    { championId: 2, team: 'enemy' },
    { championId: 6, team: 'enemy' },
    { championId: 42, team: 'enemy' },
  ],
  ...over,
});

describe.skipIf(!URL_)('POST /lobby and /games/ended (Postgres)', () => {
  let db: Db;
  let app: ReturnType<typeof createApp>;

  const post = async <T>(path: string, payload: unknown, ip = '203.0.113.7') => {
    const res = await app.request(path, {
      method: 'POST',
      body: JSON.stringify(payload),
      headers: { 'content-type': 'application/json', 'x-forwarded-for': ip },
    });
    return { status: res.status, json: (await res.json()) as T };
  };

  /** What the worker does once it found the game: players stored, the user registered. */
  const workerFindsGame = async (queueId = 420) => {
    await storeLobbyGame(
      db,
      {
        platform: 'EUW1',
        gameId: GAME_ID,
        queueId,
        participants: PARTICIPANTS,
        requester: { puuid: ME, gameName: 'Fake Me', tagLine: 'TEST' },
      },
      new Date(),
    );
  };

  beforeAll(async () => {
    await resetApiTestDb(URL_);
    db = createDb(URL_ as string, { max: 4 });
    app = createApp({
      db,
      cache: new TtlCache(60_000),
      limiter: null,
      log: silentLogger,
      trustProxy: true,
    });
  });

  beforeEach(async () => {
    await db`TRUNCATE app_users, lobby_lookups, rank_snapshots, worker_status CASCADE`;
    await touchWorkerStatus(db, 'EUW1', new Date());
  });

  afterAll(async () => {
    await db?.end();
  });

  test('a platform the worker does not run is unsupported and queues nothing', async () => {
    const { status, json } = await post<LobbyResponse>('/lobby', body({ platform: 'KR' }));
    expect(status).toBe(200);
    expect(json.status).toBe('unsupported');
    expect(json.worker).toBe('unsupported');
    expect(json.players).toHaveLength(5);
    expect(json.players.every((p) => !p.matched && p.loaded && p.rank === null)).toBe(true);
    const [row] = await db`SELECT count(*)::int AS n FROM lobby_lookups`;
    expect(row?.n).toBe(0);
    const ended = await post<GameEndedResponse>('/games/ended', {
      platform: 'KR',
      gameId: GAME_ID,
      me: body().me,
    });
    expect(ended.json.status).toBe('unsupported');
  });

  test('repeats are idempotent: one lookup, finding until the worker found the game', async () => {
    for (let i = 0; i < 3; i++) {
      const { json } = await post<LobbyResponse>('/lobby', body());
      expect(json).toEqual({
        status: 'finding',
        worker: 'ok',
        queueId: null,
        players: [0, 1, 2, 3, 4].map((index) => ({
          index,
          matched: false,
          loaded: false,
          rank: null,
        })),
      });
    }
    const rows = await db`SELECT game_name, tag_line, requester, ip_hash FROM lobby_lookups`;
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ game_name: 'Fake Me', tag_line: 'TEST', requester: null });
    // Only a hash of the IP is stored.
    expect(String(rows[0]?.ip_hash)).not.toContain('203.0.113');
    expect(String(rows[0]?.ip_hash)).toHaveLength(32);
    // Not registered before the worker found the user in a game.
    const [users] = await db`SELECT count(*)::int AS n FROM app_users`;
    expect(users?.n).toBe(0);
  });

  test('players are matched by team and champion, and answered without any id', async () => {
    await post<LobbyResponse>('/lobby', body());
    await workerFindsGame();
    await storeLobbyPlayerRanks(
      db,
      'EUW1',
      GAME_ID,
      player(2),
      {
        solo: { tier: 'DIAMOND', division: 1, lp: 75, wins: 60, losses: 40 },
        flex: null,
      },
      new Date(),
    );
    await storeLobbyPlayerRanks(
      db,
      'EUW1',
      GAME_ID,
      player(102),
      {
        solo: null,
        flex: { tier: 'MASTER', division: null, lp: 10, wins: 0, losses: 0 },
      },
      new Date(),
    );
    const { json } = await post<LobbyResponse>('/lobby', body());
    expect(json.status).toBe('found');
    expect(json.queueId).toBe(420);
    expect(json.players).toEqual([
      // The user: matched, not read yet.
      { index: 0, matched: true, loaded: false, rank: null },
      // Champion 2 is on both teams: the ally (team 200, the user's) and the enemy (team 100).
      {
        index: 1,
        matched: true,
        loaded: true,
        rank: {
          solo: { tier: 'DIAMOND', division: 1, lp: 75, wins: 60, losses: 40, winRate: 0.6 },
          flex: null,
        },
      },
      {
        index: 2,
        matched: true,
        loaded: true,
        rank: {
          solo: null,
          flex: { tier: 'MASTER', division: null, lp: 10, wins: 0, losses: 0, winRate: 0 },
        },
      },
      { index: 3, matched: true, loaded: false, rank: null },
      // Nobody plays champion 42 in this game.
      { index: 4, matched: false, loaded: true, rank: null },
    ]);
    expect(JSON.stringify(json)).not.toContain('fake-api-puuid');
  });

  test('two app users on opposite teams of one game both get their players matched', async () => {
    await post<LobbyResponse>('/lobby', body());
    await workerFindsGame();
    const solo = (lp: number) => ({
      solo: { tier: 'GOLD' as const, division: 1, lp, wins: 1, losses: 1 },
      flex: null,
    });
    // Champion 2 is on both teams: its rank says which player was matched.
    await storeLobbyPlayerRanks(db, 'EUW1', GAME_ID, player(2), solo(20), new Date());
    await storeLobbyPlayerRanks(db, 'EUW1', GAME_ID, player(102), solo(102), new Date());
    const lpOf = (r: LobbyResponse, index: number) => r.players[index]?.rank?.solo?.lp ?? null;

    // The first requester (team 200).
    const mine = await post<LobbyResponse>('/lobby', body());
    expect(lpOf(mine.json, 1)).toBe(20);
    expect(lpOf(mine.json, 2)).toBe(102);

    // The other user (team 100) asks about the same game, Riot ID in another case: the same
    // lookup, seen from their side.
    const theirs = await post<LobbyResponse>(
      '/lobby',
      body({
        me: { gameName: 'fake rival', tagLine: 'test' },
        players: [
          { championId: 6, team: 'ally' },
          { championId: 2, team: 'ally' },
          { championId: 2, team: 'enemy' },
          { championId: 1, team: 'enemy' },
        ],
      }),
      '198.51.100.9',
    );
    expect(theirs.json.status).toBe('found');
    expect(theirs.json.players.map((p) => p.matched)).toEqual([true, true, true, true]);
    expect(lpOf(theirs.json, 1)).toBe(102);
    expect(lpOf(theirs.json, 2)).toBe(20);
    const [row] = await db`SELECT count(*)::int AS n FROM lobby_lookups`;
    expect(row?.n).toBe(1);
  });

  test('a lookup Riot did not find is final for the desktop', async () => {
    await post<LobbyResponse>('/lobby', body());
    await db`UPDATE lobby_lookups SET status = 'not_found'`;
    const { json } = await post<LobbyResponse>('/lobby', body());
    expect(json.status).toBe('not_found');
    expect(json.players.every((p) => p.loaded && !p.matched)).toBe(true);
  });

  test('an IP brings at most 3 Riot IDs not registered yet a day; a registered user is never refused', async () => {
    for (let i = 1; i <= 3; i++) {
      const { json } = await post<LobbyResponse>(
        '/lobby',
        body({ gameId: i, me: { gameName: `Fake Smurf ${i}`, tagLine: 'TEST' } }),
      );
      expect(json.status).toBe('finding');
    }
    // A Riot ID it already brought is still fine (another game of it).
    const again = await post<LobbyResponse>(
      '/lobby',
      body({ gameId: 10, me: { gameName: 'fake smurf 1', tagLine: 'test' } }),
    );
    expect(again.json.status).toBe('finding');
    const fourth = await post<LobbyResponse>(
      '/lobby',
      body({ gameId: 4, me: { gameName: 'Fake Smurf 4', tagLine: 'TEST' } }),
    );
    expect(fourth.json.status).toBe('refused');
    const [row] = await db`SELECT count(*)::int AS n FROM lobby_lookups WHERE game_id = 4`;
    expect(row?.n).toBe(0);
    // Another IP is not concerned.
    const other = await post<LobbyResponse>(
      '/lobby',
      body({ gameId: 4, me: { gameName: 'Fake Smurf 4', tagLine: 'TEST' } }),
      '198.51.100.9',
    );
    expect(other.json.status).toBe('finding');
    // A registered user asks from the same IP: served.
    await post<LobbyResponse>('/lobby', body(), '198.51.100.9');
    await workerFindsGame();
    const registered = await post<LobbyResponse>('/lobby', body({ gameId: 11 }), '203.0.113.7');
    expect(registered.json.status).toBe('finding');
  });

  test("a game end is scheduled for a registered user's ranked game, once", async () => {
    const ended = () =>
      post<GameEndedResponse>('/games/ended', { platform: 'EUW1', gameId: GAME_ID, me: body().me });
    // Not registered: nothing to do.
    await post<LobbyResponse>('/lobby', body());
    expect((await ended()).json.status).toBe('ignored');
    await workerFindsGame(420);
    await db`UPDATE app_users SET last_active_at = now() - interval '20 days',
      next_rank_poll_at = now() + interval '6 hours'`;
    const before = Date.now();
    expect((await ended()).json.status).toBe('scheduled');
    const [row] = await db<{ end_requested_at: Date; next_end_check_at: Date }[]>`
      SELECT end_requested_at, next_end_check_at FROM lobby_players WHERE puuid = ${ME}`;
    const first = row?.next_end_check_at.getTime() ?? 0;
    expect(first - (row?.end_requested_at.getTime() ?? 0)).toBe(60_000);
    expect(first).toBeGreaterThanOrEqual(before + 60_000);
    // Asked again: same schedule.
    expect((await ended()).json.status).toBe('scheduled');
    const [again] = await db<{ next_end_check_at: Date }[]>`
      SELECT next_end_check_at FROM lobby_players WHERE puuid = ${ME}`;
    expect(again?.next_end_check_at.getTime()).toBe(first);
    // The request is activity: the user is polled at the active pace again.
    const [user] = await db<{ last_active_at: Date; next_rank_poll_at: Date }[]>`
      SELECT last_active_at, next_rank_poll_at FROM app_users`;
    expect(user?.last_active_at.getTime()).toBeGreaterThanOrEqual(before);
    expect(user?.next_rank_poll_at.getTime()).toBeLessThanOrEqual(Date.now() + 30 * 60_000);
  });

  test('a game end of a normal game is ignored', async () => {
    await post<LobbyResponse>('/lobby', body());
    await workerFindsGame(400);
    const { json } = await post<GameEndedResponse>('/games/ended', {
      platform: 'EUW1',
      gameId: GAME_ID,
      me: body().me,
    });
    expect(json.status).toBe('ignored');
  });

  test('invalid bodies are 400', async () => {
    const dup = await post<ApiErrorResponse>(
      '/lobby',
      body({
        players: [
          { championId: 1, team: 'ally' },
          { championId: 1, team: 'ally' },
        ],
      }),
    );
    expect(dup.status).toBe(400);
    const tooMany = await post<ApiErrorResponse>(
      '/lobby',
      body({
        players: Array.from({ length: 11 }, (_, i) => ({ championId: i + 1, team: 'ally' })),
      }),
    );
    expect(tooMany.status).toBe(400);
    const noMe = await post<ApiErrorResponse>('/games/ended', { platform: 'EUW1', gameId: 1 });
    expect(noMe.status).toBe(400);
  });
});

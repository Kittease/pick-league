/**
 * GET /history/... against a real Postgres, filled with the database functions the worker uses.
 * Needs DATABASE_URL_TEST; uses its own database.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  createDb,
  type Db,
  type ParsedHistoryMatch,
  registerAppUser,
  requestLobbyLookup,
  storeAppUserMasteries,
  storeHistoryMatch,
  storeLobbyGame,
  storeLobbyPlayerRanks,
  storeRankSnapshots,
} from '@pick-league/db';
import {
  type ApiErrorResponse,
  type HistoryChampionsResponse,
  type HistoryImpactStats,
  type HistoryRanksResponse,
  type HistoryResponse,
  type ImpactInput,
  type ImpactScore,
  POSITIONS,
} from '@pick-league/shared';
import impactExpected from '../../../../packages/shared/src/fixtures/impact-expected.json';
import { silentLogger } from '../logger.ts';
import { resetApiTestDb, withDatabase } from '../testing/seed.ts';
import { createApp } from './app.ts';
import { TtlCache } from './cache.ts';

const BASE_URL = process.env.DATABASE_URL_TEST;
const URL_ = BASE_URL ? withDatabase(BASE_URL, 'pickleague_api_history') : undefined;

const ME = 'fake-api-puuid-me';
const ALLY = 'fake-api-puuid-ally';
const MIN = 60_000;
const T0 = Date.parse('2026-12-01T12:00:00Z');
/** Game n starts n hours after T0 and lasts 30 minutes. */
const startOf = (n: number) => T0 + n * 60 * MIN;
const matchId = (n: number) => `EUW1_${7_200_000_000 + n}`;
const gameId = (n: number) => 7_200_000_000 + n;

/** Game n of the user (participant 1, team 100) with an ally (participant 2) and eight others. */
function game(n: number, queueId: 420 | 440, win: boolean): ParsedHistoryMatch {
  return {
    match: {
      matchId: matchId(n),
      platform: 'EUW1',
      gameId: gameId(n),
      queueId,
      startedAt: new Date(startOf(n)),
      durationS: 1800,
      gameVersion: '16.23.841.8428',
      remake: false,
    },
    participants: Array.from({ length: 10 }, (_, i) => {
      const id = i + 1;
      const puuid = id === 1 ? ME : id === 2 ? ALLY : `fake-api-puuid-${n}-${id}`;
      const teamId = id <= 5 ? 100 : 200;
      return {
        participantId: id,
        puuid,
        gameName: id === 1 ? 'Fake Me' : `Fake Player ${id}`,
        tagLine: 'TEST',
        teamId,
        win: teamId === 100 ? win : !win,
        championId: 10 + id,
        position: POSITIONS[(id - 1) % 5] ?? null,
        champLevel: 14,
        spell1Id: 4,
        spell2Id: 14,
        keystoneId: 8010,
        primaryStyleId: 8000,
        subStyleId: 8400,
        items: [3078, 3047, 6610, 0, 1036, 0, 3340],
        kills: id,
        deaths: 2,
        assists: 3,
        damageToChampions: 1000 * id,
        goldEarned: 9000,
        cs: 150,
        visionScore: 20,
        wardsPlaced: 9,
        wardsKilled: 3,
        controlWardsPlaced: 2,
        controlWardsBought: 2,
        impactStats: null,
      };
    }),
  };
}

/** The ten players of a scored game: what the worker stores of each, and their score and rank. */
const SCORED = impactExpected.participants as {
  participantId: number;
  stats: HistoryImpactStats;
  input: ImpactInput;
  expected: ImpactScore & { rank: number };
}[];

/** Game n with the figures of the scored game (the user is its top laner). */
function scoredGame(n: number): ParsedHistoryMatch {
  const parsed = game(n, 420, true);
  parsed.match.durationS = SCORED[0]?.input.durationS ?? 0;
  for (const p of parsed.participants) {
    const scored = SCORED.find((s) => s.participantId === p.participantId);
    if (!scored) throw new Error(`no scored player ${p.participantId}`);
    const { position, kills, deaths, assists, cs } = scored.input;
    Object.assign(p, { position, kills, deaths, assists, cs, impactStats: scored.stats });
  }
  return parsed;
}

const scoreOf = (participantId: number): ImpactScore => {
  const expected = SCORED.find((s) => s.participantId === participantId)?.expected;
  if (!expected) throw new Error(`no scored player ${participantId}`);
  return { score: expected.score, axes: expected.axes };
};

describe.skipIf(!URL_)('GET /history (Postgres)', () => {
  let db: Db;
  let app: ReturnType<typeof createApp>;

  const get = async <T>(path: string) => {
    const res = await app.request(path, { headers: { 'x-forwarded-for': '203.0.113.9' } });
    return { status: res.status, json: (await res.json()) as T };
  };

  beforeAll(async () => {
    await resetApiTestDb(URL_);
    db = createDb(URL_ as string, { max: 4 });
  });

  beforeEach(async () => {
    await db`TRUNCATE app_users, lobby_lookups, rank_snapshots, history_matches CASCADE`;
    // A fresh cache each time: the answers are kept a minute.
    app = createApp({
      db,
      cache: new TtlCache(60_000),
      limiter: null,
      log: silentLogger,
      trustProxy: true,
    });
    await registerAppUser(
      db,
      { puuid: ME, platform: 'EUW1', gameName: 'Fake Me', tagLine: 'TEST' },
      new Date(T0),
    );
  });

  afterAll(async () => {
    await db?.end();
  });

  test('a Riot ID that is not registered is a 404; an invalid one or query a 400', async () => {
    expect((await get<ApiErrorResponse>('/history/EUW1/Nobody/TEST')).status).toBe(404);
    expect((await get<ApiErrorResponse>('/history/EUW1/Nobody/TEST/ranks')).status).toBe(404);
    // The same Riot ID on another platform is another player.
    expect((await get<ApiErrorResponse>('/history/KR/Fake%20Me/TEST')).status).toBe(404);
    expect((await get<ApiErrorResponse>('/history/XX/Fake%20Me/TEST')).status).toBe(400);
    expect((await get<ApiErrorResponse>('/history/EUW1/Fake%20Me/TEST?limit=0')).status).toBe(400);
    expect((await get<ApiErrorResponse>('/history/EUW1/Fake%20Me/TEST?queue=400')).status).toBe(
      400,
    );
  });

  test("Riot IDs are matched case-insensitively and answered in Riot's spelling", async () => {
    await storeHistoryMatch(db, game(1, 420, true), ME);
    const { status, json } = await get<HistoryResponse>('/history/EUW1/fAKE%20me/test');
    expect(status).toBe(200);
    expect(json.player).toEqual({ gameName: 'Fake Me', tagLine: 'TEST', platform: 'EUW1' });
    expect(json.games.map((g) => g.matchId)).toEqual([matchId(1)]);
    const [g] = json.games;
    expect(g?.me).toMatchObject({ participantId: 1, me: true, kills: 1, championId: 11 });
    expect(g?.participants).toHaveLength(10);
    expect(g?.participants.filter((p) => p.me)).toHaveLength(1);
    expect(g).toMatchObject({ queueId: 420, durationS: 1800, win: true, remake: false });
    expect(g?.startedAt).toBe(new Date(startOf(1)).toISOString());
    // No snapshots: nothing known about the LP.
    expect(g?.lp).toEqual({
      kind: 'unknown',
      delta: null,
      games: null,
      before: null,
      after: null,
      promotion: null,
    });
    // No puuid is answered.
    expect(JSON.stringify(json)).not.toContain('fake-api-puuid');
  });

  test('pages of 20 games, newest first, and the queue filter', async () => {
    for (let n = 1; n <= 25; n++)
      await storeHistoryMatch(db, game(n, n % 5 === 0 ? 440 : 420, n % 2 === 0), ME);
    const first = await get<HistoryResponse>('/history/EUW1/Fake%20Me/TEST');
    expect(first.json.games).toHaveLength(20);
    expect(first.json.games[0]?.matchId).toBe(matchId(25));
    expect(first.json.games[19]?.matchId).toBe(matchId(6));
    expect(first.json.nextBefore).toBe(matchId(6));

    const second = await get<HistoryResponse>(
      `/history/EUW1/Fake%20Me/TEST?before=${first.json.nextBefore}`,
    );
    expect(second.json.games.map((g) => g.matchId)).toEqual([5, 4, 3, 2, 1].map(matchId));
    expect(second.json.nextBefore).toBeNull();

    const flex = await get<HistoryResponse>('/history/EUW1/Fake%20Me/TEST?queue=440&limit=3');
    expect(flex.json.games.map((g) => g.matchId)).toEqual([25, 20, 15].map(matchId));
    expect(flex.json.nextBefore).toBe(matchId(15));
    const solo = await get<HistoryResponse>('/history/EUW1/Fake%20Me/TEST?queue=420&limit=50');
    expect(solo.json.games).toHaveLength(20);
    expect(solo.json.games.every((g) => g.queueId === 420)).toBe(true);
  });

  test('each player has their rank at the time of the game, from the lobby lookup', async () => {
    await requestLobbyLookup(
      db,
      { platform: 'EUW1', gameId: gameId(1), gameName: 'Fake Me', tagLine: 'TEST', ipHash: 'x' },
      new Date(startOf(1)),
    );
    await storeLobbyGame(
      db,
      {
        platform: 'EUW1',
        gameId: gameId(1),
        queueId: 440,
        participants: [
          { puuid: ME, teamId: 100, championId: 11, gameName: 'Fake Me', tagLine: 'TEST' },
          { puuid: ALLY, teamId: 100, championId: 12, gameName: null, tagLine: null },
        ],
        requester: { puuid: ME, gameName: 'Fake Me', tagLine: 'TEST' },
      },
      new Date(startOf(1)),
    );
    await storeLobbyPlayerRanks(
      db,
      'EUW1',
      gameId(1),
      ALLY,
      {
        solo: { tier: 'DIAMOND', division: 4, lp: 10, wins: 50, losses: 50 },
        flex: { tier: 'GOLD', division: 2, lp: 54, wins: 27, losses: 23 },
      },
      new Date(startOf(1)),
    );
    await storeLobbyPlayerRanks(
      db,
      'EUW1',
      gameId(1),
      ME,
      { solo: null, flex: null },
      new Date(startOf(1)),
    );
    await storeHistoryMatch(db, game(1, 440, true), ME);

    const { json } = await get<HistoryResponse>('/history/EUW1/Fake%20Me/TEST');
    const players = json.games[0]?.participants ?? [];
    // The flex game shows the flex ranks.
    expect(players[1]?.rankAtGame).toEqual({
      tier: 'GOLD',
      division: 2,
      lp: 54,
      wins: 27,
      losses: 23,
      winRate: 0.54,
    });
    // Read, unranked then.
    expect(players[0]?.rankAtGame).toEqual({
      tier: null,
      division: null,
      lp: 0,
      wins: 0,
      losses: 0,
      winRate: 0,
    });
    // Not in the lookup: unknown.
    expect(players[2]?.rankAtGame).toBeNull();
  });

  test('the LP of each game and the rank cards come from the snapshots', async () => {
    const snap = (at: number, lp: number, wins: number, losses: number) =>
      storeRankSnapshots(db, ME, new Date(at), 'poll', [
        { queue: 420, rank: { tier: 'GOLD', division: 2, lp, wins, losses }, mode: 'always' },
      ]);
    // Game 1 between two snapshots, games 2 and 3 between the next two, game 4 after the last.
    await snap(startOf(1) + 5 * MIN, 40, 10, 10);
    await snap(startOf(1) + 40 * MIN, 61, 11, 10);
    await snap(startOf(3) + 40 * MIN, 43, 11, 12);
    for (const [n, win] of [
      [1, true],
      [2, false],
      [3, false],
      [4, true],
    ] as const) {
      await storeHistoryMatch(db, game(n, 420, win), ME);
    }

    const { json } = await get<HistoryResponse>('/history/EUW1/Fake%20Me/TEST');
    const lp = Object.fromEntries(json.games.map((g) => [g.matchId, g.lp]));
    expect(lp[matchId(1)]).toEqual({
      kind: 'exact',
      delta: 21,
      games: 1,
      before: { tier: 'GOLD', division: 2, lp: 40 },
      after: { tier: 'GOLD', division: 2, lp: 61 },
      promotion: null,
    });
    expect(lp[matchId(2)]).toMatchObject({ kind: 'combined', delta: -18, games: 2 });
    expect(lp[matchId(3)]).toMatchObject({ kind: 'combined', delta: -18, games: 2 });
    expect(lp[matchId(4)]?.kind).toBe('unknown');

    const ranks = await get<HistoryRanksResponse>('/history/EUW1/fake%20me/TEST/ranks');
    expect(ranks.status).toBe(200);
    const [solo, flex] = ranks.json.queues;
    expect(solo).toEqual({
      queueId: 420,
      current: { tier: 'GOLD', division: 2, lp: 43, wins: 11, losses: 12, winRate: 11 / 23 },
      series: [
        {
          at: new Date(startOf(1) + 30 * MIN).toISOString(),
          ladderLp: 1200 + 200 + 61,
          tier: 'GOLD',
          division: 2,
          lp: 61,
          matchId: matchId(1),
        },
        {
          at: new Date(startOf(3) + 30 * MIN).toISOString(),
          ladderLp: 1200 + 200 + 43,
          tier: 'GOLD',
          division: 2,
          lp: 43,
          matchId: matchId(3),
        },
      ],
    });
    expect(flex).toEqual({ queueId: 440, current: null, series: [] });
  });

  test("the champion stats: every game from the user's side, with the LP it shares", async () => {
    const snap = (at: number, lp: number, wins: number, losses: number) =>
      storeRankSnapshots(db, ME, new Date(at), 'poll', [
        { queue: 420, rank: { tier: 'GOLD', division: 2, lp, wins, losses }, mode: 'always' },
      ]);
    await snap(startOf(1) + 5 * MIN, 40, 10, 10);
    await snap(startOf(1) + 40 * MIN, 61, 11, 10);
    await snap(startOf(3) + 40 * MIN, 43, 11, 12);
    await storeHistoryMatch(db, game(1, 420, true), ME);
    await storeHistoryMatch(db, game(2, 420, false), ME);
    await storeHistoryMatch(db, game(3, 420, false), ME);
    // Of the season before, in flex, stored without the lane and the control wards bought.
    const old = game(-9000, 440, true);
    old.match.gameVersion = '15.24.734.7485';
    await storeHistoryMatch(db, old, ME);
    await db`UPDATE history_participants SET position = NULL, control_wards_bought = NULL
      WHERE match_id = ${matchId(-9000)}`;
    const remake = game(4, 420, false);
    remake.match.remake = true;
    await storeHistoryMatch(db, remake, ME);

    const path = '/history/EUW1/fake%20me/TEST/champions';
    const { status, json } = await get<HistoryChampionsResponse>(path);
    expect(status).toBe(200);
    expect(json.masteries).toBeNull();
    expect(json.games.map((g) => g.matchId)).toEqual([-9000, 1, 2, 3].map(matchId));
    expect(json.games[1]).toEqual({
      matchId: matchId(1),
      queueId: 420,
      season: 2026,
      startedAt: new Date(startOf(1)).toISOString(),
      durationS: 1800,
      championId: 11,
      position: 'TOP',
      win: true,
      kills: 1,
      deaths: 2,
      assists: 3,
      teamKills: 1 + 2 + 3 + 4 + 5,
      goldEarned: 9000,
      cs: 150,
      visionScore: 20,
      wardsPlaced: 9,
      wardsKilled: 3,
      controlWardsBought: 2,
      lp: { delta: 21, run: matchId(1), games: 1 },
      impact: null,
      opponentImpact: null,
    });
    const shared = { delta: -18, run: matchId(2), games: 2 };
    expect(json.games[2]?.lp).toEqual(shared);
    expect(json.games[3]?.lp).toEqual(shared);
    expect(json.games[0]).toMatchObject({
      season: 2025,
      position: null,
      controlWardsBought: null,
      lp: null,
    });
    expect(JSON.stringify(json)).not.toContain('fake-api-puuid');
    expect((await get('/history/EUW1/Nobody/TEST/champions')).status).toBe(404);

    // Read by the worker after a listing (the answer is not cached while a sync is under way).
    await storeAppUserMasteries(db, ME, [{ championId: 11, level: 12, points: 123_456 }]);
    expect((await get<HistoryChampionsResponse>(path)).json.masteries).toEqual([
      { championId: 11, level: 12, points: 123_456 },
    ]);
  });

  test('each player of a page has their impact score, axes and rank in the game', async () => {
    await storeHistoryMatch(db, scoredGame(1), ME);
    const { json } = await get<HistoryResponse>('/history/EUW1/Fake%20Me/TEST');
    const [g] = json.games;
    expect(g?.participants).toHaveLength(10);
    for (const p of g?.participants ?? []) {
      const rank = SCORED.find((s) => s.participantId === p.participantId)?.expected.rank ?? 0;
      expect(p.impact).toEqual({ ...scoreOf(p.participantId), rank });
      expect(p.position).toBe(POSITIONS[(p.participantId - 1) % 5] ?? null);
    }
    expect(g?.me.impact).toEqual({ ...scoreOf(1), rank: 1 });
    // The score's inputs stay on the server.
    expect(JSON.stringify(json)).not.toContain('impactStats');
  });

  test('no score for a remake, an unknown lane or a game without the inputs; the others are ranked', async () => {
    const remake = scoredGame(1);
    remake.match.remake = true;
    await storeHistoryMatch(db, remake, ME);
    await storeHistoryMatch(db, game(2, 420, true), ME);
    const unknownLane = scoredGame(3);
    // The best score of the game goes: everyone moves up.
    const [me] = unknownLane.participants;
    if (me) me.position = null;
    await storeHistoryMatch(db, unknownLane, ME);

    const { json } = await get<HistoryResponse>('/history/EUW1/Fake%20Me/TEST');
    const [third, second, first] = json.games;
    expect(first?.remake).toBe(true);
    for (const g of [first, second]) {
      expect(g?.participants).toHaveLength(10);
      expect(g?.participants.every((p) => p.impact === null)).toBe(true);
    }
    expect(third?.me).toMatchObject({ position: null, impact: null });
    const ranks = (third?.participants ?? []).slice(1).map((p) => p.impact?.rank ?? 0);
    expect(ranks.toSorted((a, b) => a - b)[0]).toBe(1);
    expect(ranks.every((r) => r >= 1 && r <= 9)).toBe(true);
    // Their opponent has nobody to be ahead of.
    expect(third?.participants[5]?.impact?.axes.early).not.toBe(scoreOf(6).axes.early);
    // The other lanes do not change.
    expect(third?.participants[2]?.impact).toMatchObject(scoreOf(3));
  });

  test("the champion stats have the user's score and their lane opponent's per game", async () => {
    await storeHistoryMatch(db, scoredGame(1), ME);
    await storeHistoryMatch(db, game(2, 420, true), ME);
    const alone = scoredGame(3);
    const opponent = alone.participants[5];
    if (opponent) opponent.position = null;
    await storeHistoryMatch(db, alone, ME);

    const { json } = await get<HistoryChampionsResponse>('/history/EUW1/Fake%20Me/TEST/champions');
    const [scored, unread, unopposed] = json.games;
    expect(scored).toMatchObject({ impact: scoreOf(1), opponentImpact: scoreOf(6) });
    expect(unread).toMatchObject({ impact: null, opponentImpact: null });
    expect(unopposed?.impact?.score).toBeGreaterThan(0);
    expect(unopposed?.opponentImpact).toBeNull();
    expect(Object.keys(scored ?? {})).not.toContain('impactStats');
    expect(Object.keys(scored ?? {})).not.toContain('opponent');
  });
});

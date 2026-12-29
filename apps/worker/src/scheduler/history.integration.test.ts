/**
 * Ranked history of the app's users, against a real Postgres and the fake Riot API. Needs
 * DATABASE_URL_TEST.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  createDb,
  type Db,
  deleteOldLobbyLookups,
  getLobbyLookup,
  listRankSnapshots,
  migrate,
  refreshAppUser,
  registerAppUser,
  requestGameEndCheck,
  requestHistorySync,
  requestLobbyLookup,
  storeRankSnapshots,
} from '@pick-league/db';
import {
  type CurrentGameInfoDto,
  type HistoryImpactStats,
  type LaneSums,
  laneExpectation,
} from '@pick-league/shared';
import { PRIORITY } from '../riot/client.ts';
import { PlatformWorker } from './platform-worker.ts';
import {
  count,
  FakePatches,
  FakeRiot,
  fixedClock,
  makeMatch,
  NOW,
  queueEntry,
} from './test-helpers.ts';

const URL = process.env.DATABASE_URL_TEST;
const d = URL ? describe : describe.skip;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const ME = 'fake-api-puuid-me';
const OTHER = 'fake-api-puuid-other';
const GAME_ID = 7_100_000_001;

/** A ranked game of the user (participant 1), `gameId` from the match id's number. */
function rankedMatch(
  id: string,
  startMs: number,
  opts: { queueId?: number; players?: readonly string[] } = {},
) {
  const m = makeMatch(id, '16.23.841.8428');
  const info = m.match.info;
  info.queueId = opts.queueId ?? 420;
  info.gameId = Number(id.split('_')[1]);
  info.gameCreation = startMs - MIN;
  info.gameStartTimestamp = startMs;
  info.gameDuration = 1800;
  info.gameEndTimestamp = startMs + 1800 * 1000;
  (opts.players ?? [ME]).forEach((puuid, i) => {
    const p = info.participants[i];
    if (p) p.puuid = puuid;
  });
  return m;
}

/** A spectator-v5 game of the user: ten players, solo queue. */
function activeGame(): CurrentGameInfoDto {
  return {
    gameId: GAME_ID,
    mapId: 11,
    gameQueueConfigId: 420,
    participants: [
      { puuid: ME, teamId: 100, championId: 1, riotId: 'Fake Me#TEST' },
      ...Array.from({ length: 9 }, (_, i) => ({
        puuid: `fake-api-puuid-${i + 1}`,
        teamId: i < 4 ? 100 : 200,
        championId: i + 2,
        riotId: `Fake Player ${i + 1}#TEST`,
      })),
    ],
  };
}

d('PlatformWorker: ranked history of the app users (Postgres)', () => {
  let db: Db;
  let riot: FakeRiot;
  let t = NOW;
  const clock = { ...fixedClock, now: () => t };

  beforeEach(async () => {
    await db?.end();
    db = createDb(URL as string, { max: 4 });
    await db.unsafe('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
    await migrate(db);
    riot = new FakeRiot();
    riot.accounts.set('fake me#test', { puuid: ME, gameName: 'Fake Me', tagLine: 'TEST' });
    t = NOW;
  });

  afterAll(async () => {
    await db?.end();
  });

  const makeWorker = () =>
    new PlatformWorker({
      platform: 'EUW1',
      db,
      riot,
      patches: new FakePatches(),
      clock,
      options: { idleMs: 10 },
    });

  const register = (puuid = ME, gameName = 'Fake Me') =>
    registerAppUser(
      db,
      { puuid, platform: 'EUW1', gameName, tagLine: 'TEST' },
      new Date(t),
      new Date(t + 30 * MIN),
    );

  const userRow = async (puuid = ME) => {
    const [row] = await db<
      {
        matches_synced_until: Date | null;
        backfilled_at: Date | null;
        history_sync_at: Date | null;
        history_sync_tries: number;
        history_expects_game: boolean;
      }[]
    >`SELECT matches_synced_until, backfilled_at, history_sync_at, history_sync_tries,
        history_expects_game
      FROM app_users WHERE puuid = ${puuid}`;
    return row;
  };

  const historyOf = async (puuid = ME) =>
    (
      await db<{ match_id: string }[]>`
        SELECT match_id FROM app_user_matches WHERE puuid = ${puuid} ORDER BY match_id`
    ).map((r) => r.match_id);

  /** The impact score's inputs stored for each player of a game, by participant id. */
  const impactStatsOf = async (id: string) =>
    new Map(
      (
        await db<{ participant_id: number; impact_stats: HistoryImpactStats | null }[]>`
          SELECT participant_id, impact_stats FROM history_participants WHERE match_id = ${id}`
      ).map((r) => [r.participant_id, r.impact_stats]),
    );

  /** Lists the given games for the user, whose backfill is done. */
  const listGames = async (worker: PlatformWorker, ids: readonly string[]) => {
    await register();
    await backfilled();
    riot.matchIds.set(ME, [...ids]);
    await requestHistorySync(db, ME, new Date(t));
    await worker.processHistory();
  };

  /** Lanes of a champion against another at 15 minutes, on one patch. */
  const seedLane = (
    patch: string,
    own: readonly [position: string, championId: number],
    enemy: readonly [position: string, championId: number],
    sums: LaneSums,
  ) => db`
    INSERT INTO stats_champion_lane_phase_sums (patch, position, champion_id, enemy_position,
      enemy_id, games, gold_10_sum, xp_10_sum, cs_10_sum, games_15, gold_15_sum, xp_15_sum,
      cs_15_sum)
    VALUES (${patch}, ${own[0]}::"position", ${own[1]}, ${enemy[0]}::"position", ${enemy[1]}, 0, 0,
      0, 0, ${sums.games15}, ${sums.gold15Sum}, ${sums.xp15Sum}, ${sums.cs15Sum})`;

  /**
   * A user whose first listing and season backfill are done: the next listing starts 2 h before
   * `t`.
   */
  const backfilled = async (puuid = ME) => {
    await db`
      UPDATE app_users SET backfilled_at = ${new Date(t)},
        matches_synced_until = ${new Date(t - 2 * HOUR)}, season_done_at = ${new Date(t)}
      WHERE puuid = ${puuid}`;
  };

  test('a new user gets their last 20 ranked games once, above the crawl', async () => {
    await register();
    riot.matchIds.set(ME, ['EUW1_9000000003', 'EUW1_9000000002', 'EUW1_9000000001']);
    riot.matches.set(
      'EUW1_9000000003',
      rankedMatch('EUW1_9000000003', t - 3 * HOUR, { queueId: 440 }),
    );
    riot.matches.set('EUW1_9000000002', rankedMatch('EUW1_9000000002', t - 5 * HOUR));
    // Another queue (Riot's ranked listing may hold one): left out.
    riot.matches.set(
      'EUW1_9000000001',
      rankedMatch('EUW1_9000000001', t - 7 * HOUR, { queueId: 700 }),
    );
    const worker = makeWorker();

    await worker.processHistory();
    expect(riot.idQueries).toEqual([{ queue: null, count: 20, priority: PRIORITY.HISTORY }]);
    for (const id of ['EUW1_9000000003', 'EUW1_9000000002', 'EUW1_9000000001']) {
      expect(riot.matchPriorities.get(id)).toBe(PRIORITY.HISTORY);
    }
    // Each game kept costs its timeline too, right after the match; the other queue's does not.
    expect(riot.calls.filter((c) => /^(match|timeline):/.test(c))).toEqual([
      'match:EUW1_9000000003',
      'timeline:EUW1_9000000003',
      'match:EUW1_9000000002',
      'timeline:EUW1_9000000002',
      'match:EUW1_9000000001',
    ]);
    expect(riot.timelinePriorities.get('EUW1_9000000003')).toBe(PRIORITY.HISTORY);
    expect(await historyOf()).toEqual(['EUW1_9000000002', 'EUW1_9000000003']);
    expect(await count(db, 'history_participants')).toBe(20);
    const [game] = await db<{ queue_id: number; game_id: string; remake: boolean }[]>`
      SELECT queue_id, game_id, remake FROM history_matches WHERE match_id = 'EUW1_9000000003'`;
    expect(game).toEqual({ queue_id: 440, game_id: '9000000003', remake: false });
    expect(await userRow()).toMatchObject({
      backfilled_at: new Date(t),
      matches_synced_until: new Date(t - 2 * HOUR),
      history_sync_at: null,
    });
    // The crawler's tables stay high-elo ladder data.
    for (const table of ['matches', 'participants', 'players', 'match_fetch_queue']) {
      expect(await count(db, table)).toBe(0);
    }

    // Done once. The season backfill then lists from the newest game at the low priority: a
    // short page is the end of the list.
    t += HOUR;
    riot.calls = [];
    await worker.processHistory();
    expect(riot.idQueries.slice(1)).toEqual([
      { queue: null, start: 0, count: 100, priority: PRIORITY.HISTORY_BACKFILL },
    ]);
    // The other queue's game is not stored: asked again.
    expect(riot.calls.filter((c) => c.startsWith('match:'))).toEqual(['match:EUW1_9000000001']);
    expect(
      (await db`SELECT season_done_at FROM app_users WHERE puuid = ${ME}`)[0]?.season_done_at,
    ).toEqual(new Date(t));
    await worker.processHistory();
    expect(riot.idQueries).toHaveLength(2);
  });

  test('a counted game end lists the games since the last listing; a stored game is not fetched again', async () => {
    riot.activeGames.set(ME, [activeGame()]);
    riot.leagueEntries.set(ME, [queueEntry(ME, 'RANKED_SOLO_5x5', 'GOLD', 'II', 40, 10, 10)]);
    const worker = makeWorker();
    await requestLobbyLookup(
      db,
      {
        platform: 'EUW1',
        gameId: GAME_ID,
        gameName: 'Fake Me',
        tagLine: 'TEST',
        ipHash: 'fake-ip',
      },
      new Date(t),
    );
    await worker.processLobby();
    expect((await getLobbyLookup(db, 'EUW1', GAME_ID))?.status).toBe('done');
    await backfilled();
    // An older game already in the history.
    riot.matches.set('EUW1_7099999999', rankedMatch('EUW1_7099999999', t - 3 * HOUR));
    riot.matchIds.set(ME, ['EUW1_7099999999']);
    await db`UPDATE app_users SET history_sync_at = ${new Date(t)} WHERE puuid = ${ME}`;
    await worker.processHistory();
    expect(await historyOf()).toEqual(['EUW1_7099999999']);
    riot.calls = [];
    riot.idQueries = [];

    // The game ends; Riot counts it at the first check.
    await requestGameEndCheck(db, 'EUW1', GAME_ID, ME, new Date(t), new Date(t + MIN));
    // Before the first rank poll (30 min after registration).
    t += 20 * MIN;
    riot.leagueEntries.set(ME, [queueEntry(ME, 'RANKED_SOLO_5x5', 'GOLD', 'II', 61, 11, 10)]);
    riot.matches.set(`EUW1_${GAME_ID}`, rankedMatch(`EUW1_${GAME_ID}`, t - 21 * MIN));
    riot.matchIds.set(ME, [`EUW1_${GAME_ID}`, 'EUW1_7099999999']);
    await worker.processLobby();
    expect((await userRow())?.history_sync_at).toEqual(new Date(t));
    expect((await listRankSnapshots(db, ME)).map((s) => s.source)).toEqual([
      'game_start',
      'game_end',
    ]);

    await worker.processHistory();
    expect(riot.idQueries).toEqual([
      {
        queue: null,
        startTime: (NOW - 2 * HOUR) / 1000,
        start: 0,
        count: 100,
        priority: PRIORITY.HISTORY,
      },
    ]);
    expect(riot.calls.filter((c) => c.startsWith('match:'))).toEqual([`match:EUW1_${GAME_ID}`]);
    expect(riot.matchPriorities.get(`EUW1_${GAME_ID}`)).toBe(PRIORITY.HISTORY);
    expect(await historyOf()).toEqual(['EUW1_7099999999', `EUW1_${GAME_ID}`]);
    expect(await userRow()).toMatchObject({
      history_sync_at: null,
      matches_synced_until: new Date(t - 2 * HOUR),
    });
  });

  test('a rank poll that sees a games counter move lists the games played without the app', async () => {
    await register();
    await backfilled();
    await storeRankSnapshots(db, ME, new Date(t), 'game_end', [
      {
        queue: 440,
        rank: { tier: 'SILVER', division: 1, lp: 20, wins: 4, losses: 4 },
        mode: 'always',
      },
    ]);
    const worker = makeWorker();

    // Unchanged: nothing to list.
    riot.leagueEntries.set(ME, [queueEntry(ME, 'RANKED_FLEX_SR', 'SILVER', 'I', 20, 4, 4)]);
    t += 31 * MIN;
    await worker.processLobby();
    expect((await userRow())?.history_sync_at).toBeNull();

    // A flex game played without the app.
    riot.leagueEntries.set(ME, [queueEntry(ME, 'RANKED_FLEX_SR', 'SILVER', 'I', 2, 4, 5)]);
    riot.matches.set(
      'EUW1_9100000001',
      rankedMatch('EUW1_9100000001', t - 40 * MIN, { queueId: 440 }),
    );
    riot.matchIds.set(ME, ['EUW1_9100000001']);
    t += 31 * MIN;
    await worker.processLobby();
    expect((await userRow())?.history_sync_at).toEqual(new Date(t));
    await worker.processHistory();
    expect(await historyOf()).toEqual(['EUW1_9100000001']);
    expect(riot.matchPriorities.get('EUW1_9100000001')).toBe(PRIORITY.HISTORY);
  });

  test('a game of two users is stored once and put in both histories', async () => {
    await register(ME, 'Fake Me');
    await register(OTHER, 'Fake Other');
    await backfilled(ME);
    await backfilled(OTHER);
    const id = 'EUW1_9200000001';
    riot.matches.set(id, rankedMatch(id, t - HOUR, { players: [ME, OTHER] }));
    riot.matchIds.set(ME, [id]);
    riot.matchIds.set(OTHER, [id]);
    await db`UPDATE app_users SET history_sync_at = ${new Date(t)}`;
    const worker = makeWorker();

    await worker.processHistory();
    await worker.processHistory();
    expect(riot.calls.filter((c) => c.startsWith('ids:'))).toHaveLength(2);
    expect(riot.calls.filter((c) => c.startsWith('match:'))).toEqual([`match:${id}`]);
    expect(await historyOf(ME)).toEqual([id]);
    expect(await historyOf(OTHER)).toEqual([id]);
    expect(await count(db, 'history_matches')).toBe(1);
  });

  test('a listing asked after a game that finds nothing new is made again shortly, three times at most', async () => {
    await register();
    await backfilled();
    riot.matchIds.set(ME, []);
    // Not after a game (the History tab opened): listed once.
    await db`UPDATE app_users SET history_sync_at = ${new Date(t)} WHERE puuid = ${ME}`;
    const worker = makeWorker();
    await worker.processHistory();
    expect(await userRow()).toMatchObject({ history_sync_at: null, history_sync_tries: 0 });
    riot.calls = [];

    await db`
      UPDATE app_users SET history_sync_at = ${new Date(t)}, history_expects_game = true
      WHERE puuid = ${ME}`;
    await worker.processHistory();
    expect(await userRow()).toMatchObject({
      history_sync_at: new Date(t + 2 * MIN),
      history_sync_tries: 1,
    });
    t += 2 * MIN;
    await worker.processHistory();
    expect((await userRow())?.history_sync_tries).toBe(2);
    t += 2 * MIN;
    await worker.processHistory();
    expect(await userRow()).toMatchObject({ history_sync_at: null, history_sync_tries: 0 });
    expect(riot.calls.filter((c) => c.startsWith('ids:'))).toHaveLength(3);
  });

  /**
   * Runs a listing of the user that is due at `t`; `during` runs while the listing waits for
   * Riot's match ids (after the claim, before the end).
   */
  const listWhile = async (during: () => Promise<unknown>) => {
    let open = () => {};
    riot.idsGate = new Promise<void>((r) => {
      open = r;
    });
    const running = makeWorker().processHistory();
    for (let i = 0; i < 200 && !riot.calls.some((c) => c.startsWith('ids:')); i++) {
      await Bun.sleep(10);
    }
    expect(riot.calls.filter((c) => c.startsWith('ids:'))).toHaveLength(1);
    await during();
    riot.idsGate = null;
    open();
    await running;
  };

  test('a listing asked for while one runs stays due, with its game flag', async () => {
    await register();
    await backfilled();
    riot.matchIds.set(ME, []);
    await db`UPDATE app_users SET history_sync_at = ${new Date(t)} WHERE puuid = ${ME}`;

    // The game ends while the listing (due at t, started at t) runs.
    await listWhile(() => requestHistorySync(db, ME, new Date(t + 1000), { expectsGame: true }));
    expect(await userRow()).toMatchObject({
      history_sync_at: new Date(t + 1000),
      history_expects_game: true,
      history_sync_tries: 0,
    });
  });

  test('a History tab opened while a listing runs keeps the next listing due', async () => {
    await register();
    await backfilled();
    riot.matchIds.set(ME, []);
    await db`UPDATE app_users SET history_sync_at = ${new Date(t)} WHERE puuid = ${ME}`;

    await listWhile(async () => {
      expect(await refreshAppUser(db, ME, new Date(t + 1000), 5 * MIN)).toBe(true);
    });
    expect(await userRow()).toMatchObject({
      history_sync_at: new Date(t + 1000),
      history_sync_tries: 0,
    });
  });

  test("a game that fails to fetch keeps the listing's start and is tried again", async () => {
    await register();
    await backfilled();
    const id = 'EUW1_9300000001';
    riot.matches.set(id, rankedMatch(id, t - HOUR));
    riot.matchIds.set(ME, [id]);
    riot.errors.set(`match:${id}`, [
      Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }),
    ]);
    await db`UPDATE app_users SET history_sync_at = ${new Date(t)} WHERE puuid = ${ME}`;
    const worker = makeWorker();

    await worker.processHistory();
    expect(await historyOf()).toEqual([]);
    expect(await userRow()).toMatchObject({
      history_sync_at: new Date(t + MIN),
      history_sync_tries: 1,
      matches_synced_until: new Date(t - 2 * HOUR),
    });
    t += MIN;
    await worker.processHistory();
    expect(await historyOf()).toEqual([id]);
  });

  test('the cleanup keeps the lookups of games in a history, without their IP hash', async () => {
    await register();
    const old = new Date(t - 3 * DAY);
    for (const gameId of [GAME_ID, GAME_ID + 1]) {
      await requestLobbyLookup(
        db,
        { platform: 'EUW1', gameId, gameName: 'Fake Me', tagLine: 'TEST', ipHash: 'fake-ip' },
        old,
      );
      await db`UPDATE lobby_lookups SET requester = ${ME} WHERE game_id = ${gameId}`;
    }
    await backfilled();
    riot.matches.set(`EUW1_${GAME_ID}`, rankedMatch(`EUW1_${GAME_ID}`, old.getTime()));
    riot.matchIds.set(ME, [`EUW1_${GAME_ID}`]);
    await db`UPDATE app_users SET history_sync_at = ${new Date(t)} WHERE puuid = ${ME}`;
    await makeWorker().processHistory();

    const deleted = await deleteOldLobbyLookups(db, {
      before: new Date(t - 2 * DAY),
      unconfirmedBefore: new Date(t - DAY),
    });
    expect(deleted).toBe(1);
    const kept = await db<{ game_id: string; ip_hash: string | null }[]>`
      SELECT game_id, ip_hash FROM lobby_lookups`;
    expect([...kept]).toEqual([{ game_id: String(GAME_ID), ip_hash: null }]);
  });

  test("a listing reads the user's masteries again; an error leaves those stored", async () => {
    await register();
    const masteries = async () =>
      (await db`SELECT masteries FROM app_users WHERE puuid = ${ME}`)[0]?.masteries;
    const worker = makeWorker();
    await worker.processHistory();
    expect(riot.calls).toContain(`mastery:${ME}:${PRIORITY.HISTORY}`);
    const read = [{ championId: 412, level: 30, points: 400_000 }];
    expect(await masteries()).toEqual(read);

    riot.masteryChampionIds = [1];
    riot.errors.set(`mastery:${ME}`, [new Error('boom')]);
    await requestHistorySync(db, ME, new Date(t), { expectsGame: false });
    await worker.processHistory();
    expect(await masteries()).toEqual(read);
    // The listing itself is over.
    expect((await userRow())?.history_sync_at).toBeNull();
  });

  test('a game is stored with what the impact score reads, for one match and one timeline', async () => {
    const id = 'EUW1_9500000001';
    const m = rankedMatch(id, t - HOUR);
    const [me, jungler, middle] = m.match.info.participants;
    if (!me || !jungler || !middle) throw new Error('empty fixture');
    me.challenges = { goldPerMinute: 412.5, soloKills: 2 };
    delete middle.challenges;
    riot.matches.set(id, m);
    await listGames(makeWorker(), [id]);

    expect(riot.calls.filter((c) => /^(match|timeline):/.test(c))).toEqual([
      `match:${id}`,
      `timeline:${id}`,
    ]);
    const stats = await impactStatsOf(id);
    expect(stats.size).toBe(10);
    expect(stats.get(1)).toMatchObject({
      goldPerMinute: 412.5,
      soloKills: 2,
      // No lane of these champions known: nobody is expected ahead.
      laneExpected: { gold: 0, xp: 0, cs: 0 },
    });
    expect(Object.keys(stats.get(1)?.objectives ?? {}).sort()).toEqual([
      'baron',
      'dragon',
      'grub',
      'herald',
    ]);
    // Nothing sent for a player: SQL NULL, not the JSON null.
    expect(await count(db, 'history_participants WHERE impact_stats IS NULL')).toBe(1);
    expect(stats.get(3)).toBeNull();
    // Riot could not tell the enemy bot laner: their lane has no matchup, nor the user's allies'.
    expect(stats.get(9)?.laneExpected).toBeNull();
    expect(stats.get(4)?.laneExpected).toBeNull();
  });

  test('what the matchup gives on average comes from the lanes of every patch', async () => {
    const id = 'EUW1_9500000002';
    const m = rankedMatch(id, t - HOUR);
    const adc = m.match.info.participants[8];
    if (adc) adc.teamPosition = 'BOTTOM';
    riot.matches.set(id, m);
    const champion = (n: number) => m.match.info.participants[n - 1]?.championId ?? 0;
    const lane = (games15: number, gold: number, xp: number, cs: number): LaneSums => ({
      games15,
      gold15Sum: gold,
      xp15Sum: xp,
      cs15Sum: cs,
    });
    await db`INSERT INTO patches (id, ddragon_version) VALUES ('16.21', '16.21.1'), ('16.22', '16.22.1')`;
    const top = ['TOP', champion(1)] as const;
    const enemyTop = ['TOP', champion(6)] as const;
    await seedLane('16.21', top, enemyTop, lane(40, 20_000, 10_000, 200));
    await seedLane('16.22', top, enemyTop, lane(60, -5_000, 2_000, 40));
    // Against a champion who is not in the game: part of the champion's average only.
    await seedLane('16.22', top, ['TOP', 9999], lane(100, 30_000, 3_000, 100));
    // The bot lane: two against two.
    const bot = ['BOTTOM', champion(4)] as const;
    await seedLane('16.21', bot, ['BOTTOM', champion(9)], lane(50, 40_000, 8_000, 300));
    await seedLane('16.22', bot, ['UTILITY', champion(10)], lane(30, 12_000, -3_000, 90));
    await listGames(makeWorker(), [id]);

    const stats = await impactStatsOf(id);
    const mine = { position: 'TOP', championId: champion(1) } as const;
    const theirs = { position: 'TOP', championId: champion(6) } as const;
    const pairs = [
      {
        ...mine,
        enemyPosition: theirs.position,
        enemyId: theirs.championId,
        ...lane(100, 15_000, 12_000, 240),
      },
    ];
    const averages = [{ ...mine, ...lane(200, 45_000, 15_000, 340) }];
    const expected = laneExpectation(mine, null, [theirs], pairs, averages);
    expect(expected?.gold).toBeGreaterThan(100);
    expect(stats.get(1)?.laneExpected).toEqual(expected);
    // The enemy's lane is not known from their side: the champions' averages alone.
    expect(stats.get(6)?.laneExpected?.gold).toBeLessThan(0);

    const [adcMe, support, adcEnemy, supportEnemy] = [
      { position: 'BOTTOM', championId: champion(4) },
      { position: 'UTILITY', championId: champion(5) },
      { position: 'BOTTOM', championId: champion(9) },
      { position: 'UTILITY', championId: champion(10) },
    ] as const;
    const botPairs = [
      {
        ...adcMe,
        enemyPosition: adcEnemy.position,
        enemyId: adcEnemy.championId,
        ...lane(50, 40_000, 8_000, 300),
      },
      {
        ...adcMe,
        enemyPosition: supportEnemy.position,
        enemyId: supportEnemy.championId,
        ...lane(30, 12_000, -3_000, 90),
      },
    ];
    // A champion's average is over the enemies of its own position.
    const botAverages = [{ ...adcMe, ...lane(50, 40_000, 8_000, 300) }];
    const botExpected = laneExpectation(
      adcMe,
      support,
      [adcEnemy, supportEnemy],
      botPairs,
      botAverages,
    );
    expect(botExpected?.gold).toBeGreaterThan(0);
    expect(stats.get(4)?.laneExpected).toEqual(botExpected);
    // The two players of the lane share its lead.
    expect(stats.get(5)?.laneExpected).toEqual(botExpected);
  });

  test('a remake costs no timeline and has nothing to score', async () => {
    const id = 'EUW1_9500000003';
    const m = rankedMatch(id, t - HOUR);
    m.match.info.gameDuration = 200;
    for (const p of m.match.info.participants) p.gameEndedInEarlySurrender = true;
    riot.matches.set(id, m);
    await listGames(makeWorker(), [id]);
    expect(await historyOf()).toEqual([id]);
    expect(riot.calls.filter((c) => c.startsWith('timeline:'))).toEqual([]);
    expect(await count(db, 'history_participants WHERE impact_stats IS NULL')).toBe(10);
  });

  test('a timeline Riot does not serve: the game is stored without; one that fails: tried again', async () => {
    const ids = ['EUW1_9500000004', 'EUW1_9500000005'] as const;
    for (const id of ids) riot.matches.set(id, rankedMatch(id, t - HOUR));
    riot.missingTimelines.add(ids[0]);
    riot.errors.set(`timeline:${ids[1]}`, [
      Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }),
    ]);
    const worker = makeWorker();
    await listGames(worker, ids);
    expect(await historyOf()).toEqual([ids[0]]);
    expect([...(await impactStatsOf(ids[0])).values()].every((s) => s === null)).toBe(true);
    expect(await userRow()).toMatchObject({
      history_sync_at: new Date(t + MIN),
      history_sync_tries: 1,
    });

    t += MIN;
    await worker.processHistory();
    expect(await historyOf()).toEqual([...ids]);
    expect((await impactStatsOf(ids[1])).get(1)).not.toBeNull();
  });

  test('a game stored without the lane, control wards bought and impact inputs is fetched once more', async () => {
    await register();
    await backfilled();
    const ids = ['EUW1_9400000001', 'EUW1_9400000002'] as const;
    for (const id of ids) {
      const m = rankedMatch(id, t - HOUR);
      const me = m.match.info.participants[0];
      if (me) {
        me.teamPosition = 'JUNGLE';
        me.visionWardsBoughtInGame = 4;
      }
      riot.matches.set(id, m);
    }
    riot.matchIds.set(ME, [...ids]);
    await requestHistorySync(db, ME, new Date(t));
    const worker = makeWorker();
    await worker.processHistory();
    // As migrations 0052 and 0053 leave the games stored before them; Riot no longer serves the
    // second.
    await db`
      UPDATE history_participants
      SET position = NULL, control_wards_bought = NULL, impact_stats = NULL`;
    await db`UPDATE history_matches SET refetch_at = ${new Date(t)}`;
    riot.matches.delete(ids[1]);
    const closed = () => Object.assign(new Error('socket closed'), { code: 'ECONNRESET' });
    riot.errors.set(`match:${ids[0]}`, [closed()]);
    riot.errors.set(`timeline:${ids[0]}`, [closed()]);
    riot.calls = [];
    const due = async () =>
      (
        await db<{ match_id: string; refetch_at: Date; refetch_tries: number }[]>`
          SELECT match_id, refetch_at, refetch_tries FROM history_matches
          WHERE refetch_at IS NOT NULL`
      ).map((r) => [r.match_id, r.refetch_at, r.refetch_tries]);

    // One game a tick; the one that failed is due again a minute later.
    await worker.processHistory();
    await worker.processHistory();
    expect(await due()).toEqual([[ids[0], new Date(t + MIN), 1]]);
    // Its timeline fails next: due again, nothing written.
    t += MIN;
    await worker.processHistory();
    expect(await due()).toEqual([[ids[0], new Date(t + 2 * MIN), 2]]);
    expect(await count(db, 'history_participants WHERE impact_stats IS NOT NULL')).toBe(0);
    t += 2 * MIN;
    await worker.processHistory();
    await worker.processHistory();
    expect(riot.calls.filter((c) => /^(match|timeline):/.test(c)).sort()).toEqual([
      `match:${ids[0]}`,
      `match:${ids[0]}`,
      `match:${ids[0]}`,
      `match:${ids[1]}`,
      `timeline:${ids[0]}`,
      `timeline:${ids[0]}`,
    ]);
    expect(riot.matchPriorities.get(ids[0])).toBe(PRIORITY.HISTORY_BACKFILL);
    expect(riot.timelinePriorities.get(ids[0])).toBe(PRIORITY.HISTORY_BACKFILL);
    const filled = await impactStatsOf(ids[0]);
    expect(filled.get(1)).toMatchObject({ laneExpected: { gold: 0, xp: 0, cs: 0 } });
    expect([...filled.values()].every((s) => s !== null)).toBe(true);
    expect([...(await impactStatsOf(ids[1])).values()].every((s) => s === null)).toBe(true);
    const rows = await db`
      SELECT match_id, position, control_wards_bought FROM history_participants
      WHERE puuid = ${ME} ORDER BY match_id`;
    expect([...rows]).toEqual([
      { match_id: ids[0], position: 'JUNGLE', control_wards_bought: 4 },
      { match_id: ids[1], position: null, control_wards_bought: null },
    ]);
    expect(await count(db, 'history_matches WHERE refetch_at IS NOT NULL')).toBe(0);

    // Read again later, when Riot serves the match but no longer its timeline: the inputs stay.
    riot.missingTimelines.add(ids[0]);
    await db`UPDATE history_matches SET refetch_at = ${new Date(t)} WHERE match_id = ${ids[0]}`;
    await worker.processHistory();
    expect(await count(db, 'history_matches WHERE refetch_at IS NOT NULL')).toBe(0);
    expect([...(await impactStatsOf(ids[0])).values()].every((s) => s !== null)).toBe(true);
  });
});

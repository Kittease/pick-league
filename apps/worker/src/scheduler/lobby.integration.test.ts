/**
 * Lobby lookups and rank snapshots, against a real Postgres and the fake Riot API. Needs
 * DATABASE_URL_TEST.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  createDb,
  type Db,
  deleteOldLobbyLookups,
  getLobbyLookup,
  getLobbyPlayers,
  listRankSnapshots,
  listWorkerStatus,
  migrate,
  registerAppUser,
  requestGameEndCheck,
  requestLobbyLookup,
  storeRankSnapshots,
} from '@pick-league/db';
import type { CurrentGameInfoDto } from '@pick-league/shared';
import { PRIORITY, RiotAuthError, RiotHttpError } from '../riot/client.ts';
import { PlatformWorker } from './platform-worker.ts';
import { count, FakePatches, FakeRiot, fixedClock, NOW, queueEntry } from './test-helpers.ts';

const URL = process.env.DATABASE_URL_TEST;
const d = URL ? describe : describe.skip;

const SEC = 1_000;
const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const GAME_ID = 7_000_000_001;
const ME = 'fake-api-puuid-me';
const player = (n: number) => `fake-api-puuid-${n}`;
const ME_ID = { gameName: 'Fake Me', tagLine: 'TEST' };

/** A spectator-v5 game: the requester on team 100 with champion 1, players 1..9, plus a bot. */
function activeGame(opts: { mapId?: number; queueId?: number } = {}): CurrentGameInfoDto {
  const participants: CurrentGameInfoDto['participants'] = [
    { puuid: ME, teamId: 100, championId: 1, riotId: 'Fake Me#TEST' },
  ];
  for (let n = 1; n <= 9; n++) {
    participants.push({
      puuid: player(n),
      teamId: n <= 4 ? 100 : 200,
      championId: 1 + n,
      riotId: `Fake Player ${n}#TEST`,
    });
  }
  participants.push({ puuid: null, teamId: 200, championId: 99, bot: true });
  return {
    gameId: GAME_ID,
    mapId: opts.mapId ?? 11,
    gameQueueConfigId: opts.queueId ?? 420,
    participants,
  };
}

d('PlatformWorker: lobby lookups and rank snapshots (Postgres)', () => {
  let db: Db;
  let riot: FakeRiot;
  /** The clock of the workers below: moved by hand. */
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

  const ask = (gameName = ME_ID.gameName, tagLine = ME_ID.tagLine) =>
    requestLobbyLookup(
      db,
      { platform: 'EUW1', gameId: GAME_ID, gameName, tagLine, ipHash: 'fake-ip-hash' },
      new Date(t),
    );

  const calls = (prefix: string) => riot.calls.filter((c) => c.startsWith(prefix));

  test('the user is resolved once; a game Riot does not show yet is asked again, then found and read', async () => {
    riot.activeGames.set(ME, [null, activeGame()]);
    riot.leagueEntries.set(ME, [
      queueEntry(ME, 'RANKED_SOLO_5x5', 'EMERALD', 'II', 40, 30, 25),
      queueEntry(ME, 'RANKED_FLEX_SR', 'GOLD', 'I', 10, 5, 5),
    ]);
    riot.leagueEntries.set(player(1), []);
    const worker = makeWorker();
    await ask();

    await worker.processLobby();
    let lookup = await getLobbyLookup(db, 'EUW1', GAME_ID);
    expect(lookup).toMatchObject({ status: 'finding', attempts: 1, requester: ME });
    expect(await count(db, 'app_users')).toBe(0);
    // Not due before 10 s.
    t += 5 * SEC;
    await worker.processLobby();
    expect(calls('spectator:')).toHaveLength(1);

    t += 5 * SEC;
    await worker.processLobby();
    lookup = await getLobbyLookup(db, 'EUW1', GAME_ID);
    expect(lookup).toMatchObject({ status: 'done', queueId: 420 });
    expect(calls('account:')).toEqual([`account:fake me#test:${PRIORITY.LOBBY}`]);
    expect(calls('spectator:')).toEqual([
      `spectator:${ME}:${PRIORITY.LOBBY}`,
      `spectator:${ME}:${PRIORITY.LOBBY}`,
    ]);
    // Ten players, the bot left out, each read on the platform host at the lobby priority.
    const players = await getLobbyPlayers(db, 'EUW1', GAME_ID);
    expect(players).toHaveLength(10);
    expect(calls('entries:')).toHaveLength(10);
    for (const c of calls('entries:')) expect(c).toEndWith(`:${PRIORITY.LOBBY}`);
    const me = players.find((p) => p.puuid === ME);
    expect(me?.ranks).toEqual({
      solo: { tier: 'EMERALD', division: 2, lp: 40, wins: 30, losses: 25 },
      flex: { tier: 'GOLD', division: 1, lp: 10, wins: 5, losses: 5 },
    });
    expect(players.find((p) => p.puuid === player(1))?.ranks).toEqual({ solo: null, flex: null });

    // Found in a Summoner's Rift game: registered, under Riot's spelling of the Riot ID.
    const [user] =
      await db`SELECT game_name, tag_line, platform FROM app_users WHERE puuid = ${ME}`;
    expect(user).toEqual({ game_name: 'Fake Me', tag_line: 'TEST', platform: 'EUW1' });
    expect(await count(db, 'app_users')).toBe(1);
    // Their answer is the game start: the solo queue game always, the flex queue as it changed.
    const snaps = await listRankSnapshots(db, ME);
    expect(snaps.map((s) => [s.queue, s.source, s.rank?.lp])).toEqual([
      [420, 'game_start', 40],
      [440, 'game_start', 10],
    ]);
    // Nothing in the crawler's tables.
    expect(await count(db, 'players')).toBe(0);

    // A later lookup of the same user needs no account-v1 request.
    await db`DELETE FROM lobby_lookups`;
    await ask('fake me', 'test');
    await worker.processLobby();
    expect(calls('account:')).toHaveLength(1);
  });

  test('a game Riot never shows is not found after 12 tries; nobody is registered', async () => {
    const worker = makeWorker();
    await ask();
    for (let i = 0; i < 12; i++) {
      await worker.processLobby();
      t += 10 * SEC;
    }
    expect(await getLobbyLookup(db, 'EUW1', GAME_ID)).toMatchObject({
      status: 'not_found',
      attempts: 12,
    });
    expect(calls('spectator:')).toHaveLength(12);
    await worker.processLobby();
    expect(calls('spectator:')).toHaveLength(12);
    expect(await count(db, 'app_users')).toBe(0);
  });

  test('a game Riot shows under another id fails: nothing stored, nobody registered', async () => {
    riot.activeGames.set(ME, [{ ...activeGame(), gameId: GAME_ID + 1 }]);
    const worker = makeWorker();
    await ask();
    await worker.processLobby();
    expect(await getLobbyLookup(db, 'EUW1', GAME_ID)).toMatchObject({ status: 'failed' });
    const [row] = await db`SELECT last_error FROM lobby_lookups`;
    expect(row?.last_error).toBe('not_found: active game differs from the client one');
    expect(await count(db, 'lobby_players')).toBe(0);
    expect(await count(db, 'app_users')).toBe(0);
    expect(calls('entries:')).toHaveLength(0);
    // Final: not asked again.
    t += MIN;
    await worker.processLobby();
    expect(calls('spectator:')).toHaveLength(1);
  });

  test('an unknown Riot ID fails at once', async () => {
    const worker = makeWorker();
    await ask('Nobody', 'NONE');
    await worker.processLobby();
    expect(await getLobbyLookup(db, 'EUW1', GAME_ID)).toMatchObject({ status: 'failed' });
    expect(calls('spectator:')).toHaveLength(0);
  });

  test("a game off Summoner's Rift is done without players and registers nobody", async () => {
    riot.activeGames.set(ME, [activeGame({ mapId: 12, queueId: 450 })]);
    const worker = makeWorker();
    await ask();
    await worker.processLobby();
    expect(await getLobbyLookup(db, 'EUW1', GAME_ID)).toMatchObject({
      status: 'done',
      queueId: 450,
    });
    expect(await getLobbyPlayers(db, 'EUW1', GAME_ID)).toEqual([]);
    expect(await count(db, 'app_users')).toBe(0);
    expect(calls('entries:')).toHaveLength(0);
  });

  test('a normal game is read like a ranked one (both queues, no rank reuse) and registers the user', async () => {
    riot.activeGames.set(ME, [activeGame({ queueId: 400 })]);
    await db`
      INSERT INTO players (puuid, platform, solo_tier, solo_division, solo_lp, solo_wins,
        solo_losses, rank_refreshed_at)
      VALUES (${player(1)}, 'EUW1', 'MASTER', NULL, 100, 50, 40, ${new Date(t - MIN)})`;
    riot.leagueEntries.set(player(1), [
      queueEntry(player(1), 'RANKED_SOLO_5x5', 'MASTER', 'I', 120, 51, 40),
      queueEntry(player(1), 'RANKED_FLEX_SR', 'DIAMOND', 'IV', 3, 10, 12),
    ]);
    const worker = makeWorker();
    await ask();
    await worker.processLobby();
    expect(await getLobbyLookup(db, 'EUW1', GAME_ID)).toMatchObject({
      status: 'done',
      queueId: 400,
    });
    expect(calls(`entries:${player(1)}`)).toHaveLength(1);
    const p1 = (await getLobbyPlayers(db, 'EUW1', GAME_ID)).find((p) => p.puuid === player(1));
    expect(p1?.ranks?.flex).toEqual({ tier: 'DIAMOND', division: 4, lp: 3, wins: 10, losses: 12 });
    expect(await count(db, 'app_users')).toBe(1);
    // Not a ranked game: the user's answer is stored only as it changed (first one: both queues
    // the answer has; the fake gives the user a Diamond II solo rank and no flex rank).
    const snaps = await listRankSnapshots(db, ME);
    expect(snaps.map((s) => [s.queue, s.source])).toEqual([[420, 'game_start']]);
  });

  test("a solo queue game reuses a rank stored less than 10 minutes ago, never the user's", async () => {
    riot.activeGames.set(ME, [activeGame()]);
    await db`
      INSERT INTO players (puuid, platform, solo_tier, solo_division, solo_lp, solo_wins,
        solo_losses, rank_refreshed_at)
      VALUES
        (${player(1)}, 'EUW1', 'GRANDMASTER', NULL, 700, 200, 150, ${new Date(t - 5 * MIN)}),
        (${player(2)}, 'EUW1', 'MASTER', NULL, 100, 50, 40, ${new Date(t - 20 * MIN)}),
        (${ME}, 'EUW1', 'MASTER', NULL, 1, 1, 1, ${new Date(t - MIN)})`;
    const worker = makeWorker();
    await ask();
    await worker.processLobby();
    expect(calls(`entries:${player(1)}`)).toHaveLength(0);
    expect(calls(`entries:${player(2)}`)).toHaveLength(1);
    expect(calls(`entries:${ME}`)).toHaveLength(1);
    expect(calls('entries:')).toHaveLength(9);
    const players = await getLobbyPlayers(db, 'EUW1', GAME_ID);
    const p1 = players.find((p) => p.puuid === player(1));
    expect(p1?.ranks).toEqual({
      solo: { tier: 'GRANDMASTER', division: null, lp: 700, wins: 200, losses: 150 },
      flex: null,
    });
    expect(p1?.fetchedAt?.getTime()).toBe(t - 5 * MIN);
    expect(players.find((p) => p.puuid === ME)?.ranks?.solo?.tier).toBe('DIAMOND');
    // The crawler's rows are read, never written.
    const [stored] = await db`SELECT solo_tier, solo_lp FROM players WHERE puuid = ${player(2)}`;
    expect(stored).toEqual({ solo_tier: 'MASTER', solo_lp: 100 });
  });

  test('a player Riot refuses (403) fails alone: the lookup ends, the platform does not pause', async () => {
    riot.activeGames.set(ME, [activeGame()]);
    riot.errors.set(`entries:${player(3)}`, [
      new RiotAuthError(
        403,
        'league-v4.entries-by-puuid',
        '/lol/league/v4/entries/by-puuid/<puuid>',
      ),
    ]);
    const worker = makeWorker();
    await ask();
    await worker.processLobby();
    expect(await getLobbyLookup(db, 'EUW1', GAME_ID)).toMatchObject({ status: 'done' });
    const players = await getLobbyPlayers(db, 'EUW1', GAME_ID);
    const refused = players.find((p) => p.puuid === player(3));
    expect(refused).toMatchObject({ rankFailed: true, ranks: null });
    expect(refused?.fetchedAt).not.toBeNull();
    expect(players.filter((p) => p.ranks !== null)).toHaveLength(9);
    const [status] = await listWorkerStatus(db);
    expect(status?.authRejectedSince ?? null).toBeNull();
  });

  test('a transient error leaves the other players read and is retried', async () => {
    riot.activeGames.set(ME, [activeGame()]);
    riot.errors.set(`entries:${player(4)}`, [
      new RiotHttpError(
        503,
        'league-v4.entries-by-puuid',
        '/lol/league/v4/entries/by-puuid/<puuid>',
      ),
    ]);
    const worker = makeWorker();
    await ask();
    await worker.processLobby();
    expect(await getLobbyLookup(db, 'EUW1', GAME_ID)).toMatchObject({
      status: 'found',
      attempts: 1,
    });
    t += MIN;
    await worker.processLobby();
    expect(await getLobbyLookup(db, 'EUW1', GAME_ID)).toMatchObject({ status: 'done' });
    // Only the missing player was asked again.
    expect(calls(`entries:${player(4)}`)).toHaveLength(2);
    expect(calls(`entries:${player(5)}`)).toHaveLength(1);
  });

  test("after the game, the user's rank is read again until the game is counted", async () => {
    riot.activeGames.set(ME, [activeGame()]);
    riot.leagueEntries.set(ME, [queueEntry(ME, 'RANKED_SOLO_5x5', 'EMERALD', 'II', 40, 30, 25)]);
    const worker = makeWorker();
    await ask();
    await worker.processLobby();
    const endAt = t + 30 * MIN;
    t = endAt;
    expect(await requestGameEndCheck(db, 'EUW1', GAME_ID, ME, new Date(t), new Date(t + MIN))).toBe(
      true,
    );
    // Asked again: the schedule stays.
    expect(
      await requestGameEndCheck(
        db,
        'EUW1',
        GAME_ID,
        ME,
        new Date(t + 5 * SEC),
        new Date(t + 2 * MIN),
      ),
    ).toBe(true);
    riot.calls = [];
    // Only the requests after the game (the half-hourly poll also runs: same answer, nothing new).
    const afterGame = () => calls(`entries:${ME}:${PRIORITY.LOBBY}`);
    await worker.processLobby();
    expect(afterGame()).toHaveLength(0);

    // +60 s: not counted yet (same answer): nothing stored, asked again at +3 min.
    t = endAt + MIN;
    await worker.processLobby();
    expect(afterGame()).toHaveLength(1);
    expect((await listRankSnapshots(db, ME)).map((s) => s.source)).toEqual(['game_start']);
    t = endAt + 2 * MIN;
    await worker.processLobby();
    expect(afterGame()).toHaveLength(1);

    // +3 min: counted (a win, +20 LP): stored as the game's end, and no more checks.
    riot.leagueEntries.set(ME, [queueEntry(ME, 'RANKED_SOLO_5x5', 'EMERALD', 'II', 60, 31, 25)]);
    t = endAt + 3 * MIN;
    await worker.processLobby();
    const snaps = await listRankSnapshots(db, ME);
    expect(snaps.map((s) => [s.source, s.rank?.lp, s.takenAt.getTime()])).toEqual([
      ['game_start', 40, NOW],
      ['game_end', 60, endAt + 3 * MIN],
    ]);
    t = endAt + 10 * MIN;
    await worker.processLobby();
    expect(afterGame()).toHaveLength(2);
    const [row] = await db`
      SELECT end_checks, next_end_check_at FROM lobby_players WHERE puuid = ${ME}`;
    expect(row).toEqual({ end_checks: 2, next_end_check_at: null });
  });

  test('a game whose start rank was not read is checked until the counter moves', async () => {
    // A user registered earlier (no rank poll in this test), with a rank stored before the game.
    await registerAppUser(
      db,
      { puuid: ME, platform: 'EUW1', ...ME_ID },
      new Date(t - DAY),
      new Date(t + DAY),
    );
    await storeRankSnapshots(db, ME, new Date(t - HOUR), 'game_end', [
      {
        queue: 420,
        rank: { tier: 'EMERALD', division: 2, lp: 40, wins: 30, losses: 25 },
        mode: 'always',
      },
    ]);
    riot.activeGames.set(ME, [activeGame()]);
    riot.leagueEntries.set(ME, [queueEntry(ME, 'RANKED_SOLO_5x5', 'EMERALD', 'II', 40, 30, 25)]);
    // Riot refuses the user's rank at the game's start.
    riot.errors.set(`entries:${ME}`, [
      new RiotAuthError(
        403,
        'league-v4.entries-by-puuid',
        '/lol/league/v4/entries/by-puuid/<puuid>',
      ),
    ]);
    const worker = makeWorker();
    await ask();
    await worker.processLobby();
    const me = (await getLobbyPlayers(db, 'EUW1', GAME_ID)).find((p) => p.puuid === ME);
    expect(me).toMatchObject({ rankFailed: true, ranks: null });
    const endAt = t + 30 * MIN;
    t = endAt;
    await requestGameEndCheck(db, 'EUW1', GAME_ID, ME, new Date(t), new Date(t + MIN));
    const state = async () => {
      const [row] = await db<{ next_end_check_at: Date | null; history_sync_at: Date | null }[]>`
        SELECT lp.next_end_check_at, au.history_sync_at
        FROM lobby_players lp JOIN app_users au ON au.puuid = lp.puuid
        WHERE lp.game_id = ${GAME_ID} AND lp.puuid = ${ME}`;
      return row;
    };

    // +60 s: Riot still answers the counters from before the game: asked again at +3 min.
    t = endAt + MIN;
    await worker.processLobby();
    expect(await state()).toEqual({
      next_end_check_at: new Date(endAt + 3 * MIN),
      history_sync_at: null,
    });

    // +3 min: counted (a win, +20 LP): stored as the game's end, listed, and no more checks.
    riot.leagueEntries.set(ME, [queueEntry(ME, 'RANKED_SOLO_5x5', 'EMERALD', 'II', 60, 31, 25)]);
    t = endAt + 3 * MIN;
    await worker.processLobby();
    const snaps = await listRankSnapshots(db, ME);
    expect(snaps.map((s) => [s.source, s.rank?.lp, s.takenAt.getTime()])).toEqual([
      ['game_end', 40, NOW - HOUR],
      ['game_end', 60, endAt + 3 * MIN],
    ]);
    expect(await state()).toEqual({
      next_end_check_at: null,
      history_sync_at: new Date(endAt + 3 * MIN),
    });
  });

  test('a game the user never sees counted stops being checked after +10 min', async () => {
    riot.activeGames.set(ME, [activeGame()]);
    const worker = makeWorker();
    await ask();
    await worker.processLobby();
    await requestGameEndCheck(db, 'EUW1', GAME_ID, ME, new Date(t), new Date(t + MIN));
    const endAt = t;
    riot.calls = [];
    for (const at of [MIN, 3 * MIN, 10 * MIN, 30 * MIN]) {
      t = endAt + at;
      await worker.processLobby();
    }
    expect(calls(`entries:${ME}:${PRIORITY.LOBBY}`)).toHaveLength(3);
  });

  test('the rank poll stores only what changed, every 30 min, every 6 h after 14 idle days', async () => {
    await registerAppUser(
      db,
      { puuid: ME, platform: 'EUW1', gameName: 'Fake Me', tagLine: 'TEST' },
      new Date(t),
    );
    riot.leagueEntries.set(ME, [queueEntry(ME, 'RANKED_SOLO_5x5', 'PLATINUM', 'I', 75, 20, 20)]);
    const worker = makeWorker();
    await worker.processLobby();
    expect(calls('entries:')).toEqual([`entries:${ME}:${PRIORITY.RANK_POLL}`]);
    let snaps = await listRankSnapshots(db, ME);
    expect(snaps.map((s) => [s.queue, s.source, s.rank?.tier])).toEqual([
      [420, 'poll', 'PLATINUM'],
    ]);
    const nextPoll = async () => {
      const [row] = await db<
        { next_rank_poll_at: Date }[]
      >`SELECT next_rank_poll_at FROM app_users`;
      return row?.next_rank_poll_at.getTime();
    };
    expect(await nextPoll()).toBe(t + 30 * MIN);

    // Not due yet.
    t += 10 * MIN;
    await worker.processLobby();
    expect(calls('entries:')).toHaveLength(1);
    // Due, unchanged: nothing stored.
    t += 20 * MIN;
    await worker.processLobby();
    expect(calls('entries:')).toHaveLength(2);
    expect(await listRankSnapshots(db, ME)).toHaveLength(1);
    // Changed (LP, and now ranked in flex too).
    riot.leagueEntries.set(ME, [
      queueEntry(ME, 'RANKED_SOLO_5x5', 'PLATINUM', 'I', 95, 21, 20),
      queueEntry(ME, 'RANKED_FLEX_SR', 'SILVER', 'III', 0, 3, 7),
    ]);
    t += 30 * MIN;
    await worker.processLobby();
    snaps = await listRankSnapshots(db, ME);
    expect(snaps.map((s) => [s.queue, s.rank?.lp])).toEqual([
      [420, 75],
      [420, 95],
      [440, 0],
    ]);
    // Unranked in flex again (season end): stored once.
    riot.leagueEntries.set(ME, [queueEntry(ME, 'RANKED_SOLO_5x5', 'PLATINUM', 'I', 95, 21, 20)]);
    t += 30 * MIN;
    await worker.processLobby();
    t += 30 * MIN;
    await worker.processLobby();
    snaps = await listRankSnapshots(db, ME);
    expect(snaps.map((s) => [s.queue, s.rank?.tier ?? null])).toEqual([
      [420, 'PLATINUM'],
      [420, 'PLATINUM'],
      [440, 'SILVER'],
      [440, null],
    ]);

    // An install not used for 14 days is polled every 6 h.
    await db`UPDATE app_users SET last_active_at = ${new Date(t - 15 * DAY)}`;
    t += 30 * MIN;
    await worker.processLobby();
    expect(await nextPoll()).toBe(t + 6 * HOUR);
  });

  test('lookups are deleted after 2 days, those of a Riot ID never registered after 1', async () => {
    riot.activeGames.set(ME, [activeGame()]);
    const worker = makeWorker();
    await ask();
    await worker.processLobby();
    await requestLobbyLookup(
      db,
      { platform: 'EUW1', gameId: 2, gameName: 'Fake Other', tagLine: 'TEST', ipHash: 'h' },
      new Date(t),
    );
    const at = (ms: number) => ({
      before: new Date(t + ms - 2 * DAY),
      unconfirmedBefore: new Date(t + ms - DAY),
    });
    expect(await deleteOldLobbyLookups(db, at(DAY - MIN))).toBe(0);
    expect(await deleteOldLobbyLookups(db, at(DAY + MIN))).toBe(1);
    expect(await getLobbyLookup(db, 'EUW1', GAME_ID)).not.toBeNull();
    expect(await deleteOldLobbyLookups(db, at(2 * DAY + MIN))).toBe(1);
    expect(await count(db, 'lobby_players')).toBe(0);
    // The user and their snapshots stay.
    expect(await count(db, 'app_users')).toBe(1);
    expect(await count(db, 'rank_snapshots')).toBeGreaterThan(0);
  });
});

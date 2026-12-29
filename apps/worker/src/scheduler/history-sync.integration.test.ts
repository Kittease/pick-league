/**
 * The ranked history from the moment the History tab opens: registration requests and the season
 * backfill, against a real Postgres and the fake Riot API. Needs DATABASE_URL_TEST.
 */
import { afterAll, beforeEach, describe, expect, test } from 'bun:test';
import {
  createDb,
  type Db,
  getHistoryRegistration,
  listRankSnapshots,
  migrate,
  registerAppUser,
  requestHistoryRegistration,
  storeRankSnapshots,
} from '@pick-league/db';
import { PRIORITY } from '../riot/client.ts';
import type { HistoryOptions } from './history.ts';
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

const ME = 'fake-api-puuid-me';
const OTHER = 'fake-api-puuid-other';
const OLD = 'fake-api-puuid-old-holder';

/** A ranked solo game of `puuid` (participant 1) that started `hoursAgo` before NOW. */
function rankedMatch(id: string, hoursAgo: number, puuid = ME) {
  const m = makeMatch(id, '16.23.841.8428');
  const info = m.match.info;
  const start = NOW - hoursAgo * HOUR;
  info.queueId = 420;
  info.gameId = Number(id.split('_')[1]);
  info.gameCreation = start - MIN;
  info.gameStartTimestamp = start;
  info.gameDuration = 1800;
  info.gameEndTimestamp = start + 1800 * 1000;
  const p = info.participants[0];
  if (p) p.puuid = puuid;
  return m;
}

/** `n` ranked games of a player, newest first, listed and fetchable. */
function season(riot: FakeRiot, puuid: string, n: number, base: number) {
  const ids = Array.from({ length: n }, (_, i) => `EUW1_${base + n - i}`);
  ids.forEach((id, i) => {
    riot.matches.set(id, rankedMatch(id, i + 1, puuid));
  });
  riot.matchIds.set(puuid, ids);
  return ids;
}

d('PlatformWorker: History tab registrations and season backfill (Postgres)', () => {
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

  const makeWorker = (history: Partial<HistoryOptions> = {}) =>
    new PlatformWorker({
      platform: 'EUW1',
      db,
      riot,
      patches: new FakePatches(),
      clock,
      options: { idleMs: 10 },
      history,
    });

  const ask = (gameName = 'fake me', tagLine = 'test') =>
    requestHistoryRegistration(
      db,
      { platform: 'EUW1', gameName, tagLine, ipHash: 'fake-ip' },
      new Date(t),
    );

  const user = async (puuid = ME) => {
    const [row] = await db<
      {
        game_name: string;
        tag_line: string;
        backfilled_at: Date | null;
        history_sync_at: Date | null;
        season_offset: number;
        season_done_at: Date | null;
        season_asked_at: Date | null;
      }[]
    >`SELECT game_name, tag_line, backfilled_at, history_sync_at, season_offset, season_done_at,
        season_asked_at
      FROM app_users WHERE puuid = ${puuid}`;
    return row;
  };

  const historyCount = async (puuid = ME) =>
    (
      await db<
        { n: number }[]
      >`SELECT count(*)::int AS n FROM app_user_matches WHERE puuid = ${puuid}`
    )[0]?.n;

  /** A registered user whose last 20 games were listed, with a snapshot of `games` played. */
  const firstPageDone = async (puuid: string, name: string, games: number | null) => {
    await registerAppUser(
      db,
      { puuid, platform: 'EUW1', gameName: name, tagLine: 'TEST' },
      new Date(t),
      new Date(t + 30 * MIN),
    );
    await db`
      UPDATE app_users SET backfilled_at = ${new Date(t)},
        matches_synced_until = ${new Date(t - 2 * HOUR)}
      WHERE puuid = ${puuid}`;
    if (games !== null) {
      await storeRankSnapshots(db, puuid, new Date(t), 'poll', [
        {
          queue: 420,
          rank: { tier: 'GOLD', division: 2, lp: 40, wins: games - 3, losses: 3 },
          mode: 'always',
        },
      ]);
    }
  };

  test('a registration is resolved, its rank read, then its last 20 games listed above the crawl', async () => {
    riot.leagueEntries.set(ME, [
      queueEntry(ME, 'RANKED_SOLO_5x5', 'GOLD', 'II', 40, 12, 10),
      queueEntry(ME, 'RANKED_FLEX_SR', 'SILVER', 'I', 10, 2, 1),
    ]);
    season(riot, ME, 3, 9_400_000_000);
    await ask();
    const worker = makeWorker();

    await worker.processLobby();
    expect(riot.calls).toEqual([
      `account:fake me#test:${PRIORITY.LOBBY}`,
      `entries:${ME}:${PRIORITY.LOBBY}`,
    ]);
    // Riot's spelling, not the request's.
    expect(await user()).toMatchObject({
      game_name: 'Fake Me',
      tag_line: 'TEST',
      backfilled_at: null,
      history_sync_at: new Date(t),
    });
    expect((await listRankSnapshots(db, ME)).map((s) => [s.queue, s.source, s.rank?.wins])).toEqual(
      [
        [420, 'register', 12],
        [440, 'register', 2],
      ],
    );
    expect((await getHistoryRegistration(db, 'EUW1', 'Fake Me', 'TEST'))?.status).toBe(
      'registered',
    );
    expect((await worker.progress()).lobby).toMatchObject({
      registrations: 1,
      registrationsFailed: 0,
    });

    await worker.processHistory();
    expect(riot.idQueries).toEqual([{ queue: null, count: 20, priority: PRIORITY.HISTORY }]);
    expect(await historyCount()).toBe(3);
    // A registration done is not made again.
    riot.calls = [];
    await worker.processLobby();
    expect(riot.calls.filter((c) => c.startsWith('account:'))).toEqual([]);
    // The crawler's tables stay high-elo ladder data.
    for (const table of ['matches', 'participants', 'players', 'match_fetch_queue']) {
      expect(await count(db, table)).toBe(0);
    }
  });

  test('an unknown Riot ID fails at once and registers nobody', async () => {
    await ask('Nobody', 'NONE');
    await makeWorker().processLobby();
    expect(await getHistoryRegistration(db, 'EUW1', 'nobody', 'none')).toMatchObject({
      status: 'failed',
      lastError: 'not_found: no account with this Riot ID',
    });
    expect(await count(db, 'app_users')).toBe(0);
    expect(riot.calls.filter((c) => c.startsWith('entries:'))).toEqual([]);
    // Asked again the same day: still failed, nothing queued.
    expect((await ask('Nobody', 'NONE')).status).toBe('failed');
  });

  test('a Riot ID still held by a registered player who renamed: they move to their new Riot ID', async () => {
    await registerAppUser(
      db,
      { puuid: OLD, platform: 'EUW1', gameName: 'Fake Me', tagLine: 'TEST' },
      new Date(t),
    );
    riot.accounts.set('fake renamed#test', {
      puuid: OLD,
      gameName: 'Fake Renamed',
      tagLine: 'TEST',
    });
    await ask();
    await makeWorker().processLobby();
    expect(riot.calls).toContain(`account-by-puuid:${OLD}:${PRIORITY.LOBBY}`);
    expect(await user(OLD)).toMatchObject({ game_name: 'Fake Renamed', tag_line: 'TEST' });
    expect(await user(ME)).toMatchObject({ game_name: 'Fake Me', tag_line: 'TEST' });
    expect((await getHistoryRegistration(db, 'EUW1', 'Fake Me', 'TEST'))?.status).toBe(
      'registered',
    );
  });

  test('a Riot ID the other account still answers to fails the registration and changes nobody', async () => {
    await registerAppUser(
      db,
      { puuid: OLD, platform: 'EUW1', gameName: 'Fake Me', tagLine: 'TEST' },
      new Date(t),
    );
    // Account-v1 by puuid knows no account for the old holder.
    await ask();
    await makeWorker().processLobby();
    expect(await getHistoryRegistration(db, 'EUW1', 'Fake Me', 'TEST')).toMatchObject({
      status: 'failed',
      lastError: 'conflict: the Riot ID is held by another registered player',
    });
    expect(await user(OLD)).toMatchObject({ game_name: 'Fake Me' });
    expect(await user(ME)).toBeUndefined();
  });

  test('a transient error is tried again; the registration is not lost', async () => {
    riot.errors.set('account:fake me#test', [
      Object.assign(new Error('socket closed'), { code: 'ECONNRESET' }),
    ]);
    await ask();
    const worker = makeWorker();
    await worker.processLobby();
    expect(await getHistoryRegistration(db, 'EUW1', 'Fake Me', 'TEST')).toMatchObject({
      status: 'pending',
      attempts: 1,
    });
    t += 10_000;
    await worker.processLobby();
    expect((await getHistoryRegistration(db, 'EUW1', 'Fake Me', 'TEST'))?.status).toBe(
      'registered',
    );
  });

  test('the season backfill pages backward at the low priority and stops once the games cover the counters', async () => {
    // 7 games counted this season (4W 3L), 10 listed (3 of the previous season).
    await firstPageDone(ME, 'Fake Me', 7);
    const ids = season(riot, ME, 10, 9_500_000_000);
    const worker = makeWorker({ pageSize: 3 });

    for (let i = 0; i < 5; i++) await worker.processHistory();
    expect(riot.idQueries.map((q) => [q.start, q.count, q.priority])).toEqual([
      [0, 3, PRIORITY.HISTORY_BACKFILL],
      [3, 3, PRIORITY.HISTORY_BACKFILL],
      [6, 3, PRIORITY.HISTORY_BACKFILL],
    ]);
    for (const id of ids.slice(0, 9)) {
      expect(riot.matchPriorities.get(id)).toBe(PRIORITY.HISTORY_BACKFILL);
      expect(riot.timelinePriorities.get(id)).toBe(PRIORITY.HISTORY_BACKFILL);
    }
    expect(await historyCount()).toBe(9);
    expect(await user()).toMatchObject({ season_offset: 9, season_done_at: new Date(t) });
    expect((await worker.progress()).history).toMatchObject({ seasonPages: 3, seasonsDone: 1 });
    for (const table of ['matches', 'participants', 'players', 'match_fetch_queue']) {
      expect(await count(db, table)).toBe(0);
    }
  });

  test('the season backfill stops on an empty page, and at the cap', async () => {
    // No snapshot: only the end of the list or the cap stops it.
    await firstPageDone(ME, 'Fake Me', null);
    season(riot, ME, 6, 9_600_000_000);
    await firstPageDone(OTHER, 'Fake Other', null);
    season(riot, OTHER, 12, 9_700_000_000);
    const worker = makeWorker({ pageSize: 3, seasonCap: 7 });

    for (let i = 0; i < 10; i++) await worker.processHistory();
    // ME: two full pages, then an empty one.
    expect(await user(ME)).toMatchObject({ season_offset: 6, season_done_at: new Date(t) });
    expect(riot.calls.filter((c) => c === `ids:${ME}:6`)).toHaveLength(1);
    // OTHER: 3 + 3 + 1 games, then the cap.
    expect(await user(OTHER)).toMatchObject({ season_offset: 7, season_done_at: new Date(t) });
    expect(riot.calls.filter((c) => c === `ids:${OTHER}:6`)).toHaveLength(1);
    expect(await historyCount(OTHER)).toBe(7);
  });

  test('a page asked by the history view comes at the higher priority, and another page yields to it', async () => {
    await firstPageDone(ME, 'Fake Me', null);
    await firstPageDone(OTHER, 'Fake Other', null);
    const mine = season(riot, ME, 4, 9_800_000_000);
    const others = season(riot, OTHER, 4, 9_900_000_000);
    // OTHER's page is running at the low priority when ME asks.
    let release = () => {};
    riot.matchGates.set(
      others[0] as string,
      new Promise<void>((r) => {
        release = r;
      }),
    );
    await db`UPDATE app_users SET season_next_at = ${new Date(t + MIN)} WHERE puuid = ${ME}`;
    const worker = makeWorker({ pageSize: 4, pageGames: 2 });
    const running = worker.processHistory();
    await new Promise((r) => setTimeout(r, 50));
    await db`
      UPDATE app_users SET season_asked_at = ${new Date(t)}, season_next_at = ${new Date(t)}
      WHERE puuid = ${ME}`;
    release();
    await running;
    // OTHER stopped after the game in flight, without losing its place.
    expect(await user(OTHER)).toMatchObject({ season_offset: 1, season_done_at: null });
    expect((await worker.progress()).history.seasonYields).toBe(1);

    await worker.processHistory();
    expect(
      riot.idQueries.find((q) => q.start === 0 && q.priority === PRIORITY.HISTORY),
    ).toBeTruthy();
    expect(mine.map((id) => riot.matchPriorities.get(id))).toEqual([
      PRIORITY.HISTORY,
      PRIORITY.HISTORY,
      PRIORITY.HISTORY_BACKFILL,
      PRIORITY.HISTORY_BACKFILL,
    ]);
    expect((await user(ME))?.season_asked_at).toBeNull();
  });
});

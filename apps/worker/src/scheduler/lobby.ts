/**
 * Lobby lookups and rank snapshots (docs/architecture.md, "Lobby lookups and rank snapshots").
 *
 * A lobby the desktop asked about (`POST /lobby`, a `lobby_lookups` row) is served above every
 * crawl level (`PRIORITY.LOBBY`): someone is waiting for it. The League client's player ids are
 * not the Riot API's, so the desktop only sends the user's own Riot ID: account-v1 gives the
 * user's puuid (once: it is kept on the lookup, and on `app_users` once registered), spectator-v5
 * the game and every participant's puuid, league-v4 each participant's ranks in both ranked
 * queues. A user found in a Summoner's Rift game is registered (`app_users`).
 *
 * A Riot ID the desktop asked to register when its History tab opened (`POST /history/register`,
 * a `history_registrations` row) is served at the same level: account-v1 gives the puuid (a 404
 * fails it at once), the user is registered under Riot's spelling of the Riot ID, their rank is
 * read right away (a `register` snapshot) and their last 20 ranked games are listed (`history.ts`).
 * A Riot ID still held by another registered puuid means that player renamed: their current Riot
 * ID is asked for (account-v1 by puuid) and stored first.
 *
 * The registered users' ranks are kept as snapshots (`rank_snapshots`): their answer at a game
 * start, after a game the desktop says is over (until the game is counted), and a poll every
 * 30 minutes (6 h for an install not used for 14 days) that stores only what changed. A game end
 * that was counted, or any read that sees the games counter move, makes the user's ranked
 * history due for a listing (`history.ts`).
 *
 * Nothing here writes the crawler's tables: `players.solo_*` is only read (a rank refreshed in
 * the last 10 minutes saves the request of a solo queue game's player). Puuids are never logged;
 * Riot errors come redacted from the client.
 */
import {
  appUsersToPoll,
  claimGameEndChecks,
  claimHistoryRegistrations,
  claimLobbyLookups,
  completeLobbyLookup,
  type Db,
  failLobbyPlayerRanks,
  findAppUserByRiotId,
  finishHistoryRegistration,
  finishLobbyLookup,
  type GameEndCheck,
  type HistoryRegistration,
  type LobbyLookup,
  type LobbyLookupStatus,
  type LobbyParticipantInput,
  lastSnapshotGames,
  lobbyPlayersToRead,
  type QueueRanks,
  type RankSnapshotInput,
  recordGameEndCheck,
  registerAppUser,
  renameAppUser,
  requestHistorySync,
  retryHistoryRegistration,
  retryLobbyLookup,
  setLobbyRequester,
  setNextRankPoll,
  storeLobbyGame,
  storeLobbyPlayerRanks,
  storeRankSnapshots,
} from '@pick-league/db';
import {
  type CurrentGameParticipantDto,
  type Platform,
  RANKED_FLEX_QUEUE_ID,
  RANKED_QUEUE_IDS,
  RANKED_SOLO_QUEUE_ID,
  SUMMONERS_RIFT_MAP_ID,
} from '@pick-league/shared';
import { type Clock, isAbortError } from '../clock.ts';
import { errorMessage, type Logger } from '../log.ts';
import { PRIORITY, type RiotApi, RiotAuthError } from '../riot/client.ts';
import { toQueueRanks } from '../riot/ranks.ts';
import { classifyError, DeterministicError } from './errors.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

export interface LobbyOptions {
  /** How often due work is looked for (default 1 s). */
  pollMs: number;
  /** Riot not showing the game yet (spectator 404) is asked again after this (default 10 s)… */
  gameNotFoundRetryMs: number;
  /**
   * …and a lookup that has not found its game after this many tries (404s and errors together)
   * ends (default 12: two minutes): `not_found` after a 404, `failed` after an error.
   */
  findAttempts: number;
  /** Errors while the players' ranks are read: the lookup gives up after this many (default 5). */
  rankAttempts: number;
  /** A try that hit an error is made again after this, doubling, at most 1 min (default 5 s). */
  retryMs: number;
  /** Lookups asked longer ago than this are left alone: nobody waits for them (default 30 min). */
  maxAgeMs: number;
  /**
   * A solo queue game's player whose stored solo rank (`players.solo_*`) was refreshed less
   * than this ago is not asked for (default 10 min): the rank must be the one at the game.
   */
  rankReuseMs: number;
  /**
   * After a game end, the user's rank is read at these times after the desktop said so (default
   * +60 s, +3 min, +10 min; the first one is scheduled by the API), until the wins + losses of
   * the game's queue moved: Riot counts a game late.
   */
  gameEndChecksMs: readonly number[];
  /** Rank poll of a user active in the last `activeForMs` (default 30 min, 14 days)… */
  activePollMs: number;
  activeForMs: number;
  /** …and of the others (default 6 h): an unused install should not cost 48 requests a day. */
  idlePollMs: number;
  /** Rank polls at a time (default 2). */
  pollConcurrency: number;
}

export const DEFAULT_LOBBY_OPTIONS: LobbyOptions = {
  pollMs: 1_000,
  gameNotFoundRetryMs: 10_000,
  findAttempts: 12,
  rankAttempts: 5,
  retryMs: 5_000,
  maxAgeMs: 30 * MINUTE,
  rankReuseMs: 10 * MINUTE,
  gameEndChecksMs: [MINUTE, 3 * MINUTE, 10 * MINUTE],
  activePollMs: 30 * MINUTE,
  activeForMs: 14 * DAY,
  idlePollMs: 6 * HOUR,
  pollConcurrency: 2,
};

export interface LobbyDeps {
  platform: Platform;
  db: Db;
  riot: RiotApi;
  clock: Clock;
  log: Logger;
  options?: Partial<LobbyOptions>;
  /**
   * A 401/403 on a request about one player: the error to throw. Riot refuses some players
   * whatever the key: a plain error then (that player fails); the auth error when the key itself
   * is rejected.
   */
  refused(err: RiotAuthError, what: string): Error;
  /** A request about one player went through. */
  accepted(): void;
  /** An error to record (a `RiotAuthError` pauses the platform). */
  onError(kind: string, err: unknown): void;
}

export interface LobbyCounters {
  lookupsFound: number;
  lookupsDone: number;
  lookupsNotFound: number;
  lookupsFailed: number;
  ranksRead: number;
  ranksReused: number;
  gameEndChecks: number;
  rankPolls: number;
  snapshots: number;
  /** Ranked history listings asked for (a counted game end, a games counter that moved). */
  historyRequests: number;
  /** Riot IDs registered when the desktop's History tab opened, and those that failed. */
  registrations: number;
  registrationsFailed: number;
}

/** 'Name#TAG' → its two parts (the tag after the last '#'); nulls when it has no '#'. */
export function splitRiotId(riotId: string | undefined): {
  gameName: string | null;
  tagLine: string | null;
} {
  const i = riotId?.lastIndexOf('#') ?? -1;
  if (!riotId || i <= 0 || i === riotId.length - 1) return { gameName: null, tagLine: null };
  return { gameName: riotId.slice(0, i), tagLine: riotId.slice(i + 1) };
}

/** The players of a spectator-v5 game that can be looked up: bots and hidden players left out. */
export function lobbyParticipants(
  participants: readonly CurrentGameParticipantDto[],
): LobbyParticipantInput[] {
  return participants.flatMap((p) =>
    p.bot || !p.puuid || !(p.championId > 0)
      ? []
      : [{ puuid: p.puuid, teamId: p.teamId, championId: p.championId, ...splitRiotId(p.riotId) }],
  );
}

/**
 * A registered player's snapshots at the start of a game: the game's ranked queue always (the
 * history's starting point, unranked included), the other queue when it changed.
 */
export function gameStartSnapshots(ranks: QueueRanks, queueId: number | null): RankSnapshotInput[] {
  return RANKED_QUEUE_IDS.map((queue) => ({
    queue,
    rank: queue === RANKED_SOLO_QUEUE_ID ? ranks.solo : ranks.flex,
    mode: queue === queueId ? 'always' : 'changed',
  }));
}

/**
 * Whether a queue's `wins + losses` differs from the player's last snapshot of it: a ranked game
 * was counted since (a queue without a snapshot yet says nothing).
 */
export function gamesMoved(last: ReadonlyMap<number, number>, ranks: QueueRanks): boolean {
  return RANKED_QUEUE_IDS.some((queue) => {
    const rank = queue === RANKED_SOLO_QUEUE_ID ? ranks.solo : ranks.flex;
    const before = last.get(queue);
    return rank !== null && before !== undefined && rank.wins + rank.losses !== before;
  });
}

/**
 * A user's snapshots right after their registration: each ranked queue, an unranked one only
 * after a ranked one (the starting point of the history's LP).
 */
export function registerSnapshots(ranks: QueueRanks): RankSnapshotInput[] {
  return RANKED_QUEUE_IDS.map((queue) => {
    const rank = queue === RANKED_SOLO_QUEUE_ID ? ranks.solo : ranks.flex;
    return { queue, rank, mode: rank ? 'always' : 'changed' };
  });
}

const sameRiotId = (
  a: { gameName?: string; tagLine?: string },
  b: { gameName: string; tagLine: string },
) =>
  a.gameName?.toLowerCase() === b.gameName.toLowerCase() &&
  a.tagLine?.toLowerCase() === b.tagLine.toLowerCase();

/** Both queues, each stored when it changed (polls, game ends). */
function changedSnapshots(ranks: QueueRanks): RankSnapshotInput[] {
  return [
    { queue: RANKED_SOLO_QUEUE_ID, rank: ranks.solo, mode: 'changed' },
    { queue: RANKED_FLEX_QUEUE_ID, rank: ranks.flex, mode: 'changed' },
  ];
}

export class LobbyWork {
  readonly options: LobbyOptions;
  readonly counters: LobbyCounters = {
    lookupsFound: 0,
    lookupsDone: 0,
    lookupsNotFound: 0,
    lookupsFailed: 0,
    ranksRead: 0,
    ranksReused: 0,
    gameEndChecks: 0,
    rankPolls: 0,
    snapshots: 0,
    historyRequests: 0,
    registrations: 0,
    registrationsFailed: 0,
  };
  private readonly lookups = new Map<number, Promise<void>>();
  private readonly registrations = new Map<string, Promise<void>>();
  private readonly endChecks = new Map<string, Promise<void>>();
  private readonly polls = new Map<string, Promise<void>>();

  constructor(private readonly deps: LobbyDeps) {
    this.options = { ...DEFAULT_LOBBY_OPTIONS, ...deps.options };
  }

  /** Lookups, registrations, game-end checks and rank polls running now. */
  get active(): number {
    return this.lookups.size + this.registrations.size + this.endChecks.size + this.polls.size;
  }

  /** Starts every due piece of work that is not running yet (each finishes on its own). */
  async tick(signal?: AbortSignal): Promise<void> {
    const { db, platform } = this.deps;
    const now = this.deps.clock.now();
    const lookups = await claimLobbyLookups(db, platform, {
      now: new Date(now),
      since: new Date(now - this.options.maxAgeMs),
      limit: 10 + this.lookups.size,
    });
    for (const l of lookups) {
      if (this.lookups.has(l.gameId)) continue;
      const run = this.runLookup(l, signal).finally(() => this.lookups.delete(l.gameId));
      this.lookups.set(l.gameId, run);
    }
    const registrations = await claimHistoryRegistrations(
      db,
      platform,
      new Date(now),
      5 + this.registrations.size,
    );
    for (const r of registrations) {
      const key = `${r.gameName}#${r.tagLine}`.toLowerCase();
      if (this.registrations.has(key)) continue;
      const run = this.runRegistration(r, signal).finally(() => this.registrations.delete(key));
      this.registrations.set(key, run);
    }
    const checks = await claimGameEndChecks(db, platform, new Date(now), 10 + this.endChecks.size);
    for (const c of checks) {
      const key = `${c.gameId}:${c.puuid}`;
      if (this.endChecks.has(key)) continue;
      const run = this.runGameEndCheck(c, signal).finally(() => this.endChecks.delete(key));
      this.endChecks.set(key, run);
    }
    const room = this.options.pollConcurrency - this.polls.size;
    if (room > 0) {
      const users = await appUsersToPoll(db, platform, new Date(now), room + this.polls.size);
      for (const u of users) {
        if (this.polls.size >= this.options.pollConcurrency) break;
        if (this.polls.has(u.puuid)) continue;
        const run = this.runRankPoll(u, signal).finally(() => this.polls.delete(u.puuid));
        this.polls.set(u.puuid, run);
      }
    }
  }

  /** Resolves once everything started has finished. */
  async drain(): Promise<void> {
    while (this.active > 0) {
      await Promise.allSettled([
        ...this.lookups.values(),
        ...this.registrations.values(),
        ...this.endChecks.values(),
        ...this.polls.values(),
      ]);
    }
  }

  /** Starts what is due and waits for it (tests and one-off runs). */
  async processDue(signal?: AbortSignal): Promise<void> {
    await this.tick(signal);
    await this.drain();
  }

  // -------------------------------------------------------------------------
  // Lookups
  // -------------------------------------------------------------------------

  /** One try of a lookup: the game if it is not found yet, then the ranks. Never rejects. */
  private async runLookup(l: LobbyLookup, signal?: AbortSignal): Promise<void> {
    let lookup = l;
    try {
      if (lookup.status === 'finding') {
        const found = await this.findGame(lookup, signal);
        if (found === null) return;
        // Found: the ranks are read right away, with a fresh count of tries.
        lookup = { ...lookup, status: 'found', queueId: found.queueId, attempts: 0 };
      }
      await this.readRanks(lookup, lookup.queueId, signal);
    } catch (err) {
      await this.lookupFailed(lookup, err);
    }
  }

  /** A request about one player: a refusal for that player only is a deterministic error. */
  private async aboutPlayer<T>(what: string, call: () => Promise<T>): Promise<T> {
    try {
      const value = await call();
      this.deps.accepted();
      return value;
    } catch (err) {
      if (err instanceof RiotAuthError) {
        const refusal = this.deps.refused(err, what);
        throw refusal instanceof RiotAuthError ? refusal : new DeterministicError(refusal.message);
      }
      throw err;
    }
  }

  /**
   * The requester's puuid (registered Riot ID, or account-v1 once), then their game
   * (spectator-v5). Returns null when the lookup is not found yet, failed or has no players.
   */
  private async findGame(
    l: LobbyLookup,
    signal?: AbortSignal,
  ): Promise<{ queueId: number | null } | null> {
    const { db, riot, platform, log } = this.deps;
    let puuid =
      l.requester ?? (await findAppUserByRiotId(db, platform, l.gameName, l.tagLine))?.puuid;
    if (!puuid) {
      const account = await this.aboutPlayer('account of a lobby requester', () =>
        riot.getAccountByRiotId(platform, l.gameName, l.tagLine, PRIORITY.LOBBY, signal),
      );
      if (!account?.puuid) {
        await finishLobbyLookup(db, platform, l.gameId, 'failed', {
          error: 'not_found: no account with this Riot ID',
        });
        this.counters.lookupsFailed++;
        log.warn('lobby lookup failed: unknown Riot ID', { gameId: l.gameId });
        return null;
      }
      puuid = account.puuid;
      await setLobbyRequester(db, platform, l.gameId, puuid);
    }
    const requester = puuid;
    const game = await this.aboutPlayer('game of a lobby requester', () =>
      riot.getActiveGame(platform, requester, PRIORITY.LOBBY, signal),
    );
    if (!game) {
      // Spectator data may lag the client: asked again shortly.
      const status = await retryLobbyLookup(db, platform, l.gameId, {
        error: 'not_found: Riot does not show this game',
        nextTryAt: new Date(this.deps.clock.now() + this.options.gameNotFoundRetryMs),
        maxAttempts: this.options.findAttempts,
        finalStatus: 'not_found',
      });
      if (status === 'not_found') {
        this.counters.lookupsNotFound++;
        log.info('lobby game not found', { gameId: l.gameId });
      }
      return null;
    }
    if (game.gameId !== l.gameId) {
      // One active game per account: the client's game id must be the one Riot shows. Storing
      // another game's players (or registering anyone) under the client's id would let a
      // request pin the wrong players to a real game a genuine user asks about later.
      await finishLobbyLookup(db, platform, l.gameId, 'failed', {
        error: 'not_found: active game differs from the client one',
      });
      this.counters.lookupsFailed++;
      log.warn('lobby lookup failed: active game differs from the client one', {
        gameId: l.gameId,
        activeGameId: game.gameId,
      });
      return null;
    }
    const queueId = game.gameQueueConfigId ?? null;
    if (String(game.mapId) !== SUMMONERS_RIFT_MAP_ID) {
      // The lobby view is for Summoner's Rift only, and only it registers a user.
      await finishLobbyLookup(db, platform, l.gameId, 'done', { queueId });
      this.counters.lookupsDone++;
      log.info("lobby game not on Summoner's Rift", { gameId: l.gameId, mapId: game.mapId });
      return null;
    }
    const participants = lobbyParticipants(game.participants ?? []);
    const me = participants.find((p) => p.puuid === requester);
    const { registered } = await storeLobbyGame(
      db,
      {
        platform,
        gameId: l.gameId,
        queueId,
        participants,
        requester: {
          puuid: requester,
          gameName: me?.gameName ?? l.gameName,
          tagLine: me?.tagLine ?? l.tagLine,
        },
      },
      new Date(this.deps.clock.now()),
      new Date(this.deps.clock.now() + this.options.activePollMs),
    );
    this.counters.lookupsFound++;
    log.info('lobby game found', {
      gameId: l.gameId,
      queueId,
      players: participants.length,
      registered,
    });
    return { queueId };
  }

  /**
   * The ranks of every player not read yet, each stored as it comes. A registered player's
   * answer is also their `game_start` snapshot. A player Riot refuses fails alone; transient
   * errors leave the others for the next try.
   */
  private async readRanks(
    l: LobbyLookup,
    queueId: number | null,
    signal?: AbortSignal,
  ): Promise<void> {
    const { db, riot, platform, clock } = this.deps;
    const toRead = await lobbyPlayersToRead(
      db,
      platform,
      l.gameId,
      new Date(clock.now() - this.options.rankReuseMs),
    );
    const refused: string[] = [];
    const retries: unknown[] = [];
    const results = await Promise.allSettled(
      toRead.map(async (p) => {
        if (!p.registered && queueId === RANKED_SOLO_QUEUE_ID && p.recentSolo) {
          // The flex queue has no stored column: only a solo queue game can skip the request.
          await storeLobbyPlayerRanks(
            db,
            platform,
            l.gameId,
            p.puuid,
            { solo: p.recentSolo.rank, flex: null },
            p.recentSolo.refreshedAt,
          );
          this.counters.ranksReused++;
          return;
        }
        try {
          const entries = await this.aboutPlayer('rank of a lobby player', () =>
            riot.getLeagueEntries(platform, p.puuid, PRIORITY.LOBBY, signal),
          );
          const takenAt = new Date(clock.now());
          const ranks = toQueueRanks(entries ?? []);
          await storeLobbyPlayerRanks(db, platform, l.gameId, p.puuid, ranks, takenAt);
          this.counters.ranksRead++;
          if (p.registered) {
            await this.historyIfMoved(p.puuid, ranks, takenAt);
            this.counters.snapshots += await storeRankSnapshots(
              db,
              p.puuid,
              takenAt,
              'game_start',
              gameStartSnapshots(ranks, queueId),
            );
          }
        } catch (err) {
          const kind = classifyError(err);
          if (kind === 'abort' || kind === 'auth') throw err;
          if (kind === 'deterministic') refused.push(p.puuid);
          else retries.push(err);
        }
      }),
    );
    for (const r of results) {
      if (r.status === 'rejected') throw r.reason;
    }
    const now = new Date(clock.now());
    await failLobbyPlayerRanks(db, platform, l.gameId, refused, now);
    const [retry] = retries;
    if (retry !== undefined) {
      this.deps.onError('lobby ranks', retry);
      await this.retryRanks(l, `${classifyError(retry)}: ${errorMessage(retry)}`);
      return;
    }
    if (await completeLobbyLookup(db, platform, l.gameId)) this.counters.lookupsDone++;
  }

  /** The ranks will be asked again; after `rankAttempts` the lookup gives up on the unread ones. */
  private async retryRanks(l: LobbyLookup, error: string): Promise<void> {
    const { db, platform, clock } = this.deps;
    const status = await retryLobbyLookup(db, platform, l.gameId, {
      error,
      nextTryAt: new Date(clock.now() + this.backoff(l.attempts)),
      maxAttempts: this.options.rankAttempts,
      finalStatus: 'done',
    });
    if (status === 'done') {
      await failLobbyPlayerRanks(db, platform, l.gameId, 'unread', new Date(clock.now()));
      this.counters.lookupsDone++;
    }
  }

  /** An error outside the per-player rank requests (account, spectator, database). */
  private async lookupFailed(l: LobbyLookup, err: unknown): Promise<void> {
    const kind = classifyError(err);
    if (kind === 'abort') return;
    this.deps.onError('lobby lookup', err);
    const error = `${kind}: ${errorMessage(err)}`;
    try {
      if (l.status === 'found') {
        await this.retryRanks(l, error);
        return;
      }
      const status: LobbyLookupStatus = await retryLobbyLookup(
        this.deps.db,
        this.deps.platform,
        l.gameId,
        {
          error,
          nextTryAt: new Date(this.deps.clock.now() + this.backoff(l.attempts)),
          maxAttempts: kind === 'deterministic' ? 1 : this.options.findAttempts,
          finalStatus: 'failed',
        },
      );
      if (status === 'failed') this.counters.lookupsFailed++;
    } catch (dbErr) {
      this.deps.log.warn('lobby lookup failure not recorded', { error: errorMessage(dbErr) });
    }
  }

  private backoff(attempts: number): number {
    return Math.min(this.options.retryMs * 2 ** Math.min(attempts, 10), MINUTE);
  }

  // -------------------------------------------------------------------------
  // Registrations (the desktop's History tab opened)
  // -------------------------------------------------------------------------

  /**
   * One try of a registration request: the puuid, the user registered, their rank read, their
   * first listing due. Never rejects.
   */
  private async runRegistration(r: HistoryRegistration, signal?: AbortSignal): Promise<void> {
    const { db, riot, platform, clock, log } = this.deps;
    try {
      const account = await this.aboutPlayer('account of a history registration', () =>
        riot.getAccountByRiotId(platform, r.gameName, r.tagLine, PRIORITY.LOBBY, signal),
      );
      if (!account?.puuid) {
        await finishHistoryRegistration(db, r, 'failed', 'not_found: no account with this Riot ID');
        this.counters.registrationsFailed++;
        log.warn('history registration failed: unknown Riot ID');
        return;
      }
      const puuid = account.puuid;
      const riotId = {
        platform,
        gameName: account.gameName || r.gameName,
        tagLine: account.tagLine || r.tagLine,
      };
      const holder = await findAppUserByRiotId(db, platform, riotId.gameName, riotId.tagLine);
      if (holder && holder.puuid !== puuid) {
        // Riot gives this Riot ID to another account now: the registered player who held it
        // renamed. Their current Riot ID frees this one; their history stays theirs.
        const current = await this.aboutPlayer('account of a renamed app user', () =>
          riot.getAccountByPuuid(platform, holder.puuid, PRIORITY.LOBBY, signal),
        );
        const moved =
          current?.gameName &&
          current.tagLine &&
          !sameRiotId(current, riotId) &&
          (await renameAppUser(db, holder.puuid, {
            platform,
            gameName: current.gameName,
            tagLine: current.tagLine,
          }));
        if (!moved) {
          await finishHistoryRegistration(
            db,
            r,
            'failed',
            'conflict: the Riot ID is held by another registered player',
          );
          this.counters.registrationsFailed++;
          log.warn('history registration failed: Riot ID held by another registered player');
          return;
        }
        log.info('app user renamed', { reason: 'Riot ID taken by another account' });
      }
      const registered = await registerAppUser(
        db,
        { puuid, ...riotId },
        new Date(clock.now()),
        new Date(clock.now() + this.options.activePollMs),
      );
      if (!registered) throw new Error('registration not stored: Riot ID taken meanwhile');
      const entries = await this.aboutPlayer('rank of a registered user', () =>
        riot.getLeagueEntries(platform, puuid, PRIORITY.LOBBY, signal),
      );
      const takenAt = new Date(clock.now());
      const ranks = toQueueRanks(entries ?? []);
      await this.historyIfMoved(puuid, ranks, takenAt);
      this.counters.snapshots += await storeRankSnapshots(
        db,
        puuid,
        takenAt,
        'register',
        registerSnapshots(ranks),
      );
      // The last 20 games of a new user (an existing one: the games since the last listing).
      await requestHistorySync(db, puuid, takenAt, { expectsGame: false });
      await finishHistoryRegistration(db, r, 'registered');
      this.counters.registrations++;
      log.info('history registration done');
    } catch (err) {
      await this.registrationFailed(r, err);
    }
  }

  private async registrationFailed(r: HistoryRegistration, err: unknown): Promise<void> {
    const kind = classifyError(err);
    if (kind === 'abort') return;
    this.deps.onError('history registration', err);
    try {
      const status = await retryHistoryRegistration(this.deps.db, r, {
        error: `${kind}: ${errorMessage(err)}`,
        nextTryAt: new Date(this.deps.clock.now() + this.backoff(r.attempts)),
        maxAttempts: kind === 'deterministic' ? 1 : this.options.rankAttempts,
      });
      if (status === 'failed') this.counters.registrationsFailed++;
    } catch (dbErr) {
      this.deps.log.warn('history registration failure not recorded', {
        error: errorMessage(dbErr),
      });
    }
  }

  // -------------------------------------------------------------------------
  // Game ends and rank polls
  // -------------------------------------------------------------------------

  /**
   * The user's rank after their game: stored as `game_end` when it differs from the last
   * snapshot; asked again until the game's queue counted the game, at most
   * `gameEndChecksMs.length` times. Never rejects.
   */
  private async runGameEndCheck(c: GameEndCheck, signal?: AbortSignal): Promise<void> {
    const { db, riot, platform, clock } = this.deps;
    const offsets = this.options.gameEndChecksMs;
    const later = offsets[c.endChecks + 1];
    const next = later === undefined ? null : new Date(c.endRequestedAt.getTime() + later);
    try {
      const entries = await this.aboutPlayer('rank after a game', () =>
        riot.getLeagueEntries(platform, c.puuid, PRIORITY.LOBBY, signal),
      );
      const takenAt = new Date(clock.now());
      const ranks = toQueueRanks(entries ?? []);
      const moved = await this.historyIfMoved(c.puuid, ranks, takenAt);
      this.counters.snapshots += await storeRankSnapshots(
        db,
        c.puuid,
        takenAt,
        'game_end',
        changedSnapshots(ranks),
      );
      this.counters.gameEndChecks++;
      const rank = c.queueId === RANKED_FLEX_QUEUE_ID ? ranks.flex : ranks.solo;
      const games = rank ? rank.wins + rank.losses : 0;
      // Without a start rank, the counters of the user's last snapshot (from before the game)
      // tell whether Riot counted it.
      const counted = c.gamesAtStart === null ? moved : games !== c.gamesAtStart;
      // The game was counted: its match is listed (unless the snapshots already said so).
      if (counted && !moved) await this.requestHistory(c.puuid, takenAt);
      await recordGameEndCheck(db, platform, c.gameId, c.puuid, counted ? null : next);
    } catch (err) {
      const kind = classifyError(err);
      if (kind === 'abort') return;
      this.deps.onError('game end', err);
      try {
        // A transient error uses one of the checks; anything else ends them (the poll goes on).
        await recordGameEndCheck(
          db,
          platform,
          c.gameId,
          c.puuid,
          kind === 'transient' ? next : null,
        );
      } catch (dbErr) {
        this.deps.log.warn('game end check not recorded', { error: errorMessage(dbErr) });
      }
    }
  }

  /** One rank poll of a registered user: snapshots of what changed. Never rejects. */
  private async runRankPoll(
    u: { puuid: string; lastActiveAt: Date },
    signal?: AbortSignal,
  ): Promise<void> {
    const { db, riot, platform, clock } = this.deps;
    const now = clock.now();
    const active = now - u.lastActiveAt.getTime() < this.options.activeForMs;
    const next = new Date(now + (active ? this.options.activePollMs : this.options.idlePollMs));
    try {
      const entries = await this.aboutPlayer('rank poll', () =>
        riot.getLeagueEntries(platform, u.puuid, PRIORITY.RANK_POLL, signal),
      );
      const takenAt = new Date(clock.now());
      const ranks = toQueueRanks(entries ?? []);
      await this.historyIfMoved(u.puuid, ranks, takenAt);
      this.counters.snapshots += await storeRankSnapshots(
        db,
        u.puuid,
        takenAt,
        'poll',
        changedSnapshots(ranks),
      );
      this.counters.rankPolls++;
    } catch (err) {
      if (isAbortError(err)) return;
      this.deps.onError('rank poll', err);
    }
    try {
      await setNextRankPoll(db, u.puuid, next);
    } catch (err) {
      this.deps.log.warn('next rank poll not recorded', { error: errorMessage(err) });
    }
  }

  /**
   * Before a registered player's snapshots of a Riot answer are stored: when a games counter
   * moved since their last snapshot, their ranked history is due for a listing. Returns whether
   * it moved.
   */
  private async historyIfMoved(puuid: string, ranks: QueueRanks, now: Date): Promise<boolean> {
    const moved = gamesMoved(await lastSnapshotGames(this.deps.db, puuid), ranks);
    if (moved) await this.requestHistory(puuid, now);
    return moved;
  }

  private async requestHistory(puuid: string, now: Date): Promise<void> {
    await requestHistorySync(this.deps.db, puuid, now);
    this.counters.historyRequests++;
  }
}

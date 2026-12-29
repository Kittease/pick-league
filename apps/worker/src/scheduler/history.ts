/**
 * Ranked history of the app's users (docs/architecture.md, "Ranked history").
 *
 * A user's ranked games are listed (match-v5, regional host: one request with `type=ranked`,
 * which covers solo/duo and flex) when a listing is due: their registration (the last 20 games),
 * after their game end was counted, or when a read of their rank (poll, game start) saw their
 * games counter move (games played without the app). Every listed game not stored yet is fetched
 * with its timeline (two requests; a remake: one) and stored in the history's own tables, at
 * `PRIORITY.HISTORY`. What the impact score reads of each player is stored with it, including
 * what their lane's matchup gives on average that day (from the lane statistics, the one thing
 * read from the stats tables here).
 *
 * Then the rest of the season comes in the background (`PRIORITY.HISTORY_BACKFILL`, one page of
 * up to 100 ids at a time, the users in turn): backward from the newest game, until the stored
 * games cover the `wins + losses` of the user's latest snapshots (both queues), a page comes
 * back empty, or `seasonCap` games were listed. A history page that reached the end of the
 * stored games asks for the next page: its first `pageGames` games come at `PRIORITY.HISTORY`,
 * and a page of another user running at the low priority stops early to let it through.
 *
 * At the end of each listing the user's champion masteries are read again (platform host, one request),
 * for the champion stats. Games stored before the lane, the control wards bought (migration 0052)
 * and the impact score's inputs (0053) were kept are fetched once more, one at a time at
 * `PRIORITY.HISTORY_BACKFILL`.
 *
 * Nothing here writes the crawler's tables: a user's game the crawler stored too is fetched
 * again (the crawler keeps other fields). Puuids are never logged.
 */
import {
  claimHistorySyncs,
  claimSeasonBackfills,
  type Db,
  failHistoryRefetch,
  finishHistoryRefetch,
  finishHistorySync,
  finishSeasonPage,
  type HistoryRefetch,
  type HistorySync,
  linkAppUserMatches,
  listLaneSums,
  nextHistoryRefetch,
  type ParsedHistoryMatch,
  type SeasonBackfill,
  seasonPagesAsked,
  seasonProgress,
  storeAppUserMasteries,
  storedHistoryMatchIds,
  storeHistoryMatch,
} from '@pick-league/db';
import { type LanePlayer, laneExpectation, type Platform } from '@pick-league/shared';
import type { Clock } from '../clock.ts';
import { errorMessage, type Logger } from '../log.ts';
import { parseHistoryMatch } from '../parser/parse-history-match.ts';
import { PRIORITY, type Priority, type RiotApi, RiotAuthError } from '../riot/client.ts';
import { classifyError, DeterministicError } from './errors.ts';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

export interface HistoryOptions {
  /** Listings at a time (default 1): nobody waits on the second. */
  concurrency: number;
  /** Games a new user's first listing holds (default 20). */
  backfillGames: number;
  /** Season pages at a time (default 1): a lane of their own, so they never hold up a listing. */
  seasonConcurrency: number;
  /**
   * The season backfill stops once this many games were listed (default 600): a player whose
   * stored games never reach their counters (games Riot no longer serves) stops there.
   */
  seasonCap: number;
  /** Games of an asked season page fetched at `PRIORITY.HISTORY` (default 20: a history page). */
  pageGames: number;
  /** Ids per listing page, and pages at most (default 100, 5). */
  pageSize: number;
  maxPages: number;
  /**
   * The next listing starts this long before the last one began (default 2 h): a game in
   * progress then (match-v5 lists finished games only) is in the next one.
   */
  overlapMs: number;
  /**
   * A listing asked for after a game that finds no new game is made again after this, at most
   * `missingTries` times in all (default 2 min, 3): match-v5 may list a game after the ranked
   * counter counted it.
   */
  missingRetryMs: number;
  missingTries: number;
  /** After an error, tried again after this, doubling, at most 30 min (default 1 min)… */
  errorRetryMs: number;
  /** …and given up after this many tries (default 5): the next game asks again. */
  errorTries: number;
}

export const DEFAULT_HISTORY_OPTIONS: HistoryOptions = {
  concurrency: 1,
  backfillGames: 20,
  seasonConcurrency: 1,
  seasonCap: 600,
  pageGames: 20,
  pageSize: 100,
  maxPages: 5,
  overlapMs: 2 * HOUR,
  missingRetryMs: 2 * MINUTE,
  missingTries: 3,
  errorRetryMs: MINUTE,
  errorTries: 5,
};

export interface HistoryDeps {
  platform: Platform;
  db: Db;
  riot: RiotApi;
  clock: Clock;
  log: Logger;
  options?: Partial<HistoryOptions>;
  /** A 401/403 on a request about one player: the error to throw (see `LobbyDeps.refused`). */
  refused(err: RiotAuthError, what: string): Error;
  /** A request about one player went through. */
  accepted(): void;
  /** An error to record (a `RiotAuthError` pauses the platform). */
  onError(kind: string, err: unknown): void;
}

export interface HistoryCounters {
  syncs: number;
  backfills: number;
  matchesStored: number;
  matchesLinked: number;
  syncsFailed: number;
  /** Season pages listed, those that stopped early for an asked page, and backfills ended. */
  seasonPages: number;
  seasonYields: number;
  seasonsDone: number;
  /** Games fetched again for the columns of migrations 0052 and 0053. */
  matchesRefetched: number;
}

/**
 * The parsed game with what each player's lane gives on average at 15 minutes, as the lane
 * statistics stand now. As it is when no player has the impact score's inputs.
 */
export async function withLaneExpected(
  db: Db,
  parsed: ParsedHistoryMatch,
): Promise<ParsedHistoryMatch> {
  const players = parsed.participants.flatMap(({ participantId, teamId, position, championId }) =>
    position ? [{ participantId, teamId, position, championId }] : [],
  );
  if (players.length === 0 || parsed.participants.every((p) => !p.impactStats)) return parsed;
  const { pairs, champions } = await listLaneSums(db, players);
  const isBot = (p: LanePlayer) => p.position === 'BOTTOM' || p.position === 'UTILITY';
  return {
    ...parsed,
    participants: parsed.participants.map((p) => {
      const me = players.find((o) => o.participantId === p.participantId);
      if (!me || !p.impactStats) return p;
      const lane = players.filter((o) => (isBot(me) ? isBot(o) : o.position === me.position));
      const duo = lane.find((o) => o.teamId === me.teamId && o.position !== me.position) ?? null;
      const enemies = lane.filter((o) => o.teamId !== me.teamId);
      const laneExpected = laneExpectation(me, duo, enemies, pairs, champions);
      return { ...p, impactStats: { ...p.impactStats, laneExpected } };
    }),
  };
}

export class HistoryWork {
  readonly options: HistoryOptions;
  readonly counters: HistoryCounters = {
    syncs: 0,
    backfills: 0,
    matchesStored: 0,
    matchesLinked: 0,
    syncsFailed: 0,
    seasonPages: 0,
    seasonYields: 0,
    seasonsDone: 0,
    matchesRefetched: 0,
  };
  private readonly running = new Map<string, Promise<void>>();
  private readonly seasons = new Map<string, Promise<void>>();
  private refetching: Promise<void> | null = null;

  constructor(private readonly deps: HistoryDeps) {
    this.options = { ...DEFAULT_HISTORY_OPTIONS, ...deps.options };
  }

  get active(): number {
    return this.running.size + this.seasons.size + (this.refetching ? 1 : 0);
  }

  /** Starts the due listings and season pages that fit (each finishes on its own). */
  async tick(signal?: AbortSignal): Promise<void> {
    const { db, platform, clock } = this.deps;
    const room = this.options.concurrency - this.running.size;
    if (room > 0) {
      const due = await claimHistorySyncs(
        db,
        platform,
        new Date(clock.now()),
        room + this.running.size,
      );
      for (const u of due) {
        if (this.running.size >= this.options.concurrency) break;
        if (this.running.has(u.puuid)) continue;
        const run = this.runSync(u, signal).finally(() => this.running.delete(u.puuid));
        this.running.set(u.puuid, run);
      }
    }
    const seasonRoom = this.options.seasonConcurrency - this.seasons.size;
    if (seasonRoom > 0) {
      const due = await claimSeasonBackfills(
        db,
        platform,
        new Date(clock.now()),
        seasonRoom + this.seasons.size,
      );
      for (const u of due) {
        if (this.seasons.size >= this.options.seasonConcurrency) break;
        if (this.seasons.has(u.puuid)) continue;
        const run = this.runSeasonPage(u, signal).finally(() => this.seasons.delete(u.puuid));
        this.seasons.set(u.puuid, run);
      }
    }
    if (!this.refetching) {
      const due = await nextHistoryRefetch(db, platform, new Date(clock.now()));
      if (due) {
        this.refetching = this.runRefetch(due, signal).finally(() => {
          this.refetching = null;
        });
      }
    }
  }

  async drain(): Promise<void> {
    while (this.active > 0) {
      await Promise.allSettled([
        ...this.running.values(),
        ...this.seasons.values(),
        ...(this.refetching ? [this.refetching] : []),
      ]);
    }
  }

  /** Starts what is due and waits for it, until nothing is due (tests and one-off runs). */
  async processDue(signal?: AbortSignal): Promise<void> {
    await this.tick(signal);
    await this.drain();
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

  /** The user's ranked match ids since the last listing (the last few for a new user). */
  private async listIds(u: HistorySync, priority: Priority, signal?: AbortSignal) {
    const { riot, platform } = this.deps;
    if (u.matchesSyncedUntil === null) {
      return this.aboutPlayer('ranked history listing', () =>
        riot.getMatchIds(
          platform,
          u.puuid,
          { queue: null, count: this.options.backfillGames, priority },
          signal,
        ),
      );
    }
    const startTime = u.matchesSyncedUntil.getTime() / 1000;
    const ids: string[] = [];
    for (let page = 0; page < this.options.maxPages; page++) {
      const batch = await this.aboutPlayer('ranked history listing', () =>
        riot.getMatchIds(
          platform,
          u.puuid,
          {
            queue: null,
            startTime,
            start: page * this.options.pageSize,
            count: this.options.pageSize,
            priority,
          },
          signal,
        ),
      );
      ids.push(...batch);
      if (batch.length < this.options.pageSize) break;
    }
    return ids;
  }

  /**
   * A game as the history stores it: the match, then its timeline at the same priority. Null
   * when Riot does not serve it or the history does not keep its queue. A remake gets no impact
   * score, so its timeline is not asked for; without a timeline (404) the game has none either.
   */
  private async fetchGame(
    matchId: string,
    priority: Priority,
    signal?: AbortSignal,
  ): Promise<ParsedHistoryMatch | null> {
    const { db, riot, platform } = this.deps;
    const match = await riot.getMatch(platform, matchId, signal, priority);
    const parsed = match ? parseHistoryMatch(match) : null;
    if (!match || !parsed || parsed.match.remake) return parsed;
    const timeline = await riot.getTimeline(platform, matchId, signal, priority);
    const withStats = timeline ? parseHistoryMatch(match, timeline) : parsed;
    return withStats && withLaneExpected(db, withStats);
  }

  /** One listing of a user and the fetch of the games not stored yet. Never rejects. */
  private async runSync(u: HistorySync, signal?: AbortSignal): Promise<void> {
    const { db, clock, log } = this.deps;
    const startedAt = new Date(clock.now());
    // Someone waits for every listing: a game they just played, or their first 20 games.
    const priority = PRIORITY.HISTORY;
    try {
      const ids = await this.listIds(u, priority, signal);
      const stored = await storedHistoryMatchIds(db, ids);
      // Games another user's listing stored (both played them): no request.
      let added = await linkAppUserMatches(db, u.puuid, [...stored]);
      this.counters.matchesLinked += added;
      let retry: unknown;
      for (const id of ids) {
        if (stored.has(id)) continue;
        try {
          const parsed = await this.fetchGame(id, priority, signal);
          if (!parsed) continue;
          await storeHistoryMatch(db, parsed, u.puuid);
          this.counters.matchesStored++;
          added++;
        } catch (err) {
          const kind = classifyError(err);
          if (kind === 'abort' || kind === 'auth') throw err;
          if (kind === 'deterministic') {
            // The same answer next time: left out of the history.
            log.warn('ranked history game skipped', { matchId: id, error: errorMessage(err) });
          } else {
            retry ??= err;
          }
        }
      }
      const syncedUntil = new Date(startedAt.getTime() - this.options.overlapMs);
      if (retry !== undefined) {
        // Where the next listing starts stays: the failed games are listed again.
        await this.failed(u, startedAt, retry);
        return;
      }
      const missing =
        u.expectsGame &&
        u.matchesSyncedUntil !== null &&
        added === 0 &&
        u.tries + 1 < this.options.missingTries;
      // Before the end of the listing: a view waiting for it reads them with the games.
      if (!missing) await this.readMasteries(u.puuid, signal);
      await finishHistorySync(db, u.puuid, {
        startedAt,
        syncedUntil,
        retryAt: missing ? new Date(clock.now() + this.options.missingRetryMs) : null,
        backfilled: true,
      });
      if (u.matchesSyncedUntil === null) this.counters.backfills++;
      else this.counters.syncs++;
      log.info('ranked history listed', {
        games: ids.length,
        added,
        backfill: u.matchesSyncedUntil === null,
      });
    } catch (err) {
      if (classifyError(err) === 'abort') return;
      await this.failed(u, startedAt, err);
    }
  }

  /** The user's champion masteries; an error leaves those stored until the next listing. */
  private async readMasteries(puuid: string, signal?: AbortSignal): Promise<void> {
    const { db, riot, platform } = this.deps;
    try {
      const list = await this.aboutPlayer('champion masteries', () =>
        riot.getMasteries(platform, puuid, PRIORITY.HISTORY, signal),
      );
      if (list === null) return;
      await storeAppUserMasteries(
        db,
        puuid,
        list.map((m) => ({
          championId: m.championId,
          level: m.championLevel ?? 0,
          points: m.championPoints ?? 0,
        })),
      );
    } catch (err) {
      if (classifyError(err) === 'abort') throw err;
      this.deps.onError('champion masteries', err);
    }
  }

  /** One stored game fetched again for the columns it was stored without. Never rejects. */
  private async runRefetch(due: HistoryRefetch, signal?: AbortSignal): Promise<void> {
    const { db, clock, log } = this.deps;
    try {
      // Null: Riot no longer serves the game, whose lane stays unknown.
      const parsed = await this.fetchGame(due.matchId, PRIORITY.HISTORY_BACKFILL, signal);
      await finishHistoryRefetch(db, due.matchId, parsed?.participants ?? []);
      this.counters.matchesRefetched++;
    } catch (err) {
      const kind = classifyError(err);
      if (kind === 'abort') return;
      this.deps.onError('ranked history refetch', err);
      const giveUp = due.tries + 1 >= this.options.errorTries || kind === 'deterministic';
      const wait = Math.min(this.options.errorRetryMs * 2 ** Math.min(due.tries, 10), 30 * MINUTE);
      try {
        await failHistoryRefetch(db, due.matchId, giveUp ? null : new Date(clock.now() + wait));
      } catch (dbErr) {
        log.warn('ranked history refetch failure not recorded', { error: errorMessage(dbErr) });
      }
    }
  }

  /**
   * One page of a user's season backfill: up to `pageSize` ids from `offset`, and the fetch of
   * the games not stored yet. Never rejects.
   */
  private async runSeasonPage(u: SeasonBackfill, signal?: AbortSignal): Promise<void> {
    const { db, riot, platform, clock, log } = this.deps;
    const startedAt = new Date(clock.now());
    const opts = this.options;
    let asked = u.askedAt !== null;
    // The asks of a history page this page serves: those made before it started, or before it
    // saw one of this user's while running.
    let served: Date | null = asked ? startedAt : null;
    try {
      const before = await seasonProgress(db, u.puuid);
      if (
        (before.target !== null && before.stored >= before.target) ||
        u.offset >= opts.seasonCap
      ) {
        await this.seasonDone(u, startedAt, null);
        return;
      }
      const count = Math.min(opts.pageSize, opts.seasonCap - u.offset);
      const ids = await this.aboutPlayer('ranked season listing', () =>
        riot.getMatchIds(
          platform,
          u.puuid,
          {
            queue: null,
            start: u.offset,
            count,
            priority: asked ? PRIORITY.HISTORY : PRIORITY.HISTORY_BACKFILL,
          },
          signal,
        ),
      );
      const stored = await storedHistoryMatchIds(db, ids);
      this.counters.matchesLinked += await linkAppUserMatches(db, u.puuid, [...stored]);
      let urgent = asked ? opts.pageGames : 0;
      let processed = 0;
      let yielded = false;
      let retry: unknown;
      for (const id of ids) {
        if (!stored.has(id)) {
          if (urgent === 0) {
            // A history page asked for a season page: one running at the low priority lets it
            // through (this user's own: the rest of this page comes sooner instead).
            const wanted = await seasonPagesAsked(db, platform, new Date(clock.now()));
            if (wanted.has(u.puuid) && !asked) {
              asked = true;
              served = new Date(clock.now());
              urgent = opts.pageGames;
            } else if ([...wanted].some((p) => p !== u.puuid)) {
              yielded = true;
              break;
            }
          }
          const priority = urgent > 0 ? PRIORITY.HISTORY : PRIORITY.HISTORY_BACKFILL;
          try {
            const parsed = await this.fetchGame(id, priority, signal);
            if (parsed) {
              await storeHistoryMatch(db, parsed, u.puuid);
              this.counters.matchesStored++;
            }
          } catch (err) {
            const kind = classifyError(err);
            if (kind === 'abort' || kind === 'auth') throw err;
            if (kind === 'deterministic') {
              log.warn('ranked history game skipped', { matchId: id, error: errorMessage(err) });
            } else {
              retry = err;
              break;
            }
          }
          if (urgent > 0) urgent--;
        }
        processed++;
      }
      const offset = u.offset + processed;
      if (retry !== undefined) {
        // The games fetched stay; the page starts again from the one that failed.
        await this.seasonFailed(u, startedAt, retry, offset);
        return;
      }
      this.counters.seasonPages++;
      if (yielded) this.counters.seasonYields++;
      const after = await seasonProgress(db, u.puuid);
      const done =
        (!yielded && ids.length < count) ||
        offset >= opts.seasonCap ||
        (after.target !== null && after.stored >= after.target);
      if (done) {
        await this.seasonDone(u, startedAt, offset);
      } else {
        await finishSeasonPage(db, u.puuid, {
          startedAt,
          offset,
          done: false,
          nextAt: new Date(clock.now()),
          served,
          failed: false,
        });
      }
      log.info('ranked season page listed', {
        games: ids.length,
        offset,
        stored: after.stored,
        target: after.target,
        done,
        yielded,
      });
    } catch (err) {
      if (classifyError(err) === 'abort') return;
      await this.seasonFailed(u, startedAt, err, null);
    }
  }

  private async seasonDone(u: SeasonBackfill, startedAt: Date, offset: number | null) {
    await finishSeasonPage(this.deps.db, u.puuid, {
      startedAt,
      offset,
      done: true,
      nextAt: null,
      served: startedAt,
      failed: false,
    });
    this.counters.seasonsDone++;
  }

  /** A season page that hit an error: tried again later; the backfill ends after `errorTries`. */
  private async seasonFailed(
    u: SeasonBackfill,
    startedAt: Date,
    err: unknown,
    offset: number | null,
  ): Promise<void> {
    const { db, clock, log } = this.deps;
    this.deps.onError('ranked season', err);
    const giveUp = u.tries + 1 >= this.options.errorTries || classifyError(err) === 'deterministic';
    const wait = Math.min(this.options.errorRetryMs * 2 ** Math.min(u.tries, 10), 30 * MINUTE);
    try {
      await finishSeasonPage(db, u.puuid, {
        startedAt,
        offset,
        done: giveUp,
        nextAt: giveUp ? null : new Date(clock.now() + wait),
        served: null,
        failed: !giveUp,
      });
      if (giveUp) this.counters.seasonsDone++;
    } catch (dbErr) {
      log.warn('ranked season failure not recorded', { error: errorMessage(dbErr) });
    }
  }

  /** A listing that hit an error: tried again later, given up after `errorTries`. */
  private async failed(u: HistorySync, startedAt: Date, err: unknown): Promise<void> {
    const { db, clock, log } = this.deps;
    this.deps.onError('ranked history', err);
    const giveUp = u.tries + 1 >= this.options.errorTries || classifyError(err) === 'deterministic';
    const wait = Math.min(this.options.errorRetryMs * 2 ** Math.min(u.tries, 10), 30 * MINUTE);
    if (giveUp) this.counters.syncsFailed++;
    try {
      await finishHistorySync(db, u.puuid, {
        startedAt,
        syncedUntil: null,
        retryAt: giveUp ? null : new Date(clock.now() + wait),
        backfilled: giveUp,
      });
    } catch (dbErr) {
      log.warn('ranked history failure not recorded', { error: errorMessage(dbErr) });
    }
  }
}

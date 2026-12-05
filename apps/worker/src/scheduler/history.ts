/**
 * Ranked history of the app's users (docs/architecture.md, "Ranked history").
 *
 * A user's ranked games are listed (match-v5, regional host: one request with `type=ranked`,
 * which covers solo/duo and flex) when a listing is due: after their game end was counted, or
 * when a read of their rank (poll, game start) saw their games counter move (games played
 * without the app). Every listed game not stored yet is fetched (no timeline) and stored in the
 * history's own tables, at `PRIORITY.HISTORY`. A new user gets the last 20 ranked games once, at
 * `PRIORITY.HISTORY_BACKFILL`, below the apex players' listings.
 *
 * Nothing here writes the crawler's tables: a user's game the crawler stored too is fetched
 * again (the crawler keeps other fields). Puuids are never logged.
 */
import {
  claimHistorySyncs,
  type Db,
  finishHistorySync,
  type HistorySync,
  linkAppUserMatches,
  storedHistoryMatchIds,
  storeHistoryMatch,
} from '@pick-league/db';
import type { Platform } from '@pick-league/shared';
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
  /** Games a new user's backfill lists (default 20). */
  backfillGames: number;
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
}

export class HistoryWork {
  readonly options: HistoryOptions;
  readonly counters: HistoryCounters = {
    syncs: 0,
    backfills: 0,
    matchesStored: 0,
    matchesLinked: 0,
    syncsFailed: 0,
  };
  private readonly running = new Map<string, Promise<void>>();

  constructor(private readonly deps: HistoryDeps) {
    this.options = { ...DEFAULT_HISTORY_OPTIONS, ...deps.options };
  }

  get active(): number {
    return this.running.size;
  }

  /** Starts the due listings that fit (each finishes on its own). */
  async tick(signal?: AbortSignal): Promise<void> {
    const room = this.options.concurrency - this.running.size;
    if (room <= 0) return;
    const { db, platform, clock } = this.deps;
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

  async drain(): Promise<void> {
    while (this.running.size > 0) await Promise.allSettled([...this.running.values()]);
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

  /** One listing of a user and the fetch of the games not stored yet. Never rejects. */
  private async runSync(u: HistorySync, signal?: AbortSignal): Promise<void> {
    const { db, riot, platform, clock, log } = this.deps;
    const startedAt = new Date(clock.now());
    const asked = u.requestedAt !== null;
    const priority = asked ? PRIORITY.HISTORY : PRIORITY.HISTORY_BACKFILL;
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
          const match = await riot.getMatch(platform, id, signal, priority);
          const parsed = match ? parseHistoryMatch(match) : null;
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
      const missing = asked && added === 0 && u.tries + 1 < this.options.missingTries;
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

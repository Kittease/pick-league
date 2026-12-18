import type { Platform } from '@pick-league/shared';
import type { Queryable } from '../client.ts';

// ---------------------------------------------------------------------------
// The ranked history from the moment the History tab opens (0044): registration requests
// (`history_registrations`), the season backfill of each user and the sync state the API
// answers. Nothing here writes the crawler's tables.
// ---------------------------------------------------------------------------

export type HistoryRegistrationStatus = 'pending' | 'registered' | 'failed';

export interface HistoryRegistration {
  platform: Platform;
  /** As the desktop sent it. */
  gameName: string;
  tagLine: string;
  status: HistoryRegistrationStatus;
  attempts: number;
  lastError: string | null;
  requestedAt: Date;
  nextTryAt: Date;
}

type RegistrationRow = {
  platform: Platform;
  game_name: string;
  tag_line: string;
  status: HistoryRegistrationStatus;
  attempts: number;
  last_error: string | null;
  requested_at: Date;
  next_try_at: Date;
};

const toRegistration = (r: RegistrationRow): HistoryRegistration => ({
  platform: r.platform,
  gameName: r.game_name,
  tagLine: r.tag_line,
  status: r.status,
  attempts: r.attempts,
  lastError: r.last_error,
  requestedAt: r.requested_at,
  nextTryAt: r.next_try_at,
});

/** The registration request of a Riot ID (case-insensitive), if any. */
export async function getHistoryRegistration(
  q: Queryable,
  platform: Platform,
  gameName: string,
  tagLine: string,
): Promise<HistoryRegistration | null> {
  const [row] = await q<RegistrationRow[]>`
    SELECT platform, game_name, tag_line, status, attempts, last_error, requested_at, next_try_at
    FROM history_registrations
    WHERE platform = ${platform} AND lower(game_name) = lower(${gameName})
      AND lower(tag_line) = lower(${tagLine})`;
  return row ? toRegistration(row) : null;
}

/**
 * Queues the registration of a Riot ID: a new row, or a request that failed on Riot errors (not
 * an unknown Riot ID) asked again, which starts over. Returns the request as stored.
 */
export async function requestHistoryRegistration(
  q: Queryable,
  req: { platform: Platform; gameName: string; tagLine: string; ipHash: string },
  now: Date,
): Promise<HistoryRegistration> {
  await q`
    INSERT INTO history_registrations (platform, game_name, tag_line, ip_hash, requested_at,
      next_try_at)
    VALUES (${req.platform}, ${req.gameName}, ${req.tagLine}, ${req.ipHash}, ${now}, ${now})
    ON CONFLICT (platform, lower(game_name), lower(tag_line)) DO UPDATE SET
      status = 'pending', attempts = 0, last_error = NULL, next_try_at = ${now}
    WHERE history_registrations.status <> 'pending'
      AND NOT (history_registrations.status = 'failed'
               AND history_registrations.last_error LIKE 'not_found:%')`;
  const row = await getHistoryRegistration(q, req.platform, req.gameName, req.tagLine);
  if (!row) throw new Error('history registration insert returned no row');
  return row;
}

/** Pending registration requests of a platform due by `now`, oldest first. */
export async function claimHistoryRegistrations(
  q: Queryable,
  platform: Platform,
  now: Date,
  limit: number,
): Promise<HistoryRegistration[]> {
  const rows = await q<RegistrationRow[]>`
    SELECT platform, game_name, tag_line, status, attempts, last_error, requested_at, next_try_at
    FROM history_registrations
    WHERE platform = ${platform} AND status = 'pending' AND next_try_at <= ${now}
    ORDER BY requested_at, game_name
    LIMIT ${limit}`;
  return rows.map(toRegistration);
}

/**
 * A try that hit an error: `attempts` grows; at `maxAttempts` the request is `failed`, else it
 * is tried again at `nextTryAt`. Returns the status now stored.
 */
export async function retryHistoryRegistration(
  q: Queryable,
  r: { platform: Platform; gameName: string; tagLine: string },
  opts: { error: string; nextTryAt: Date; maxAttempts: number },
): Promise<HistoryRegistrationStatus> {
  const [row] = await q<{ status: HistoryRegistrationStatus }[]>`
    UPDATE history_registrations SET
      attempts = attempts + 1,
      last_error = ${opts.error},
      next_try_at = ${opts.nextTryAt},
      status = CASE WHEN attempts + 1 >= ${opts.maxAttempts} THEN 'failed' ELSE status END
    WHERE platform = ${r.platform} AND lower(game_name) = lower(${r.gameName})
      AND lower(tag_line) = lower(${r.tagLine})
    RETURNING status`;
  return row?.status ?? 'failed';
}

export async function finishHistoryRegistration(
  q: Queryable,
  r: { platform: Platform; gameName: string; tagLine: string },
  status: 'registered' | 'failed',
  error: string | null = null,
): Promise<void> {
  await q`
    UPDATE history_registrations SET status = ${status}, last_error = ${error}
    WHERE platform = ${r.platform} AND lower(game_name) = lower(${r.gameName})
      AND lower(tag_line) = lower(${r.tagLine})`;
}

/** Deletes the registration requests asked before `before`; returns how many. */
export async function deleteOldHistoryRegistrations(q: Queryable, before: Date): Promise<number> {
  const res = await q`DELETE FROM history_registrations WHERE requested_at < ${before}`;
  return res.count;
}

/**
 * A registered user's Riot ID changed (Riot's answer for their puuid). Returns false when another
 * registered user holds that Riot ID (nothing changed).
 */
export async function renameAppUser(
  q: Queryable,
  puuid: string,
  riotId: { platform: Platform; gameName: string; tagLine: string },
): Promise<boolean> {
  const res = await q`
    UPDATE app_users SET platform = ${riotId.platform}, game_name = ${riotId.gameName},
      tag_line = ${riotId.tagLine}
    WHERE puuid = ${puuid} AND NOT EXISTS (
      SELECT 1 FROM app_users o
      WHERE o.platform = ${riotId.platform} AND lower(o.game_name) = lower(${riotId.gameName})
        AND lower(o.tag_line) = lower(${riotId.tagLine}) AND o.puuid <> ${puuid})`;
  return res.count > 0;
}

// ---------------------------------------------------------------------------
// Opening the History tab (API)
// ---------------------------------------------------------------------------

/**
 * A registered user opened the History tab: their rank poll and a listing of their games are due
 * now, at most once per `throttleMs` (reopening the tab costs nothing). The listing keeps this
 * request's time, so that a listing already running (which started before it) does not swallow
 * it. Returns whether they were made due.
 */
export async function refreshAppUser(
  q: Queryable,
  puuid: string,
  now: Date,
  throttleMs: number,
): Promise<boolean> {
  const since = new Date(now.getTime() - throttleMs);
  const res = await q`
    UPDATE app_users SET
      refresh_asked_at = ${now},
      next_rank_poll_at = LEAST(next_rank_poll_at, ${now}),
      history_sync_at = ${now},
      history_sync_tries = 0
    WHERE puuid = ${puuid} AND (refresh_asked_at IS NULL OR refresh_asked_at <= ${since})`;
  return res.count > 0;
}

/**
 * A history page reached the end of the stored games while the season backfill is not done: its
 * next page is due now, at a higher priority, at most once per `throttleMs`. Returns whether it
 * was asked.
 */
export async function askSeasonPage(
  q: Queryable,
  puuid: string,
  now: Date,
  throttleMs: number,
): Promise<boolean> {
  const since = new Date(now.getTime() - throttleMs);
  const res = await q`
    UPDATE app_users SET
      season_asked_at = ${now},
      season_next_at = LEAST(coalesce(season_next_at, ${now}), ${now})
    WHERE puuid = ${puuid} AND season_done_at IS NULL
      AND (season_asked_at IS NULL OR season_asked_at <= ${since})`;
  return res.count > 0;
}

export interface HistorySyncInfo {
  /** The last 20 ranked games are not listed yet. */
  firstPage: boolean;
  /** A rank poll or a listing is due (or running). */
  updating: boolean;
  /** The season backfill is over. */
  seasonDone: boolean;
  /** Ranked games stored in the user's history. */
  games: number;
  /** Solo + flex `wins + losses` of their latest snapshots; null without any snapshot. */
  seasonGames: number | null;
}

/** Where the history of a registered user stands (the API's `sync` block). */
export async function historySyncInfo(
  q: Queryable,
  puuid: string,
  now: Date,
): Promise<HistorySyncInfo | null> {
  const [row] = await q<
    {
      first_page: boolean;
      updating: boolean;
      season_done: boolean;
      games: number;
      season_games: number | null;
    }[]
  >`
    SELECT au.backfilled_at IS NULL AS first_page,
      (au.history_sync_at <= ${now} OR au.next_rank_poll_at <= ${now}) IS TRUE AS updating,
      au.season_done_at IS NOT NULL AS season_done,
      (SELECT count(*)::int FROM app_user_matches um WHERE um.puuid = au.puuid) AS games,
      (SELECT sum(s.wins + s.losses)::int FROM (
        SELECT DISTINCT ON (queue) wins, losses FROM rank_snapshots
        WHERE puuid = au.puuid ORDER BY queue, taken_at DESC) s) AS season_games
    FROM app_users au WHERE au.puuid = ${puuid}`;
  return row
    ? {
        firstPage: row.first_page,
        updating: row.updating,
        seasonDone: row.season_done,
        games: row.games,
        seasonGames: row.season_games,
      }
    : null;
}

// ---------------------------------------------------------------------------
// Season backfill (worker)
// ---------------------------------------------------------------------------

export interface SeasonBackfill {
  puuid: string;
  /** The next page starts at this match-v5 `start`. */
  offset: number;
  /** A history page reached the end of the stored games (the next page is wanted sooner). */
  askedAt: Date | null;
  tries: number;
}

/**
 * Users of a platform whose next season page is due, once their first 20 games are listed: those
 * a history page asked for first, then the longest due (a page each in turn).
 */
export async function claimSeasonBackfills(
  q: Queryable,
  platform: Platform,
  now: Date,
  limit: number,
): Promise<SeasonBackfill[]> {
  const rows = await q<
    { puuid: string; season_offset: number; season_asked_at: Date | null; season_tries: number }[]
  >`
    SELECT puuid, season_offset, season_asked_at, season_tries FROM app_users
    WHERE platform = ${platform} AND season_done_at IS NULL AND backfilled_at IS NOT NULL
      AND (season_next_at IS NULL OR season_next_at <= ${now})
    ORDER BY season_asked_at NULLS LAST, season_next_at NULLS FIRST, registered_at, puuid
    LIMIT ${limit}`;
  return rows.map((r) => ({
    puuid: r.puuid,
    offset: r.season_offset,
    askedAt: r.season_asked_at,
    tries: r.season_tries,
  }));
}

/**
 * Users of a platform with a season page asked for (by a history page), due and not served yet:
 * those `claimSeasonBackfills` hands out first.
 */
export async function seasonPagesAsked(
  q: Queryable,
  platform: Platform,
  now: Date,
): Promise<Set<string>> {
  const rows = await q<{ puuid: string }[]>`
    SELECT puuid FROM app_users
    WHERE platform = ${platform} AND season_done_at IS NULL AND backfilled_at IS NOT NULL
      AND season_asked_at IS NOT NULL AND (season_next_at IS NULL OR season_next_at <= ${now})`;
  return new Set(rows.map((r) => r.puuid));
}

/**
 * The season's progress of a user: their stored ranked games (remakes left out: Riot does not
 * count them) against the `wins + losses` of their latest snapshot of each queue (null without
 * any snapshot).
 */
export async function seasonProgress(
  q: Queryable,
  puuid: string,
): Promise<{ stored: number; target: number | null }> {
  const [row] = await q<{ stored: number; target: number | null }[]>`
    SELECT
      (SELECT count(*)::int FROM app_user_matches um
       JOIN history_matches hm ON hm.match_id = um.match_id
       WHERE um.puuid = ${puuid} AND NOT hm.remake) AS stored,
      (SELECT sum(s.wins + s.losses)::int FROM (
        SELECT DISTINCT ON (queue) wins, losses FROM rank_snapshots
        WHERE puuid = ${puuid} ORDER BY queue, taken_at DESC) s) AS target`;
  return { stored: row?.stored ?? 0, target: row?.target ?? null };
}

/**
 * The end of a season page started at `startedAt`. `offset`: where the next one starts (never
 * moved back). `done`: the backfill is over. `nextAt`: the next page (or retry) is due then.
 * `served`: the asks made by then were served (a later one stays). `failed`: one more try
 * counted (else the tries start over).
 */
export async function finishSeasonPage(
  q: Queryable,
  puuid: string,
  opts: {
    startedAt: Date;
    offset: number | null;
    done: boolean;
    nextAt: Date | null;
    served: Date | null;
    failed: boolean;
  },
): Promise<void> {
  await q`
    UPDATE app_users SET
      season_offset = GREATEST(season_offset, coalesce(${opts.offset}::integer, season_offset)),
      season_done_at = CASE WHEN ${opts.done}::boolean
        THEN coalesce(season_done_at, ${opts.startedAt}) ELSE season_done_at END,
      season_next_at = CASE
        WHEN ${opts.done}::boolean THEN NULL
        WHEN season_asked_at > ${opts.startedAt} THEN LEAST(season_next_at, ${opts.nextAt}::timestamptz)
        ELSE ${opts.nextAt}::timestamptz END,
      season_asked_at = CASE
        WHEN ${opts.done}::boolean THEN NULL
        WHEN season_asked_at <= ${opts.served}::timestamptz THEN NULL
        ELSE season_asked_at END,
      season_tries = CASE WHEN ${opts.failed}::boolean THEN season_tries + 1 ELSE 0 END
    WHERE puuid = ${puuid}`;
}

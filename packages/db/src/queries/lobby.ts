import type { Platform, RankedQueueId } from '@pick-league/shared';
import { inTransaction, type Queryable } from '../client.ts';
import type { SoloRankInput } from '../types.ts';

// ---------------------------------------------------------------------------
// Lobby lookups (POST /lobby), the players who use the desktop app (app_users) and their rank
// snapshots. Nothing here writes the crawler's tables: players.solo_* is only read.
// ---------------------------------------------------------------------------

export type LobbyLookupStatus = 'finding' | 'found' | 'done' | 'not_found' | 'failed';

export interface LobbyLookup {
  platform: Platform;
  gameId: number;
  gameName: string;
  tagLine: string;
  /** The requester's Riot API puuid, once known. */
  requester: string | null;
  queueId: number | null;
  status: LobbyLookupStatus;
  attempts: number;
  requestedAt: Date;
}

/** Both ranked queues of a player, as one league-v4 answer gives them; null = unranked. */
export interface QueueRanks {
  solo: SoloRankInput | null;
  flex: SoloRankInput | null;
}

export interface LobbyPlayer {
  puuid: string;
  teamId: number;
  championId: number;
  /** Riot ID from the spectator participant (null when Riot did not give it). */
  gameName: string | null;
  tagLine: string | null;
  /** Null while not read yet. */
  ranks: QueueRanks | null;
  fetchedAt: Date | null;
  rankFailed: boolean;
}

export interface LobbyParticipantInput {
  puuid: string;
  teamId: number;
  championId: number;
  gameName: string | null;
  tagLine: string | null;
}

type LookupRow = {
  platform: Platform;
  game_id: string;
  game_name: string;
  tag_line: string;
  requester: string | null;
  queue_id: number | null;
  status: LobbyLookupStatus;
  attempts: number;
  requested_at: Date;
};

const toLookup = (r: LookupRow): LobbyLookup => ({
  platform: r.platform,
  gameId: Number(r.game_id),
  gameName: r.game_name,
  tagLine: r.tag_line,
  requester: r.requester,
  queueId: r.queue_id,
  status: r.status,
  attempts: r.attempts,
  requestedAt: r.requested_at,
});

type RankColumns = {
  tier: SoloRankInput['tier'] | null;
  division: number | null;
  lp: number | null;
  wins: number | null;
  losses: number | null;
};

const toRank = (c: RankColumns): SoloRankInput | null =>
  c.tier === null
    ? null
    : {
        tier: c.tier,
        division: c.division,
        lp: c.lp ?? 0,
        wins: c.wins ?? 0,
        losses: c.losses ?? 0,
      };

// ---------------------------------------------------------------------------
// app_users
// ---------------------------------------------------------------------------

/** The registered player with this Riot ID on this platform (case-insensitive), if any. */
export async function findAppUserByRiotId(
  q: Queryable,
  platform: Platform,
  gameName: string,
  tagLine: string,
): Promise<{ puuid: string } | null> {
  const [row] = await q<{ puuid: string }[]>`
    SELECT puuid FROM app_users
    WHERE platform = ${platform} AND lower(game_name) = lower(${gameName})
      AND lower(tag_line) = lower(${tagLine})`;
  return row ?? null;
}

/**
 * A desktop request of a registered player: `last_active_at` moves, and a player whose rank was
 * polled at the slow pace is polled again within `activePollMs`.
 */
export async function touchAppUser(
  q: Queryable,
  puuid: string,
  now: Date,
  activePollMs: number,
): Promise<void> {
  const soon = new Date(now.getTime() + activePollMs);
  await q`
    UPDATE app_users SET
      last_active_at = GREATEST(last_active_at, ${now}),
      next_rank_poll_at = LEAST(next_rank_poll_at, ${soon})
    WHERE puuid = ${puuid}`;
}

/**
 * Registers a player found in a Summoner's Rift game or resolved for the History tab (or
 * refreshes their Riot ID and platform);
 * a new player's first rank poll is at `firstPollAt`. A Riot ID held by another registered puuid
 * is left alone (that row is stale: the Riot ID changed hands); the player is then not registered
 * under it. Returns whether the player is registered.
 */
export async function registerAppUser(
  q: Queryable,
  user: { puuid: string; platform: Platform; gameName: string; tagLine: string },
  now: Date,
  firstPollAt: Date = now,
): Promise<boolean> {
  await q`
    INSERT INTO app_users (puuid, platform, game_name, tag_line, registered_at, last_active_at,
      next_rank_poll_at)
    SELECT ${user.puuid}, ${user.platform}, ${user.gameName}, ${user.tagLine}, ${now}, ${now},
      ${firstPollAt}
    WHERE NOT EXISTS (
      SELECT 1 FROM app_users
      WHERE platform = ${user.platform} AND lower(game_name) = lower(${user.gameName})
        AND lower(tag_line) = lower(${user.tagLine}) AND puuid <> ${user.puuid})
    ON CONFLICT (puuid) DO UPDATE SET
      platform = EXCLUDED.platform,
      game_name = EXCLUDED.game_name,
      tag_line = EXCLUDED.tag_line,
      last_active_at = GREATEST(app_users.last_active_at, EXCLUDED.last_active_at)`;
  const [row] = await q`SELECT 1 FROM app_users WHERE puuid = ${user.puuid}`;
  return row !== undefined;
}

/** Registered players of a platform whose rank poll is due, longest due first. */
export async function appUsersToPoll(
  q: Queryable,
  platform: Platform,
  now: Date,
  limit: number,
): Promise<{ puuid: string; lastActiveAt: Date }[]> {
  const rows = await q<{ puuid: string; last_active_at: Date }[]>`
    SELECT puuid, last_active_at FROM app_users
    WHERE platform = ${platform} AND next_rank_poll_at <= ${now}
    ORDER BY next_rank_poll_at, puuid
    LIMIT ${limit}`;
  return rows.map((r) => ({ puuid: r.puuid, lastActiveAt: r.last_active_at }));
}

export async function setNextRankPoll(q: Queryable, puuid: string, at: Date): Promise<void> {
  await q`UPDATE app_users SET next_rank_poll_at = ${at} WHERE puuid = ${puuid}`;
}

// ---------------------------------------------------------------------------
// rank_snapshots
// ---------------------------------------------------------------------------

export type RankSnapshotSource = 'poll' | 'game_start' | 'game_end' | 'register';

export interface RankSnapshotInput {
  queue: RankedQueueId;
  /** Null: unranked in this queue. */
  rank: SoloRankInput | null;
  /**
   * 'always': stored whatever the last snapshot (game start). 'changed': only when tier,
   * division, LP, wins or losses differ from the last snapshot of the queue; an unranked queue
   * only after a ranked one.
   */
  mode: 'always' | 'changed';
}

/** Stores a registered player's snapshots of one Riot answer; returns how many were stored. */
export async function storeRankSnapshots(
  q: Queryable,
  puuid: string,
  takenAt: Date,
  source: RankSnapshotSource,
  snapshots: readonly RankSnapshotInput[],
): Promise<number> {
  let stored = 0;
  for (const s of snapshots) {
    const tier = s.rank?.tier ?? null;
    const division = s.rank?.division ?? null;
    const lp = s.rank?.lp ?? null;
    const wins = s.rank?.wins ?? 0;
    const losses = s.rank?.losses ?? 0;
    const changedOnly = s.mode === 'changed';
    const res = await q`
      INSERT INTO rank_snapshots (puuid, queue, taken_at, tier, division, lp, wins, losses, source)
      SELECT ${puuid}, ${s.queue}, ${takenAt}, ${tier}::solo_tier, ${division}::smallint,
        ${lp}::integer, ${wins}, ${losses}, ${source}
      WHERE EXISTS (SELECT 1 FROM app_users WHERE puuid = ${puuid})
        AND (NOT ${changedOnly}::boolean OR NOT EXISTS (
          SELECT 1 FROM (
            SELECT tier, division, lp, wins, losses FROM rank_snapshots
            WHERE puuid = ${puuid} AND queue = ${s.queue}
            ORDER BY taken_at DESC LIMIT 1
          ) last
          WHERE last.tier IS NOT DISTINCT FROM ${tier}::solo_tier
            AND last.division IS NOT DISTINCT FROM ${division}::smallint
            AND last.lp IS NOT DISTINCT FROM ${lp}::integer
            AND last.wins = ${wins} AND last.losses = ${losses}))
        AND (NOT ${changedOnly}::boolean OR ${tier}::solo_tier IS NOT NULL OR EXISTS (
          SELECT 1 FROM rank_snapshots WHERE puuid = ${puuid} AND queue = ${s.queue}))
      ON CONFLICT DO NOTHING`;
    stored += res.count;
  }
  return stored;
}

export interface RankSnapshot {
  queue: number;
  takenAt: Date;
  rank: SoloRankInput | null;
  source: RankSnapshotSource;
}

/** A player's snapshots, oldest first. */
export async function listRankSnapshots(q: Queryable, puuid: string): Promise<RankSnapshot[]> {
  const rows = await q<(RankColumns & { queue: number; taken_at: Date; source: string })[]>`
    SELECT queue, taken_at, tier, division, lp, wins, losses, source FROM rank_snapshots
    WHERE puuid = ${puuid} ORDER BY taken_at, queue`;
  return rows.map((r) => ({
    queue: r.queue,
    takenAt: r.taken_at,
    rank: toRank(r),
    source: r.source as RankSnapshotSource,
  }));
}

// ---------------------------------------------------------------------------
// lobby_lookups (API side)
// ---------------------------------------------------------------------------

export async function getLobbyLookup(
  q: Queryable,
  platform: Platform,
  gameId: number,
): Promise<LobbyLookup | null> {
  const [row] = await q<LookupRow[]>`
    SELECT platform, game_id, game_name, tag_line, requester, queue_id, status, attempts,
      requested_at
    FROM lobby_lookups WHERE platform = ${platform} AND game_id = ${gameId}`;
  return row ? toLookup(row) : null;
}

/** Creates the lookup of a game unless it exists; returns it as stored. */
export async function requestLobbyLookup(
  q: Queryable,
  req: { platform: Platform; gameId: number; gameName: string; tagLine: string; ipHash: string },
  now: Date,
): Promise<LobbyLookup> {
  await q`
    INSERT INTO lobby_lookups (platform, game_id, game_name, tag_line, ip_hash, requested_at,
      next_try_at)
    VALUES (${req.platform}, ${req.gameId}, ${req.gameName}, ${req.tagLine}, ${req.ipHash},
      ${now}, ${now})
    ON CONFLICT (platform, game_id) DO NOTHING`;
  const lookup = await getLobbyLookup(q, req.platform, req.gameId);
  if (!lookup) throw new Error('lobby lookup insert returned no row');
  return lookup;
}

/**
 * Distinct Riot IDs (other than `except`) this IP brought since `since`, in its lobby lookups and
 * its registration requests together: an IP may bring only a few new Riot IDs a day.
 */
export async function countRiotIdsOfIp(
  q: Queryable,
  ipHash: string,
  since: Date,
  except: { gameName: string; tagLine: string },
): Promise<number> {
  const [row] = await q<{ n: number }[]>`
    SELECT count(DISTINCT (name, tag))::int AS n FROM (
      SELECT lower(game_name) AS name, lower(tag_line) AS tag FROM lobby_lookups
      WHERE ip_hash = ${ipHash} AND requested_at >= ${since}
      UNION ALL
      SELECT lower(game_name), lower(tag_line) FROM history_registrations
      WHERE ip_hash = ${ipHash} AND requested_at >= ${since}
    ) ids
    WHERE NOT (name = lower(${except.gameName}) AND tag = lower(${except.tagLine}))`;
  return row?.n ?? 0;
}

/** The stored players of a lobby (none until it is found). */
export async function getLobbyPlayers(
  q: Queryable,
  platform: Platform,
  gameId: number,
): Promise<LobbyPlayer[]> {
  const rows = await q<
    {
      puuid: string;
      team_id: number;
      champion_id: number;
      game_name: string | null;
      tag_line: string | null;
      solo_tier: SoloRankInput['tier'] | null;
      solo_division: number | null;
      solo_lp: number | null;
      solo_wins: number | null;
      solo_losses: number | null;
      flex_tier: SoloRankInput['tier'] | null;
      flex_division: number | null;
      flex_lp: number | null;
      flex_wins: number | null;
      flex_losses: number | null;
      fetched_at: Date | null;
      rank_failed: boolean;
    }[]
  >`
    SELECT puuid, team_id, champion_id, game_name, tag_line, solo_tier, solo_division, solo_lp, solo_wins, solo_losses,
      flex_tier, flex_division, flex_lp, flex_wins, flex_losses, fetched_at, rank_failed
    FROM lobby_players WHERE platform = ${platform} AND game_id = ${gameId}
    ORDER BY team_id, puuid`;
  return rows.map((r) => ({
    puuid: r.puuid,
    teamId: r.team_id,
    championId: r.champion_id,
    gameName: r.game_name,
    tagLine: r.tag_line,
    ranks:
      r.fetched_at === null || r.rank_failed
        ? null
        : {
            solo: toRank({
              tier: r.solo_tier,
              division: r.solo_division,
              lp: r.solo_lp,
              wins: r.solo_wins,
              losses: r.solo_losses,
            }),
            flex: toRank({
              tier: r.flex_tier,
              division: r.flex_division,
              lp: r.flex_lp,
              wins: r.flex_wins,
              losses: r.flex_losses,
            }),
          },
    fetchedAt: r.fetched_at,
    rankFailed: r.rank_failed,
  }));
}

/**
 * The end of a registered player's ranked game (420 / 440) of a found lobby: their rank is read
 * again from `firstCheckAt`. Idempotent: a game end already asked for keeps its schedule.
 * Returns whether the player has a game end scheduled (or done) for this game.
 */
export async function requestGameEndCheck(
  q: Queryable,
  platform: Platform,
  gameId: number,
  puuid: string,
  now: Date,
  firstCheckAt: Date,
): Promise<boolean> {
  await q`
    UPDATE lobby_players lp SET end_requested_at = ${now}, next_end_check_at = ${firstCheckAt}
    FROM lobby_lookups l
    WHERE l.platform = lp.platform AND l.game_id = lp.game_id
      AND lp.platform = ${platform} AND lp.game_id = ${gameId} AND lp.puuid = ${puuid}
      AND l.queue_id IN (420, 440) AND lp.end_requested_at IS NULL`;
  const [row] = await q`
    SELECT 1 FROM lobby_players
    WHERE platform = ${platform} AND game_id = ${gameId} AND puuid = ${puuid}
      AND end_requested_at IS NOT NULL`;
  return row !== undefined;
}

// ---------------------------------------------------------------------------
// lobby_lookups (worker side)
// ---------------------------------------------------------------------------

/**
 * Lookups of a platform the worker has to work on (finding the game, or reading ranks), due by
 * `now` and asked since `since` (older ones nobody waits for any more), oldest first.
 */
export async function claimLobbyLookups(
  q: Queryable,
  platform: Platform,
  opts: { now: Date; since: Date; limit: number },
): Promise<LobbyLookup[]> {
  const rows = await q<LookupRow[]>`
    SELECT platform, game_id, game_name, tag_line, requester, queue_id, status, attempts,
      requested_at
    FROM lobby_lookups
    WHERE platform = ${platform} AND status IN ('finding', 'found')
      AND next_try_at <= ${opts.now} AND requested_at >= ${opts.since}
    ORDER BY requested_at, game_id
    LIMIT ${opts.limit}`;
  return rows.map(toLookup);
}

export async function setLobbyRequester(
  q: Queryable,
  platform: Platform,
  gameId: number,
  puuid: string,
): Promise<void> {
  await q`
    UPDATE lobby_lookups SET requester = ${puuid}
    WHERE platform = ${platform} AND game_id = ${gameId}`;
}

/**
 * A try that did not finish the lookup: `attempts` grows; at `maxAttempts` the lookup becomes
 * `finalStatus`, else it is tried again at `nextTryAt`. Returns the status now stored.
 */
export async function retryLobbyLookup(
  q: Queryable,
  platform: Platform,
  gameId: number,
  opts: { error: string; nextTryAt: Date; maxAttempts: number; finalStatus: LobbyLookupStatus },
): Promise<LobbyLookupStatus> {
  const [row] = await q<{ status: LobbyLookupStatus }[]>`
    UPDATE lobby_lookups SET
      attempts = attempts + 1,
      last_error = ${opts.error},
      next_try_at = ${opts.nextTryAt},
      status = CASE WHEN attempts + 1 >= ${opts.maxAttempts} THEN ${opts.finalStatus} ELSE status END
    WHERE platform = ${platform} AND game_id = ${gameId}
    RETURNING status`;
  return row?.status ?? opts.finalStatus;
}

export async function finishLobbyLookup(
  q: Queryable,
  platform: Platform,
  gameId: number,
  status: LobbyLookupStatus,
  fields: { error?: string | null; queueId?: number | null } = {},
): Promise<void> {
  await q`
    UPDATE lobby_lookups SET
      status = ${status},
      last_error = COALESCE(${fields.error ?? null}, last_error),
      queue_id = COALESCE(${fields.queueId ?? null}::integer, queue_id)
    WHERE platform = ${platform} AND game_id = ${gameId}`;
}

/**
 * The game of a lookup was found on Summoner's Rift: its players are stored (not read yet), the
 * lookup is `found`, and the requester is registered (a new user's first rank poll at
 * `firstPollAt`: their rank is read with the lobby's). One transaction.
 */
export async function storeLobbyGame(
  q: Queryable,
  game: {
    platform: Platform;
    gameId: number;
    queueId: number | null;
    participants: readonly LobbyParticipantInput[];
    requester: { puuid: string; gameName: string; tagLine: string };
  },
  now: Date,
  firstPollAt: Date = now,
): Promise<{ registered: boolean }> {
  return inTransaction(q, async (tx) => {
    for (const p of game.participants) {
      await tx`
        INSERT INTO lobby_players (platform, game_id, puuid, team_id, champion_id, game_name,
          tag_line)
        VALUES (${game.platform}, ${game.gameId}, ${p.puuid}, ${p.teamId}, ${p.championId},
          ${p.gameName}, ${p.tagLine})
        ON CONFLICT (platform, game_id, puuid) DO NOTHING`;
    }
    await tx`
      UPDATE lobby_lookups SET status = 'found', queue_id = ${game.queueId}, attempts = 0,
        requester = ${game.requester.puuid}, next_try_at = ${now}
      WHERE platform = ${game.platform} AND game_id = ${game.gameId}`;
    const registered = await registerAppUser(
      tx,
      { ...game.requester, platform: game.platform },
      now,
      firstPollAt,
    );
    return { registered };
  });
}

export interface LobbyPlayerToRead {
  puuid: string;
  /** A registered player: always read (their answer is a `game_start` snapshot). */
  registered: boolean;
  /** Their stored solo rank (`players.solo_*`) when refreshed since the time asked for. */
  recentSolo: { rank: SoloRankInput | null; refreshedAt: Date } | null;
}

/** The players of a lobby whose rank is not read yet. */
export async function lobbyPlayersToRead(
  q: Queryable,
  platform: Platform,
  gameId: number,
  soloFreshSince: Date,
): Promise<LobbyPlayerToRead[]> {
  const rows = await q<
    (RankColumns & { puuid: string; registered: boolean; rank_refreshed_at: Date | null })[]
  >`
    SELECT lp.puuid, (au.puuid IS NOT NULL) AS registered, p.rank_refreshed_at,
      p.solo_tier AS tier, p.solo_division AS division, p.solo_lp AS lp, p.solo_wins AS wins,
      p.solo_losses AS losses
    FROM lobby_players lp
    LEFT JOIN app_users au ON au.puuid = lp.puuid
    LEFT JOIN players p ON p.puuid = lp.puuid AND p.rank_refreshed_at >= ${soloFreshSince}
    WHERE lp.platform = ${platform} AND lp.game_id = ${gameId}
      AND lp.fetched_at IS NULL AND NOT lp.rank_failed
    ORDER BY lp.team_id, lp.puuid`;
  return rows.map((r) => ({
    puuid: r.puuid,
    registered: r.registered,
    recentSolo:
      r.rank_refreshed_at === null ? null : { rank: toRank(r), refreshedAt: r.rank_refreshed_at },
  }));
}

/** A lobby player's ranks, as read at `fetchedAt`. */
export async function storeLobbyPlayerRanks(
  q: Queryable,
  platform: Platform,
  gameId: number,
  puuid: string,
  ranks: QueueRanks,
  fetchedAt: Date,
): Promise<void> {
  const { solo, flex } = ranks;
  await q`
    UPDATE lobby_players SET
      solo_tier = ${solo?.tier ?? null}, solo_division = ${solo?.division ?? null},
      solo_lp = ${solo?.lp ?? null}, solo_wins = ${solo?.wins ?? null},
      solo_losses = ${solo?.losses ?? null},
      flex_tier = ${flex?.tier ?? null}, flex_division = ${flex?.division ?? null},
      flex_lp = ${flex?.lp ?? null}, flex_wins = ${flex?.wins ?? null},
      flex_losses = ${flex?.losses ?? null},
      fetched_at = ${fetchedAt}, rank_failed = false
    WHERE platform = ${platform} AND game_id = ${gameId} AND puuid = ${puuid}`;
}

/** Riot refused the rank of these players (or the lookup gave up): nothing more is asked. */
export async function failLobbyPlayerRanks(
  q: Queryable,
  platform: Platform,
  gameId: number,
  puuids: readonly string[] | 'unread',
  now: Date,
): Promise<void> {
  if (puuids === 'unread') {
    await q`
      UPDATE lobby_players SET rank_failed = true, fetched_at = ${now}
      WHERE platform = ${platform} AND game_id = ${gameId} AND fetched_at IS NULL`;
    return;
  }
  if (puuids.length === 0) return;
  await q`
    UPDATE lobby_players SET rank_failed = true, fetched_at = ${now}
    WHERE platform = ${platform} AND game_id = ${gameId} AND puuid = ANY(${puuids}::text[])`;
}

/** Marks a found lookup `done` once every player is read; returns whether it is done. */
export async function completeLobbyLookup(
  q: Queryable,
  platform: Platform,
  gameId: number,
): Promise<boolean> {
  const res = await q`
    UPDATE lobby_lookups l SET status = 'done'
    WHERE l.platform = ${platform} AND l.game_id = ${gameId} AND l.status = 'found'
      AND NOT EXISTS (
        SELECT 1 FROM lobby_players lp
        WHERE lp.platform = l.platform AND lp.game_id = l.game_id AND lp.fetched_at IS NULL)`;
  return res.count > 0;
}

export interface GameEndCheck {
  platform: Platform;
  gameId: number;
  puuid: string;
  /** 420 or 440. */
  queueId: RankedQueueId;
  endRequestedAt: Date;
  /** Checks made so far. */
  endChecks: number;
  /**
   * The player's wins + losses of the game's queue at its start: null when the start rank was not
   * read; 0 when unranked.
   */
  gamesAtStart: number | null;
}

/** Game ends of a platform whose next rank check is due by `now`. */
export async function claimGameEndChecks(
  q: Queryable,
  platform: Platform,
  now: Date,
  limit: number,
): Promise<GameEndCheck[]> {
  const rows = await q<
    {
      platform: Platform;
      game_id: string;
      puuid: string;
      queue_id: RankedQueueId;
      end_requested_at: Date;
      end_checks: number;
      games_at_start: number | null;
    }[]
  >`
    SELECT lp.platform, lp.game_id, lp.puuid, l.queue_id, lp.end_requested_at, lp.end_checks,
      (CASE WHEN lp.fetched_at IS NULL OR lp.rank_failed THEN NULL
        WHEN l.queue_id = 440
        THEN coalesce(lp.flex_wins, 0) + coalesce(lp.flex_losses, 0)
        ELSE coalesce(lp.solo_wins, 0) + coalesce(lp.solo_losses, 0) END)::int AS games_at_start
    FROM lobby_players lp
    JOIN lobby_lookups l ON l.platform = lp.platform AND l.game_id = lp.game_id
    WHERE lp.platform = ${platform} AND lp.next_end_check_at <= ${now}
      AND l.queue_id IN (420, 440)
    ORDER BY lp.next_end_check_at
    LIMIT ${limit}`;
  return rows.map((r) => ({
    platform: r.platform,
    gameId: Number(r.game_id),
    puuid: r.puuid,
    queueId: r.queue_id,
    endRequestedAt: r.end_requested_at,
    endChecks: r.end_checks,
    gamesAtStart: r.games_at_start,
  }));
}

/** A game-end check was made: the next one at `nextCheckAt`, or none (null). */
export async function recordGameEndCheck(
  q: Queryable,
  platform: Platform,
  gameId: number,
  puuid: string,
  nextCheckAt: Date | null,
): Promise<void> {
  await q`
    UPDATE lobby_players SET end_checks = end_checks + 1, next_end_check_at = ${nextCheckAt}
    WHERE platform = ${platform} AND game_id = ${gameId} AND puuid = ${puuid}`;
}

/**
 * Deletes the lookups asked before `before`, and already those asked before `unconfirmedBefore`
 * whose requester was never registered (their Riot ID and IP hash are not kept longer).
 * Their players go with them. A lookup whose game is in a ranked history (`history_matches`) is
 * kept as long as the game: its players are the ranks at the time of the game. Its IP hash,
 * which only counts the Riot IDs an IP brings in a day, is dropped at `before`. Returns how many
 * lookups were deleted.
 */
export async function deleteOldLobbyLookups(
  q: Queryable,
  opts: { before: Date; unconfirmedBefore: Date },
): Promise<number> {
  const res = await q`
    DELETE FROM lobby_lookups l
    WHERE (l.requested_at < ${opts.before}
        OR (l.requested_at < ${opts.unconfirmedBefore}
            AND NOT EXISTS (SELECT 1 FROM app_users au WHERE au.puuid = l.requester)))
      AND NOT EXISTS (
        SELECT 1 FROM history_matches hm
        WHERE hm.platform = l.platform AND hm.game_id = l.game_id)`;
  await q`
    UPDATE lobby_lookups SET ip_hash = NULL
    WHERE requested_at < ${opts.before} AND ip_hash IS NOT NULL`;
  return res.count;
}

/** The `wins + losses` of a registered player's last snapshot of each queue. */
export async function lastSnapshotGames(
  q: Queryable,
  puuid: string,
): Promise<Map<RankedQueueId, number>> {
  const rows = await q<{ queue: RankedQueueId; games: number }[]>`
    SELECT DISTINCT ON (queue) queue, (wins + losses)::int AS games FROM rank_snapshots
    WHERE puuid = ${puuid}
    ORDER BY queue, taken_at DESC`;
  return new Map(rows.map((r) => [r.queue, r.games]));
}

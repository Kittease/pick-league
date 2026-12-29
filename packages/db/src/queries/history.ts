import type {
  HistoryImpactStats,
  LaneChampionSums,
  LanePairSums,
  LanePlayer,
  Platform,
  Position,
  RankedQueueId,
} from '@pick-league/shared';
import { inTransaction, type Queryable } from '../client.ts';
import type { SoloRankInput } from '../types.ts';

// ---------------------------------------------------------------------------
// Ranked history of the app's users (app_users): their ranked games from match-v5, in tables of
// their own. Nothing here writes the crawler's matches / participants / players.
// ---------------------------------------------------------------------------

export interface HistoryMatchInput {
  matchId: string;
  platform: Platform;
  gameId: number;
  queueId: RankedQueueId;
  startedAt: Date;
  durationS: number;
  gameVersion: string;
  remake: boolean;
}

export interface HistoryParticipantInput {
  participantId: number;
  puuid: string;
  gameName: string | null;
  tagLine: string | null;
  teamId: number;
  win: boolean;
  championId: number;
  /** Null: Riot could not tell the lane. */
  position: Position | null;
  champLevel: number;
  spell1Id: number;
  spell2Id: number;
  keystoneId: number | null;
  primaryStyleId: number | null;
  subStyleId: number | null;
  /** item0..item6, 0 = empty. */
  items: number[];
  kills: number;
  deaths: number;
  assists: number;
  damageToChampions: number;
  goldEarned: number;
  cs: number;
  visionScore: number;
  wardsPlaced: number;
  wardsKilled: number;
  controlWardsPlaced: number;
  controlWardsBought: number;
  /** What the impact score reads; null: Riot did not send it (no score). */
  impactStats: HistoryImpactStats | null;
}

export interface ParsedHistoryMatch {
  match: HistoryMatchInput;
  participants: HistoryParticipantInput[];
}

/** A jsonb parameter; null stays SQL NULL. */
const impactJson = (q: Queryable, stats: HistoryImpactStats | null) =>
  stats && q.json(stats as unknown as Parameters<typeof q.json>[0]);

/**
 * Stores a ranked game (unless stored already) and puts it in the history of `puuid` when they
 * are a registered user. One transaction.
 */
export async function storeHistoryMatch(
  q: Queryable,
  parsed: ParsedHistoryMatch,
  puuid: string,
): Promise<void> {
  const m = parsed.match;
  await inTransaction(q, async (tx) => {
    const inserted = await tx`
      INSERT INTO history_matches (match_id, platform, game_id, queue_id, started_at, duration_s,
        game_version, remake)
      VALUES (${m.matchId}, ${m.platform}, ${m.gameId}, ${m.queueId}, ${m.startedAt},
        ${m.durationS}, ${m.gameVersion}, ${m.remake})
      ON CONFLICT DO NOTHING`;
    if (inserted.count > 0 && parsed.participants.length > 0) {
      await tx`INSERT INTO history_participants ${tx(
        parsed.participants.map((p) => ({
          match_id: m.matchId,
          participant_id: p.participantId,
          puuid: p.puuid,
          game_name: p.gameName,
          tag_line: p.tagLine,
          team_id: p.teamId,
          win: p.win,
          champion_id: p.championId,
          position: p.position,
          champ_level: p.champLevel,
          spell1_id: p.spell1Id,
          spell2_id: p.spell2Id,
          keystone_id: p.keystoneId,
          primary_style_id: p.primaryStyleId,
          sub_style_id: p.subStyleId,
          items: p.items,
          kills: p.kills,
          deaths: p.deaths,
          assists: p.assists,
          damage_to_champions: p.damageToChampions,
          gold_earned: p.goldEarned,
          cs: p.cs,
          vision_score: p.visionScore,
          wards_placed: p.wardsPlaced,
          wards_killed: p.wardsKilled,
          control_wards_placed: p.controlWardsPlaced,
          control_wards_bought: p.controlWardsBought,
          impact_stats: impactJson(tx, p.impactStats),
        })),
      )}`;
    }
    await linkAppUserMatches(tx, puuid, [m.matchId]);
  });
}

// ---------------------------------------------------------------------------
// Games stored before migrations 0052 and 0053, fetched once more (worker)
// ---------------------------------------------------------------------------

export interface HistoryRefetch {
  matchId: string;
  tries: number;
}

/** The next game of a platform to fetch again (newest first), among those due. */
export async function nextHistoryRefetch(
  q: Queryable,
  platform: Platform,
  now: Date,
): Promise<HistoryRefetch | null> {
  const [row] = await q<{ match_id: string; refetch_tries: number }[]>`
    SELECT match_id, refetch_tries FROM history_matches
    WHERE platform = ${platform} AND refetch_at <= ${now}
    ORDER BY started_at DESC, match_id DESC
    LIMIT 1`;
  return row ? { matchId: row.match_id, tries: row.refetch_tries } : null;
}

/**
 * The end of a game's second fetch: the lane, the control wards bought and the impact score's
 * inputs of its players (none when Riot no longer serves the game). Inputs stored earlier stay
 * when this fetch brought none (a timeline Riot stopped serving). Never due again.
 */
export async function finishHistoryRefetch(
  q: Queryable,
  matchId: string,
  participants: readonly Pick<
    HistoryParticipantInput,
    'participantId' | 'position' | 'controlWardsBought' | 'impactStats'
  >[],
): Promise<void> {
  await inTransaction(q, async (tx) => {
    for (const p of participants) {
      await tx`
        UPDATE history_participants
        SET position = ${p.position}, control_wards_bought = ${p.controlWardsBought},
          impact_stats = coalesce(${impactJson(tx, p.impactStats)}, impact_stats)
        WHERE match_id = ${matchId} AND participant_id = ${p.participantId}`;
    }
    await tx`UPDATE history_matches SET refetch_at = NULL WHERE match_id = ${matchId}`;
  });
}

/** A second fetch that hit an error: due again at `retryAt` (null: given up). */
export async function failHistoryRefetch(
  q: Queryable,
  matchId: string,
  retryAt: Date | null,
): Promise<void> {
  await q`
    UPDATE history_matches SET refetch_at = ${retryAt}, refetch_tries = refetch_tries + 1
    WHERE match_id = ${matchId}`;
}

/**
 * The lane statistics at 15 minutes of a game's players, over every patch held (a matchup needs
 * the lanes of several): each of the players against each of the others, and each player's
 * champion against every enemy of its own position. The one read of the stats tables here.
 */
export async function listLaneSums(
  q: Queryable,
  players: readonly LanePlayer[],
): Promise<{ pairs: LanePairSums[]; champions: LaneChampionSums[] }> {
  if (players.length === 0) return { pairs: [], champions: [] };
  const wanted = q`
    SELECT * FROM unnest(${players.map((p) => p.position)}::"position"[],
      ${players.map((p) => p.championId)}::smallint[])`;
  const pairs = await q<LanePairSums[]>`
    SELECT position, champion_id AS "championId", enemy_position AS "enemyPosition",
      enemy_id AS "enemyId", sum(games_15)::integer AS "games15",
      sum(gold_15_sum)::float8 AS "gold15Sum", sum(xp_15_sum)::float8 AS "xp15Sum",
      sum(cs_15_sum)::float8 AS "cs15Sum"
    FROM stats_champion_lane_phase_sums
    WHERE (position, champion_id) IN (${wanted}) AND (enemy_position, enemy_id) IN (${wanted})
    GROUP BY position, champion_id, enemy_position, enemy_id
    HAVING sum(games_15) > 0`;
  const champions = await q<LaneChampionSums[]>`
    SELECT position, champion_id AS "championId", sum(games_15)::integer AS "games15",
      sum(gold_15_sum)::float8 AS "gold15Sum", sum(xp_15_sum)::float8 AS "xp15Sum",
      sum(cs_15_sum)::float8 AS "cs15Sum"
    FROM stats_champion_lane_phase_sums
    WHERE enemy_position = position AND (position, champion_id) IN (${wanted})
    GROUP BY position, champion_id
    HAVING sum(games_15) > 0`;
  return { pairs: [...pairs], champions: [...champions] };
}

/** The ids among `matchIds` whose game is stored. */
export async function storedHistoryMatchIds(
  q: Queryable,
  matchIds: readonly string[],
): Promise<Set<string>> {
  if (matchIds.length === 0) return new Set();
  const rows = await q<{ match_id: string }[]>`
    SELECT match_id FROM history_matches WHERE match_id = ANY(${matchIds as string[]}::text[])`;
  return new Set(rows.map((r) => r.match_id));
}

/**
 * Puts stored games in a registered user's history, those they played only. Returns how many
 * were not in it yet.
 */
export async function linkAppUserMatches(
  q: Queryable,
  puuid: string,
  matchIds: readonly string[],
): Promise<number> {
  if (matchIds.length === 0) return 0;
  const res = await q`
    INSERT INTO app_user_matches (puuid, match_id)
    SELECT au.puuid, hp.match_id FROM app_users au
    JOIN history_participants hp ON hp.puuid = au.puuid
    WHERE au.puuid = ${puuid} AND hp.match_id = ANY(${matchIds as string[]}::text[])
    ON CONFLICT DO NOTHING`;
  return res.count;
}

// ---------------------------------------------------------------------------
// When to list a user's games (worker)
// ---------------------------------------------------------------------------

/**
 * A listing of the user's games is due now (a game end, a rank read that saw their games counter
 * move, a registration). The request's own time is kept, even over a sooner one already due, so
 * that a listing already running (which started before it) does not swallow it; the tries start
 * over. `expectsGame`: a game was counted, so a listing that finds no new game is made again
 * (match-v5 can list a game after the ranked counter counted it).
 */
export async function requestHistorySync(
  q: Queryable,
  puuid: string,
  now: Date,
  opts: { expectsGame: boolean } = { expectsGame: true },
): Promise<void> {
  await q`
    UPDATE app_users SET
      history_sync_at = ${now},
      history_sync_tries = 0,
      history_expects_game = history_expects_game OR ${opts.expectsGame}
    WHERE puuid = ${puuid}`;
}

export interface HistorySync {
  puuid: string;
  /** The next listing starts here; null = never listed. */
  matchesSyncedUntil: Date | null;
  backfilledAt: Date | null;
  /** When the listing is due (null: the first backfill try of a new user). */
  requestedAt: Date | null;
  tries: number;
  /** A counted game asked for this listing: made again when it finds no new game. */
  expectsGame: boolean;
}

/**
 * Users of a platform whose listing is due: those asked for (oldest first), then the new users'
 * backfill (registration order).
 */
export async function claimHistorySyncs(
  q: Queryable,
  platform: Platform,
  now: Date,
  limit: number,
): Promise<HistorySync[]> {
  const rows = await q<
    {
      puuid: string;
      matches_synced_until: Date | null;
      backfilled_at: Date | null;
      history_sync_at: Date | null;
      history_sync_tries: number;
      history_expects_game: boolean;
    }[]
  >`
    SELECT puuid, matches_synced_until, backfilled_at, history_sync_at, history_sync_tries,
      history_expects_game
    FROM app_users
    WHERE platform = ${platform}
      AND (history_sync_at <= ${now} OR (backfilled_at IS NULL AND history_sync_at IS NULL))
    ORDER BY history_sync_at NULLS LAST, registered_at, puuid
    LIMIT ${limit}`;
  return rows.map((r) => ({
    puuid: r.puuid,
    matchesSyncedUntil: r.matches_synced_until,
    backfilledAt: r.backfilled_at,
    requestedAt: r.history_sync_at,
    tries: r.history_sync_tries,
    expectsGame: r.history_expects_game,
  }));
}

/**
 * The end of a listing that started at `startedAt`. `syncedUntil`: where the next one starts
 * (never moved back; null leaves it). `retryAt`: try again then (one more try counted), else
 * nothing more is due. A request that came in after `startedAt` stays due. `backfilled`: the
 * user's backfill is over.
 */
export async function finishHistorySync(
  q: Queryable,
  puuid: string,
  opts: { startedAt: Date; syncedUntil: Date | null; retryAt: Date | null; backfilled: boolean },
): Promise<void> {
  await q`
    UPDATE app_users SET
      matches_synced_until = GREATEST(matches_synced_until, ${opts.syncedUntil}::timestamptz),
      backfilled_at = CASE WHEN ${opts.backfilled}::boolean
        THEN coalesce(backfilled_at, ${opts.startedAt}) ELSE backfilled_at END,
      history_sync_tries = CASE
        WHEN history_sync_at > ${opts.startedAt} THEN 0
        WHEN ${opts.retryAt}::timestamptz IS NOT NULL THEN history_sync_tries + 1
        ELSE 0 END,
      history_expects_game = CASE
        WHEN history_sync_at > ${opts.startedAt} THEN history_expects_game
        WHEN ${opts.retryAt}::timestamptz IS NOT NULL THEN history_expects_game
        ELSE false END,
      history_sync_at = CASE
        WHEN history_sync_at > ${opts.startedAt} THEN history_sync_at
        ELSE ${opts.retryAt}::timestamptz END
    WHERE puuid = ${puuid}`;
}

// ---------------------------------------------------------------------------
// Reads (API)
// ---------------------------------------------------------------------------

export interface AppUser {
  puuid: string;
  platform: Platform;
  gameName: string;
  tagLine: string;
}

/** A registered user by Riot ID (case-insensitive), with Riot's spelling of it. */
export async function getAppUserByRiotId(
  q: Queryable,
  platform: Platform,
  gameName: string,
  tagLine: string,
): Promise<AppUser | null> {
  const [row] = await q<
    { puuid: string; platform: Platform; game_name: string; tag_line: string }[]
  >`
    SELECT puuid, platform, game_name, tag_line FROM app_users
    WHERE platform = ${platform} AND lower(game_name) = lower(${gameName})
      AND lower(tag_line) = lower(${tagLine})`;
  return row
    ? { puuid: row.puuid, platform: row.platform, gameName: row.game_name, tagLine: row.tag_line }
    : null;
}

export interface HistoryGameRow {
  matchId: string;
  platform: Platform;
  gameId: number;
  queueId: number;
  startedAt: Date;
  durationS: number;
  remake: boolean;
}

type GameRow = {
  match_id: string;
  platform: Platform;
  game_id: string;
  queue_id: number;
  started_at: Date;
  duration_s: number;
  remake: boolean;
};

const toGame = (r: GameRow): HistoryGameRow => ({
  matchId: r.match_id,
  platform: r.platform,
  gameId: Number(r.game_id),
  queueId: r.queue_id,
  startedAt: r.started_at,
  durationS: r.duration_s,
  remake: r.remake,
});

/**
 * A page of a user's games, newest first: of one queue (null: both), after the game `before`
 * (the last one of the previous page; an id not in the history gives an empty page).
 */
export async function listHistoryGames(
  q: Queryable,
  puuid: string,
  opts: { queueId: number | null; before: string | null; limit: number },
): Promise<HistoryGameRow[]> {
  const rows = await q<GameRow[]>`
    SELECT hm.match_id, hm.platform, hm.game_id, hm.queue_id, hm.started_at, hm.duration_s,
      hm.remake
    FROM app_user_matches um
    JOIN history_matches hm ON hm.match_id = um.match_id
    WHERE um.puuid = ${puuid}
      AND (${opts.queueId}::smallint IS NULL OR hm.queue_id = ${opts.queueId}::smallint)
      AND (${opts.before}::text IS NULL OR (hm.started_at, hm.match_id) < (
        SELECT b.started_at, b.match_id FROM app_user_matches bu
        JOIN history_matches b ON b.match_id = bu.match_id
        WHERE bu.puuid = ${puuid} AND b.match_id = ${opts.before}::text))
    ORDER BY hm.started_at DESC, hm.match_id DESC
    LIMIT ${opts.limit}`;
  return rows.map(toGame);
}

/** Every game of a user in one queue, oldest first (the LP of each game is computed from them). */
export async function listHistoryGamesOfQueue(
  q: Queryable,
  puuid: string,
  queueId: number,
): Promise<HistoryGameRow[]> {
  const rows = await q<GameRow[]>`
    SELECT hm.match_id, hm.platform, hm.game_id, hm.queue_id, hm.started_at, hm.duration_s,
      hm.remake
    FROM app_user_matches um
    JOIN history_matches hm ON hm.match_id = um.match_id
    WHERE um.puuid = ${puuid} AND hm.queue_id = ${queueId}
    ORDER BY hm.started_at, hm.match_id`;
  return rows.map(toGame);
}

export interface HistoryMastery {
  championId: number;
  level: number;
  points: number;
}

/** Replaces the masteries of a registered user (their whole champion-mastery-v4 answer). */
export async function storeAppUserMasteries(
  q: Queryable,
  puuid: string,
  masteries: readonly HistoryMastery[],
): Promise<void> {
  const rows = masteries.map(({ championId, level, points }) => ({ championId, level, points }));
  await q`UPDATE app_users SET masteries = ${q.json(rows)} WHERE puuid = ${puuid}`;
}

/** The masteries of a registered user; null while never read. */
export async function getAppUserMasteries(
  q: Queryable,
  puuid: string,
): Promise<HistoryMastery[] | null> {
  const [row] = await q<{ masteries: HistoryMastery[] | null }[]>`
    SELECT masteries FROM app_users WHERE puuid = ${puuid}`;
  return row?.masteries ?? null;
}

/** What the impact score reads of the user's lane opponent. */
export interface HistoryOpponentRow {
  teamId: number;
  kills: number;
  deaths: number;
  assists: number;
  cs: number;
  impactStats: HistoryImpactStats | null;
}

/** A user's own figures in one of their games, with their team's kills. */
export interface HistoryOwnGameRow {
  matchId: string;
  queueId: number;
  startedAt: Date;
  durationS: number;
  gameVersion: string;
  win: boolean;
  championId: number;
  position: Position | null;
  kills: number;
  deaths: number;
  assists: number;
  teamKills: number;
  goldEarned: number;
  cs: number;
  visionScore: number;
  wardsPlaced: number;
  wardsKilled: number;
  /** Null: stored before the column, not fetched again yet. */
  controlWardsBought: number | null;
  teamId: number;
  /** Null: not fetched again yet, or Riot did not send them. */
  impactStats: HistoryImpactStats | null;
  /** The other team's player in the same position; null without one. */
  opponent: HistoryOpponentRow | null;
}

/** Every game of a user (both queues) from their side, oldest first; remakes left out. */
export async function listHistoryOwnGames(
  q: Queryable,
  puuid: string,
): Promise<HistoryOwnGameRow[]> {
  const rows = await q<
    {
      match_id: string;
      queue_id: number;
      started_at: Date;
      duration_s: number;
      game_version: string;
      win: boolean;
      champion_id: number;
      position: Position | null;
      kills: number;
      deaths: number;
      assists: number;
      team_kills: number;
      gold_earned: number;
      cs: number;
      vision_score: number;
      wards_placed: number;
      wards_killed: number;
      control_wards_bought: number | null;
      team_id: number;
      impact_stats: HistoryImpactStats | null;
      opponent_team_id: number | null;
      opponent_kills: number | null;
      opponent_deaths: number | null;
      opponent_assists: number | null;
      opponent_cs: number | null;
      opponent_impact_stats: HistoryImpactStats | null;
    }[]
  >`
    SELECT hm.match_id, hm.queue_id, hm.started_at, hm.duration_s, hm.game_version, me.win,
      me.champion_id, me.position, me.kills, me.deaths, me.assists, me.gold_earned, me.cs,
      me.vision_score, me.wards_placed, me.wards_killed, me.control_wards_bought,
      me.team_id, me.impact_stats, o.team_id AS opponent_team_id, o.kills AS opponent_kills,
      o.deaths AS opponent_deaths, o.assists AS opponent_assists, o.cs AS opponent_cs,
      o.impact_stats AS opponent_impact_stats,
      (SELECT sum(t.kills)::integer FROM history_participants t
        WHERE t.match_id = hm.match_id AND t.team_id = me.team_id) AS team_kills
    FROM app_user_matches um
    JOIN history_matches hm ON hm.match_id = um.match_id
    JOIN history_participants me ON me.match_id = um.match_id AND me.puuid = um.puuid
    LEFT JOIN LATERAL (
      SELECT op.team_id, op.kills, op.deaths, op.assists, op.cs, op.impact_stats
      FROM history_participants op
      WHERE op.match_id = me.match_id AND op.team_id <> me.team_id AND op.position = me.position
      ORDER BY op.participant_id
      LIMIT 1) o ON true
    WHERE um.puuid = ${puuid} AND NOT hm.remake
    ORDER BY hm.started_at, hm.match_id`;
  return rows.map((r) => ({
    matchId: r.match_id,
    queueId: r.queue_id,
    startedAt: r.started_at,
    durationS: r.duration_s,
    gameVersion: r.game_version,
    win: r.win,
    championId: r.champion_id,
    position: r.position,
    kills: r.kills,
    deaths: r.deaths,
    assists: r.assists,
    teamKills: r.team_kills,
    goldEarned: r.gold_earned,
    cs: r.cs,
    visionScore: r.vision_score,
    wardsPlaced: r.wards_placed,
    wardsKilled: r.wards_killed,
    controlWardsBought: r.control_wards_bought,
    teamId: r.team_id,
    impactStats: r.impact_stats,
    opponent:
      r.opponent_team_id === null
        ? null
        : {
            teamId: r.opponent_team_id,
            kills: r.opponent_kills ?? 0,
            deaths: r.opponent_deaths ?? 0,
            assists: r.opponent_assists ?? 0,
            cs: r.opponent_cs ?? 0,
            impactStats: r.opponent_impact_stats,
          },
  }));
}

export interface HistoryParticipantRow extends Omit<HistoryParticipantInput, 'controlWardsBought'> {
  matchId: string;
  /**
   * Their ranks when the game started, from the lobby lookup of the game: null when no lookup
   * read them (a game before the app, a lookup that failed, Riot refused the player).
   */
  ranksAtGame: { solo: SoloRankInput | null; flex: SoloRankInput | null } | null;
}

type RankCols = {
  tier: SoloRankInput['tier'] | null;
  division: number | null;
  lp: number | null;
  wins: number | null;
  losses: number | null;
};

const rankOf = (c: RankCols): SoloRankInput | null =>
  c.tier === null
    ? null
    : {
        tier: c.tier,
        division: c.division,
        lp: c.lp ?? 0,
        wins: c.wins ?? 0,
        losses: c.losses ?? 0,
      };

/** The ten players of each game, with their ranks at the game when a lookup read them. */
export async function listHistoryParticipants(
  q: Queryable,
  matchIds: readonly string[],
): Promise<HistoryParticipantRow[]> {
  if (matchIds.length === 0) return [];
  const rows = await q<
    {
      match_id: string;
      participant_id: number;
      puuid: string;
      game_name: string | null;
      tag_line: string | null;
      team_id: number;
      win: boolean;
      champion_id: number;
      position: Position | null;
      champ_level: number;
      spell1_id: number;
      spell2_id: number;
      keystone_id: number | null;
      primary_style_id: number | null;
      sub_style_id: number | null;
      items: number[];
      kills: number;
      deaths: number;
      assists: number;
      damage_to_champions: number;
      gold_earned: number;
      cs: number;
      vision_score: number;
      wards_placed: number;
      wards_killed: number;
      control_wards_placed: number;
      impact_stats: HistoryImpactStats | null;
      read: boolean;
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
    }[]
  >`
    SELECT hp.match_id, hp.participant_id, hp.puuid, hp.game_name, hp.tag_line, hp.team_id, hp.win,
      hp.champion_id, hp.position, hp.champ_level, hp.spell1_id, hp.spell2_id, hp.keystone_id,
      hp.primary_style_id, hp.sub_style_id, hp.items, hp.kills, hp.deaths, hp.assists,
      hp.damage_to_champions, hp.gold_earned, hp.cs, hp.vision_score, hp.wards_placed,
      hp.wards_killed, hp.control_wards_placed, hp.impact_stats,
      (lp.fetched_at IS NOT NULL AND NOT lp.rank_failed) AS read,
      lp.solo_tier, lp.solo_division, lp.solo_lp, lp.solo_wins, lp.solo_losses,
      lp.flex_tier, lp.flex_division, lp.flex_lp, lp.flex_wins, lp.flex_losses
    FROM history_participants hp
    JOIN history_matches hm ON hm.match_id = hp.match_id
    LEFT JOIN lobby_players lp
      ON lp.platform = hm.platform AND lp.game_id = hm.game_id AND lp.puuid = hp.puuid
    WHERE hp.match_id = ANY(${matchIds as string[]}::text[])
    ORDER BY hp.match_id, hp.participant_id`;
  return rows.map((r) => ({
    matchId: r.match_id,
    participantId: r.participant_id,
    puuid: r.puuid,
    gameName: r.game_name,
    tagLine: r.tag_line,
    teamId: r.team_id,
    win: r.win,
    championId: r.champion_id,
    position: r.position,
    champLevel: r.champ_level,
    spell1Id: r.spell1_id,
    spell2Id: r.spell2_id,
    keystoneId: r.keystone_id,
    primaryStyleId: r.primary_style_id,
    subStyleId: r.sub_style_id,
    items: r.items,
    kills: r.kills,
    deaths: r.deaths,
    assists: r.assists,
    damageToChampions: r.damage_to_champions,
    goldEarned: r.gold_earned,
    cs: r.cs,
    visionScore: r.vision_score,
    wardsPlaced: r.wards_placed,
    wardsKilled: r.wards_killed,
    controlWardsPlaced: r.control_wards_placed,
    impactStats: r.impact_stats,
    ranksAtGame: r.read
      ? {
          solo: rankOf({
            tier: r.solo_tier,
            division: r.solo_division,
            lp: r.solo_lp,
            wins: r.solo_wins,
            losses: r.solo_losses,
          }),
          flex: rankOf({
            tier: r.flex_tier,
            division: r.flex_division,
            lp: r.flex_lp,
            wins: r.flex_wins,
            losses: r.flex_losses,
          }),
        }
      : null,
  }));
}

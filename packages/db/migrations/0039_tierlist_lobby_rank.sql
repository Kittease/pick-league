-- Tier list rank filters count whole lobbies by their average rank.
--
-- rank_level of stats_tierlist_participants was each participant's current solo tier
-- (players.solo_tier at refresh time, days after the game). Winning makes a player more likely to
-- be ranked higher later, so the filters kept more wins than losses (16.23: Master+ 51.8 %,
-- Grandmaster+ 53.1 %, Challenger only 53.8 % average win rate). It is now the rounded average of
-- the levels of the match's players (3 = CHALLENGER, 2 = GRANDMASTER, 1 = MASTER, 0 = anything
-- else or unknown), the same for all ten: a filter keeps whole lobbies, both teams, and which
-- team won no longer decides whether a game is counted. round() of a numeric rounds halves up
-- (0.5 -> 1, 1.5 -> 2, 2.5 -> 3). The filters themselves are unchanged: "Master+" =
-- rank_level >= 1, "Grandmaster+" = rank_level >= 2, "Challenger only" = rank_level = 3.
--
-- Under a rank filter the vs / with rows and the ban rates now count whole lobbies too (a ban
-- rate is exactly banned lobbies / lobbies of that level).
--
-- A materialized view's query cannot be altered: stats_tierlist_participants is rebuilt, and with
-- it every view that reads it, unchanged (the five stats_tierlist_* aggregates and
-- stats_champion_game_length; the late-game swaps no longer read it since 0030). As in 0029, the
-- new views are built next to the old ones under temporary names (*_0039) and swapped in by the
-- last statements, so an API of the previous version keeps answering meanwhile.

-- Built serially: parallel hash joins live in /dev/shm (see stats/refresh.ts).
SET LOCAL max_parallel_workers_per_gather = 0;

-- One row per participant of a non-remake match (intermediate), position may be NULL.
CREATE MATERIALIZED VIEW stats_tierlist_participants_0039 AS
WITH players_of_matches AS (
  SELECT
    m.patch, m.platform,
    (CASE pl.solo_tier WHEN 'CHALLENGER' THEN 3 WHEN 'GRANDMASTER' THEN 2 WHEN 'MASTER' THEN 1 ELSE 0 END)::smallint AS player_level,
    p.match_id, p.participant_id, p.team_id, p.champion_id, p.position, p.win
  FROM participants p
  JOIN matches m ON m.id = p.match_id
  LEFT JOIN players pl ON pl.puuid = p.puuid
  WHERE NOT m.is_remake
)
SELECT patch, platform,
       round(avg(player_level) OVER (PARTITION BY match_id))::smallint AS rank_level,
       match_id, participant_id, team_id, champion_id, position, win
FROM players_of_matches;
CREATE UNIQUE INDEX stats_tierlist_participants_0039_pk
  ON stats_tierlist_participants_0039 (match_id, participant_id);

-- Champion + role baseline per segment.
CREATE MATERIALIZED VIEW stats_tierlist_roles_0039 AS
SELECT patch, platform, rank_level, position, champion_id,
       count(*)::int AS games, count(*) FILTER (WHERE win)::int AS wins
FROM stats_tierlist_participants_0039
WHERE position IS NOT NULL
GROUP BY patch, platform, rank_level, position, champion_id;
CREATE UNIQUE INDEX stats_tierlist_roles_0039_pk
  ON stats_tierlist_roles_0039 (patch, position, champion_id, platform, rank_level);

-- Lane matchups per segment (the match's segment, shared by both players).
CREATE MATERIALIZED VIEW stats_tierlist_vs_0039 AS
SELECT a.patch, a.platform, a.rank_level, a.position, a.champion_id,
       b.position AS enemy_position, b.champion_id AS enemy_id,
       count(*)::int AS games, count(*) FILTER (WHERE a.win)::int AS wins
FROM stats_tierlist_participants_0039 a
JOIN stats_tierlist_participants_0039 b ON b.match_id = a.match_id AND b.team_id <> a.team_id
WHERE b.position = a.position
   OR (a.position IN ('BOTTOM', 'UTILITY') AND b.position IN ('BOTTOM', 'UTILITY'))
GROUP BY a.patch, a.platform, a.rank_level, a.position, a.champion_id, b.position, b.champion_id;
CREATE UNIQUE INDEX stats_tierlist_vs_0039_pk
  ON stats_tierlist_vs_0039 (patch, position, enemy_position, champion_id, enemy_id, platform, rank_level);

-- Duo partners per segment (the match's segment, shared by both players).
CREATE MATERIALIZED VIEW stats_tierlist_with_0039 AS
SELECT a.patch, a.platform, a.rank_level, a.position, a.champion_id,
       b.position AS ally_position, b.champion_id AS ally_id,
       count(*)::int AS games, count(*) FILTER (WHERE a.win)::int AS wins
FROM stats_tierlist_participants_0039 a
JOIN stats_tierlist_participants_0039 b
  ON b.match_id = a.match_id AND b.team_id = a.team_id AND b.participant_id <> a.participant_id
WHERE (a.position, b.position) IN (
  ('TOP', 'JUNGLE'), ('JUNGLE', 'TOP'), ('JUNGLE', 'MIDDLE'), ('MIDDLE', 'JUNGLE'),
  ('BOTTOM', 'UTILITY'), ('UTILITY', 'BOTTOM'))
GROUP BY a.patch, a.platform, a.rank_level, a.position, a.champion_id, b.position, b.champion_id;
CREATE UNIQUE INDEX stats_tierlist_with_0039_pk
  ON stats_tierlist_with_0039 (patch, position, ally_position, champion_id, ally_id, platform, rank_level);

-- Ban rates per segment, weighted per participant: ban rate = participants whose match had the
-- champion banned / participants. Every counted match counts its ten participants, so that is
-- exactly banned matches / matches, as in stats_champion_bans / stats_patch_matches.
CREATE MATERIALIZED VIEW stats_tierlist_bans_0039 AS
SELECT tp.patch, tp.platform, tp.rank_level, b.champion_id, count(*)::int AS participants
FROM (SELECT DISTINCT match_id, champion_id FROM match_bans WHERE champion_id > 0) b
JOIN stats_tierlist_participants_0039 tp ON tp.match_id = b.match_id
GROUP BY tp.patch, tp.platform, tp.rank_level, b.champion_id;
CREATE UNIQUE INDEX stats_tierlist_bans_0039_pk
  ON stats_tierlist_bans_0039 (patch, champion_id, platform, rank_level);

-- Participants per segment (denominator of the ban rates above).
CREATE MATERIALIZED VIEW stats_tierlist_totals_0039 AS
SELECT patch, platform, rank_level, count(*)::int AS participants
FROM stats_tierlist_participants_0039
GROUP BY patch, platform, rank_level;
CREATE UNIQUE INDEX stats_tierlist_totals_0039_pk ON stats_tierlist_totals_0039 (patch, platform, rank_level);

-- Game length profile (0019_game_length.sql), unchanged.
CREATE MATERIALIZED VIEW stats_champion_game_length_0039 AS
SELECT tp.patch, tp.position, tp.champion_id,
       (CASE WHEN m.duration_s < 1500 THEN 0 WHEN m.duration_s < 1920 THEN 1 ELSE 2 END)::smallint AS bucket,
       count(*)::int AS games,
       count(*) FILTER (WHERE tp.win)::int AS wins
FROM stats_tierlist_participants_0039 tp
JOIN matches m ON m.id = tp.match_id
WHERE tp.position IS NOT NULL
GROUP BY tp.patch, tp.position, tp.champion_id, 4;
-- Unique (REFRESH ... CONCURRENTLY): one role's champions (tier list), or every role (draft).
CREATE UNIQUE INDEX stats_champion_game_length_0039_pk
  ON stats_champion_game_length_0039 (patch, position, champion_id, bucket);

-- ---------------------------------------------------------------------------
-- Swap: the old views go, the new ones take their names.
-- ---------------------------------------------------------------------------
DROP MATERIALIZED VIEW stats_champion_game_length;
DROP MATERIALIZED VIEW stats_tierlist_roles, stats_tierlist_vs, stats_tierlist_with,
  stats_tierlist_bans, stats_tierlist_totals;
DROP MATERIALIZED VIEW stats_tierlist_participants;

ALTER MATERIALIZED VIEW stats_tierlist_participants_0039 RENAME TO stats_tierlist_participants;
ALTER MATERIALIZED VIEW stats_tierlist_roles_0039 RENAME TO stats_tierlist_roles;
ALTER MATERIALIZED VIEW stats_tierlist_vs_0039 RENAME TO stats_tierlist_vs;
ALTER MATERIALIZED VIEW stats_tierlist_with_0039 RENAME TO stats_tierlist_with;
ALTER MATERIALIZED VIEW stats_tierlist_bans_0039 RENAME TO stats_tierlist_bans;
ALTER MATERIALIZED VIEW stats_tierlist_totals_0039 RENAME TO stats_tierlist_totals;
ALTER MATERIALIZED VIEW stats_champion_game_length_0039 RENAME TO stats_champion_game_length;
ALTER INDEX stats_champion_game_length_0039_pk RENAME TO stats_champion_game_length_pk;
ALTER INDEX stats_tierlist_bans_0039_pk RENAME TO stats_tierlist_bans_pk;
ALTER INDEX stats_tierlist_participants_0039_pk RENAME TO stats_tierlist_participants_pk;
ALTER INDEX stats_tierlist_roles_0039_pk RENAME TO stats_tierlist_roles_pk;
ALTER INDEX stats_tierlist_totals_0039_pk RENAME TO stats_tierlist_totals_pk;
ALTER INDEX stats_tierlist_vs_0039_pk RENAME TO stats_tierlist_vs_pk;
ALTER INDEX stats_tierlist_with_0039_pk RENAME TO stats_tierlist_with_pk;

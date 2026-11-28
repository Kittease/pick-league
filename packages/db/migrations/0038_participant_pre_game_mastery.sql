-- Each participant keeps the mastery points its player had before the game. Riot only gives a
-- player's current mastery and the worker overwrites their rows at every fetch, so "fetched
-- before the game" (0035) was only true until the player's next fetch: on 2026-11-28 the curve
-- counted 30,656 participants of 16.22 against 551,967 of 16.23. From now on the match insert
-- copies the points of a mastery row fetched before the game (its `last_played_at` is older than
-- the match start) into the participant, so the fact no longer decays. NULL means there was no
-- such row when the match was stored (first stored game on the champion, or a row fetched after
-- the game).
-- The view reads the frozen points first. The fallback on the current row, when it was fetched
-- before the game, keeps counting the participants stored without going through the new insert
-- (a match stored by a worker still running the previous image during the deploy, test
-- fixtures), exactly as under 0035.
-- Same name, columns, buckets and unique index as 0035 (the API reads it unchanged), refreshed
-- CONCURRENTLY with the other stats views (STATS_REFRESH_ORDER, without nested loops).

-- Built serially and with hash joins, like its refresh (see stats/refresh.ts).
SET LOCAL max_parallel_workers_per_gather = 0;
SET LOCAL enable_nestloop = off;

-- Metadata only (nullable, no default): no rewrite of participants.
ALTER TABLE participants ADD COLUMN pre_game_mastery_points integer;

-- The rows still fetched before their game are frozen now, before the next fetches overwrite them.
UPDATE participants p
SET pre_game_mastery_points = cm.points
FROM matches m, champion_masteries cm
WHERE m.id = p.match_id
  AND cm.puuid = p.puuid AND cm.champion_id = p.champion_id
  AND cm.last_played_at < m.started_at;

DROP MATERIALIZED VIEW stats_champion_mastery;
CREATE MATERIALIZED VIEW stats_champion_mastery AS
SELECT
  m.patch, p.position, p.champion_id,
  width_bucket(pg.points, ARRAY[5000, 20000, 50000, 100000, 200000, 500000])::smallint AS bucket,
  count(*)::int AS games,
  count(*) FILTER (WHERE p.win)::int AS wins
FROM participants p
JOIN matches m ON m.id = p.match_id
LEFT JOIN champion_masteries cm ON cm.puuid = p.puuid AND cm.champion_id = p.champion_id
CROSS JOIN LATERAL (
  SELECT coalesce(
    p.pre_game_mastery_points,
    CASE WHEN cm.last_played_at < m.started_at THEN cm.points END
  ) AS points
) pg
WHERE NOT m.is_remake AND p.position IS NOT NULL AND pg.points IS NOT NULL
GROUP BY m.patch, p.position, p.champion_id, 4;
CREATE UNIQUE INDEX stats_champion_mastery_pk
  ON stats_champion_mastery (patch, position, champion_id, bucket);

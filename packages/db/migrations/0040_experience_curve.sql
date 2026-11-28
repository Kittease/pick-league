-- Win rate by the player's recent games on the champion, for the picks' experience term. A
-- player who played a champion often in the last 14 days wins more on it (listed players, 2026-11
-- on 16.22: -1.1 points with no game, +0.9 from 8 games, +1.2 from 16, against the champion's
-- own average), and the effect is still there next to the mastery term (lifetime points).
-- Only "listed" players are counted (`players.matches_synced_until IS NOT NULL`): the worker
-- reads their match lists, so their stored history is nearly complete. The other participants of
-- a game only have a few random games stored; comparing the two groups would measure who is
-- listed (listed players also win more), not experience.
-- A game's `prior` is the number of games the same player has on the same champion in the 14
-- days before it (any patch, the game itself excluded). The window and the buckets mirror
-- `EXPERIENCE_WINDOW_DAYS` and `ENGINE_CONFIG.experience.bucketEdges`: keep them in sync (a
-- change needs a new migration rebuilding the view). Bucket 0 = no game, 1 = one, 2 = 2-3,
-- 3 = 4-7, 4 = 8-15, 5 = 16-31, 6 = 32+.
-- Same columns, types and unique key as stats_champion_mastery, so the row type is shared.
-- Measured cost: about 55 s serial with hash joins on 835k matches, like its refresh.

-- Built serially and with hash joins, like its refresh (see stats/refresh.ts).
SET LOCAL max_parallel_workers_per_gather = 0;
SET LOCAL enable_nestloop = off;

CREATE MATERIALIZED VIEW stats_champion_experience AS
WITH g AS (
  SELECT m.patch, m.started_at, p.puuid, p.champion_id, p.position, p.win
  FROM participants p
  JOIN matches m ON m.id = p.match_id
  JOIN players pl ON pl.puuid = p.puuid
  WHERE NOT m.is_remake AND p.position IS NOT NULL AND pl.matches_synced_until IS NOT NULL
), e AS (
  SELECT g.*, count(*) OVER (
    PARTITION BY puuid, champion_id ORDER BY started_at
    RANGE BETWEEN interval '14 days' PRECEDING AND interval '1 microsecond' PRECEDING
  ) AS prior
  FROM g
)
SELECT patch, position, champion_id,
       width_bucket(prior, ARRAY[1, 2, 4, 8, 16, 32])::smallint AS bucket,
       count(*)::int AS games,
       count(*) FILTER (WHERE win)::int AS wins
FROM e
GROUP BY patch, position, champion_id, 4;
CREATE UNIQUE INDEX stats_champion_experience_pk
  ON stats_champion_experience (patch, position, champion_id, bucket);

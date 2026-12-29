-- The experience curve's live view (0041) kept the frozen patches' games out of its input with
-- NOT EXISTS (SELECT 1 FROM patches f WHERE f.id = m.patch AND f.frozen_at IS NOT NULL). The
-- planner estimates that from distinct counts: as soon as `patches` holds at least as many frozen
-- patches as `matches` holds patches (every stored match on the current patch, two patches frozen:
-- the usual state), it expects every match to be of a frozen patch, i.e. 1 row out of 1.3 million.
-- Expecting one game, it built its shared hash table on the games rather than on the players: far
-- more than Postgres has in /dev/shm for its parallel workers, and every stats refresh failed on
-- this view ("could not resize shared memory segment", from 2026-12-27 on).
--
-- The same rows, asked for as "the match's patch is one of those not frozen": a list read once,
-- which the planner expects most matches to be in. That is the truth, since a frozen patch's raw
-- matches are deleted within the hour. Nothing else of the view changes (columns, types, unique
-- key, rows).
--
-- A materialized view's query cannot be replaced: the new view is filled beside the old one, then
-- takes its name, so the served view is never without its live rows.

-- No stats refresh while this runs (STATS_REFRESH_LOCK_KEY of apps/api/src/stats/refresh.ts).
SELECT pg_advisory_xact_lock(7316221905);

-- Built with hash joins, like its refresh.
SET LOCAL enable_nestloop = off;
CREATE MATERIALIZED VIEW stats_champion_experience_next AS
WITH g AS (
  SELECT m.patch, m.started_at, p.puuid, p.champion_id, p.position, p.win, true AS counted
  FROM participants p
  JOIN matches m ON m.id = p.match_id
  JOIN players pl ON pl.puuid = p.puuid
  WHERE NOT m.is_remake AND p.position IS NOT NULL AND pl.matches_synced_until IS NOT NULL
    AND m.patch = ANY (ARRAY(SELECT f.id FROM patches f WHERE f.frozen_at IS NULL))
  UNION ALL
  SELECT h.patch, h.started_at, h.puuid, h.champion_id, NULL::"position", NULL::boolean, false
  FROM stats_experience_history h
  JOIN players pl ON pl.puuid = h.puuid
  WHERE pl.matches_synced_until IS NOT NULL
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
WHERE counted
GROUP BY patch, position, champion_id, 4;
RESET enable_nestloop;

-- The swap. Only the served view reads the live one.
DROP VIEW stats_champion_experience;
DROP MATERIALIZED VIEW stats_champion_experience_live;
ALTER MATERIALIZED VIEW stats_champion_experience_next RENAME TO stats_champion_experience_live;
CREATE UNIQUE INDEX stats_champion_experience_pk
  ON stats_champion_experience_live (patch, position, champion_id, bucket);
-- As 0041 defines every served view: the live rows of the patches not frozen, and the frozen rows.
CREATE VIEW stats_champion_experience AS
SELECT * FROM stats_champion_experience_live l
WHERE NOT EXISTS (SELECT 1 FROM patches f WHERE f.id = l.patch AND f.frozen_at IS NOT NULL)
UNION ALL
SELECT * FROM stats_champion_experience_frozen;

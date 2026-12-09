-- Matches trimmed by the worker's disk guard stay in the sums over matches, and no longer make
-- their patch look damaged.
--
-- pl_stats_aggregate (0037, 0041) and pl_stats_power (0045) call a patch dirty when it has fewer
-- counted matches left (stats_aggregated_matches, stats_power_matches) than it added
-- (stats_aggregate_patches.matches, stats_power_patches.matches), and compute it again from the
-- matches that remain. Once the disk is low, the disk guard gives every new match the place of
-- the previous patch's oldest one, so that patch was dirty at every refresh. pl_stats_aggregate
-- recomputed it whole each time. pl_stats_power empties a dirty patch and fills it again 50,000
-- matches per call: matches were trimmed between two calls, the patch was dirty again, emptied
-- again, and the refresh never ended. On production the refresh started on 2026-12-08 22:22 UTC
-- (free disk went under 20 GB at 21:35, minutes after 16.24 was detected) was still in that loop
-- a day later: nothing of 16.24 was served, and 16.23 could not be frozen (a patch is frozen at
-- the end of a refresh), so the trimming could not stop either.
--
-- A trimmed match was played: the sums that count it are as right as before (freezing the patch
-- keeps them the same way). From now on deleteOldestMatchesOfPatch (packages/db) lowers the two
-- counts by the bookkeeping rows that go with the matches it deletes, in the same transaction:
-- the patch stays clean, keeps its sums and only receives its new matches. Anything else that
-- takes counted matches away (a rebuild, matches computed again, a deletion by hand) still makes
-- the patch dirty, as before. apps/api/src/stats/refresh.ts also ends the power step when a
-- patch is emptied twice in one refresh.
--
-- Here, once: the matches already trimmed. Every unfrozen patch older than the newest one whose
-- count is above its bookkeeping rows lost them to the disk guard (nothing else deleted matches
-- on production); its count is set to its rows, so that the next refresh adds its new matches
-- instead of computing it again (16.23: over 1.2M matches in one transaction for the aggregates).

-- No stats refresh while this runs (STATS_REFRESH_LOCK_KEY of apps/api/src/stats/refresh.ts).
SELECT pg_advisory_xact_lock(7316221905);

UPDATE stats_aggregate_patches s
SET matches = c.n
FROM patches p
CROSS JOIN LATERAL (
  SELECT count(*) AS n FROM stats_aggregated_matches a WHERE a.patch = p.id
) c
WHERE p.id = s.patch
  AND p.frozen_at IS NULL
  AND s.matches > c.n
  AND EXISTS (
    SELECT 1 FROM patches newer
    WHERE string_to_array(newer.id, '.')::int[] > string_to_array(p.id, '.')::int[]);

UPDATE stats_power_patches s
SET matches = c.n
FROM patches p
CROSS JOIN LATERAL (
  SELECT count(*) AS n FROM stats_power_matches a WHERE a.patch = p.id
) c
WHERE p.id = s.patch
  AND p.frozen_at IS NULL
  AND s.matches > c.n
  AND EXISTS (
    SELECT 1 FROM patches newer
    WHERE string_to_array(newer.id, '.')::int[] > string_to_array(p.id, '.')::int[]);

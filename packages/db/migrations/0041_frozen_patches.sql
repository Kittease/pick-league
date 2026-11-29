-- A patch older than the current one is frozen: its statistics are copied once and never computed
-- again, so that its raw matches can be deleted.
--
-- The engine reads two patches, the current one and the previous one (a capped prior). The
-- previous patch stops receiving matches a day or two after a new patch starts, yet every refresh
-- recomputed its statistics, and its raw matches took a third of the database (16.22: 312,151
-- matches on 2026-11-29). Once the disk guard trims its oldest games, pl_stats_aggregate (0037)
-- sees it lose matches and recomputes it whole, slower than the old views did.
--
-- A frozen patch (`patches.frozen_at` set, by the stats refresh, see apps/api/src/stats/freeze.ts):
--
--   * every served statistic that is a materialized view keeps a copy of the patch's rows in a
--     `<view>_frozen` table. The materialized view becomes `<view>_live` (the refresh recomputes
--     it), and the served name `<view>` becomes a plain view: the live rows of the patches that
--     are not frozen, plus the frozen rows. Requests read the same names, columns and rows. The
--     live rows of a patch frozen since the last refresh are left out of the view, so they are
--     never served twice; the next refresh, which no longer finds the patch's matches, drops them;
--   * the aggregate tables of 0037 are not copied: pl_stats_aggregate no longer recomputes a
--     frozen patch (nor adds its matches), so they keep the rows they had when it was frozen, even
--     once its matches are deleted. pl_stats_fill no longer computes its matches either;
--   * the experience curve is the one statistic that reads across patches (a game's 14-day window
--     reaches into the previous patch). stats_experience_history keeps the frozen patch's games
--     of the last days before the current patch (player, champion, start), and the live view reads
--     them instead of the frozen patch's raw rows: the current patch's curve does not change when
--     those rows are deleted.
--
-- The per-participant tables (0030) and the intermediate views (stats_team_comp,
-- stats_team_traits, stats_tierlist_participants) are not copied: they lose the frozen patch's
-- rows with its matches, which is where the refresh time is saved.
--
-- A later change to what a served view computes must recreate `<view>_live` and the plain view
-- `<view>` (CREATE OR REPLACE VIEW cannot change its columns), and decide whether the existing
-- `<view>_frozen` rows are still comparable. A new served view gets the same triple and joins
-- STATS_FROZEN_VIEWS (apps/api/src/stats/refresh.ts). The `_frozen` tables hang from `patches`
-- (ON DELETE CASCADE): deleting a patch deletes its frozen rows.

-- Built serially: parallel hash joins live in /dev/shm (see stats/refresh.ts).
SET LOCAL max_parallel_workers_per_gather = 0;

-- The renames take the views away from requests that may be reading two of them in one query:
-- should that ever deadlock, the request must be the one that fails (see 0026).
DO $$
BEGIN
  SET LOCAL deadlock_timeout = '10min';
EXCEPTION WHEN insufficient_privilege THEN
  NULL;
END
$$;

-- No stats refresh while this runs (STATS_REFRESH_LOCK_KEY of apps/api/src/stats/refresh.ts).
SELECT pg_advisory_xact_lock(7316221905);

-- Set once, by the stats refresh, when the patch's statistics were copied; never cleared.
ALTER TABLE patches ADD COLUMN frozen_at timestamptz;

-- The games of a frozen patch that the experience window of the next patch's games reaches (the
-- last days before its first game): the row filter of stats_champion_experience, without the
-- players (the view joins them when it is refreshed). No foreign key to `players`: orphan players
-- are purged, and a purged player has no game left to count.
CREATE TABLE stats_experience_history (
  patch       text        NOT NULL REFERENCES patches ON DELETE CASCADE,
  puuid       text        NOT NULL,
  champion_id smallint    NOT NULL,
  started_at  timestamptz NOT NULL
);
CREATE INDEX stats_experience_history_patch ON stats_experience_history (patch);

-- The experience curve of 0040, without the frozen patches' raw rows: their games come from the
-- history instead, where they only count in the windows of later games (`counted` is false).
-- Same columns, types and unique key as 0040. Built with hash joins, like its refresh.
SET LOCAL enable_nestloop = off;
DROP MATERIALIZED VIEW stats_champion_experience;
CREATE MATERIALIZED VIEW stats_champion_experience_live AS
WITH g AS (
  SELECT m.patch, m.started_at, p.puuid, p.champion_id, p.position, p.win, true AS counted
  FROM participants p
  JOIN matches m ON m.id = p.match_id
  JOIN players pl ON pl.puuid = p.puuid
  WHERE NOT m.is_remake AND p.position IS NOT NULL AND pl.matches_synced_until IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM patches f WHERE f.id = m.patch AND f.frozen_at IS NOT NULL)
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
CREATE UNIQUE INDEX stats_champion_experience_pk
  ON stats_champion_experience_live (patch, position, champion_id, bucket);
RESET enable_nestloop;

-- The other served views keep their definition, under the `_live` name. The views and functions
-- that read them follow the object, not the name, and keep reading the live rows.
ALTER MATERIALIZED VIEW stats_champion_traits RENAME TO stats_champion_traits_live;
ALTER MATERIALIZED VIEW stats_comp_thresholds RENAME TO stats_comp_thresholds_live;
ALTER MATERIALIZED VIEW stats_champion_roles RENAME TO stats_champion_roles_live;
ALTER MATERIALIZED VIEW stats_champion_comp_traits RENAME TO stats_champion_comp_traits_live;
ALTER MATERIALIZED VIEW stats_choice_traits RENAME TO stats_choice_traits_live;
ALTER MATERIALIZED VIEW stats_choice_ally_traits RENAME TO stats_choice_ally_traits_live;
ALTER MATERIALIZED VIEW stats_patch_matches RENAME TO stats_patch_matches_live;
ALTER MATERIALIZED VIEW stats_side_wins RENAME TO stats_side_wins_live;
ALTER MATERIALIZED VIEW stats_champion_mastery RENAME TO stats_champion_mastery_live;
ALTER MATERIALIZED VIEW stats_champion_game_length RENAME TO stats_champion_game_length_live;
ALTER MATERIALIZED VIEW stats_item_swaps RENAME TO stats_item_swaps_live;
ALTER MATERIALIZED VIEW stats_tierlist_roles RENAME TO stats_tierlist_roles_live;
ALTER MATERIALIZED VIEW stats_tierlist_vs RENAME TO stats_tierlist_vs_live;
ALTER MATERIALIZED VIEW stats_tierlist_with RENAME TO stats_tierlist_with_live;
ALTER MATERIALIZED VIEW stats_tierlist_bans RENAME TO stats_tierlist_bans_live;
ALTER MATERIALIZED VIEW stats_tierlist_totals RENAME TO stats_tierlist_totals_live;

-- For each served view: the `_frozen` table (same columns, a copy of each index of the live view,
-- its patch hanging from `patches`) and the served name over both. The view leaves out the live
-- rows of frozen patches: between a freeze and the next refresh the live view still holds them.
DO $$
DECLARE
  v text;
  idx record;
  by_patch boolean;
BEGIN
  FOREACH v IN ARRAY ARRAY[
    'stats_champion_traits', 'stats_comp_thresholds', 'stats_champion_roles',
    'stats_champion_comp_traits', 'stats_choice_traits', 'stats_choice_ally_traits',
    'stats_patch_matches', 'stats_side_wins', 'stats_champion_mastery',
    'stats_champion_game_length', 'stats_champion_experience', 'stats_item_swaps',
    'stats_tierlist_roles', 'stats_tierlist_vs', 'stats_tierlist_with',
    'stats_tierlist_bans', 'stats_tierlist_totals'
  ] LOOP
    EXECUTE format('CREATE TABLE %I AS SELECT * FROM %I WITH NO DATA', v || '_frozen', v || '_live');
    by_patch := false;
    FOR idx IN
      SELECT indexdef FROM pg_indexes WHERE schemaname = 'public' AND tablename = v || '_live'
    LOOP
      IF idx.indexdef ~ '\(patch[,)]' THEN
        by_patch := true;
      END IF;
      EXECUTE regexp_replace(idx.indexdef,
        '^CREATE (UNIQUE )?INDEX (\S+) ON (\S+)',
        'CREATE \1INDEX \2_frozen ON public.' || v || '_frozen');
    END LOOP;
    -- The foreign key's cascade deletes by patch.
    IF NOT by_patch THEN
      EXECUTE format('CREATE INDEX %I ON %I (patch)', v || '_frozen_patch', v || '_frozen');
    END IF;
    EXECUTE format(
      'ALTER TABLE %I ADD FOREIGN KEY (patch) REFERENCES patches ON DELETE CASCADE',
      v || '_frozen');
    EXECUTE format(
      'CREATE VIEW %I AS SELECT * FROM %I l WHERE NOT EXISTS ('
      'SELECT 1 FROM patches f WHERE f.id = l.patch AND f.frozen_at IS NOT NULL) '
      'UNION ALL SELECT * FROM %I', v, v || '_live', v || '_frozen');
  END LOOP;
END
$$;

-- pl_stats_fill of 0030, unchanged but for the frozen patches, whose matches it leaves alone.
CREATE OR REPLACE FUNCTION pl_stats_fill(max_matches integer)
RETURNS TABLE (step text, ms double precision, row_count bigint)
LANGUAGE plpgsql
SET max_parallel_workers_per_gather = 0
SET jit = off
AS $$
DECLARE
  item_patches text[];
  item_flags smallint[];
  item_signatures text[];
  stale record;
  started timestamptz;
  dropped bigint := 0;
  affected bigint;
BEGIN
  started := clock_timestamp();
  SELECT f.patches, f.flags, f.signatures INTO item_patches, item_flags, item_signatures
  FROM pl_stats_item_flags() f;
  -- A frozen patch keeps the rows it had when it was frozen, even once its matches are deleted.
  FOR stale IN
    SELECT p.id,
           COALESCE(item_signatures[array_position(item_patches, p.id)], '') AS signature
    FROM patches p
    LEFT JOIN stats_patch_items s ON s.patch = p.id
    WHERE p.frozen_at IS NULL AND s.signature IS DISTINCT FROM
          COALESCE(item_signatures[array_position(item_patches, p.id)], '')
    FOR KEY SHARE OF p SKIP LOCKED
  LOOP
    DELETE FROM stats_matches sm USING matches mt
    WHERE mt.id = sm.match_id AND mt.patch = stale.id;
    GET DIAGNOSTICS affected = ROW_COUNT;
    dropped := dropped + affected;
    INSERT INTO stats_patch_items (patch, signature) VALUES (stale.id, stale.signature)
    ON CONFLICT (patch) DO UPDATE SET signature = EXCLUDED.signature;
  END LOOP;
  step := 'stats_patch_items';
  ms := extract(epoch FROM clock_timestamp() - started) * 1000;
  row_count := dropped;
  RETURN NEXT;

  started := clock_timestamp();
  DROP TABLE IF EXISTS pg_temp.stats_fill_matches;
  CREATE TEMP TABLE stats_fill_matches (
    match_id text NOT NULL, patch text NOT NULL, is_remake boolean NOT NULL
  ) ON COMMIT DROP;
  -- A frozen patch keeps the rows it had when it was frozen, even once its matches are deleted.
  INSERT INTO pg_temp.stats_fill_matches (match_id, patch, is_remake)
  SELECT mt.id, mt.patch, mt.is_remake
  FROM matches mt
  WHERE NOT EXISTS (SELECT 1 FROM stats_matches sm WHERE sm.match_id = mt.id)
    AND NOT EXISTS (SELECT 1 FROM patches f WHERE f.id = mt.patch AND f.frozen_at IS NOT NULL)
  LIMIT max_matches
  FOR KEY SHARE OF mt SKIP LOCKED;
  INSERT INTO stats_matches (match_id) SELECT f.match_id FROM pg_temp.stats_fill_matches f;
  GET DIAGNOSTICS affected = ROW_COUNT;
  DELETE FROM pg_temp.stats_fill_matches f WHERE f.is_remake;
  ANALYZE pg_temp.stats_fill_matches;
  step := 'stats_matches';
  ms := extract(epoch FROM clock_timestamp() - started) * 1000;
  row_count := affected;
  RETURN NEXT;

  started := clock_timestamp();
  row_count := pl_stats_fill_participants(item_patches, item_flags);
  step := 'stats_participants';
  ms := extract(epoch FROM clock_timestamp() - started) * 1000;
  RETURN NEXT;

  started := clock_timestamp();
  row_count := pl_stats_fill_quest_items(item_patches, item_flags);
  step := 'stats_quest_items';
  ms := extract(epoch FROM clock_timestamp() - started) * 1000;
  RETURN NEXT;

  started := clock_timestamp();
  row_count := pl_stats_fill_lanes();
  step := 'stats_lanes';
  ms := extract(epoch FROM clock_timestamp() - started) * 1000;
  RETURN NEXT;

  started := clock_timestamp();
  row_count := pl_stats_fill_swaps(item_patches, item_flags);
  step := 'stats_participant_swaps';
  ms := extract(epoch FROM clock_timestamp() - started) * 1000;
  RETURN NEXT;
END
$$;

-- pl_stats_aggregate of 0037, unchanged but for the frozen patches, which it neither recomputes
-- nor adds matches to.
CREATE OR REPLACE FUNCTION pl_stats_aggregate(max_matches integer)
RETURNS TABLE (step text, ms double precision, row_count bigint, patch text)
LANGUAGE plpgsql
SET max_parallel_workers_per_gather = 0
SET jit = off
AS $$
#variable_conflict use_column
DECLARE
  dirty text;
  listed bigint;
  started timestamptz;
  list_ms double precision;
BEGIN
  started := clock_timestamp();
  -- A frozen patch keeps the rows it had when it was frozen, even once its matches are deleted.
  SELECT p.id INTO dirty
  FROM patches p
  LEFT JOIN stats_aggregate_patches s ON s.patch = p.id
  WHERE p.frozen_at IS NULL
    AND (s.patch IS NULL
         OR s.matches <> (SELECT count(*) FROM stats_aggregated_matches a WHERE a.patch = p.id))
  ORDER BY p.id
  LIMIT 1
  FOR KEY SHARE OF p SKIP LOCKED;
  patch := dirty;

  DROP TABLE IF EXISTS pg_temp.stats_agg_matches;
  CREATE TEMP TABLE stats_agg_matches (
    match_id text NOT NULL, patch text NOT NULL, is_remake boolean NOT NULL
  ) ON COMMIT DROP;
  IF dirty IS NOT NULL THEN
    DELETE FROM stats_champion_vs t WHERE t.patch = dirty;
    DELETE FROM stats_champion_with t WHERE t.patch = dirty;
    DELETE FROM stats_choice_sums t WHERE t.patch = dirty;
    DELETE FROM stats_choice_matchups t WHERE t.patch = dirty;
    DELETE FROM stats_choice_duos t WHERE t.patch = dirty;
    DELETE FROM stats_champion_lane_phase_sums t WHERE t.patch = dirty;
    DELETE FROM stats_champion_bans t WHERE t.patch = dirty;
    DELETE FROM stats_aggregated_matches a WHERE a.patch = dirty;
    INSERT INTO pg_temp.stats_agg_matches (match_id, patch, is_remake)
    SELECT sm.match_id, mt.patch, mt.is_remake
    FROM stats_matches sm
    JOIN matches mt ON mt.id = sm.match_id
    WHERE mt.patch = dirty
    FOR KEY SHARE OF sm SKIP LOCKED;
  ELSE
    -- A frozen patch keeps the rows it had when it was frozen, even once its matches are deleted.
    INSERT INTO pg_temp.stats_agg_matches (match_id, patch, is_remake)
    SELECT sm.match_id, mt.patch, mt.is_remake
    FROM stats_matches sm
    JOIN matches mt ON mt.id = sm.match_id
    WHERE NOT EXISTS (SELECT 1 FROM stats_aggregated_matches a WHERE a.match_id = sm.match_id)
      AND NOT EXISTS (SELECT 1 FROM patches f WHERE f.id = mt.patch AND f.frozen_at IS NOT NULL)
    LIMIT max_matches
    FOR KEY SHARE OF sm SKIP LOCKED;
  END IF;
  GET DIAGNOSTICS listed = ROW_COUNT;
  ANALYZE pg_temp.stats_agg_matches;
  list_ms := extract(epoch FROM clock_timestamp() - started) * 1000;

  started := clock_timestamp();
  INSERT INTO stats_champion_vs AS t (
    patch, position, champion_id, enemy_position, enemy_id, games, wins)
  SELECT a.patch, a.position, a.champion_id, b.position, b.champion_id,
         count(*)::int, count(*) FILTER (WHERE a.win)::int
  FROM pg_temp.stats_agg_matches l
  JOIN stats_participants a ON a.match_id = l.match_id
  JOIN stats_participants b ON b.match_id = a.match_id AND b.team_id <> a.team_id
  GROUP BY a.patch, a.position, a.champion_id, b.position, b.champion_id
  ON CONFLICT (patch, position, enemy_id, enemy_position, champion_id) DO UPDATE
  SET games = t.games + EXCLUDED.games, wins = t.wins + EXCLUDED.wins;
  GET DIAGNOSTICS row_count = ROW_COUNT;
  step := 'stats_champion_vs';
  ms := extract(epoch FROM clock_timestamp() - started) * 1000;
  RETURN NEXT;

  started := clock_timestamp();
  INSERT INTO stats_champion_with AS t (
    patch, position, champion_id, ally_position, ally_id, games, wins)
  SELECT a.patch, a.position, a.champion_id, b.position, b.champion_id,
         count(*)::int, count(*) FILTER (WHERE a.win)::int
  FROM pg_temp.stats_agg_matches l
  JOIN stats_participants a ON a.match_id = l.match_id
  JOIN stats_participants b
    ON b.match_id = a.match_id AND b.team_id = a.team_id AND b.participant_id <> a.participant_id
  GROUP BY a.patch, a.position, a.champion_id, b.position, b.champion_id
  ON CONFLICT (patch, position, ally_id, ally_position, champion_id) DO UPDATE
  SET games = t.games + EXCLUDED.games, wins = t.wins + EXCLUDED.wins;
  GET DIAGNOSTICS row_count = ROW_COUNT;
  step := 'stats_champion_with';
  ms := extract(epoch FROM clock_timestamp() - started) * 1000;
  RETURN NEXT;

  started := clock_timestamp();
  INSERT INTO stats_choice_sums AS t (
    patch, champion_id, position, kind, choice, games, wins, pos_sum, pos_count)
  SELECT c.patch, c.champion_id, c.position, c.kind, c.choice,
         count(*)::int, count(*) FILTER (WHERE c.win)::int,
         COALESCE(sum(c.pos), 0), count(c.pos)::int
  FROM pg_temp.stats_agg_matches l
  JOIN stats_participant_choices c ON c.match_id = l.match_id
  GROUP BY c.patch, c.champion_id, c.position, c.kind, c.choice
  ON CONFLICT (patch, champion_id, position, kind, choice) DO UPDATE
  SET games = t.games + EXCLUDED.games, wins = t.wins + EXCLUDED.wins,
      pos_sum = t.pos_sum + EXCLUDED.pos_sum, pos_count = t.pos_count + EXCLUDED.pos_count;
  GET DIAGNOSTICS row_count = ROW_COUNT;
  step := 'stats_choice_sums';
  ms := extract(epoch FROM clock_timestamp() - started) * 1000;
  RETURN NEXT;

  started := clock_timestamp();
  INSERT INTO stats_choice_matchups AS t (
    patch, champion_id, position, opponent_position, opponent_id, kind, choice, games, wins)
  SELECT c.patch, c.champion_id, c.position, o.position, o.champion_id, c.kind, c.choice,
         count(*)::int, count(*) FILTER (WHERE c.win)::int
  FROM pg_temp.stats_agg_matches l
  JOIN stats_participant_choices c ON c.match_id = l.match_id
  JOIN stats_participants o
    ON o.match_id = c.match_id AND o.team_id <> c.team_id
   AND (o.position = c.position
        OR (c.position IN ('BOTTOM', 'UTILITY') AND o.position IN ('BOTTOM', 'UTILITY')))
  WHERE c.kind IN ('keystone', 'spells', 'starter', 'boots', 'item', 'skill_max', 'skill_first3',
                   'quest_item', 'items_done')
  GROUP BY c.patch, c.champion_id, c.position, o.position, o.champion_id, c.kind, c.choice
  ON CONFLICT (patch, champion_id, position, opponent_id, opponent_position, kind, choice) DO UPDATE
  SET games = t.games + EXCLUDED.games, wins = t.wins + EXCLUDED.wins;
  GET DIAGNOSTICS row_count = ROW_COUNT;
  step := 'stats_choice_matchups';
  ms := extract(epoch FROM clock_timestamp() - started) * 1000;
  RETURN NEXT;

  started := clock_timestamp();
  INSERT INTO stats_choice_duos AS t (
    patch, champion_id, position, partner_position, partner_id, kind, choice, games, wins)
  SELECT sp.patch, sp.champion_id, sp.position, o.position, o.champion_id, x.kind, x.choice,
         count(*)::int, count(*) FILTER (WHERE sp.win)::int
  FROM pg_temp.stats_agg_matches l
  JOIN stats_participants sp ON sp.match_id = l.match_id
  JOIN stats_participants o
    ON o.match_id = sp.match_id AND o.team_id = sp.team_id AND o.participant_id <> sp.participant_id
   AND (sp.position, o.position) IN (
     ('TOP', 'JUNGLE'), ('JUNGLE', 'TOP'), ('JUNGLE', 'MIDDLE'), ('MIDDLE', 'JUNGLE'),
     ('BOTTOM', 'UTILITY'), ('UTILITY', 'BOTTOM'))
  CROSS JOIN LATERAL (
    SELECT 'item'::text AS kind, i.item_id::text AS choice FROM unnest(sp.core) AS i(item_id)
    UNION ALL
    SELECT 'items_done', COALESCE(cardinality(sp.core), 0)::text
  ) x
  GROUP BY sp.patch, sp.champion_id, sp.position, o.position, o.champion_id, x.kind, x.choice
  ON CONFLICT (patch, champion_id, position, partner_id, partner_position, kind, choice) DO UPDATE
  SET games = t.games + EXCLUDED.games, wins = t.wins + EXCLUDED.wins;
  GET DIAGNOSTICS row_count = ROW_COUNT;
  step := 'stats_choice_duos';
  ms := extract(epoch FROM clock_timestamp() - started) * 1000;
  RETURN NEXT;

  started := clock_timestamp();
  WITH sides AS (
    SELECT sl.patch, sl.blue_ids AS own_ids, sl.blue_positions AS own_positions,
           sl.red_ids AS enemy_ids, sl.red_positions AS enemy_positions, sl.has_15,
           sl.gold_10::bigint AS gold_10, sl.xp_10::bigint AS xp_10, sl.cs_10::bigint AS cs_10,
           sl.gold_15::bigint AS gold_15, sl.xp_15::bigint AS xp_15, sl.cs_15::bigint AS cs_15
    FROM pg_temp.stats_agg_matches l
    JOIN stats_lanes sl ON sl.match_id = l.match_id
    UNION ALL
    SELECT sl.patch, sl.red_ids, sl.red_positions, sl.blue_ids, sl.blue_positions, sl.has_15,
           -(sl.gold_10::bigint), -(sl.xp_10::bigint), -(sl.cs_10::bigint),
           -(sl.gold_15::bigint), -(sl.xp_15::bigint), -(sl.cs_15::bigint)
    FROM pg_temp.stats_agg_matches l
    JOIN stats_lanes sl ON sl.match_id = l.match_id
  )
  INSERT INTO stats_champion_lane_phase_sums AS t (
    patch, position, champion_id, enemy_position, enemy_id, games, gold_10_sum, xp_10_sum,
    cs_10_sum, games_15, gold_15_sum, xp_15_sum, cs_15_sum)
  SELECT s.patch, own.position, own.champion_id, enemy.position, enemy.champion_id,
         count(*)::int,
         sum(s.gold_10), sum(s.xp_10), sum(s.cs_10),
         count(*) FILTER (WHERE s.has_15)::int,
         COALESCE(sum(s.gold_15) FILTER (WHERE s.has_15), 0),
         COALESCE(sum(s.xp_15) FILTER (WHERE s.has_15), 0),
         COALESCE(sum(s.cs_15) FILTER (WHERE s.has_15), 0)
  FROM sides s
  CROSS JOIN LATERAL unnest(s.own_ids, s.own_positions) AS own(champion_id, position)
  CROSS JOIN LATERAL unnest(s.enemy_ids, s.enemy_positions) AS enemy(champion_id, position)
  GROUP BY s.patch, own.position, own.champion_id, enemy.position, enemy.champion_id
  ON CONFLICT (patch, position, enemy_id, enemy_position, champion_id) DO UPDATE
  SET games = t.games + EXCLUDED.games,
      gold_10_sum = t.gold_10_sum + EXCLUDED.gold_10_sum,
      xp_10_sum = t.xp_10_sum + EXCLUDED.xp_10_sum,
      cs_10_sum = t.cs_10_sum + EXCLUDED.cs_10_sum,
      games_15 = t.games_15 + EXCLUDED.games_15,
      gold_15_sum = t.gold_15_sum + EXCLUDED.gold_15_sum,
      xp_15_sum = t.xp_15_sum + EXCLUDED.xp_15_sum,
      cs_15_sum = t.cs_15_sum + EXCLUDED.cs_15_sum;
  GET DIAGNOSTICS row_count = ROW_COUNT;
  step := 'stats_champion_lane_phase_sums';
  ms := extract(epoch FROM clock_timestamp() - started) * 1000;
  RETURN NEXT;

  -- The matches of two calls never overlap: the distinct counts of two calls add up.
  started := clock_timestamp();
  INSERT INTO stats_champion_bans AS t (patch, champion_id, bans)
  SELECT l.patch, b.champion_id, count(DISTINCT b.match_id)::int
  FROM pg_temp.stats_agg_matches l
  JOIN match_bans b ON b.match_id = l.match_id
  WHERE NOT l.is_remake AND b.champion_id > 0
  GROUP BY l.patch, b.champion_id
  ON CONFLICT (patch, champion_id) DO UPDATE SET bans = t.bans + EXCLUDED.bans;
  GET DIAGNOSTICS row_count = ROW_COUNT;
  step := 'stats_champion_bans';
  ms := extract(epoch FROM clock_timestamp() - started) * 1000;
  RETURN NEXT;

  -- The bookkeeping, last: the listed matches are counted, and so is their patch.
  started := clock_timestamp();
  INSERT INTO stats_aggregated_matches (match_id, patch)
  SELECT l.match_id, l.patch FROM pg_temp.stats_agg_matches l;
  IF dirty IS NOT NULL THEN
    INSERT INTO stats_aggregate_patches (patch, matches) VALUES (dirty, listed)
    ON CONFLICT (patch) DO UPDATE SET matches = EXCLUDED.matches;
  ELSE
    INSERT INTO stats_aggregate_patches AS t (patch, matches)
    SELECT l.patch, count(*)::int FROM pg_temp.stats_agg_matches l GROUP BY l.patch
    ON CONFLICT (patch) DO UPDATE SET matches = t.matches + EXCLUDED.matches;
  END IF;
  step := 'stats_aggregated_matches';
  ms := list_ms + extract(epoch FROM clock_timestamp() - started) * 1000;
  row_count := listed;
  RETURN NEXT;
END
$$;

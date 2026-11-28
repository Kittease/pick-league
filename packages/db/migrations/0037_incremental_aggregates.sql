-- The seven additive stats aggregates are kept up to date instead of being recomputed.
--
-- Every refresh recomputed every aggregate from all the matches of the two kept patches: 16.8 min
-- at 833,000 matches (2026-11-28), linear in the matches, so close to the hour between two
-- refreshes by the end of a patch. Seven of the aggregates are plain sums of what each match
-- brings, and that depends on the match alone: the total over all matches is the total over the
-- matches already counted plus the total over the new ones. Those seven took 473 s of the 1,011 s
-- of that refresh. They become ordinary tables that the refresh adds the new matches to
-- (pl_stats_aggregate, below), so that their cost follows the matches of the hour:
--
--   stats_champion_vs              table, same name, columns and rows as the materialized view
--   stats_champion_with            table, same
--   stats_choice_matchups          table, same
--   stats_choice_duos              table, same
--   stats_champion_bans            table, same
--   stats_choice_sums              the counts and the sum of `pos` behind stats_choices, which
--                                  becomes a plain view of the same columns on top of it
--   stats_champion_lane_phase_sums the counts and sums behind stats_champion_lane_phase, which
--                                  becomes a plain view of the same columns on top of it
--
-- An average cannot be added to: the two aggregates that hold averages keep their sums and counts,
-- and their views divide. Postgres computes avg() of an integer or a bigint as the exact sum
-- divided by the count in numeric, so the views divide in numeric before the float8 cast, which
-- gives the same value, bit for bit, as the materialized views did.
--
-- Bookkeeping: stats_aggregated_matches lists the computed matches (stats_matches) counted in the
-- tables, and stats_aggregate_patches how many matches of each patch the tables counted, by
-- additions only. A match that leaves (the disk guard deletes it, the items of its patch are
-- imported again and its rows are computed again) leaves stats_aggregated_matches with its
-- stats_matches row, but not the count of its patch: its patch is then "dirty", and the next call
-- deletes everything of that patch from the seven tables and adds all its matches again. So the
-- tables always hold what a full recomputation would, without a trigger on any table. A patch
-- without a row in stats_aggregate_patches is dirty too. Deleting a whole patch needs nothing:
-- the rows of the seven tables hang from `patches` (ON DELETE CASCADE).
--
-- This migration only copies: the five tables of the same shape take the rows of the old views,
-- the two sums tables are summed from the per-participant tables (no join between participants),
-- and the bookkeeping starts empty. Every patch is then dirty, so the first refresh after it
-- recomputes every patch exactly, while requests keep reading the copied rows meanwhile. As in
-- 0030 the old views stay readable until the end: the tables are built next to them (*_0037) and
-- the last statements drop the old views and rename.
--
-- A later change to what one of the seven counts must replace its statement in
-- pl_stats_aggregate (CREATE OR REPLACE FUNCTION in a new migration) and empty
-- stats_aggregate_patches in the same migration, so that every patch is recomputed by the next
-- refresh. Only an aggregate where each match brings something that depends on that match alone
-- belongs here: not the composition traits (patch-wide percentiles), not the tier list (the
-- players' current rank).

-- Built serially: parallel hash joins live in /dev/shm (see stats/refresh.ts).
SET LOCAL max_parallel_workers_per_gather = 0;

-- The final statements take the old views away from requests that may be reading two of them in
-- one query: should that ever deadlock, the request must be the one that fails (see 0026).
DO $$
BEGIN
  SET LOCAL deadlock_timeout = '10min';
EXCEPTION WHEN insufficient_privilege THEN
  NULL;
END
$$;

-- No stats refresh while this runs (STATS_REFRESH_LOCK_KEY of apps/api/src/stats/refresh.ts): one
-- in progress is waited for, one that starts finds the lock taken and gives up until its next tick.
SELECT pg_advisory_xact_lock(7316221905);

-- ---------------------------------------------------------------------------
-- Bookkeeping
-- ---------------------------------------------------------------------------

-- Which computed matches are counted in the aggregate tables. Hangs from stats_matches: a match
-- that leaves (deleted, or its patch's items imported again) leaves this table too.
CREATE TABLE stats_aggregated_matches (
  match_id text PRIMARY KEY REFERENCES stats_matches ON DELETE CASCADE,
  patch    text NOT NULL
);
CREATE INDEX stats_aggregated_matches_patch ON stats_aggregated_matches (patch);

-- How many matches of each patch the aggregate tables have counted, by additions only. A patch
-- whose count differs from its rows in stats_aggregated_matches lost matches since: it is
-- recomputed whole.
CREATE TABLE stats_aggregate_patches (
  patch   text PRIMARY KEY REFERENCES patches ON DELETE CASCADE,
  matches integer NOT NULL
);

-- ---------------------------------------------------------------------------
-- The tables, next to the old views
-- ---------------------------------------------------------------------------

-- Every refresh adds to the counters of rows already there (games = games + ...): the free space
-- left on each page lets the new version of a row stay on its page, and since no indexed column
-- changes, the indexes are not touched (HOT updates). The keys and the foreign key to `patches`
-- are added once the tables are filled (one index build and one check instead of one per row).

CREATE TABLE stats_champion_vs_0037 (
  patch          text       NOT NULL,
  position       "position" NOT NULL,
  champion_id    smallint   NOT NULL,
  enemy_position "position" NOT NULL,
  enemy_id       smallint   NOT NULL,
  games          integer    NOT NULL,
  wins           integer    NOT NULL
) WITH (fillfactor = 80);

CREATE TABLE stats_champion_with_0037 (
  patch         text       NOT NULL,
  position      "position" NOT NULL,
  champion_id   smallint   NOT NULL,
  ally_position "position" NOT NULL,
  ally_id       smallint   NOT NULL,
  games         integer    NOT NULL,
  wins          integer    NOT NULL
) WITH (fillfactor = 80);

-- stats_choices without the average: avg_pos = pos_sum / pos_count (pos is often NULL).
CREATE TABLE stats_choice_sums_0037 (
  patch       text       NOT NULL,
  champion_id smallint   NOT NULL,
  position    "position" NOT NULL,
  kind        text       NOT NULL,
  choice      text       NOT NULL,
  games       integer    NOT NULL,
  wins        integer    NOT NULL,
  pos_sum     bigint     NOT NULL,
  pos_count   integer    NOT NULL
) WITH (fillfactor = 80);

CREATE TABLE stats_choice_matchups_0037 (
  patch             text       NOT NULL,
  champion_id       smallint   NOT NULL,
  position          "position" NOT NULL,
  opponent_position "position" NOT NULL,
  opponent_id       smallint   NOT NULL,
  kind              text       NOT NULL,
  choice            text       NOT NULL,
  games             integer    NOT NULL,
  wins              integer    NOT NULL
) WITH (fillfactor = 80);

CREATE TABLE stats_choice_duos_0037 (
  patch            text       NOT NULL,
  champion_id      smallint   NOT NULL,
  position         "position" NOT NULL,
  partner_position "position" NOT NULL,
  partner_id       smallint   NOT NULL,
  kind             text       NOT NULL,
  choice           text       NOT NULL,
  games            integer    NOT NULL,
  wins             integer    NOT NULL
) WITH (fillfactor = 80);

-- stats_champion_lane_phase without the averages: each one is its sum / games (10 min) or its
-- sum / games_15 (15 min: has_15 is true exactly when the three values of minute 15 are known).
CREATE TABLE stats_champion_lane_phase_sums_0037 (
  patch          text       NOT NULL,
  position       "position" NOT NULL,
  champion_id    smallint   NOT NULL,
  enemy_position "position" NOT NULL,
  enemy_id       smallint   NOT NULL,
  games          integer    NOT NULL,
  gold_10_sum    bigint     NOT NULL,
  xp_10_sum      bigint     NOT NULL,
  cs_10_sum      bigint     NOT NULL,
  games_15       integer    NOT NULL,
  gold_15_sum    bigint     NOT NULL,
  xp_15_sum      bigint     NOT NULL,
  cs_15_sum      bigint     NOT NULL
) WITH (fillfactor = 80);

CREATE TABLE stats_champion_bans_0037 (
  patch       text     NOT NULL,
  champion_id smallint NOT NULL,
  bans        integer  NOT NULL
) WITH (fillfactor = 80);

-- ---------------------------------------------------------------------------
-- Filled from the old views (the five of the same shape) and from the per-participant tables
-- (the two sums). The old views may still hold a patch deleted since their last refresh: its rows
-- are left out (the tables reference `patches`).
-- ---------------------------------------------------------------------------

INSERT INTO stats_champion_vs_0037
SELECT v.* FROM stats_champion_vs v WHERE EXISTS (SELECT 1 FROM patches p WHERE p.id = v.patch);
INSERT INTO stats_champion_with_0037
SELECT v.* FROM stats_champion_with v WHERE EXISTS (SELECT 1 FROM patches p WHERE p.id = v.patch);
INSERT INTO stats_choice_matchups_0037
SELECT v.* FROM stats_choice_matchups v
WHERE EXISTS (SELECT 1 FROM patches p WHERE p.id = v.patch);
INSERT INTO stats_choice_duos_0037
SELECT v.* FROM stats_choice_duos v WHERE EXISTS (SELECT 1 FROM patches p WHERE p.id = v.patch);
INSERT INTO stats_champion_bans_0037
SELECT v.* FROM stats_champion_bans v WHERE EXISTS (SELECT 1 FROM patches p WHERE p.id = v.patch);

INSERT INTO stats_choice_sums_0037 (
  patch, champion_id, position, kind, choice, games, wins, pos_sum, pos_count)
SELECT patch, champion_id, position, kind, choice,
       count(*)::int, count(*) FILTER (WHERE win)::int,
       COALESCE(sum(pos), 0), count(pos)::int
FROM stats_participant_choices
GROUP BY patch, champion_id, position, kind, choice;

INSERT INTO stats_champion_lane_phase_sums_0037 (
  patch, position, champion_id, enemy_position, enemy_id, games, gold_10_sum, xp_10_sum,
  cs_10_sum, games_15, gold_15_sum, xp_15_sum, cs_15_sum)
WITH sides AS (
  SELECT patch, blue_ids AS own_ids, blue_positions AS own_positions, red_ids AS enemy_ids,
         red_positions AS enemy_positions, has_15,
         gold_10::bigint AS gold_10, xp_10::bigint AS xp_10, cs_10::bigint AS cs_10,
         gold_15::bigint AS gold_15, xp_15::bigint AS xp_15, cs_15::bigint AS cs_15
  FROM stats_lanes
  UNION ALL
  SELECT patch, red_ids, red_positions, blue_ids, blue_positions, has_15,
         -(gold_10::bigint), -(xp_10::bigint), -(cs_10::bigint),
         -(gold_15::bigint), -(xp_15::bigint), -(cs_15::bigint)
  FROM stats_lanes
)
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
GROUP BY s.patch, own.position, own.champion_id, enemy.position, enemy.champion_id;

-- Keys of the old unique indexes (same columns, same order) and their secondary indexes.
ALTER TABLE stats_champion_vs_0037 ADD CONSTRAINT stats_champion_vs_0037_pk
  PRIMARY KEY (patch, position, enemy_id, enemy_position, champion_id);
CREATE INDEX stats_champion_vs_0037_champion
  ON stats_champion_vs_0037 (patch, champion_id, position);
ALTER TABLE stats_champion_with_0037 ADD CONSTRAINT stats_champion_with_0037_pk
  PRIMARY KEY (patch, position, ally_id, ally_position, champion_id);
CREATE INDEX stats_champion_with_0037_champion
  ON stats_champion_with_0037 (patch, champion_id, position);
ALTER TABLE stats_choice_sums_0037 ADD CONSTRAINT stats_choice_sums_0037_pk
  PRIMARY KEY (patch, champion_id, position, kind, choice);
ALTER TABLE stats_choice_matchups_0037 ADD CONSTRAINT stats_choice_matchups_0037_pk
  PRIMARY KEY (patch, champion_id, position, opponent_id, opponent_position, kind, choice);
ALTER TABLE stats_choice_duos_0037 ADD CONSTRAINT stats_choice_duos_0037_pk
  PRIMARY KEY (patch, champion_id, position, partner_id, partner_position, kind, choice);
ALTER TABLE stats_champion_lane_phase_sums_0037 ADD CONSTRAINT stats_champion_lane_phase_sums_0037_pk
  PRIMARY KEY (patch, position, enemy_id, enemy_position, champion_id);
CREATE INDEX stats_champion_lane_phase_sums_0037_champion
  ON stats_champion_lane_phase_sums_0037 (patch, champion_id, position);
ALTER TABLE stats_champion_bans_0037 ADD CONSTRAINT stats_champion_bans_0037_pk
  PRIMARY KEY (patch, champion_id);

-- Deleting a patch deletes its rows (a foreign key's name only has to be unique on its table:
-- these have their final names already).
ALTER TABLE stats_champion_vs_0037 ADD CONSTRAINT stats_champion_vs_patch_fk
  FOREIGN KEY (patch) REFERENCES patches ON DELETE CASCADE;
ALTER TABLE stats_champion_with_0037 ADD CONSTRAINT stats_champion_with_patch_fk
  FOREIGN KEY (patch) REFERENCES patches ON DELETE CASCADE;
ALTER TABLE stats_choice_sums_0037 ADD CONSTRAINT stats_choice_sums_patch_fk
  FOREIGN KEY (patch) REFERENCES patches ON DELETE CASCADE;
ALTER TABLE stats_choice_matchups_0037 ADD CONSTRAINT stats_choice_matchups_patch_fk
  FOREIGN KEY (patch) REFERENCES patches ON DELETE CASCADE;
ALTER TABLE stats_choice_duos_0037 ADD CONSTRAINT stats_choice_duos_patch_fk
  FOREIGN KEY (patch) REFERENCES patches ON DELETE CASCADE;
ALTER TABLE stats_champion_lane_phase_sums_0037 ADD CONSTRAINT stats_champion_lane_phase_sums_patch_fk
  FOREIGN KEY (patch) REFERENCES patches ON DELETE CASCADE;
ALTER TABLE stats_champion_bans_0037 ADD CONSTRAINT stats_champion_bans_patch_fk
  FOREIGN KEY (patch) REFERENCES patches ON DELETE CASCADE;

-- ---------------------------------------------------------------------------
-- The switch: readers are blocked from here to the end of the transaction (moments).
-- ---------------------------------------------------------------------------

DROP MATERIALIZED VIEW stats_champion_vs;
DROP MATERIALIZED VIEW stats_champion_with;
DROP MATERIALIZED VIEW stats_choices;
DROP MATERIALIZED VIEW stats_choice_matchups;
DROP MATERIALIZED VIEW stats_choice_duos;
DROP MATERIALIZED VIEW stats_champion_lane_phase;
DROP MATERIALIZED VIEW stats_champion_bans;

ALTER TABLE stats_champion_vs_0037 RENAME TO stats_champion_vs;
ALTER INDEX stats_champion_vs_0037_pk RENAME TO stats_champion_vs_pk;
ALTER INDEX stats_champion_vs_0037_champion RENAME TO stats_champion_vs_champion;
ALTER TABLE stats_champion_with_0037 RENAME TO stats_champion_with;
ALTER INDEX stats_champion_with_0037_pk RENAME TO stats_champion_with_pk;
ALTER INDEX stats_champion_with_0037_champion RENAME TO stats_champion_with_champion;
ALTER TABLE stats_choice_sums_0037 RENAME TO stats_choice_sums;
ALTER INDEX stats_choice_sums_0037_pk RENAME TO stats_choice_sums_pk;
ALTER TABLE stats_choice_matchups_0037 RENAME TO stats_choice_matchups;
ALTER INDEX stats_choice_matchups_0037_pk RENAME TO stats_choice_matchups_pk;
ALTER TABLE stats_choice_duos_0037 RENAME TO stats_choice_duos;
ALTER INDEX stats_choice_duos_0037_pk RENAME TO stats_choice_duos_pk;
ALTER TABLE stats_champion_lane_phase_sums_0037 RENAME TO stats_champion_lane_phase_sums;
ALTER INDEX stats_champion_lane_phase_sums_0037_pk RENAME TO stats_champion_lane_phase_sums_pk;
ALTER INDEX stats_champion_lane_phase_sums_0037_champion
  RENAME TO stats_champion_lane_phase_sums_champion;
ALTER TABLE stats_champion_bans_0037 RENAME TO stats_champion_bans;
ALTER INDEX stats_champion_bans_0037_pk RENAME TO stats_champion_bans_pk;

-- The columns and values of the materialized view stats_choices (0030).
CREATE VIEW stats_choices AS
SELECT patch, champion_id, position, kind, choice, games, wins,
       (pos_sum::numeric / NULLIF(pos_count, 0))::float8 AS avg_pos
FROM stats_choice_sums;

-- The columns and values of the materialized view stats_champion_lane_phase (0030).
CREATE VIEW stats_champion_lane_phase AS
SELECT patch, position, champion_id, enemy_position, enemy_id, games,
       (gold_10_sum::numeric / NULLIF(games, 0))::float8 AS gold_diff_10,
       (xp_10_sum::numeric / NULLIF(games, 0))::float8 AS xp_diff_10,
       (cs_10_sum::numeric / NULLIF(games, 0))::float8 AS cs_diff_10,
       games_15,
       (gold_15_sum::numeric / NULLIF(games_15, 0))::float8 AS gold_diff_15,
       (xp_15_sum::numeric / NULLIF(games_15, 0))::float8 AS xp_diff_15,
       (cs_15_sum::numeric / NULLIF(games_15, 0))::float8 AS cs_diff_15
FROM stats_champion_lane_phase_sums;

-- ---------------------------------------------------------------------------
-- pl_stats_aggregate: one call = one transaction, called by the refresh right after pl_stats_fill
-- until a call adds fewer matches than it may take.
-- ---------------------------------------------------------------------------

-- A call does one of two things:
--   * a dirty patch (see the top of this file) is recomputed: its rows leave the seven tables and
--     stats_aggregated_matches, and every one of its computed matches is added again; its count
--     in stats_aggregate_patches becomes the number of those matches. `patch` = that patch.
--   * else, at most max_matches computed matches not counted yet are added, and the count of
--     their patches grows by as many. `patch` = NULL.
-- Both sides of the dirty rule move together: additions add the same number of matches to
-- stats_aggregated_matches and to the counts, in the same transaction; anything else that removes
-- a match only lowers the first. Remakes are listed too (they would stay "not counted yet"
-- forever otherwise): only the bans read matches, and leave them out; the per-participant tables
-- hold no remake.
-- The listed matches' stats_matches rows are locked (FOR KEY SHARE) before anything is added: a
-- match cannot be deleted until the call commits, and the deletion then takes its
-- stats_aggregated_matches row with it, which makes its patch dirty. One that is being deleted is
-- left alone (SKIP LOCKED): if the deletion is given up, it is taken as a new match later.
-- Serial and without JIT, as pl_stats_fill (0030), and planned on the list's real size (ANALYZE):
-- index lookups by match for the matches of an hour, hash joins for a whole patch.
CREATE FUNCTION pl_stats_aggregate(max_matches integer)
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
  SELECT p.id INTO dirty
  FROM patches p
  LEFT JOIN stats_aggregate_patches s ON s.patch = p.id
  WHERE s.patch IS NULL
     OR s.matches <> (SELECT count(*) FROM stats_aggregated_matches a WHERE a.patch = p.id)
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
    INSERT INTO pg_temp.stats_agg_matches (match_id, patch, is_remake)
    SELECT sm.match_id, mt.patch, mt.is_remake
    FROM stats_matches sm
    JOIN matches mt ON mt.id = sm.match_id
    WHERE NOT EXISTS (SELECT 1 FROM stats_aggregated_matches a WHERE a.match_id = sm.match_id)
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

ANALYZE stats_champion_vs;
ANALYZE stats_champion_with;
ANALYZE stats_choice_sums;
ANALYZE stats_choice_matchups;
ANALYZE stats_choice_duos;
ANALYZE stats_champion_lane_phase_sums;
ANALYZE stats_champion_bans;

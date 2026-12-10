-- Item "win probability added" sums: for each completed item a champion+role buys, how much more
-- often the buyer's team won than the champion-blind model of the power curves gave it at the
-- moment of the purchase. The build recommendations score items with them (engine), in place of
-- the win rate of the item's builders.
--
-- The method: every purchase of a counted match (below) has a residual r = (buyer won ? 1 : 0) − p,
-- p being the buyer's team win probability at the purchase, from stats_wp_model (0045_power_curves.sql)
-- at the last full minute before it: f = min(floor(t / 60000), frames − 2) (the last frame is the
-- partial minute of the end; never a later frame, never interpolated; 0 at least), the blue − red
-- team gold and XP of frame f (gold_by_minute[f + 1]) in thousands, the model row least(f, 35), as
-- in pl_stats_power. The sums are kept per (patch, role, champion, kind, stage, item):
--
--   kind 'item'   each completed non-boots item at its first purchase that is not undone, stage =
--                 the number of distinct such items completed before it (0..4; later ones are not
--                 kept): the first five items of stats_participants.core;
--   kind 'boots'  the first finished boots, stage = the completed non-boots items before them,
--                 capped at 4 (stats_participants.boots, least(boots_pos, 4)).
--
-- The purchases are those stats_participants (0030_incremental_stats.sql) already found in the
-- participant's item events, with the same flags of the patch (stats_patch_items) and the same undo
-- rule: their time is the first purchase of that item not taken back by an undo
-- (pl_undone_purchases), which is the event the build replay kept. So the two never disagree.
-- Why: the win rate of an item's builders also measures how the game was going when they bought
-- it (a lead buys items sooner); the residual takes that out. On 1.2M matches of 16.23 the mean
-- residual per item and stage had 5× the held-out gain of the current item score.
--
--   stats_item_wpa_sums     per patch, role, champion, kind, stage and item: purchases and the
--                           exact sum of the residuals (millionths)
--   stats_item_wpa_matches  which computed matches are counted in it
--   stats_item_wpa_patches  how many matches of each patch it counted, by additions only
--   pl_stats_item_wpa       what the stats refresh calls to bring it up to date
--
-- Kept like the power curve sums (0045): its own bookkeeping, a patch is dirty when it has no
-- stats_item_wpa_patches row or its count differs from its stats_item_wpa_matches rows (it lost
-- matches; the disk guard lowers the count with the matches it trims, see
-- 0047_trimmed_matches_stay_counted.sql), a dirty patch is emptied and its matches added again as
-- new ones, `max_matches` per call; a frozen patch is never dirty and its matches are never added;
-- the listed matches are locked FOR KEY SHARE … SKIP LOCKED. Counted matches: not a remake, ten
-- participants filling ten distinct (team, position) slots (as pl_stats_power). res_sum is exact:
-- each purchase adds round(r × 1e6) as a bigint, so the total over any batches equals a full
-- recomputation, whatever the order.
--
-- A refit of stats_wp_model empties stats_item_wpa_patches too (as stats_power_patches): every live
-- patch is then filled again by the next refreshes, a frozen one keeps its sums.
--
-- No backfill here (this migration must stay fast): the first refresh after it adds every computed
-- match of the live patches, in batches (16.23, 1.19M matches: about an hour).

-- No stats refresh while this runs (STATS_REFRESH_LOCK_KEY of apps/api/src/stats/refresh.ts).
SELECT pg_advisory_xact_lock(7316221905);

-- ---------------------------------------------------------------------------
-- The sums
-- ---------------------------------------------------------------------------

CREATE TABLE stats_item_wpa_sums (
  patch       text     NOT NULL REFERENCES patches ON DELETE CASCADE,
  position    text     NOT NULL,
  champion_id integer  NOT NULL,
  kind        text     NOT NULL CHECK (kind IN ('item', 'boots')),
  stage       smallint NOT NULL CHECK (stage BETWEEN 0 AND 4),
  item_id     integer  NOT NULL,
  purchases   integer  NOT NULL,   -- purchases counted
  res_sum     bigint   NOT NULL,   -- Σ (won − p), millionths
  PRIMARY KEY (patch, position, champion_id, kind, stage, item_id)
) WITH (fillfactor = 80);
-- One champion+role's rows (the build engine) are read through the primary key.

-- ---------------------------------------------------------------------------
-- Bookkeeping (as stats_power_matches / stats_power_patches of 0045)
-- ---------------------------------------------------------------------------

-- Which computed matches are counted in stats_item_wpa_sums (remakes and matches with incomplete
-- roles too: they count for nothing, but are not new forever). Hangs from stats_matches: a match
-- that leaves it (deleted, its patch's items imported again, a forced rebuild) leaves this table
-- too, and makes its patch dirty.
CREATE TABLE stats_item_wpa_matches (
  match_id text PRIMARY KEY REFERENCES stats_matches ON DELETE CASCADE,
  patch    text NOT NULL
);
CREATE INDEX stats_item_wpa_matches_patch ON stats_item_wpa_matches (patch);

-- How many matches of each patch stats_item_wpa_sums counted, by additions only.
CREATE TABLE stats_item_wpa_patches (
  patch   text PRIMARY KEY REFERENCES patches ON DELETE CASCADE,
  matches integer NOT NULL
);

-- ---------------------------------------------------------------------------
-- pl_stats_item_wpa
-- ---------------------------------------------------------------------------

-- Serial and without JIT, like pl_stats_power: parallel hash joins live in /dev/shm (see
-- stats/refresh.ts). Returns one row per step; `patch` is the dirty patch emptied by this call, if
-- any. Set-based: the only per-participant code is pl_undone_purchases, for the participants with
-- an undo (as pl_stats_fill_participants).
CREATE FUNCTION pl_stats_item_wpa(max_matches integer)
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
  LEFT JOIN stats_item_wpa_patches s ON s.patch = p.id
  WHERE p.frozen_at IS NULL
    AND (s.patch IS NULL
         OR s.matches <> (SELECT count(*) FROM stats_item_wpa_matches a WHERE a.patch = p.id))
  ORDER BY p.id
  LIMIT 1
  FOR KEY SHARE OF p SKIP LOCKED;
  patch := dirty;
  IF dirty IS NOT NULL THEN
    -- Emptied here, filled again as new matches by this call and the next ones.
    DELETE FROM stats_item_wpa_sums t WHERE t.patch = dirty;
    DELETE FROM stats_item_wpa_matches a WHERE a.patch = dirty;
    INSERT INTO stats_item_wpa_patches (patch, matches) VALUES (dirty, 0)
    ON CONFLICT (patch) DO UPDATE SET matches = 0;
  END IF;

  DROP TABLE IF EXISTS pg_temp.stats_wpa_list;
  CREATE TEMP TABLE stats_wpa_list (
    match_id text NOT NULL, patch text NOT NULL, is_remake boolean NOT NULL
  ) ON COMMIT DROP;
  INSERT INTO pg_temp.stats_wpa_list (match_id, patch, is_remake)
  SELECT sm.match_id, mt.patch, mt.is_remake
  FROM stats_matches sm
  JOIN matches mt ON mt.id = sm.match_id
  WHERE NOT EXISTS (SELECT 1 FROM stats_item_wpa_matches a WHERE a.match_id = sm.match_id)
    AND NOT EXISTS (SELECT 1 FROM patches f WHERE f.id = mt.patch AND f.frozen_at IS NOT NULL)
  LIMIT max_matches
  FOR KEY SHARE OF sm SKIP LOCKED;
  GET DIAGNOSTICS listed = ROW_COUNT;
  ANALYZE pg_temp.stats_wpa_list;

  -- The matches that count: not a remake, ten distinct (team, position) slots. `frames` = the
  -- per-minute frames of the game (the last one is the partial minute of the end).
  DROP TABLE IF EXISTS pg_temp.stats_wpa_valid;
  CREATE TEMP TABLE stats_wpa_valid ON COMMIT DROP AS
  SELECT l.match_id, l.patch, max(cardinality(p.gold_by_minute)) AS frames
  FROM pg_temp.stats_wpa_list l
  JOIN participants p ON p.match_id = l.match_id
  WHERE NOT l.is_remake
  GROUP BY l.match_id, l.patch
  HAVING count(*) = 10 AND count(p.position) = 10
     AND count(DISTINCT (p.team_id, p.position)) = 10
     AND bool_and(p.team_id IN (100, 200));
  ANALYZE pg_temp.stats_wpa_valid;

  -- The purchases: the first five completed items of the build and its first boots
  -- (stats_participants), each at its first purchase not undone, and the frame f it is judged at.
  DROP TABLE IF EXISTS pg_temp.stats_wpa_buys;
  CREATE TEMP TABLE stats_wpa_buys ON COMMIT DROP AS
  SELECT v.match_id, v.patch, sp.position::text AS position, sp.champion_id::int AS champion_id,
         sp.team_id, sp.win, w.kind, w.stage, w.item_id,
         greatest(0, least(pe.item_at_ms[w.ord] / 60000, v.frames - 2)) AS f
  FROM pg_temp.stats_wpa_valid v
  JOIN stats_participants sp ON sp.match_id = v.match_id
  JOIN participant_events pe
    ON pe.match_id = sp.match_id AND pe.participant_id = sp.participant_id
  CROSS JOIN LATERAL (
    SELECT CASE WHEN 'U' = ANY (pe.item_types)
                THEN pl_undone_purchases(pe.item_types, pe.item_ids)
                ELSE '{}'
           END AS undone
    OFFSET 0
  ) c
  CROSS JOIN LATERAL (
    SELECT q.kind, q.stage, q.item_id,
           (SELECT min(o) FROM unnest(array_positions(pe.item_ids, q.item_id)) AS o
            WHERE pe.item_types[o] = 'P' AND NOT (o = ANY (c.undone))) AS ord
    FROM (
      SELECT 'item'::text AS kind, (u.n - 1)::smallint AS stage, u.item_id
      FROM unnest(sp.core[1:5]) WITH ORDINALITY AS u(item_id, n)
      UNION ALL
      SELECT 'boots', least(sp.boots_pos, 4)::smallint, sp.boots WHERE sp.boots IS NOT NULL
    ) q
    OFFSET 0
  ) w
  WHERE w.ord IS NOT NULL;
  ANALYZE pg_temp.stats_wpa_buys;

  -- The blue side's win probability at each (match, frame) a purchase is judged at: float8
  -- throughout, the model applied as in pl_stats_power (g³ written as products).
  DROP TABLE IF EXISTS pg_temp.stats_wpa_wp;
  CREATE TEMP TABLE stats_wpa_wp ON COMMIT DROP AS
  SELECT s.match_id, s.f,
         1 / (1 + exp(-least(500, greatest(-500,
           w.intercept + w.gold * coalesce(s.g, 0) + w.xp * coalesce(s.x, 0)
           + w.gold3 * (coalesce(s.g, 0) * coalesce(s.g, 0) * coalesce(s.g, 0) / 100)
           + w.xp3 * (coalesce(s.x, 0) * coalesce(s.x, 0) * coalesce(s.x, 0) / 100))))) AS p_blue
  FROM (
    -- Each match's participants read once (not once per frame), with the frames it needs.
    SELECT d.match_id, u.f,
           sum(CASE WHEN p.team_id = 100 THEN p.gold_by_minute[u.f + 1]
                    ELSE -p.gold_by_minute[u.f + 1] END)::float8 / 1000 AS g,
           sum(CASE WHEN p.team_id = 100 THEN p.xp_by_minute[u.f + 1]
                    ELSE -p.xp_by_minute[u.f + 1] END)::float8 / 1000 AS x
    FROM (
      SELECT b.match_id, array_agg(DISTINCT b.f) AS fs
      FROM pg_temp.stats_wpa_buys b
      GROUP BY b.match_id
    ) d
    JOIN participants p ON p.match_id = d.match_id
    CROSS JOIN LATERAL unnest(d.fs) AS u(f)
    GROUP BY d.match_id, u.f
  ) s
  JOIN stats_wp_model w ON w.minute = least(s.f, 35);
  ANALYZE pg_temp.stats_wpa_wp;
  list_ms := extract(epoch FROM clock_timestamp() - started) * 1000;

  -- Each purchase adds its residual rounded to millionths: exact sums.
  started := clock_timestamp();
  INSERT INTO stats_item_wpa_sums AS t (
    patch, position, champion_id, kind, stage, item_id, purchases, res_sum)
  SELECT b.patch, b.position, b.champion_id, b.kind, b.stage, b.item_id, count(*)::int,
         sum(round(((CASE WHEN b.win THEN 1 ELSE 0 END)::float8
                    - CASE WHEN b.team_id = 100 THEN wp.p_blue ELSE 1 - wp.p_blue END) * 1e6
                   )::bigint)::bigint
  FROM pg_temp.stats_wpa_buys b
  JOIN pg_temp.stats_wpa_wp wp ON wp.match_id = b.match_id AND wp.f = b.f
  GROUP BY b.patch, b.position, b.champion_id, b.kind, b.stage, b.item_id
  ON CONFLICT (patch, position, champion_id, kind, stage, item_id) DO UPDATE
  SET purchases = t.purchases + EXCLUDED.purchases,
      res_sum = t.res_sum + EXCLUDED.res_sum;
  GET DIAGNOSTICS row_count = ROW_COUNT;
  step := 'stats_item_wpa_sums';
  ms := extract(epoch FROM clock_timestamp() - started) * 1000;
  RETURN NEXT;

  -- The bookkeeping, last: the listed matches are counted, and so is their patch.
  started := clock_timestamp();
  INSERT INTO stats_item_wpa_matches (match_id, patch)
  SELECT l.match_id, l.patch FROM pg_temp.stats_wpa_list l;
  INSERT INTO stats_item_wpa_patches AS t (patch, matches)
  SELECT l.patch, count(*)::int FROM pg_temp.stats_wpa_list l GROUP BY l.patch
  ON CONFLICT (patch) DO UPDATE SET matches = t.matches + EXCLUDED.matches;
  step := 'stats_item_wpa_matches';
  ms := list_ms + extract(epoch FROM clock_timestamp() - started) * 1000;
  row_count := listed;
  RETURN NEXT;
END
$$;

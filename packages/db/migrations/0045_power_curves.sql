-- Power curves: how a champion+role's team win probability moves, minute by minute and level by
-- level, compared with the role. Explains a champion or a draft, never scores.
--
-- The method (MachineLoLing, "The math behind champion scaling"): a champion-blind win-probability
-- model WP(minute, team gold diff, team XP diff), fitted offline (apps/api/scripts/fit-power-model.ts),
-- gives every minute of a game the blue side's chance to win. The change of that chance from
-- minute t to t + 1 is credited to the ten champions, each from its side. A champion's power at
-- minute t is the mean of its side's change over its games minus the same mean over its role
-- (computed when served, engine/power.ts); summed over all minutes it is its win-rate delta. On
-- 16.23 (1.01M matches, the latest 20 % held out) the late − early band difference has a split-half
-- r of 0.973, against 0.885 for the game-length buckets (stats_champion_game_length).
--
--   stats_wp_model            the 36 rows of the model (minute 0 = intercept only)
--   stats_champion_power_sums per patch, champion+role, axis (0 = minute 0..35, 1 = level 1..18)
--                             and x: games, steps and the exact sum of the own side's changes
--   stats_power_matches       which computed matches are counted in it
--   stats_power_patches       how many matches of each patch it counted, by additions only
--   pl_stats_power            what the stats refresh calls to bring it up to date
--
-- Like the seven tables of 0037_incremental_aggregates.sql it is a sum over matches of what each
-- match brings, but it has its own bookkeeping and its own function, so that adding it leaves the
-- seven alone (emptying stats_aggregate_patches would recompute all of them for every live patch).
-- The structure of pl_stats_aggregate (0041_frozen_patches.sql) is kept: a patch is dirty when it
-- has no stats_power_patches row or its count differs from its stats_power_matches rows (it lost
-- matches), a frozen patch is never dirty and its matches are never added, the listed matches are
-- locked FOR KEY SHARE. One difference: a dirty patch is not recomputed in the same call. Its rows
-- and bookkeeping are emptied and its count set to 0, and its matches are then added as new ones,
-- `max_matches` per call, like any other. A whole live patch (~1M matches) in one transaction would
-- hold 360M participant-minutes; in batches, the refresh fills it over several calls.
--
-- dwp_sum is exact: each participant-minute adds round(dWP × 1e6) as a bigint, so the total over
-- any batches equals a full recomputation, whatever the order (the reason 0037 keeps integer sums).
--
-- To refit the model, a migration replaces the rows of stats_wp_model and empties
-- stats_power_patches: every live patch is then dirty and recomputed by the next refreshes. A
-- frozen patch keeps its rows (its raw matches are gone).
--
-- No backfill here (this migration must stay fast): the first refresh after it adds every
-- computed match of the live patches, in batches.

-- No stats refresh while this runs (STATS_REFRESH_LOCK_KEY of apps/api/src/stats/refresh.ts).
SELECT pg_advisory_xact_lock(7316221905);

-- ---------------------------------------------------------------------------
-- The win-probability model
-- ---------------------------------------------------------------------------

-- Per minute t (0..35): WP = 1 / (1 + exp(-z)), z = intercept + gold·g + xp·x + gold3·g³/100 +
-- xp3·x³/100, g and x the blue − red team gold and XP at minute t in thousands
-- (gold_by_minute[t + 1]). A game over by minute t (t > frames − 2: the last frame is the partial
-- minute of the end) has WP = its outcome, and so has minute 36.
CREATE TABLE stats_wp_model (
  minute    smallint PRIMARY KEY CHECK (minute BETWEEN 0 AND 35),
  intercept float8 NOT NULL,
  gold      float8 NOT NULL,
  xp        float8 NOT NULL,
  gold3     float8 NOT NULL,
  xp3       float8 NOT NULL
);

-- Fitted on 16.23 by fit-power-model.ts: 807,935 matches (the earliest 80 %), held-out log-loss
-- m5 0.639, m10 0.575, m15 0.497, m20 0.458, m25 0.418, m30 0.472, m35 0.561 (constant 0.693).
INSERT INTO stats_wp_model (minute, intercept, gold, xp, gold3, xp3) VALUES
  (0, -0.0081170341757602349, 0, 0, 0, 0),
  (1, -0.0091376283467412001, 0.64668811463444809, -0.016466414817590837, -10.127763666532200, 374.18618594838682),
  (2, -0.0083957426182271044, 0.55329158370956166, 0.24348449864668986, -3.5353125901834517, 11.160705904382793),
  (3, -0.023358223806147875, 0.54416970622374439, 0.29254152429699415, -0.43230539012385266, -1.7126100043218735),
  (4, -0.017021041855087904, 0.50953902283757513, 0.27134186218154133, -0.13984816583045429, 1.1814727030905328),
  (5, -0.023115789441932610, 0.46974100760562842, 0.31229499478614142, 0.016025757839255517, 0.13332705093359820),
  (6, -0.027046810844506757, 0.44488604965594714, 0.26831172430677669, 0.10794870723451018, 0.23632417698576769),
  (7, -0.028338719001058783, 0.42590379751221846, 0.24929874174947292, 0.13777399053546766, 0.21290947100033772),
  (8, -0.033387652926855485, 0.41043123120385427, 0.23037440781159094, 0.17380728192525557, 0.16408563306582094),
  (9, -0.030915344214014959, 0.39927381475477075, 0.21810525677160206, 0.16006964483405456, 0.020890161355688625),
  (10, -0.034764964750391071, 0.37451167574959487, 0.21331978789134529, 0.13470883242793083, -0.00073330387754846872),
  (11, -0.033461447475822081, 0.35042730300823816, 0.19821189747605714, 0.10758250667527942, -0.041865981374372647),
  (12, -0.031452318081310320, 0.34709027834000894, 0.13068319024262470, 0.035349929068000378, 0.097554730177944499),
  (13, -0.032000532656875053, 0.32565123522295680, 0.12274210603129296, 0.045683425856949941, 0.050569140659154070),
  (14, -0.031540623053849602, 0.29775293406152975, 0.14248302539200161, 0.061592780926844164, 0.0019208551769721151),
  (15, -0.029782827153043142, 0.28205844983621581, 0.12954300869987356, 0.065124482434455386, 0.021452366068036355),
  (16, -0.027984757328238404, 0.27176609627594678, 0.12837103299472322, 0.040691990020432341, -0.012902031282200443),
  (17, -0.031298721666604093, 0.26058560342056492, 0.12363515448767737, 0.045581348464801205, -0.010641289802930333),
  (18, -0.032060042240829076, 0.25249634683004485, 0.12573566997564473, 0.049899410776492847, -0.011553536539539415),
  (19, -0.032008718691114615, 0.24037326748193191, 0.12955238609704040, 0.050377010966972821, -0.015747996504269671),
  (20, -0.031822273675080559, 0.23792891182153947, 0.12797658520013636, 0.043708317370246462, -0.014400011383741354),
  (21, -0.034210291658768197, 0.22952688649567915, 0.12998028398546707, 0.041759161690255148, -0.0070601735717633020),
  (22, -0.040421609093754404, 0.22245931988872633, 0.12549595581308978, 0.045064279262096447, -0.0059955231751095206),
  (23, -0.044338759232594893, 0.21888162319378116, 0.12114633400901874, 0.044039253046250601, -0.0040233857954671375),
  (24, -0.045229848043391731, 0.21049749593954886, 0.11735709551117220, 0.045886189188332954, -0.0023618175672094348),
  (25, -0.044791334236928423, 0.20750195878979377, 0.11203672605944412, 0.043991422751304583, 0.00074341092333210892),
  (26, -0.044208607116405937, 0.20440555850323155, 0.10768398229255256, 0.038893331179628621, 0.0035026171039458679),
  (27, -0.045309643730033780, 0.20353077545387435, 0.10363223980735464, 0.039121213599317403, 0.0032247177464408820),
  (28, -0.045524592321006183, 0.20012569832448099, 0.10144215644863973, 0.039546361052649873, 0.0033273337315785716),
  (29, -0.044429296469747075, 0.19400037434222231, 0.10373003265749704, 0.039011991256803234, -0.00069192963796396040),
  (30, -0.040374059420370499, 0.18879964424818088, 0.10254231890567293, 0.035266647488367546, -0.00027977651015905728),
  (31, -0.035770731841564873, 0.18457352436736518, 0.098160577347577424, 0.033473471591325812, 0.0010884675597349896),
  (32, -0.031732646984135290, 0.17868607084603108, 0.093059593321530132, 0.035761170892515036, -0.00033005298156499032),
  (33, -0.030333940032239749, 0.17202543777927290, 0.088489266461699495, 0.037647533297026962, -0.0034044676808631796),
  (34, -0.028265217461731870, 0.16818173088158803, 0.083029042680902165, 0.036383912635512362, -0.0052557350845146593),
  (35, -0.029872920918179245, 0.15894447225858632, 0.080883536164355091, 0.038300770149699931, -0.0066965871086220215);

-- ---------------------------------------------------------------------------
-- The sums
-- ---------------------------------------------------------------------------

-- Minute axis (0): every participant of a counted match adds one step at each x = t in 0..35, its
-- side's dWP(t → t + 1); once the game is over that is 0, but for the step where WP jumps to the
-- outcome. Level axis (1): a participant adds the step t at x = its level at minute t (from
-- xp_by_minute[t + 1], the thresholds of engine/power.ts LEVEL_XP), for the steps of the game only
-- (t <= min(35, frames − 2)); the last one holds the jump to the outcome. Only matches whose ten
-- participants fill ten distinct (team, position) slots count; remakes never do.
CREATE TABLE stats_champion_power_sums (
  patch       text     NOT NULL REFERENCES patches ON DELETE CASCADE,
  position    text     NOT NULL,
  champion_id integer  NOT NULL,
  axis        smallint NOT NULL,   -- 0 = minute (x = 0..35), 1 = level (x = 1..18)
  x           smallint NOT NULL,
  games       integer  NOT NULL,   -- participants with at least one step at x
  steps       integer  NOT NULL,   -- participant-minutes at x (= games on the minute axis)
  dwp_sum     bigint   NOT NULL,   -- Σ own side's ΔWP(t → t+1), millionths
  PRIMARY KEY (patch, position, champion_id, axis, x)
) WITH (fillfactor = 80);
-- One champion's rows (champion details); a role's rows are read through the primary key.
CREATE INDEX stats_champion_power_sums_champion
  ON stats_champion_power_sums (patch, champion_id, position);

-- ---------------------------------------------------------------------------
-- Bookkeeping (as stats_aggregated_matches / stats_aggregate_patches of 0037)
-- ---------------------------------------------------------------------------

-- Which computed matches are counted in stats_champion_power_sums (remakes and matches with
-- incomplete roles too: they count for nothing, but are not new forever). Hangs from
-- stats_matches: a match that leaves it (deleted, its patch's items imported again, a forced
-- rebuild) leaves this table too, and makes its patch dirty.
CREATE TABLE stats_power_matches (
  match_id text PRIMARY KEY REFERENCES stats_matches ON DELETE CASCADE,
  patch    text NOT NULL
);
CREATE INDEX stats_power_matches_patch ON stats_power_matches (patch);

-- How many matches of each patch stats_champion_power_sums counted, by additions only.
CREATE TABLE stats_power_patches (
  patch   text PRIMARY KEY REFERENCES patches ON DELETE CASCADE,
  matches integer NOT NULL
);

-- ---------------------------------------------------------------------------
-- pl_stats_power
-- ---------------------------------------------------------------------------

-- Serial and without JIT, like pl_stats_aggregate: parallel hash joins live in /dev/shm (see
-- stats/refresh.ts). Returns one row per step; `patch` is the dirty patch emptied by this call,
-- if any.
CREATE FUNCTION pl_stats_power(max_matches integer)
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
  LEFT JOIN stats_power_patches s ON s.patch = p.id
  WHERE p.frozen_at IS NULL
    AND (s.patch IS NULL
         OR s.matches <> (SELECT count(*) FROM stats_power_matches a WHERE a.patch = p.id))
  ORDER BY p.id
  LIMIT 1
  FOR KEY SHARE OF p SKIP LOCKED;
  patch := dirty;
  IF dirty IS NOT NULL THEN
    -- Emptied here, filled again as new matches by this call and the next ones.
    DELETE FROM stats_champion_power_sums t WHERE t.patch = dirty;
    DELETE FROM stats_power_matches a WHERE a.patch = dirty;
    INSERT INTO stats_power_patches (patch, matches) VALUES (dirty, 0)
    ON CONFLICT (patch) DO UPDATE SET matches = 0;
  END IF;

  DROP TABLE IF EXISTS pg_temp.stats_pow_matches;
  CREATE TEMP TABLE stats_pow_matches (
    match_id text NOT NULL, patch text NOT NULL, is_remake boolean NOT NULL, blue_win boolean NOT NULL
  ) ON COMMIT DROP;
  -- A frozen patch keeps the rows it had when it was frozen, even once its matches are deleted.
  INSERT INTO pg_temp.stats_pow_matches (match_id, patch, is_remake, blue_win)
  SELECT sm.match_id, mt.patch, mt.is_remake, mt.winning_team = 100
  FROM stats_matches sm
  JOIN matches mt ON mt.id = sm.match_id
  WHERE NOT EXISTS (SELECT 1 FROM stats_power_matches a WHERE a.match_id = sm.match_id)
    AND NOT EXISTS (SELECT 1 FROM patches f WHERE f.id = mt.patch AND f.frozen_at IS NOT NULL)
  LIMIT max_matches
  FOR KEY SHARE OF sm SKIP LOCKED;
  GET DIAGNOSTICS listed = ROW_COUNT;
  ANALYZE pg_temp.stats_pow_matches;

  -- The matches that count: not a remake, ten distinct (team, position) slots. `frames` = the
  -- per-minute frames of the game (the last one is the partial minute of the end).
  DROP TABLE IF EXISTS pg_temp.stats_pow_valid;
  CREATE TEMP TABLE stats_pow_valid ON COMMIT DROP AS
  SELECT l.match_id, l.patch, l.blue_win, max(cardinality(p.gold_by_minute)) AS frames
  FROM pg_temp.stats_pow_matches l
  JOIN participants p ON p.match_id = l.match_id
  WHERE NOT l.is_remake
  GROUP BY l.match_id, l.patch, l.blue_win
  HAVING count(*) = 10 AND count(p.position) = 10
     AND count(DISTINCT (p.team_id, p.position)) = 10
     AND bool_and(p.team_id IN (100, 200));
  ANALYZE pg_temp.stats_pow_valid;

  -- dWP_blue(t) = WP(t + 1) − WP(t) for t = 0..35, per match. float8 throughout; g³ is written as
  -- products, in the order of the fit script.
  DROP TABLE IF EXISTS pg_temp.stats_pow_dwp;
  CREATE TEMP TABLE stats_pow_dwp ON COMMIT DROP AS
  WITH diffs AS (
    SELECT v.match_id, (u.i - 1)::int AS t,
           sum(CASE WHEN p.team_id = 100 THEN u.g ELSE -u.g END)::float8 / 1000 AS g,
           sum(CASE WHEN p.team_id = 100 THEN u.x ELSE -u.x END)::float8 / 1000 AS x
    FROM pg_temp.stats_pow_valid v
    JOIN participants p ON p.match_id = v.match_id
    CROSS JOIN LATERAL unnest(p.gold_by_minute, p.xp_by_minute) WITH ORDINALITY AS u(g, x, i)
    WHERE u.i <= 36
    GROUP BY v.match_id, u.i
  ), wp AS (
    SELECT v.match_id, s.t,
           CASE WHEN s.t = 36 OR s.t > v.frames - 2 THEN CASE WHEN v.blue_win THEN 1.0 ELSE 0.0 END::float8
                ELSE 1 / (1 + exp(-least(500, greatest(-500,
                  w.intercept + w.gold * coalesce(d.g, 0) + w.xp * coalesce(d.x, 0)
                  + w.gold3 * (coalesce(d.g, 0) * coalesce(d.g, 0) * coalesce(d.g, 0) / 100)
                  + w.xp3 * (coalesce(d.x, 0) * coalesce(d.x, 0) * coalesce(d.x, 0) / 100)))))
           END AS wp
    FROM pg_temp.stats_pow_valid v
    CROSS JOIN generate_series(0, 36) AS s(t)
    LEFT JOIN stats_wp_model w ON w.minute = s.t
    LEFT JOIN diffs d ON d.match_id = v.match_id AND d.t = s.t
  )
  SELECT z.match_id, z.t, z.dwp
  FROM (
    SELECT wp.match_id, wp.t, lead(wp.wp) OVER (PARTITION BY wp.match_id ORDER BY wp.t) - wp.wp AS dwp
    FROM wp
  ) z
  WHERE z.t < 36;
  ANALYZE pg_temp.stats_pow_dwp;
  list_ms := extract(epoch FROM clock_timestamp() - started) * 1000;

  -- Each participant-minute adds its side's change rounded to millionths: exact sums.
  started := clock_timestamp();
  INSERT INTO stats_champion_power_sums AS t (
    patch, position, champion_id, axis, x, games, steps, dwp_sum)
  SELECT m.patch, m.position, m.champion_id, 0, m.x, count(*)::int, count(*)::int, sum(m.v)::bigint
  FROM (
    SELECT v.patch, p.position::text AS position, p.champion_id::int AS champion_id, d.t AS x,
           round((CASE WHEN p.team_id = 100 THEN d.dwp ELSE -d.dwp END) * 1e6)::bigint AS v
    FROM pg_temp.stats_pow_valid v
    JOIN participants p ON p.match_id = v.match_id
    JOIN pg_temp.stats_pow_dwp d ON d.match_id = v.match_id
  ) m
  GROUP BY m.patch, m.position, m.champion_id, m.x
  UNION ALL
  SELECT l.patch, l.position, l.champion_id, 1, l.x, count(*)::int, sum(l.steps)::int,
         sum(l.v)::bigint
  FROM (
    SELECT v.patch, p.position::text AS position, p.champion_id::int AS champion_id,
           width_bucket(p.xp_by_minute[d.t + 1],
             '{280,660,1140,1720,2400,3180,4060,5040,6120,7300,8580,9960,11440,13020,14700,16480,18360}'::int[]
           ) + 1 AS x,
           count(*) AS steps,
           sum(round((CASE WHEN p.team_id = 100 THEN d.dwp ELSE -d.dwp END) * 1e6)::bigint) AS v
    FROM pg_temp.stats_pow_valid v
    JOIN participants p ON p.match_id = v.match_id
    JOIN pg_temp.stats_pow_dwp d ON d.match_id = v.match_id AND d.t <= v.frames - 2
    WHERE p.xp_by_minute[d.t + 1] IS NOT NULL
    GROUP BY v.patch, p.position, p.champion_id, v.match_id, p.participant_id, 4
  ) l
  GROUP BY l.patch, l.position, l.champion_id, l.x
  ON CONFLICT (patch, position, champion_id, axis, x) DO UPDATE
  SET games = t.games + EXCLUDED.games,
      steps = t.steps + EXCLUDED.steps,
      dwp_sum = t.dwp_sum + EXCLUDED.dwp_sum;
  GET DIAGNOSTICS row_count = ROW_COUNT;
  step := 'stats_champion_power_sums';
  ms := extract(epoch FROM clock_timestamp() - started) * 1000;
  RETURN NEXT;

  -- The bookkeeping, last: the listed matches are counted, and so is their patch.
  started := clock_timestamp();
  INSERT INTO stats_power_matches (match_id, patch)
  SELECT l.match_id, l.patch FROM pg_temp.stats_pow_matches l;
  INSERT INTO stats_power_patches AS t (patch, matches)
  SELECT l.patch, count(*)::int FROM pg_temp.stats_pow_matches l GROUP BY l.patch
  ON CONFLICT (patch) DO UPDATE SET matches = t.matches + EXCLUDED.matches;
  step := 'stats_power_matches';
  ms := list_ms + extract(epoch FROM clock_timestamp() - started) * 1000;
  row_count := listed;
  RETURN NEXT;
END
$$;

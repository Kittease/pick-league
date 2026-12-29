# PickLeague — Database schema

PostgreSQL 17, single database, run by Docker Compose next to the worker and the API.

## Principles

- **Store match facts, not aggregates.** Every table below holds what happened in a game (participants, their purchases / sales / undos, their skill points, per-minute gold / XP / CS). Recommendations are computed from these tables, through the stats layer (see Stats layer): per-participant tables derived once from each match, and materialized views that aggregate them.
- **Store what something reads.** A column nobody reads costs disk on every match and time in every refresh: the item and skill events are arrays on one row per participant (they were one row per event until 0025), masteries are kept for the champions a player has a stored game on (0027), and the `participants` columns no view, query or application read are gone (0028).
- **No raw payloads.** Match and timeline JSON are parsed and thrown away. Fields that don't serve picks, builds or plausible later analysis are dropped (e.g. the ~130 `challenges` fields, ward events — Riot gives them no map position; kill and objective events, stored until `0020_drop_kill_and_objective_events.sql` and never read; KDA, gold, vision and the per-minute level / damage / position frames of a participant, see Removed tables and columns).
- **Two patches only.** `patches` lists the patches we keep. When a new patch is detected, every match of the patch before the previous one is deleted (`ON DELETE CASCADE` cleans every child table). Postgres reuses the freed space for the new patch, so disk usage stays flat at ~2 patches.
- **Static data is per patch.** Champions, items, runes and summoner spells come from Data Dragon and are stored per patch, so an old match is always read with the item/rune data that existed when it was played.
- **All 10 players are identified.** Every `puuid` met in a match gets a `players` row. Riot IDs come for free in the match payload. Extra info (mastery, solo queue rank) is fetched with a priority scheme so it never slows match collection:
  1. ladder refresh (Challenger, Grandmaster and the top Master players, more of them each time the queues empty) → 2. match ids of players who played → 3. matches + timelines → 4. mastery refresh of tracked ladder players (every 3 days) → 5. **lowest priority:** mastery of non-ladder players, and their rank when nothing else refreshed it lately (the Diamond sweep stores the rank of every known Diamond player, a check that of each Master outside Riot's list), only with leftover budget. Fetched once, refreshed only if the player shows up again and the data is older than 7 days, or at once when a stored match shows them on a champion they have no mastery row for (see `champion_masteries`).
- Riot timestamps are converted to `timestamptz`; in-game times are kept as milliseconds since game start (`int`).

## Overview

```
patches ─┬─< champions / champion_spells / items / rune_trees / runes / summoner_spells   (Data Dragon, per patch)
         └─< matches ─┬─< match_teams
                      ├─< match_bans
                      ├─< participants ──< participant_events   (0..1: item and skill events as arrays)
                      └── stats_matches ──< stats_participants / stats_quest_items / stats_lanes / stats_participant_swaps
                                                                (0..1: derived by the API's refresh, see Stats layer)
patches ──< stats_*_frozen / stats_experience_history   (statistics of frozen patches, 0041: kept once their matches are deleted)
draft_models                          (fitted draft pair models, 0049: the latest set of the two newest patches that have one; no link to patches)

players ─┬── ladder_entries          (tracked set: current Challenger/GM/top Master state, plus tracked Diamond players; used to detect who played)
         ├── outside_masters         (Master+ players outside Riot's list: the counter of their last check; used to detect who played)
         ├─< champion_masteries      (champions with a stored game only; daily for tracked players, low priority for the others)
         └─< participants            (every player of every match)

player_enrichment_queue               (low-priority mastery/rank fetches for non-ladder players)

match_fetch_queue                     (worker backlog, survives restarts)
listing_skip_misses                   (LISTING_SKIP=shadow: what a skipped listing would have missed)
worker_runs                           (monitoring)
worker_status                         (health of each platform loop)
diamond_tracking                      (how many Diamond players each platform tracks: a target the worker sizes by itself)

game_builds ──< patch_change_sets ──< patch_changes   (champion / item changes per game build, from Community Dragon; 6 patches, no link to patches)

app_users ──< rank_snapshots          (players who use the desktop app, and their rank over time; no link to players)
lobby_lookups ──< lobby_players       (lobbies the desktop asked about, and their players' ranks at the start of the game)
app_users ──< app_user_matches >── history_matches ──< history_participants
                                      (the ranked history of the app's users; no link to matches / participants)
history_registrations                 (Riot IDs the desktop's History tab asked to register, for a day)
```

## Enums

```sql
CREATE TYPE platform AS ENUM ('KR', 'EUW1', 'NA1', 'VN2');
-- match-v5 routing cluster is derived in code: KR→asia, EUW1→europe, NA1→americas, VN2→sea

CREATE TYPE ladder_tier AS ENUM ('CHALLENGER', 'GRANDMASTER', 'MASTER', 'DIAMOND');
-- In ladder order. MASTER: the top N by LP, N growing as the worker catches up.
-- DIAMOND (0023): the tracked Diamond players, with ladder_entries.division.

CREATE TYPE position AS ENUM ('TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY');

CREATE TYPE fetch_status AS ENUM ('PENDING', 'DONE', 'SKIPPED_OLD_PATCH', 'FAILED');

CREATE TYPE solo_tier AS ENUM (
  'IRON', 'BRONZE', 'SILVER', 'GOLD', 'PLATINUM', 'EMERALD', 'DIAMOND',
  'MASTER', 'GRANDMASTER', 'CHALLENGER'
);
```

## Patches & Data Dragon

```sql
CREATE TABLE patches (
  id              text PRIMARY KEY,          -- '15.22'  (major.minor, matches gameVersion prefix)
  ddragon_version text NOT NULL UNIQUE,      -- '15.22.1'
  detected_at     timestamptz NOT NULL DEFAULT now(),
  frozen_at       timestamptz                -- 0041: statistics copied, never recomputed (Stats layer, Frozen patches)
);

CREATE TABLE champions (
  patch       text     NOT NULL REFERENCES patches ON DELETE CASCADE,
  id          smallint NOT NULL,             -- numeric key, e.g. 266
  slug        text     NOT NULL,             -- 'Aatrox', 'MonkeyKing' (image file names)
  name        text     NOT NULL,             -- 'Aatrox', 'Wukong'
  tags        text[]   NOT NULL,             -- {'Fighter','Tank'}
  attack_range smallint NOT NULL,            -- melee/ranged signal for comp traits
  info        jsonb    NOT NULL,             -- {attack, defense, magic, difficulty}
  PRIMARY KEY (patch, id)
);

CREATE TABLE champion_spells (              -- needed to display skill orders (names + icons)
  patch       text     NOT NULL,
  champion_id smallint NOT NULL,
  slot        smallint NOT NULL,             -- 1=Q 2=W 3=E 4=R
  name        text     NOT NULL,
  image       text     NOT NULL,
  PRIMARY KEY (patch, champion_id, slot),
  FOREIGN KEY (patch, champion_id) REFERENCES champions ON DELETE CASCADE
);

CREATE TABLE items (
  patch        text    NOT NULL REFERENCES patches ON DELETE CASCADE,
  id           integer NOT NULL,
  name         text    NOT NULL,
  gold_total   integer NOT NULL,
  tags         text[]  NOT NULL,             -- {'Armor','GrievousWounds',...} used for build adaptation
  builds_from  integer[] NOT NULL DEFAULT '{}',
  builds_into  integer[] NOT NULL DEFAULT '{}',
  is_boots     boolean NOT NULL,
  is_completed boolean NOT NULL,             -- legendary / final item
  is_consumable boolean NOT NULL,
  stats        jsonb   NOT NULL,             -- Data Dragon stats object
  PRIMARY KEY (patch, id)
);

CREATE TABLE rune_trees (
  patch text     NOT NULL REFERENCES patches ON DELETE CASCADE,
  id    smallint NOT NULL,                   -- 8000 Precision, 8100 Domination, ...
  name  text     NOT NULL,
  icon  text     NOT NULL,
  PRIMARY KEY (patch, id)
);

CREATE TABLE runes (
  patch   text     NOT NULL,
  id      smallint NOT NULL,                 -- 8005 Press the Attack, ...
  tree_id smallint NOT NULL,
  row     smallint NOT NULL,                 -- 0 = keystone row
  col     smallint NOT NULL,                 -- position in the row, left to right as in the client
  name    text     NOT NULL,
  icon    text     NOT NULL,
  PRIMARY KEY (patch, id),
  FOREIGN KEY (patch, tree_id) REFERENCES rune_trees ON DELETE CASCADE
);

CREATE TABLE summoner_spells (
  patch text     NOT NULL REFERENCES patches ON DELETE CASCADE,
  id    smallint NOT NULL,                   -- 4 = Flash
  name  text     NOT NULL,
  image text     NOT NULL,
  PRIMARY KEY (patch, id)
);
-- Stat shards (5001, 5005, 5008, ...) are not in Data Dragon's runesReforged.json;
-- they are a small constant list in shared code.
```

## Players

```sql
-- Every player met in a kept match, plus every tracked ladder player.
CREATE TABLE players (
  puuid                 text PRIMARY KEY,
  platform              platform NOT NULL,
  game_name             text,                -- Riot ID, from the match payload only (as of the player's last stored match)
  tag_line              text,
  name_updated_at       timestamptz,
  -- solo queue rank: ladder players get it from ladder_entries; the Diamond players already
  -- known from the hourly Diamond sweep (0032: written when it changed or is 12 h old); the
  -- Masters outside Riot's list from their checks; the others from league-v4 entries/by-puuid
  -- (enrichment, low priority: not asked again while rank_refreshed_at is under 24 h old).
  -- Also the tier list rank filter (current tier, read when the stats views are refreshed).
  solo_tier             solo_tier,
  solo_division         smallint,            -- 1..4, NULL for Master+
  solo_lp               integer,
  solo_wins             integer,
  solo_losses           integer,
  rank_refreshed_at     timestamptz,
  masteries_refreshed_at timestamptz,         -- last mastery answer stored; set back to NULL for a tracked player when a stored match shows them on a champion without a mastery row (0027)
  matches_synced_until  timestamptz,         -- listed players (tracked, or Masters outside Riot's list): newest match already listed → `startTime` for match ids; a listing sets it 1 h before its own time; the first check of an outside Master asks for a listing unless this says they were listed in the last 72 h
  listing_requested_at  timestamptz,         -- tracked players and Masters outside Riot's list: "played" (wins+losses changed on the ladder, or at their check), match ids not listed yet (0009)
  last_seen_in_match_at timestamptz,         -- used by cleanup, the low-priority refresh rule and the mastery refresh of tracked players
  last_seen_with_master_at timestamptz,      -- start of the newest stored match shared with a Master+ player (0024)
  created_at            timestamptz NOT NULL DEFAULT now()
);
-- last_seen_with_master_at is set for all 10 participants when a match is stored and at least one
-- of them is known as Master, Grandmaster or Challenger at that moment (an apex row in
-- ladder_entries, or players.solo_tier); the greatest start is kept. Diamond players with one in
-- the last 7 days are tracked first; a Diamond lobby found through a tracked
-- Diamond player sets nothing. 0024 backfilled it with last_seen_in_match_at (every match stored
-- until then was found through a Master+ player).
-- Cleanup: players that are neither tracked nor present in a kept match are deleted after an old
-- patch is deleted (in small batches, skipping rows a match insert is writing).
-- listing_requested_at survives worker restarts; it is cleared when a listing that started after
-- it finishes (a newer request that arrives during the listing is kept).
CREATE INDEX players_listing_requested_idx ON players (listing_requested_at)
  WHERE listing_requested_at IS NOT NULL;

-- Current Challenger/GM/top Master state. One league-v4 call per tier per platform refreshes it;
-- a change in wins+losses since the previous run means the player played → fetch their match ids.
-- Also the tracked Diamond players, refreshed by a sweep of the Diamond
-- division pages after each apex refresh (each row with the time of its own page).
CREATE TABLE ladder_entries (
  puuid         text PRIMARY KEY REFERENCES players ON DELETE CASCADE,
  platform      platform    NOT NULL,
  tier          ladder_tier NOT NULL,
  division      smallint,                -- 1..4 for DIAMOND, NULL for the apex tiers (0024)
  league_points integer     NOT NULL,
  wins          integer     NOT NULL,
  losses        integer     NOT NULL,
  updated_at    timestamptz NOT NULL,    -- last refresh that saw the player (DIAMOND: last complete sweep that did)
  games_changed_at timestamptz,          -- the refresh that produced the current wins + losses (NULL before 0024: read as updated_at)
  -- Baseline of the listing skip rule (LISTING_SKIP), set by the player's last real match-id
  -- listing and left alone by the ladder upserts (0024):
  listed_games       integer,            -- wins + losses the listing was decided on
  listed_snapshot_at timestamptz,        -- games_changed_at of those counters
  listed_at          timestamptz         -- when that listing ran
);
-- Players who drop off the ladder lose their ladder_entries row (no longer tracked), and with it
-- their baseline; their players row and the matches they appear in are kept.
-- Ladder order (listings, fetch_rank): tier, division NULLS FIRST, league_points DESC for the apex
-- rows. The DIAMOND rows are two groups: first the players seen in a Master+ game in the last 7
-- days (players.last_seen_with_master_at), by division then LP, then the others, by division then LP.
-- A tracked Diamond player a complete sweep did not see keeps their row untouched, and loses it
-- once updated_at is 24 h old; one who shows up on an apex list becomes an apex row. The DIAMOND
-- rows are the best candidates of a sweep, as many as diamond_tracking.target: the Diamond
-- players (any division) seen in a Master+ game lately, then the other Diamond players by
-- division then LP (nobody below Diamond IV). A player who is no longer among them (the target
-- shrank, others passed them) loses their row like any player leaving the ladder.
-- Skip rule: with expected = wins + losses - listed_games, a player about to be listed is skipped
-- when expected > 0 and at least that many of their stored non-remake matches ended after
-- listed_snapshot_at and at least 15 minutes before games_changed_at (Riot's ladder counts a
-- finished game up to 10 minutes late); never when listed_at is 24 h old for an apex row, 72 h
-- for a DIAMOND row.

-- The Master+ players outside Riot's ladder lists (0032; the Master list stops at 10,000 players):
-- every player of a platform whose players.solo_tier is Master or above and who has no
-- ladder_entries row. The worker brings the table in line with those two after each ladder refresh
-- and each Diamond sweep, and asks for each player's own solo queue entry on the platform host in
-- rotation (league-v4 entries/by-puuid): a change in wins+losses since the previous check means
-- the player played → players.listing_requested_at is set and their match ids are listed.
CREATE TABLE outside_masters (
  puuid              text        PRIMARY KEY REFERENCES players ON DELETE CASCADE,
  platform           platform    NOT NULL,
  games              integer,               -- wins + losses at the last check (NULL: never checked)
  checked_at         timestamptz,           -- last check, or failed try (the rotation: NULLS FIRST, then oldest)
  games_changed_at   timestamptz,           -- when the check that first saw the current `games` was answered
  -- Baseline of the listing skip rule, set by the player's last real match-id listing as an
  -- outside Master (same meaning and same rule as on ladder_entries; safety interval 72 h):
  listed_games       integer,
  listed_snapshot_at timestamptz,
  listed_at          timestamptz
);
CREATE INDEX outside_masters_rotation_idx
  ON outside_masters (platform, checked_at NULLS FIRST, puuid);
-- A table of its own: a ladder_entries row means "on a list refreshed as a whole" to every reader
-- (rows a refresh did not return are removed, the MASTER rows are counted as tracked, every row
-- gets a first listing and a mastery refresh and is kept out of enrichment), and on players the
-- solo_wins / solo_losses are also written by enrichment and the Diamond sweep, so they cannot say
-- what the last check saw.
-- First check (games IS NULL): the counter is only stored when the player's match ids were listed
-- in the last 72 h (players.matches_synced_until), else one listing is requested. A check that
-- finds the player below Master, or unranked, removes the row and a waiting listing request; a
-- player with a ladder_entries row loses it at the next sync and is followed by the ladder.
-- The row goes with its player (cascade) when an orphan player is purged.

-- Masteries of the champions a player has a stored game on (a participants row), and only those
-- (0027): the stats read this table joined to a participant on (puuid, champion_id) and nothing
-- else, and the other champions were 96 % of its 33 million rows.
CREATE TABLE champion_masteries (
  puuid          text     NOT NULL REFERENCES players ON DELETE CASCADE,
  champion_id    integer  NOT NULL,          -- not smallint: the API also returns ids like 60018
  level          smallint NOT NULL,
  points         integer  NOT NULL,
  last_played_at timestamptz NOT NULL,
  PRIMARY KEY (puuid, champion_id)
);
-- Written by `replaceMasteries`: of a champion-mastery-v4 answer, the rows of the champions the
-- player has a participants row on at that moment (it waits for a match insert of that player in
-- flight); the player's previous rows are replaced, so a champion whose matches were all deleted
-- with their patch goes with the next answer.
-- A first game on a champion must not wait for the next routine fetch: when a match is stored,
-- each of its players without a row for the champion they played is asked for again. Tracked
-- players get `masteries_refreshed_at` = NULL (first in line for the daily refresh), the others
-- are queued in player_enrichment_queue whatever the age of their data. Asked once, when the match
-- is stored: an answer that still has no row for that champion sets `masteries_refreshed_at` like
-- any other, and nothing asks again because of that match (a later stored match on the same
-- champion asks once more).
```

## Matches

```sql
CREATE TABLE matches (
  id               text PRIMARY KEY,         -- Riot match id, 'EUW1_7234567890'
  platform         platform    NOT NULL,
  patch            text        NOT NULL REFERENCES patches ON DELETE CASCADE,
  game_version     text        NOT NULL,     -- full '15.22.715.1234'
  queue_id         smallint    NOT NULL,     -- 420 = ranked solo/duo
  started_at       timestamptz NOT NULL,
  duration_s       integer     NOT NULL,
  is_remake        boolean     NOT NULL,     -- excluded from stats
  is_early_surrender boolean   NOT NULL,
  winning_team     smallint    NOT NULL,     -- 100 | 200
  fetched_at       timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON matches (patch, platform);

CREATE TABLE match_teams (
  match_id         text     NOT NULL REFERENCES matches ON DELETE CASCADE,
  team_id          smallint NOT NULL,        -- 100 blue | 200 red
  win              boolean  NOT NULL,
  first_blood      boolean  NOT NULL,
  first_tower      boolean  NOT NULL,
  first_dragon     boolean  NOT NULL,
  first_baron      boolean  NOT NULL,
  champion_kills   smallint NOT NULL,
  tower_kills      smallint NOT NULL,
  inhibitor_kills  smallint NOT NULL,
  dragon_kills     smallint NOT NULL,
  baron_kills      smallint NOT NULL,
  herald_kills     smallint NOT NULL,
  voidgrub_kills   smallint NOT NULL,
  atakhan_kills    smallint NOT NULL,
  PRIMARY KEY (match_id, team_id)
);

CREATE TABLE match_bans (
  match_id    text     NOT NULL REFERENCES matches ON DELETE CASCADE,
  team_id     smallint NOT NULL,
  pick_turn   smallint NOT NULL,             -- 1..10
  champion_id smallint NOT NULL,             -- -1 = no ban
  PRIMARY KEY (match_id, pick_turn)
);

CREATE TABLE participants (
  match_id        text     NOT NULL REFERENCES matches ON DELETE CASCADE,
  participant_id  smallint NOT NULL,         -- 1..10, same ids as timeline events
  puuid           text     NOT NULL REFERENCES players,  -- players row created at match ingest
  team_id         smallint NOT NULL,
  champion_id     smallint NOT NULL,
  position        "position",                -- teamPosition; NULL if Riot couldn't infer it. Type name quoted: POSITION is a keyword that cannot be used unquoted as a type
  win             boolean  NOT NULL,

  -- loadout
  summoner_spell_1 smallint NOT NULL,        -- D key
  summoner_spell_2 smallint NOT NULL,        -- F key
  rune_primary_tree   smallint NOT NULL,
  rune_secondary_tree smallint NOT NULL,
  runes           smallint[] NOT NULL,       -- 6: keystone, 3 primary, 2 secondary (in order)
  stat_shards     smallint[] NOT NULL,       -- 3: offense, flex, defense
  final_items     integer[]  NOT NULL,       -- 7: item0..item6 (6 = trinket), 0 = empty; the only record of the support quest upgrade (see stats_quest_items)

  -- end-of-game totals: the champion trait profiles (stats_champion_traits)
  damage_to_champions          integer NOT NULL,
  physical_damage_to_champions integer NOT NULL,
  magic_damage_to_champions    integer NOT NULL,
  true_damage_to_champions     integer NOT NULL,
  damage_taken            integer NOT NULL,
  damage_self_mitigated   integer NOT NULL,
  healing_done            integer NOT NULL,
  cc_time_on_others_s     integer NOT NULL,    -- timeCCingOthers

  -- timeline frames, one value per minute (index 1 = minute 0): the lane phase (stats_champion_lane_phase)
  gold_by_minute     integer[]  NOT NULL,      -- totalGold
  xp_by_minute       integer[]  NOT NULL,
  cs_by_minute       smallint[] NOT NULL,      -- lane + jungle minions

  pre_game_mastery_points integer,           -- points of the player's mastery row when it was fetched before this game, copied when the match is stored (0038); NULL otherwise

  PRIMARY KEY (match_id, participant_id)
);
CREATE INDEX ON participants (champion_id, position);
CREATE INDEX ON participants (puuid);

-- The item and skill events of a participant from the timeline, as parallel arrays in timeline
-- order (0025; one row per event in item_events / skill_events until then: 40 rows per participant,
-- three quarters of the database). No row for a participant without any event. The build order is
-- derived by replaying the purchases and their undos; consumables, trinkets and components are
-- recognised from the item data (items), not from events. ITEM_DESTROYED is not stored.
CREATE TABLE participant_events (
  match_id       text       NOT NULL,
  participant_id smallint   NOT NULL,
  item_types     "char"[]   NOT NULL,        -- one byte per item event: 'P' | 'S' | 'U' | 'u'
  item_ids       integer[]  NOT NULL,        -- the item of each event
  item_at_ms     integer[]  NOT NULL,        -- game time of each event
  skill_slots    smallint[] NOT NULL,        -- the skill points in order: 1=Q 2=W 3=E 4=R
  PRIMARY KEY (match_id, participant_id),
  FOREIGN KEY (match_id, participant_id) REFERENCES participants ON DELETE CASCADE,
  CHECK (cardinality(item_types) = cardinality(item_ids)
         AND cardinality(item_types) = cardinality(item_at_ms))
);
-- item_types[i] / item_ids[i]:
--   'P' purchase (ITEM_PURCHASED)   the item bought
--   'S' sale (ITEM_SOLD)            the item sold
--   'U' undo of a purchase          the item taken back (ITEM_UNDO beforeId; its afterId is 0)
--   'u' undo of a sale              the item given back (ITEM_UNDO afterId; its beforeId is 0)
-- As rows of the former item_events (type, item_id, undo_after_item_id): 'P' = (PURCHASED, id,
-- NULL), 'S' = (SOLD, id, NULL), 'U' = (UNDO, id, 0), 'u' = (UNDO, 0, id). An ITEM_UNDO with
-- neither id is ('U', 0); one with both (never seen: an undo takes back one purchase or one sale)
-- is stored as 'U' with its beforeId.
-- Not stored, because nothing read them: the gold of an undo, the time of a skill point, the
-- ability evolutions (Kha'Zix, Kai'Sa, Viktor: SKILL_LEVEL_UP with levelUpType EVOLVE, which the
-- skill order always left out), and sequence numbers (the position in the arrays is the order).
-- About 370 bytes per participant (24 item events, 15 skill points).
```

## Worker state

```sql
-- Match ids discovered but not fetched yet. Lets the worker stop/restart (or the PC sleep)
-- without losing work, and never fetches the same match twice across the 10 players in it.
CREATE TABLE match_fetch_queue (
  match_id      text PRIMARY KEY,
  platform      platform     NOT NULL,
  status        fetch_status NOT NULL DEFAULT 'PENDING',
  attempts      smallint     NOT NULL DEFAULT 0,  -- deterministic errors (404, parse, other 4xx: FAILED at 2) and unknown ones (FAILED at 5)
  transient_errors smallint  NOT NULL DEFAULT 0,  -- Riot 429/5xx, network, DB connection: deferred without an attempt, FAILED at 10 (0009)
  last_error    text,
  fetch_rank    integer      NOT NULL DEFAULT 1000000,  -- best rank among the players who listed it, a band per tier (0011, bands since 0031): an apex player's ladder position (0 = first Challenger, < 100000); 100000 = a Master outside Riot's list; 200000 + position among the tracked Diamond players seen in a Master+ game; 400000 + position among the other tracked Diamond I players (since 0032's worker); 1000000 = back of the queue (retried/deferred)
  discovered_at timestamptz  NOT NULL DEFAULT now(),
  updated_at    timestamptz  NOT NULL DEFAULT now()
);
CREATE INDEX match_fetch_queue_pending_idx
  ON match_fetch_queue (platform, fetch_rank, discovered_at, match_id) WHERE status = 'PENDING';
-- Claimed lowest fetch_rank first, so better-placed players' matches are fetched first: apex
-- players', then outside Masters', then Diamond players' (those bands only when the first two are
-- nearly empty and no outside Master waits for a listing, the band of the other Diamond players only when the band
-- before it is nearly empty too: docs/architecture.md, Worker). A match that fails or is deferred
-- leaves its band for the back of the queue at once. Rows queued before the two Diamond bands
-- existed are all in the first one.
-- 0031 moved the PENDING rows the previous version had queued for Diamond players (number of apex
-- players + position) and outside Masters (size of the tracked ladder) into the Diamond band, in
-- the same order: every PENDING row at or after the platform's number of apex players.
-- DONE / SKIPPED_OLD_PATCH rows are kept as a "seen" set and purged with their patch.
-- Once a match turns out to be from a patch no longer collected (older than the previous one, or
-- the previous one once the platform has stored a match of the latest), every PENDING row of that
-- platform with a lower or equal game id is marked SKIPPED_OLD_PATCH in one statement.

-- LISTING_SKIP=shadow (0024): every listing still runs; one row per listing the skip rule would
-- have skipped that nevertheless added ids to match_fetch_queue. Recorded as is: a game that
-- ended after snapshot_at, or in the 10 minutes before it (not yet in Riot's counters), is
-- legitimately new, so real misses are found afterwards, e.g.
--   SELECT s.id, m.id, m.started_at FROM listing_skip_misses s
--   CROSS JOIN LATERAL unnest(s.new_match_ids) AS new_id
--   JOIN matches m ON m.id = new_id
--   WHERE NOT m.is_remake
--     AND m.started_at + make_interval(secs => m.duration_s) <= s.snapshot_at - interval '15 minutes';
-- No foreign key (rows outlive a purged player) and no cleanup: empty it by hand after analysis.
CREATE TABLE listing_skip_misses (
  id                 bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  puuid              text        NOT NULL,
  platform           platform    NOT NULL,
  checked_at         timestamptz NOT NULL,  -- when the rule was evaluated (just before the listing)
  listed_snapshot_at timestamptz NOT NULL,  -- start of the window (the baseline's snapshot)
  snapshot_at        timestamptz NOT NULL,  -- end of the window (the refresh of the current wins + losses)
  expected           integer     NOT NULL,  -- wins + losses now - at the baseline
  stored             integer     NOT NULL,  -- stored non-remake matches of the player that ended in the window
  new_match_ids      text[]      NOT NULL   -- ids the listing added to match_fetch_queue
);
CREATE INDEX listing_skip_misses_checked_at_idx ON listing_skip_misses (checked_at);

-- Lowest-priority work: mastery, and rank when the stored one is over 24 h old, for non-ladder
-- players. Only consumed when the higher-priority work of the platform host leaves budget unused.
-- A stored match queues its non-ladder players whose data is older than 7 days, and those without
-- a mastery row for the champion they played whatever the age (see champion_masteries). Masteries,
-- rank (when fetched) and the removal from the queue are one transaction.
CREATE TABLE player_enrichment_queue (
  puuid        text PRIMARY KEY REFERENCES players ON DELETE CASCADE,
  platform     platform    NOT NULL,
  attempts     smallint    NOT NULL DEFAULT 0,
  last_error   text,
  enqueued_at  timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX ON player_enrichment_queue (platform, enqueued_at);

CREATE TABLE worker_runs (
  id            bigint GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  platform      platform    NOT NULL,
  started_at    timestamptz NOT NULL DEFAULT now(),
  finished_at   timestamptz,
  requests_made integer     NOT NULL DEFAULT 0,
  players_polled integer    NOT NULL DEFAULT 0,
  matches_added integer     NOT NULL DEFAULT 0,
  error         text
);

-- One row per platform loop, upserted by the worker (0009). Read by the API / desktop to show
-- whether collection is alive and whether the Riot key is rejected.
CREATE TABLE worker_status (
  platform            platform    PRIMARY KEY,
  heartbeat_at        timestamptz NOT NULL,  -- updated at least once a minute while that platform's loop runs
  auth_rejected_since timestamptz,           -- set when Riot rejects the key (401/403); cleared on the next successful Riot response
  last_error          text,                  -- last non-abort error (kind: message), truncated to 500 chars
  last_error_at       timestamptz
);
```

```sql
-- The Diamond target of a platform (0031): how many Diamond players the worker tracks (no
-- ceiling since 2026-11-28; DIAMOND_MAX_TRACKED was one until then). One row per platform, written by the worker: created at its first start
-- with the number of Diamond players tracked then, read back at every start.
CREATE TABLE diamond_tracking (
  platform           platform    PRIMARY KEY,
  target             integer     NOT NULL,
  cycles             text        NOT NULL DEFAULT '',  -- outcome of the ladder cycles since the target last changed, oldest first, one letter each (96 at most): K kept up, W waiting for patch data, M missed (P and R, the cycles of the daily Master pass until 0032, are no longer written; read as neither)
  last_cycle_at      timestamptz,                      -- start of the last cycle in `cycles` (a cycle starting less than a ladder interval later is the same one: restart)
  settle_cycles_left smallint    NOT NULL DEFAULT 0,   -- after a growth step, the first start or a long stop: cycles left to absorb the burst; none is recorded meanwhile
  shrunk_at          timestamptz,           -- last shrink (0033); NULL = never: the target grows fast until then
  changed_at         timestamptz,                      -- last change of the target
  changed_from       integer,
  change_reason      text,
  updated_at         timestamptz NOT NULL DEFAULT now()
);
-- +1 step (500) when the last 24 cycles hold no M and at least 6 K; -1 step once 6 M since the
-- last K; `cycles` starts over at each change (docs/architecture.md, Worker, the Diamond target).
-- 0032 emptied `cycles` and set settle_cycles_left to 48: the cycles of the daily pass meant
-- nothing under the new rules, and the first two days of checks are a burst of their own.
```

## Patch changes

`0036_patch_changes.sql`. Which champion and item values each game build changed, read by the worker from Community Dragon's game files (docs/architecture.md, Worker, patch changes) and served by `GET /patch-changes`. **Not tied to `patches`**: no foreign key, kept for the 6 newest patches (the stats keep 3), names stored in the rows (the patch's static data may be gone).

```sql
-- Every game build the worker read. `build` is Community Dragon's content version without its
-- branch ('16.23.8418428' for '16.23.8418428+branch.releases-16-23.content.release'), the same
-- number as the matches' game_version without its last dot (16.23.841.8428).
CREATE TABLE game_builds (
  build         text PRIMARY KEY,
  patch         text NOT NULL,
  build_number  bigint NOT NULL,              -- 8418428: orders the builds of a patch
  version       text NOT NULL,                -- content-metadata.json version, as read
  first_seen_at timestamptz NOT NULL DEFAULT now(),
  champions     smallint NOT NULL,            -- champion files read
  items         smallint NOT NULL,            -- items compared
  snapshot      bytea                         -- gzipped JSON of the extracted values (below)
);
CREATE INDEX game_builds_patch_idx ON game_builds (patch, build_number);

CREATE TABLE patch_change_sets (
  id                integer GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
  patch             text NOT NULL,
  build             text NOT NULL UNIQUE REFERENCES game_builds ON DELETE CASCADE,
  kind              text NOT NULL CHECK (kind IN ('patch', 'hotfix')),
  source            text NOT NULL CHECK (source IN ('live', 'backfill')),
  base_patch        text NOT NULL,
  base_build        text NOT NULL,
  created_at        timestamptz NOT NULL DEFAULT now(),
  changed_champions smallint NOT NULL,
  changed_items     smallint NOT NULL
);
CREATE INDEX patch_change_sets_patch_idx ON patch_change_sets (patch);

CREATE TABLE patch_changes (
  set_id      integer  NOT NULL REFERENCES patch_change_sets ON DELETE CASCADE,
  ord         smallint NOT NULL,              -- order inside the set (entity, then slot, spell, path)
  kind        text     NOT NULL CHECK (kind IN ('champion', 'item')),
  champion_id smallint,                       -- Data Dragon key (kind = champion)
  item_id     integer,                        -- kind = item
  name        text     NOT NULL,              -- 'Ezreal', 'Voltaic Cyclosword'
  status      text     NOT NULL CHECK (status IN ('changed', 'new', 'removed')),
  slot        text,                           -- Q W E R, P (passive), base (base stats), other; null for items
  spell_name  text,                           -- game object: 'EzrealR', 'EzrealEMissile'
  calculation text,                           -- spell calculation of a ratio: 'Damage'
  value_name  text,                           -- 'BaseDamage', 'Cooldown', 'Cost', 'bonusAdRatio', 'added'…
  old_values  double precision[],             -- per rank (rank 1 first) or one value; null: absent
  new_values  double precision[],
  path        text,                           -- in the game file, for debugging
  PRIMARY KEY (set_id, ord),
  CHECK ((kind = 'champion') = (champion_id IS NOT NULL)),
  CHECK ((kind = 'item') = (item_id IS NOT NULL))
);
```

- **Change sets.** One per build at most (`build` unique). `kind = 'patch'`: the first build read of a patch vs the newest build of the previous patch. `kind = 'hotfix'`: a later build of the same patch vs the build before it; most builds change no gameplay value, and such a hotfix is stored anyway with `changed_champions = changed_items = 0` (the page hides it). `source = 'backfill'`: a patch diff made afterwards from both patches' final builds (Community Dragon keeps only the newest build of each patch folder, so the mid-patch changes are merged into it); `live`: captured by the worker when the build came out. A build read only as the base of a diff (the previous patch's final build) has a `game_builds` row and no set.
- **Rows.** A changed champion or item has one row per changed value; a new or removed one a single row without value (`status` new / removed). A spell object added to or removed from a champion's file is one row, `value_name` `added` / `removed`, without values. Values are rounded to 7 significant digits (the game's float32: 1.100000023841858 → 1.1); a spell's per-rank values hold ranks 1 to its max rank (the file's unused slot 0 and padding dropped). `slot` + `spell_name` + `calculation` + `value_name` say what changed (`R` / `EzrealR` / `Damage` / `bonusAdRatio`); `path` is where in the file.
- **Snapshot.** The values the diff compares (per champion: base stats and each spell object's values, by stable path; per item: its values), so the next build is diffed without re-reading this one's files (Community Dragon has overwritten them by then): about 4.3 MB of JSON, 0.4 MB gzipped (16.23). Kept only for the newest build of the 2 newest patches (what the next hotfix or the next patch is diffed against); the others are set to NULL.
- **Retention.** Each store deletes the builds (and, by cascade, the sets and rows) of patches older than the 6 newest in `game_builds`. A set has a few dozen rows (backfilled: 16.20 17 champions and 6 items in 46 rows, 16.21 24 and 7 in 117, 16.22 18 and 2 in 132 with Mel's rework, 16.23 13 and 1 in 37).
- **Readers.** The API's engine reads the champions changed or new in the sets of the stats' current patch (patch diff and hotfixes; `changedChampionIds`) with every request's patch context: their own strength gets a smaller previous-patch prior. `GET /patch-changes` and `GET /patch-changes/index` read the sets and rows; `GET /patch-notes` reads them too, with `stats_champion_traits` (damage splits), `stats_champion_roles` (observed win rates) and `stats_choices` kinds item / boots / starter (who builds the changed items).

## Lobby lookups and app users

`0042_lobby_lookups.sql`. The desktop's lobby view and the ranked history of the app's users (docs/architecture.md, Lobby lookups and rank snapshots). **Tables of their own**: nothing here references or writes `players`, `ladder_entries`, `matches` or `participants` (the stats read only those); `players.solo_*` is only read, to reuse a solo rank refreshed in the last 10 minutes.

```sql
-- Players who use the desktop app: their rank is polled and their ranked history kept. A Riot ID
-- becomes a row once its lookup found it in a Summoner's Rift game (spectator-v5), or once the
-- worker resolved the registration request of the History tab (account-v1; 0044). Public by
-- Riot ID.
CREATE TABLE app_users (
  puuid             text PRIMARY KEY,          -- Riot API puuid (from account-v1, not the client's)
  platform          platform NOT NULL,
  game_name         text NOT NULL,             -- Riot's spelling, from the spectator participant or account-v1
  tag_line          text NOT NULL,
  registered_at     timestamptz NOT NULL DEFAULT now(),
  last_active_at    timestamptz NOT NULL DEFAULT now(),  -- last desktop request (POST /lobby, /games/ended, /history/register)
  next_rank_poll_at timestamptz NOT NULL DEFAULT now()   -- 30 min after registration, then 30 min (6 h after 14 idle days)
);
CREATE UNIQUE INDEX app_users_riot_id_idx
  ON app_users (platform, lower(game_name), lower(tag_line));
CREATE INDEX app_users_rank_poll_idx ON app_users (platform, next_rank_poll_at);
-- A Riot ID held by another registered puuid is left with it by a lobby lookup (that row is
-- stale: the Riot ID changed hands); a registration request of the History tab asks account-v1
-- for the old holder's current Riot ID and moves their row to it first (0044).

-- One row per (player, queue) each time the rank changed, and at each game start / end.
CREATE TABLE rank_snapshots (
  puuid      text NOT NULL REFERENCES app_users ON DELETE CASCADE,
  queue      smallint NOT NULL CHECK (queue IN (420, 440)),  -- 420 solo/duo, 440 flex
  taken_at   timestamptz NOT NULL,             -- when Riot's answer arrived
  tier       solo_tier,                        -- NULL = unranked / placements
  division   smallint,                         -- 1..4, NULL for Master+
  lp         integer,
  wins       integer NOT NULL,                 -- 0 when unranked
  losses     integer NOT NULL,
  source     text NOT NULL CHECK (source IN ('poll', 'game_start', 'game_end', 'register')),
  PRIMARY KEY (puuid, queue, taken_at)
);
-- 'register' (0044): the read right after a registration from the History tab, each ranked
-- queue (an unranked one only after a ranked one). 'poll' and 'game_end': stored only when tier, division, LP, wins or losses differ from the last
-- snapshot of the queue (an unranked queue only after a ranked one). 'game_start': the user's
-- answer when their lobby was read, always for the game's ranked queue, as it changed for the
-- other (a normal game: both as they changed).

-- A lobby the desktop asked about (one per platform + game id), asked by the Riot ID it carries.
CREATE TABLE lobby_lookups (
  platform     platform NOT NULL,
  game_id      bigint NOT NULL,                  -- the League client's (and spectator's) game id
  game_name    text NOT NULL,                    -- the requester's Riot ID, as the desktop sent it
  tag_line     text NOT NULL,
  requester    text,                             -- their Riot API puuid, once known (no foreign key: not registered yet)
  ip_hash      text,                             -- keyed hash (HMAC) of the IP that asked
  queue_id     integer,                          -- from spectator
  status       text NOT NULL DEFAULT 'finding'
    CHECK (status IN ('finding', 'found', 'done', 'not_found', 'failed')),
  attempts     smallint NOT NULL DEFAULT 0,      -- finding: 404s and errors (12 at most); found: errors reading ranks (5)
  last_error   text,
  requested_at timestamptz NOT NULL DEFAULT now(),
  next_try_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, game_id)
);
CREATE INDEX lobby_lookups_due_idx
  ON lobby_lookups (platform, next_try_at) WHERE status IN ('finding', 'found');
CREATE INDEX lobby_lookups_ip_idx ON lobby_lookups (ip_hash, requested_at) WHERE ip_hash IS NOT NULL;
CREATE INDEX lobby_lookups_requested_at_idx ON lobby_lookups (requested_at);
-- finding → found (participants stored, requester registered) → done (every player read); or
-- done without players (not on Summoner's Rift), not_found (spectator 404 twelve times), failed
-- (unknown Riot ID, errors). The worker leaves alone a lookup asked more than 30 min ago.
-- Registration limit: the API counts the distinct lower-cased Riot IDs of an ip_hash's lookups
-- and registration requests (history_registrations) of the last day; at 3, a Riot ID that is not
-- an app_users row is refused (no row written).
-- Cleanup (worker, hourly): deleted 2 days after requested_at, already after 1 day when the
-- requester is not an app_users row; lobby_players go with them. A lookup whose game is in
-- history_matches (same platform + game_id) is kept as long as the game (its players are the
-- ranks at the game); its ip_hash is set to NULL after 2 days.

-- The players of a found lobby as they were at the start of the game (bots and hidden players
-- left out): the lobby view's answer and the ranks a ranked history shows.
CREATE TABLE lobby_players (
  platform      platform NOT NULL,
  game_id       bigint NOT NULL,
  puuid         text NOT NULL,
  team_id       smallint NOT NULL,              -- 100 / 200
  champion_id   smallint NOT NULL,
  game_name     text,                           -- from the spectator participant's riotId
  tag_line      text,
  -- both ranked queues from the same league-v4 answer; NULL tier = unranked
  solo_tier     solo_tier,
  solo_division smallint,
  solo_lp       integer,
  solo_wins     integer,
  solo_losses   integer,
  flex_tier     solo_tier,
  flex_division smallint,
  flex_lp       integer,
  flex_wins     integer,
  flex_losses   integer,
  fetched_at    timestamptz,                    -- NULL = not read yet; a reused solo rank: its players.rank_refreshed_at
  rank_failed   boolean NOT NULL DEFAULT false, -- Riot refused this player's rank (fetched_at set)
  -- POST /games/ended of a registered user of the game: their rank is read again until the game
  -- is counted (+60 s, +3 min, +10 min)
  end_requested_at  timestamptz,
  end_checks        smallint NOT NULL DEFAULT 0,
  next_end_check_at timestamptz,                -- NULL: nothing (more) to check
  PRIMARY KEY (platform, game_id, puuid),
  FOREIGN KEY (platform, game_id) REFERENCES lobby_lookups ON DELETE CASCADE
);
CREATE INDEX lobby_players_end_check_idx
  ON lobby_players (platform, next_end_check_at) WHERE next_end_check_at IS NOT NULL;
-- A reused solo rank (a solo queue game, players.rank_refreshed_at under 10 minutes old) leaves
-- the flex columns NULL. The game end compares the user's wins + losses of the game's queue with
-- these columns.
```

## Ranked history

`0043_ranked_history.sql`, then `0044_history_on_open.sql` (registration from the History tab, season backfill), `0052_history_champion_stats.sql` (champion stats) and `0053_history_impact_stats.sql` (impact score). The ranked solo/duo and flex games of the app's users (docs/architecture.md, Ranked history), from match-v5: the match, and of its timeline the frame at 15 minutes, the champion kills and the epic monster kills, for the impact score. **Tables of their own**: nothing here references or writes `matches`, `participants` or `players`, so the stats stay high-elo data; a user's game the crawler stored too is stored again here. Kept with no time limit (only registered users, about 35 KB a game, 13 of them `impact_stats`).

```sql
CREATE TABLE history_matches (
  match_id     text PRIMARY KEY,                -- 'EUW1_1234567890'
  platform     platform NOT NULL,
  game_id      bigint NOT NULL,                 -- joins lobby_players: the ranks at the game
  queue_id     smallint NOT NULL CHECK (queue_id IN (420, 440)),
  started_at   timestamptz NOT NULL,
  duration_s   integer NOT NULL,
  game_version text NOT NULL,
  remake       boolean NOT NULL                 -- isRemakeMatch: aborted, or an early surrender vote under 5 min
);
CREATE UNIQUE INDEX history_matches_game_idx ON history_matches (platform, game_id);

CREATE TABLE history_participants (
  match_id       text NOT NULL REFERENCES history_matches ON DELETE CASCADE,
  participant_id smallint NOT NULL,             -- 1..10
  puuid          text NOT NULL,                 -- never answered by the API
  game_name      text,
  tag_line       text,
  team_id        smallint NOT NULL,
  win            boolean NOT NULL,
  champion_id    smallint NOT NULL,
  champ_level    smallint NOT NULL,
  spell1_id      smallint NOT NULL,
  spell2_id      smallint NOT NULL,
  keystone_id    smallint,
  primary_style_id smallint,
  sub_style_id   smallint,
  items          smallint[] NOT NULL,           -- item0..item6, 0 = empty
  kills          smallint NOT NULL,
  deaths         smallint NOT NULL,
  assists        smallint NOT NULL,
  damage_to_champions integer NOT NULL,
  gold_earned    integer NOT NULL,
  cs             smallint NOT NULL,             -- totalMinionsKilled + neutralMinionsKilled
  vision_score   smallint NOT NULL,
  wards_placed   smallint NOT NULL,
  wards_killed   smallint NOT NULL,
  control_wards_placed smallint NOT NULL,       -- detectorWardsPlaced
  PRIMARY KEY (match_id, participant_id)
);

-- Which stored games are in which user's history (two users of one game share its rows; a
-- game is only put in the history of a user who played it).
CREATE TABLE app_user_matches (
  puuid    text NOT NULL REFERENCES app_users ON DELETE CASCADE,
  match_id text NOT NULL REFERENCES history_matches ON DELETE CASCADE,
  PRIMARY KEY (puuid, match_id)
);
CREATE INDEX app_user_matches_match_idx ON app_user_matches (match_id);

ALTER TABLE app_users
  ADD COLUMN matches_synced_until timestamptz,  -- the next listing starts here (2 h before the last one began); NULL = never listed
  ADD COLUMN backfilled_at timestamptz,         -- the last 20 ranked games were listed (once; NULL = to do, or given up)
  ADD COLUMN history_sync_at timestamptz,       -- a listing is due then (the time of the last request: a counted game end, a games counter that moved; a retry); NULL = none
  ADD COLUMN history_sync_tries smallint NOT NULL DEFAULT 0;  -- retries of the listing due (no new game: 3 in all; errors: 5)
CREATE INDEX app_users_history_sync_idx ON app_users (platform, history_sync_at)
  WHERE history_sync_at IS NOT NULL OR backfilled_at IS NULL;
```

```sql
-- 0044_history_on_open.sql: the ranked history from the moment the History tab opens.

-- A Riot ID the desktop asked to register (POST /history/register): the worker resolves it
-- (account-v1), registers it in app_users and reads its rank. One row per Riot ID.
CREATE TABLE history_registrations (
  platform     platform NOT NULL,
  game_name    text NOT NULL,                 -- as the desktop sent it
  tag_line     text NOT NULL,
  ip_hash      text,                          -- keyed hash (HMAC, like lobby_lookups) of the IP that asked
  status       text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'registered', 'failed')),
  attempts     smallint NOT NULL DEFAULT 0,   -- errors so far (5 at most)
  last_error   text,                          -- 'not_found: …' (unknown Riot ID: stays failed), 'conflict: …', errors
  requested_at timestamptz NOT NULL DEFAULT now(),
  next_try_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX history_registrations_riot_id_idx
  ON history_registrations (platform, lower(game_name), lower(tag_line));
CREATE INDEX history_registrations_due_idx
  ON history_registrations (platform, next_try_at) WHERE status = 'pending';
CREATE INDEX history_registrations_ip_idx
  ON history_registrations (ip_hash, requested_at) WHERE ip_hash IS NOT NULL;
CREATE INDEX history_registrations_requested_at_idx ON history_registrations (requested_at);
-- Deleted a day after requested_at (worker cleanup, with the lobby lookups). Asked again: a
-- pending row is answered as it is, a row failed on Riot errors (or registered under a Riot ID the
-- user no longer holds) is queued again, an unknown Riot ID stays failed.

ALTER TABLE app_users
  ADD COLUMN refresh_asked_at timestamptz,       -- the last register call that made a rank poll and a listing due (once per 5 min)
  ADD COLUMN history_expects_game boolean NOT NULL DEFAULT false,  -- the listing due follows a counted game: made again when it finds none
  ADD COLUMN season_offset integer NOT NULL DEFAULT 0,  -- the season backfill's next page starts at this match-v5 `start` (from the newest game)
  ADD COLUMN season_done_at timestamptz,         -- the season's games are stored, or the backfill ended (short page, 600 games, 5 errors)
  ADD COLUMN season_next_at timestamptz,         -- next page due then (NULL: right after the first 20 games); error retries
  ADD COLUMN season_asked_at timestamptz,        -- a history page reached the end of the stored games: next page at priority 5 (once a minute)
  ADD COLUMN season_tries smallint NOT NULL DEFAULT 0;
CREATE INDEX app_users_season_idx ON app_users (platform, season_next_at)
  WHERE season_done_at IS NULL;
```

```sql
-- 0052_history_champion_stats.sql: the champion stats (GET /history/.../champions).
ALTER TABLE history_participants
  ADD COLUMN position "position",             -- teamPosition; NULL = Riot could not tell, or not read yet
  ADD COLUMN control_wards_bought smallint;   -- visionWardsBoughtInGame; NULL = not read yet

-- The games stored before these columns are fetched once more, in the background.
ALTER TABLE history_matches
  ADD COLUMN refetch_at timestamptz,          -- due then (set to now() by the migration); NULL = nothing to read again
  ADD COLUMN refetch_tries smallint NOT NULL DEFAULT 0;  -- errors so far (5 at most)
CREATE INDEX history_matches_refetch_idx ON history_matches (platform, refetch_at)
  WHERE refetch_at IS NOT NULL;

ALTER TABLE app_users
  ADD COLUMN masteries jsonb;                 -- champion-mastery-v4 after the last listing: [{"championId", "level", "points"}]; NULL = never read
```

```sql
-- 0053_history_impact_stats.sql: what the impact score reads of each player beyond the columns above.
ALTER TABLE history_participants
  ADD COLUMN impact_stats jsonb;              -- HistoryImpactStats (packages/shared/src/impact-score.ts); NULL = not read yet, a remake, or Riot did not send them
-- Every stored game is due for a second fetch again (refetch_at = now(), refetch_tries = 0).
```

`impact_stats` holds figures of the match (its `challenges`, damage to objectives, first blood and first turret), the player's gold, experience and CS at 15 minutes (at the end of a shorter game), how many of their team's dragons, barons, heralds and void grubs they are credited with and why (`objectives`: `taken`, `setUp`, `priority`), and `laneExpected`, the lead their lane's matchup gives on average (null for a player without a position or an incomplete lane).

Nothing derived is stored, with one exception: the LP of each game and the rank cards' graphs are computed by the API on read from `rank_snapshots` and these games, the impact score and its axes from `impact_stats` and the columns above, and each player's rank at the game is read from `lobby_players` (`platform`, `game_id`, `puuid`). The exception is `laneExpected`: the worker computes it from the lane sums of the stats layer (see Lane phase) when it stores the game, so it does not move when the statistics do; a game fetched again takes the current one. A player's data deletion (`apps/api/scripts/delete-players.ts`, see Players' identity columns below) deletes `app_users` (which cascades to `app_user_matches` and `rank_snapshots`) and anonymises that puuid's `history_participants` and `lobby_players` rows in other users' games.

## Players' identity columns

Every column that holds a puuid, a game name or a tag line is listed at the top of `apps/api/scripts/delete-players.ts` (and in its `IDENTITY_COLUMNS`), with what a data deletion request does to it (docs/architecture.md, Data deletion requests): `players`, `participants`, `champion_masteries`, `ladder_entries`, `outside_masters`, `player_enrichment_queue`, `listing_skip_misses`, `stats_experience_history`, `app_users`, `rank_snapshots`, `app_user_matches`, `history_participants`, `lobby_lookups` (`requester`, Riot ID, `ip_hash`), `lobby_players` and `history_registrations` (Riot ID, `ip_hash`: deleted). **A migration that adds such a column must update the script in the same branch**: its integration test lists every `puuid`, `game_name`, `tag_line` or `riot_id` column (and any column whose name contains `puuid`) of the migrated database and fails on one the script does not know. No stats table, view or function holds or reads a puuid other than the materialized views that join `participants` to `players` / `champion_masteries` / `stats_experience_history` on it (tier list rank, mastery curve, experience curve): the script keeps those joins whole under the pseudonym.

## Removed tables and columns

`0017_drop_live_and_play_pause.sql` drops the live game lookups (`live_games`,
`live_player_profiles`, `live_player_masteries`, type `live_lookup_status`; added by 0013 / 0014)
and the play pause of the stats refresh (`client_activity`, 0014): single-user features of the
laptop era, gone since the stack runs on a shared server.

`0020_drop_kill_and_objective_events.sql` drops `kill_events` and `objective_events` (never read).

`0025_participant_events.sql` and `0026_stats_on_participant_events.sql` replace `item_events`
(one row per purchase / sale / undo: `match_id, participant_id, seq, at_ms, type, item_id,
undo_after_item_id, undo_gold_gain`) and `skill_events` (one row per skill point: `match_id,
participant_id, seq, at_ms, skill_slot, is_evolve`) by `participant_events`, and drop the type
`item_event_type`. At 442k matches they were 105 million + 64 million rows, 27 GB, and the stats
refresh spent 31 of its 43 minutes sorting and hashing them. 0025 fills the new table
from the old ones in primary-key order (nothing sorted or hashed); 0026 builds the new stats views
next to the old ones, then drops the old views and tables and renames, so a running API keeps
reading until the last moment.

`0027_masteries_with_stored_game.sql` keeps, of `champion_masteries`, the rows of champions the
player has a stored game on (4 % of them) and returns the space of the others (the table is
emptied and refilled, not deleted from).

`0028_drop_unused_participant_columns.sql` drops the `participants` columns nothing read: the
end-of-game stats `champ_level`, `kills`, `deaths`, `assists`, `lane_minions`, `jungle_minions`,
`gold_earned`, `gold_spent`, `damage_to_buildings`, `damage_to_objectives`, `heals_on_teammates`,
`shields_on_teammates`, `vision_score`, `wards_placed`, `wards_killed`, `control_wards_bought`,
and the per-minute frames `level_by_minute`, `damage_to_champions_by_minute`,
`position_x_by_minute`, `position_y_by_minute` (about 410 of the 1,100 bytes of a row). Dropping a
column does not rewrite the table: rows stored before keep those bytes until `VACUUM FULL
participants` (exclusive lock while it rewrites the table) or until their patch is deleted.

## Stats layer (owned by apps/api)

Computed from the tables above by the API's refresh, in the order of `STATS_REFRESH_ORDER`
(`apps/api/src/stats/refresh.ts`). Everything is keyed by patch and excludes remakes. Three kinds of
objects:

- **Incremental tables** (`0030_incremental_stats.sql`): what is derived from one match alone, one
  row per participant, lane or swap. A stored match never changes, so its rows are computed once, by
  the first refresh that sees it: this part of a refresh costs the matches stored since the last
  one, whatever the database holds.
- **Incremental aggregate tables** (`0037_incremental_aggregates.sql`): the seven served aggregates
  that are plain sums of what each match brings (matchups, allies, choices, choice matchups and
  duos, lane phase, bans). The refresh adds the new matches' share to them; a patch that lost
  matches is recomputed whole. The power curve sums (`0045_power_curves.sql`) and the item win
  probability added sums (`0048_item_wpa_sums.sql`) work the same way, each with its own
  bookkeeping.
- **Materialized views**: the other aggregates the API serves (the `GROUP BY`s) and the few
  intermediates that depend on a whole patch. Recomputed by every refresh from the incremental
  tables (and from `participants` / `matches` for the simplest ones): served views have a unique
  index and are refreshed `CONCURRENTLY`, intermediate ones plainly. This part still grows with the
  number of matches kept. Since 0041 the 17 served ones (18 since 0046) are refreshed as `<name>_live`, and the
  served name is a plain view over it and the frozen patches' copy (`<name>_frozen`, see "Frozen
  patches" below).

Each statement of a refresh has a `statement_timeout` (2 h): a step that runs past it fails the
refresh, tried again at the next tick.

### Incremental tables

```sql
-- The bookkeeping: the matches whose rows below are computed (remakes included: they have none).
-- A match without a row here is computed by the next refresh; deleting a match, or only its row
-- here, deletes everything computed from it.
CREATE TABLE stats_matches (
  match_id text PRIMARY KEY REFERENCES matches ON DELETE CASCADE
);

-- One row per participant with a position of a non-remake match: loadout, build, skill order
-- (see Builds from the participant's own row). A materialized view until 0030, with two more
-- columns (enemy_traits, ally_traits) that now come from stats_participant_traits.
CREATE TABLE stats_participants (
  patch          text       NOT NULL,
  match_id       text       NOT NULL REFERENCES stats_matches ON DELETE CASCADE,
  participant_id smallint   NOT NULL,
  team_id        smallint   NOT NULL,
  champion_id    smallint   NOT NULL,
  position       "position" NOT NULL,
  win            boolean    NOT NULL,
  keystone       integer,                -- runes[1]
  rune_page      text,                   -- 'primary tree|secondary tree|runes|shards'
  spells         text,                   -- the two summoner spells, smallest id first
  starter        text,                   -- purchases of the first 60 s, trinkets excluded, by item id
  early          integer[],              -- components first bought before the first completed item
  core           integer[],              -- the first six completed items, in purchase order
  boots          integer,                -- the first completed boots
  boots_pos      integer,                -- completed items bought before them
  skill_first3   text,
  skill_max      text,                   -- pl_skill_max_order
  skill_seq      text,                   -- the first 18 skill points, with at least 9
  PRIMARY KEY (match_id, participant_id)
);

-- The support quest upgrade of a participant of a non-remake match (see Support quest upgrade).
CREATE TABLE stats_quest_items (
  match_id       text     NOT NULL REFERENCES stats_matches ON DELETE CASCADE,
  participant_id smallint NOT NULL,
  item_id        integer  NOT NULL,
  PRIMARY KEY (match_id, participant_id)
);

-- One row per lane of a non-remake match with both sides complete and their frames at 10 min
-- (see Lane phase): who was in it, and blue minus red.
CREATE TABLE stats_lanes (
  match_id       text         NOT NULL REFERENCES stats_matches ON DELETE CASCADE,
  lane           text         NOT NULL,   -- 'TOP' | 'JUNGLE' | 'MIDDLE' | 'BOT' (BOTTOM + UTILITY)
  patch          text         NOT NULL,
  blue_ids       smallint[]   NOT NULL,   -- champions of team 100, by position then participant id
  blue_positions "position"[] NOT NULL,   -- their positions, in the same order
  red_ids        smallint[]   NOT NULL,
  red_positions  "position"[] NOT NULL,
  has_15         boolean      NOT NULL,   -- every player has the frame of minute 15
  gold_10        integer      NOT NULL,   -- total gold of the blue side minus the red side
  xp_10          integer      NOT NULL,
  cs_10          integer      NOT NULL,
  gold_15        integer,                 -- only read when has_15
  xp_15          integer,
  cs_15          integer,
  PRIMARY KEY (match_id, lane)
);

-- One row per late-game swap of a participant (see Late-game swaps): the first time they sold
-- that completed item for that one, with what stats_item_swaps groups by.
CREATE TABLE stats_participant_swaps (
  match_id       text       NOT NULL REFERENCES stats_matches ON DELETE CASCADE,
  participant_id smallint   NOT NULL,
  patch          text       NOT NULL,
  position       "position" NOT NULL,
  champion_id    smallint   NOT NULL,
  sold_item_id   integer    NOT NULL,
  bought_item_id integer    NOT NULL,
  at_ms          integer    NOT NULL,
  PRIMARY KEY (match_id, participant_id, sold_item_id, bought_item_id)
);

-- What the items of a patch were when its matches were computed: a hash of every item id with
-- its flags (completed, boots, consumable, trinket, quest upgrade); '' = no item.
CREATE TABLE stats_patch_items (
  patch     text PRIMARY KEY REFERENCES patches ON DELETE CASCADE,
  signature text NOT NULL
);
```

**How a refresh fills them.** The first step of a refresh calls `pl_stats_fill(max_matches)` until it
finds fewer matches than it may take (`batchMatches`, 20,000 per call). One call, one transaction:

1. it reads the item flags of every patch once (`pl_stats_item_flags`: one statement over `items`,
   into an array indexed by item id) and compares each patch's signature with `stats_patch_items`.
   A patch whose items changed loses its rows (`DELETE FROM stats_matches` for its matches) and gets
   the new signature;
2. it takes matches that have no row in `stats_matches` (an anti-join of `matches` with it: two
   sequential scans and a hash, 1.5 s at 1.5 million matches, the one step of a call that looks
   at every match), locks them `FOR KEY SHARE` (a match being deleted is skipped), and records
   them;
3. it computes their rows with the four functions `pl_stats_fill_participants`, `…_quest_items`,
   `…_lanes`, `…_swaps`: the per-participant queries the materialized views had, restricted to the
   list of those matches (a temporary table, analyzed: the planner knows how many there are and
   reads `participants` and `participant_events` by match through their primary keys).

The `stats refreshed` log line has one duration per table (`stats_matches`: finding and recording
the matches; `stats_patch_items`: the item check), then one per materialized view, plus
`matchesComputed` and `matchesRecomputed` (matches of a patch whose items changed). The function
runs without parallel workers (parallel hash joins overflowed Postgres's `/dev/shm`) and without
JIT (half a second of compilation per call, for nothing on a few thousand matches).

The materialized views are refreshed with parallel workers (`STATS_REFRESH_PARALLEL_WORKERS`),
whose shared hash tables live in Postgres's `/dev/shm`. A view that runs out of it ("could not
resize shared memory segment", SQLSTATE 53100) is refreshed again at once without workers, so the
views after it are not left stale; the refresh then lists it in `serialFallbacks` of its
`stats refreshed` line and the API logs an error naming the view. That is a slow path and a
signal, not a state to stay in: the view's plan hashes far more than the planner expected, and its
query or its statistics need fixing.

Measured on 40,000 synthetic matches (test server, one process, `work_mem` 64 MB), a refresh after
400 new matches (1 %): 106 s before 0030, 64 s after. What was recomputed per participant took
48 s (`stats_participants` 35.1 s, `stats_quest_items` 2.6 s, `stats_item_swaps` 7.5 s, the lanes
of `stats_champion_lane_phase` 3 s of its 5.3 s); adding the 400 matches to the five tables takes
2.4 s, of which 1.5 s of `ANALYZE` that does not grow: about 2 ms per new match (4.3 s for 2,000).
Applying the composition traits when the aggregates are computed costs 6 s there
(`stats_team_traits` 0.9 s, `stats_champion_comp_traits` 1.3 → 4.1 s, `stats_choice_ally_traits`
3.3 → 5.8 s, `stats_choice_traits` 7.0 → 7.8 s): that part, like every materialized view, still
follows the number of matches kept. Every stats relation was compared with a database refreshed
by the code of 0029 after each step of a run on 4,000 to 7,300 matches (the migration, matches
added in batches, ranks changed, items imported again with other flags and back, a patch deleted,
a forced rebuild): the same rows throughout.

**Why the tables always hold what a recomputation of everything would** (the acceptance rule of
0030: on the same data, every stats view holds the rows the materialized views of 0029 would):

- a match is stored in one transaction and never updated afterwards (`insertParsedMatch` is the
  only writer of `matches`, `participants` and `participant_events`, and does nothing for a match
  id that exists): the rows of a match depend on its own rows and on the item flags of its patch,
  nothing else;
- the item flags are the one input that changes after the fact: the worker replaces the static
  data of a kept patch when Data Dragon publishes a new version of it (`upsertPatchStaticData`).
  Every row of a call is computed from the arrays read at its start, and a patch whose stored
  signature is not the one of those arrays is emptied first, in the same transaction: at each
  commit, the rows of a patch were computed with the flags of its stored signature. Only the flags
  count: a new version with the same items recomputes nothing;
- deletions cascade: `matches` → `stats_matches` → the four tables (patch cleanup deletes the
  patch, hence its matches). The matches of a call are locked before anything is computed, so a
  match cannot disappear between its rows and its record;
- a call that fails leaves nothing (one transaction); what the previous calls did stays, and the
  next refresh goes on from there. Two API processes cannot run it together (the refresh advisory
  lock), and if they did, the second would fail on the primary key of `stats_matches`, not
  compute twice;
- what does **not** depend on the match alone is not in these rows. The composition traits compare
  a team with percentiles over every team of the patch, through champion profiles averaged over
  the patch: both move with every match, so they are applied when the aggregates are computed
  (`stats_team_traits`, `stats_participant_traits`, below). The tier list rank is the player's
  current one, which changes without any new match: `stats_tierlist_participants` stays a
  materialized view, recomputed whole (it is one join of `participants` with `players`; kept as a
  table it would still have to be re-ranked in full by every refresh).

**Forcing a rebuild.** `refreshStats(db, { rebuild: true })` empties the tables
(`TRUNCATE stats_matches CASCADE`) and computes every stored match again, 20,000 per transaction,
then refreshes the views: a quarter longer than a refresh before 0030 (132 s against 106 s on
40,000 matches: 20,000 matches at a time through index lookups cost more per match than one pass
over everything). The served views keep their rows until they are refreshed from the rebuilt
tables. By hand, with the API running:

```sql
BEGIN;
SELECT pg_advisory_xact_lock(7316221905);  -- STATS_REFRESH_LOCK_KEY: waits for a refresh in progress
TRUNCATE stats_matches CASCADE;
COMMIT;
```

The next refresh that runs (the next tick after a match was stored) rebuilds everything. Never
truncate without the lock: a refresh in progress would compute the rest of its views from empty
tables. Deleting rows of `stats_matches` (one match, one patch) recomputes just those.

**A migration that changes what a row holds** (a new column, another build rule, another flag in
`pl_stats_item_flags`) must leave no row of the old rule behind. It takes the refresh lock as
above, replaces the functions, and then either

- empties the tables (`TRUNCATE stats_matches CASCADE`): the next refresh computes every match
  again (the time of a forced rebuild, once), and the served views keep their old rows until then; or
- rebuilds next to the old objects and swaps the names at the end, as 0026 and 0030 do, when the
  views must not serve the old rule a minute longer than the migration.

Changing only an aggregate (a materialized view) needs neither: the tables stay.

### Incremental aggregate tables (`0037_incremental_aggregates.sql`)

Seven aggregates are sums over the matches of something that depends on each match alone, so the
total over all matches is the total over the matches already counted plus the total over the new
ones. They were 47 % of a refresh recomputed whole (473 of 1,011 s at 833k matches, 2026-11-28;
`stats_choice_matchups` alone 206 s). They are ordinary tables now, with the names, columns and
keys of the materialized views they were (definitions in "Materialized views" below):

- `stats_champion_vs`, `stats_champion_with`, `stats_choice_matchups`, `stats_choice_duos`,
  `stats_champion_bans`: same name, columns and rows;
- `stats_choice_sums (patch, champion_id, position, kind, choice, games, wins, pos_sum, pos_count)`
  under the plain view `stats_choices` (`avg_pos = pos_sum::numeric / pos_count`, NULL when 0), and
  `stats_champion_lane_phase_sums (…, games, gold_10_sum, xp_10_sum, cs_10_sum, games_15,
  gold_15_sum, xp_15_sum, cs_15_sum)` under the plain view `stats_champion_lane_phase` (each average
  is its sum divided by `games`, or by `games_15` for minute 15). An average cannot be added to;
  Postgres computes `avg()` of an integer as the exact sum divided by the count in `numeric`, so
  dividing in `numeric` before the `float8` cast gives the same values, bit for bit.

Each has a primary key on the columns of the old unique index, the old secondary index
(`*_champion` on vs, with, lane phase sums), `patch REFERENCES patches ON DELETE CASCADE` (deleting a
patch deletes its rows) and `fillfactor = 80` (the hourly `games = games + …` updates stay on their
page, without touching the indexes).

```sql
-- Which computed matches are counted in the aggregate tables. A match that leaves stats_matches
-- (deleted, or its patch's items imported again) leaves this table too.
CREATE TABLE stats_aggregated_matches (
  match_id text PRIMARY KEY REFERENCES stats_matches ON DELETE CASCADE,
  patch    text NOT NULL                     -- index (patch)
);

-- How many matches of each patch the aggregate tables have counted, by additions only.
CREATE TABLE stats_aggregate_patches (
  patch   text PRIMARY KEY REFERENCES patches ON DELETE CASCADE,
  matches integer NOT NULL
);
```

**How a refresh fills them.** Right after `pl_stats_fill`, the refresh calls
`pl_stats_aggregate(max_matches)` (`aggregateBatchMatches`, 100,000 per call), one transaction per
call. A patch is **dirty** when it has no `stats_aggregate_patches` row, or when its `matches`
differs from its number of `stats_aggregated_matches` rows: additions raise both by the same amount
in the same transaction, and a deletion (items imported again, a rebuild, a manual delete) lowers
only the second. The disk guard is the exception (`0047_trimmed_matches_stay_counted.sql`): the
matches it trims were played, so the sums keep them, and `deleteOldestMatchesOfPatch` lowers
`matches` (here, in `stats_power_patches` and in `stats_item_wpa_patches`) by the bookkeeping rows that go with them, in the
same transaction: the trimmed patch stays clean and only receives its new matches. Until 0047 the
previous patch was dirty at every refresh while the disk was low: recomputed whole here, and
emptied again and again in the power sums, whose refresh of 2026-12-08 22:22 UTC never ended. A call takes one dirty patch if there is one, deletes its rows from the
seven tables and from `stats_aggregated_matches`, and adds all its computed matches again (its
count becomes their number); otherwise it adds up to `max_matches` computed matches not counted
yet (remakes included, so that they are not "new" forever; only the bans read them, and skip
them), with one `INSERT … ON CONFLICT DO UPDATE SET games = games + EXCLUDED.games, …` per table,
and raises the counts of their patches. The refresh stops at the first call that adds fewer new
matches than it may take, then analyzes the seven tables. The listed matches are locked
`FOR KEY SHARE` like in `pl_stats_fill` (one being deleted is skipped; a deletion waits for the
call and then makes the patch dirty). So the tables always equal a full recomputation, without
triggers. The bookkeeping starts empty after 0037 and after a forced rebuild (`TRUNCATE
stats_matches CASCADE` empties `stats_aggregated_matches`): every patch is then recomputed by the
next refresh, while requests keep reading the rows already there.

The `stats refreshed` log line has one duration per table (`stats_aggregated_matches`: listing and
counting the matches), plus `matchesAggregated` (new matches added) and `patchesReaggregated`
(patches recomputed whole). While the disk guard trims the previous patch, that patch is dirty at
every refresh and is recomputed hourly, until it is frozen: a frozen patch is never dirty, and its
matches are never added (0041, below).

A migration that changes what one of the seven counts replaces its statement in
`pl_stats_aggregate` and empties `stats_aggregate_patches` in the same transaction: every patch is
recomputed by the next refresh. Only an aggregate where each match's share depends on that match
alone belongs here (not the composition traits, not the tier list by current rank).

### Frozen patches (`0041_frozen_patches.sql`)

A patch older than the current one (`stats-patches.ts`: the newest kept patch with matches in the
refreshed stats) is **frozen** by the stats refresh 72 h after the current one was detected
(`DEFAULT_FREEZE_AFTER_HOURS`, `apps/api/src/stats/freeze.ts`): it no longer receives matches by
then, so its statistics no longer move. In one transaction, its rows of each of the 18 served views
below are copied into `<view>_frozen`, its games of the 15 days before the current patch's first
game go to `stats_experience_history`, and `patches.frozen_at` is set (never cleared). From then on
nothing of it is computed again, and the worker deletes its raw matches (docs/architecture.md,
disk guard), which takes its rows of the incremental tables and of the intermediate views with
them.

- **The 18 served views** (`STATS_FROZEN_VIEWS` of `apps/api/src/stats/refresh.ts`):
  `stats_champion_traits`, `stats_comp_thresholds`, `stats_champion_roles`,
  `stats_champion_comp_traits`, `stats_choice_traits`, `stats_shard_traits` (0046: stat shards per
  enemy trait, kind `shard`, choice `<row>:<shard id>`, created WITH NO DATA and filled by the next
  refresh, the first time without CONCURRENTLY; the API reads nothing from it before), `stats_choice_ally_traits`,
  `stats_patch_matches`, `stats_side_wins`, `stats_champion_mastery`, `stats_champion_game_length`,
  `stats_champion_experience`, `stats_item_swaps`, `stats_tierlist_roles`, `stats_tierlist_vs`,
  `stats_tierlist_with`, `stats_tierlist_bans`, `stats_tierlist_totals`. Each is three objects: the
  materialized view `<view>_live` (the definition below, refreshed by every refresh; the views that
  read it, such as `stats_team_comp` reading `stats_champion_traits_live`, follow it), the table
  `<view>_frozen` (same columns and indexes, `patch` references `patches` ON DELETE CASCADE) and
  the plain view `<view>` that requests read: the live rows of the patches that are not frozen,
  plus the frozen rows. Between a freeze and the next refresh the live view still holds the frozen
  patch's rows: the plain view leaves them out, so nothing is served twice.
- **The aggregate tables** of 0037 are not copied: `pl_stats_aggregate` skips frozen patches (never
  dirty, no new match added), and `pl_stats_fill` no longer computes their matches, so they keep the
  rows they had at the freeze once the matches are deleted. Same for the power curve sums of 0045
  (`pl_stats_power`) and the item WPA sums of 0048 (`pl_stats_item_wpa`).
- **The experience curve** reads across patches: a game's 14-day window reaches into the previous
  patch. `stats_experience_history (patch, puuid, champion_id, started_at)` (`patch` references
  `patches` ON DELETE CASCADE, no link to `players`) holds the frozen patch's non-remake games with a
  position of the 15 days before the current patch's first game (≈ 3 M rows for 16.22); rows older
  than that are dropped at each freeze. `stats_champion_experience_live` reads them instead of the
  frozen patches' raw participants, in the windows only (they are not counted themselves): the
  current patch's curve does not change when those participants are deleted.
  Its own games are the matches whose patch is one of those not frozen, written as
  `m.patch = ANY (ARRAY(SELECT id FROM patches WHERE frozen_at IS NULL))` (0054) and not as
  "no frozen patch has this id": with every stored match on the current patch and two patches
  frozen, the planner read the second form as "no match at all", planned the view for one game and
  hashed all the games in its parallel workers' shared memory, which they do not have (every
  refresh failed on this view from 2026-12-27 to the fix). A view that reads raw matches must not
  filter them with `NOT EXISTS` on `patches`; a test of `refresh.integration.test.ts` checks the
  planner's estimate in that state.

The time-dependent inputs of a frozen copy (the players' ranks for the tier list, the mastery rows)
are those of the freeze. A later change to what a served view computes recreates `<view>_live` and
`<view>` (and decides whether the existing frozen rows are still comparable); a new served view
gets the same three objects and joins `STATS_FROZEN_VIEWS`. Deleting a patch (the worker keeps the
newest and `STATS_FROZEN_PATCHES` frozen ones) deletes its frozen rows.

### Power curves (`0045_power_curves.sql`)

The sums behind the power curves (docs/architecture.md, Engine, power curves): each match's change
of win probability from minute t to t + 1, credited to every participant from its side, by a
champion-blind model of team gold and XP. Explains, never scores. Four objects:

```sql
-- The model, fitted offline (apps/api/scripts/fit-power-model.ts; 16.23, 807,935 matches).
-- WP(t) = 1 / (1 + exp(-z)), z = intercept + gold·g + xp·x + gold3·g³/100 + xp3·x³/100, with g and
-- x the blue − red team gold and XP at minute t in thousands (gold_by_minute[t + 1]); minute 0 =
-- intercept only. WP(t) = the outcome once the game is over (t > frames − 2, the last frame being
-- the partial minute of the end) and at t = 36.
CREATE TABLE stats_wp_model (
  minute    smallint PRIMARY KEY,           -- 0..35
  intercept float8 NOT NULL,
  gold      float8 NOT NULL,
  xp        float8 NOT NULL,
  gold3     float8 NOT NULL,
  xp3       float8 NOT NULL
);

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
) WITH (fillfactor = 80);          -- index (patch, champion_id, position)

-- Bookkeeping, as stats_aggregated_matches / stats_aggregate_patches.
CREATE TABLE stats_power_matches (
  match_id text PRIMARY KEY REFERENCES stats_matches ON DELETE CASCADE,
  patch    text NOT NULL                     -- index (patch)
);
CREATE TABLE stats_power_patches (
  patch   text PRIMARY KEY REFERENCES patches ON DELETE CASCADE,
  matches integer NOT NULL
);
```

**Axes.** On the minute axis every participant of a counted match adds one step at each x = t in
0..35 (after the end of the game its change is 0, but for the step where WP jumps to the outcome).
On the level axis a participant adds the step t at x = its level at minute t, derived from
`xp_by_minute[t + 1]` with Riot's cumulative XP thresholds (280, 660, … 18,360; `LEVEL_XP` of
`engine/power.ts`, `width_bucket` in SQL), for the steps of the game only
(t ≤ min(35, frames − 2)); the last one holds the jump to the outcome. Only matches whose ten
participants fill ten distinct (team, position) slots count (≈ 0.1 % do not); remakes never do.
Each participant-minute adds `round(ΔWP × 1e6)` as a bigint, so the sums over any batches equal a
full recomputation exactly. The level axis is stored but not served on 16.23 (unstable high
levels, see docs/architecture.md).

**How a refresh fills it.** Right after `pl_stats_aggregate`, the refresh calls
`pl_stats_power(max_matches)` (`powerBatchMatches`, 50,000 per call; one transaction per call)
until a call adds fewer matches than it may take, then analyzes `stats_champion_power_sums`. A
patch is **dirty** under the rule of `pl_stats_aggregate` (no `stats_power_patches` row, or a count
that differs from its `stats_power_matches` rows; matches trimmed by the disk guard are taken out
of the count, see above), with the same frozen-patch exclusions and the same `FOR KEY SHARE`
locking. A patch found dirty a second time in one refresh ends the step until the next refresh. Unlike the aggregates, a dirty patch is not recomputed in one call: the
call deletes its sums and its `stats_power_matches` rows and sets its count to 0, then adds up to
`max_matches` computed matches not counted yet, of any live patch, like every call (remakes and
incomplete matches are counted for nothing, so that they are not new forever). A whole live patch
(~1M matches, 360M participant-minutes) would not fit one call; in batches, the refresh fills it
over several calls (about 17 s per 10,000 synthetic matches on the test server). This happens on the
first refresh after 0045 (every live patch has no row), after a forced rebuild (`TRUNCATE
stats_matches CASCADE` empties `stats_power_matches`), and while the disk guard trims the previous
patch, until it is frozen. The `stats refreshed` log line has `matchesPowered` (matches added,
refills included), `patchesRepowered` (patches emptied to be added again) and the durations of
`stats_power_matches` (listing the matches and computing their changes of win probability) and
`stats_champion_power_sums` (adding them, and the analyze).

**Refit.** A migration that replaces the rows of `stats_wp_model` empties `stats_power_patches` in
the same transaction: every live patch is then dirty and filled again by the next refresh. Frozen
patches keep their sums (their raw matches are gone). It must empty `stats_item_wpa_patches`
too (below): its residuals come from the same model.

### Item win probability added (`0048_item_wpa_sums.sql`)

The sums behind the item scores of the build recommendations (docs/architecture.md, Engine, item
win probability added): for each completed item a champion+role buys, how much more often the
buyer's team won than the champion-blind model of `stats_wp_model` gave it when the item was
bought.

```sql
CREATE TABLE stats_item_wpa_sums (
  patch       text     NOT NULL REFERENCES patches ON DELETE CASCADE,
  position    text     NOT NULL,
  champion_id integer  NOT NULL,
  kind        text     NOT NULL,   -- 'item' | 'boots'
  stage       smallint NOT NULL,   -- 0..4, see below
  item_id     integer  NOT NULL,
  purchases   integer  NOT NULL,
  res_sum     bigint   NOT NULL,   -- Σ (buyer won ? 1 : 0) − p, millionths
  PRIMARY KEY (patch, position, champion_id, kind, stage, item_id)
) WITH (fillfactor = 80);          -- one champion+role is read through the primary key

-- Bookkeeping, as stats_power_matches / stats_power_patches.
CREATE TABLE stats_item_wpa_matches (
  match_id text PRIMARY KEY REFERENCES stats_matches ON DELETE CASCADE,
  patch    text NOT NULL                     -- index (patch)
);
CREATE TABLE stats_item_wpa_patches (
  patch   text PRIMARY KEY REFERENCES patches ON DELETE CASCADE,
  matches integer NOT NULL
);
```

**Purchases.** Those of the participant's build in `stats_participants`, so that the two never
disagree (same item flags of the patch, same undo rule): kind `item` = each of the first five
completed non-boots items (`core[1:5]`), `stage` = its place in that list (the distinct such items
completed before it, 0..4; a sixth one is not kept); kind `boots` = the first finished boots
(`boots`), `stage` = `least(boots_pos, 4)`. The time t of a purchase is that of the item's first
purchase not taken back by an undo (`pl_undone_purchases`), the event the build replay kept: a
purchase undone and bought again later counts at the later one, an item sold and bought again
counts once, at the first. Every purchase counts, whatever the item's popularity: the engine
derives per-stage baselines by summing over the items.

**Residual.** f = min(floor(t / 60,000 ms), frames − 2), at least 0 (frames = the match's most
per-minute frames; the last one is the partial minute of the end and is never used, nor any later
frame, and nothing is interpolated). g and x = the blue − red team gold and XP at frame f
(`gold_by_minute[f + 1]`, `xp_by_minute[f + 1]`) in thousands; z = the row `least(f, 35)` of
`stats_wp_model` as in `pl_stats_power` (intercept + gold·g + xp·x + gold3·g³/100 + xp3·x³/100);
p = 1 / (1 + e^−z) for team 100, its complement for team 200; r = (won ? 1 : 0) − p, added as
`round(r × 1e6)`. Exact integer sums: any batching equals a full recomputation. Counted matches
are those of the power curves (not a remake, ten participants in ten distinct (team, position)
slots).

**How a refresh fills it.** Right after `pl_stats_power`, the refresh calls
`pl_stats_item_wpa(max_matches)` (`itemWpaBatchMatches`, 50,000 per call; one transaction per call)
under exactly the rules of `pl_stats_power`: dirty patches (no row, or a count that differs from
its `stats_item_wpa_matches` rows; the disk guard lowers the count with the matches it trims) are
emptied and their matches added again as new ones, in batches; frozen patches are never touched;
the listed matches are locked `FOR KEY SHARE … SKIP LOCKED`; a patch emptied twice in one refresh
ends the step. A call lists the matches, reads their participants once for the frames, their
`stats_participants` and `participant_events` rows for the purchases, their participants again
for the gold and XP of the frames needed (one index lookup per match), and adds one row per cell
(`INSERT … ON CONFLICT DO UPDATE SET purchases = purchases + …`). The `stats refreshed` log line has
`matchesItemWpa` (matches added, refills included), `patchesItemWpaRefilled` and the durations of
`stats_item_wpa_matches` (listing and computing) and `stats_item_wpa_sums` (adding, and the
analyze). Measured read-only on production (16.23, 2026-12-10, while a refresh ran): 2,000 sampled
matches in 2.7 s with a warm cache (~750 matches/s), 20,000 in 55–63 s cold (310–360 matches/s,
participants read from disk), so ~1 h for the 1.19M matches of 16.23 (24 calls of 2–3 min).
Checked against the study's own replay on 261 matches of 16.23 (9,191 purchases): same purchases,
same stages, same frames but for games over 41 minutes (the study's export stopped at frame 40),
residuals within 0.0024 on average (its XP encoding and float16 storage).

### Draft pair model (`0049_draft_model.sql`)

The fitted draft pair models (docs/architecture.md, Engine, Draft pair model; not used for scoring
yet). Written only by `apps/api/scripts/fit-draft-model.ts --apply` (run daily by the API, see
`DRAFT_MODEL_REFIT_HOURS`), read by the API's `PairModelStore`
(`apps/api/src/services/pair-model.ts`). Not a statistic of the matches: no refresh reads or
writes it, and freezing a patch does not touch it.

```sql
CREATE TABLE draft_models (
  patch        text        NOT NULL,    -- no foreign key: outlives the patch (see below)
  seed         smallint    NOT NULL,    -- 1, 2, 3: the set's logits are averaged
  kind         text        NOT NULL CHECK (kind IN ('scratch', 'finetune')),
  base_patch   text,                    -- finetune: the patch of the set it started from
  games        integer     NOT NULL,    -- games of `patch` it was fitted on
  fitted_at    timestamptz NOT NULL,    -- the same for the rows of a set
  champion_ids smallint[]  NOT NULL,    -- Riot ids in the model's dense order (also in params)
  params       bytea       NOT NULL,    -- float32 parameters, ~4 MB (below)
  metrics      jsonb       NOT NULL,    -- {holdout: {games, constant, previous, finetune, scratch}, candidates, chosen, seconds}
  PRIMARY KEY (patch, seed),
  CHECK ((kind = 'finetune') = (base_patch IS NOT NULL))
);
```

A **set** is the rows of one patch, fitted together. `saveDraftModelSet`
(`packages/db/src/queries/draft-models.ts`) replaces its patch's rows and deletes the sets of every
patch but the two newest that have one, in one transaction: each patch keeps its latest set, and
the previous patch's set stays while the current one is refitted. It is what scores a new patch
until that patch has its own set, and what every refit of the new patch fine-tunes from, so it
must survive the deletion of its patch's raw matches (72 h after the next patch), its freeze and
the deletion of its `patches` row: hence no foreign key. `metrics.holdout` holds the held-out
log-loss (the latest day of games) of the candidates compared (`finetune`, `scratch`, null when
not a candidate), the earlier patch's set as is (`previous`) and a constant.

`params` (`apps/api/src/engine/pair-model/serialize.ts`), little-endian: `'PLPM'`, version 1, C,
rank, the number of non-zero sparse weights nnz; the C Riot champion ids; the games per champion +
role of the fit data (u32 [5C], the pick shares of the decomposition); then float32 side [4], b
[5C], U, P, Q [5C × rank], S, K [25 × rank]; then the non-zero sparse weights as u32 indexes into
the 35 × C × C tables and their float32 values. About 0.5 M non-zero weights, 4.2 MB per seed for
C = 173 (25 MB for two sets).

### Materialized views

`stats_participant_traits` is the plain view that gives a participant the columns it had as a
materialized view: every column of `stats_participants`, plus `enemy_traits` (the row of the other
team of its match in `stats_team_traits`: one row per team with the traits of its own composition
against the thresholds of its patch, recomputed by every refresh after `stats_comp_thresholds`)
and `ally_traits` (its own team's sums in `stats_team_comp` minus its own champion, against the
same thresholds). The aggregates that need a trait read it (`stats_champion_comp_traits`,
`stats_choice_ally_traits`; `stats_choice_traits` joins `stats_team_traits` itself), the others
read the table.

Definitions: `packages/db/migrations/0002_stats_views.sql` (traits, compositions, champion+role
baselines, pairwise vs/with, build choices), `0003_stats_bans.sql` (tier list ban rates),
`0006_tierlist_filters.sql` (tier list server/rank filters), `0007_support_quest_items.sql`,
`0008_deterministic_comp_traits.sql`, `0010_lane_phase.sql`, `0012_choice_ally_contexts.sql` and
`0015_items_done.sql`, `0016_side_wins.sql` (per platform since `0034_side_wins_per_platform.sql`), `0018_mastery_curve.sql` (pre-game masteries only since `0035_mastery_pre_game.sql`), `0040_experience_curve.sql` (`stats_champion_experience_live` since `0041_frozen_patches.sql`, which renamed every served view to `<view>_live`, see "Frozen patches"), `0019_game_length.sql`, `0022_item_swaps.sql` (all ten below), `0026_stats_on_participant_events.sql` (the per-participant queries on `participant_events`), `0029_tierlist_master_filter.sql` (the tier list views as they are now) and `0030_incremental_stats.sql`, which holds the current definition of the incremental tables, of the functions that fill them and of every view built on them (`stats_champion_roles`, `_comp_traits`, `stats_choice_traits`, `stats_choice_ally_traits`, `stats_item_swaps`: same names, columns, indexes and rows as before). The seven additive aggregates described in this section (`stats_champion_vs`, `_with`, `stats_choices`, `stats_choice_matchups`, `stats_choice_duos`, `stats_champion_lane_phase`, `stats_champion_bans`) are no longer materialized views since `0037_incremental_aggregates.sql` (see "Incremental aggregate tables" above): their rows are the same, and `pl_stats_aggregate` holds the queries that compute them.

**Builds from the participant's own row** (`0026_stats_on_participant_events.sql`). `stats_participants` (one row per participant of a non-remake match with a position: loadout, starter, early items, completed items in order, boots and their rank among the completed items, skill order; an incremental table since 0030, a materialized view recomputed by every refresh before) used to be 31 of the 43 minutes of a refresh at 442k matches: it joined, sorted and hashed the 105 million item events as sets (14 GB of temporary files), and the planner's estimate of those sets was wrong by eight orders of magnitude (one day it chose a nested loop between two of them: 33 hours). It now reads one `participant_events` row per participant and computes the build from that row alone, in two passes over its item arrays:

1. the purchases that were not undone (`pl_undone_purchases`: each undo of a purchase cancels the latest purchase of that item not cancelled yet; only called for a participant with an undo), each with what its item is on the match's patch. That gives the starter (purchases of the first 60 s, trinkets excluded), the positions of the first completed item and of the first completed boots, and the kept purchases sorted by item;
2. the first purchase of each item, in purchase order: early items (not completed, first bought after 60 s and before the first completed item), completed items (the first six are `core`), and how many of them came before the boots.

What an item is (completed, boots, consumable, trinket) comes from `items` on the match's patch, read once per call of `pl_stats_fill` into an array indexed by item id (`pl_stats_item_flags`), so that a lookup is a subscript and not a join. Nothing about the events is sorted, hashed or joined as a whole (the only join is each participant with its own events row, on the primary key), so the time is proportional to the number of participants and the plan no longer depends on estimates of derived sets. `pl_skill_max_order` and `pl_comp_traits` were rewritten at the same time without a query per call (same results): they were about a quarter of the old time. Since 0030 the same query (`pl_stats_fill_participants`) only runs for the matches that have no row yet.

Measured on synthetic matches with the events of production (24 item events and 15 skill points per participant; test server, one process, `work_mem` 64 MB), the refresh of `stats_participants` and the whole refresh: 21.5 s → 9.1 s and 50 s → 34 s at 8,000 matches; 109 s → 36 s and 210 s → 129 s at 40,000 (about 95 µs per participant, against 280 before on that data and 420 on production at 442k matches, where the old query spilled 14 GB). Every stats view holds the same rows before and after (compared row for row on both sets, with undos, undone sales, swaps, evolutions and unknown items among the events).

`stats_participant_choices` lists every build/rune/spell/skill choice of a participant as `(kind, choice, pos)`; `stats_choices`, `stats_choice_matchups` and `stats_choice_traits` aggregate it per champion + role, vs a lane opponent and vs an enemy composition trait; `stats_choice_duos` and `stats_choice_ally_traits` (items only) with a duo partner and with an ally composition trait.

**Results per side** (`0016_side_wins.sql`, per platform since `0034_side_wins_per_platform.sql`). `stats_side_wins (patch, platform, team_id, games, wins)`, unique `(patch, platform, team_id)`: matches won by each side (team 100 = blue, 200 = red), remakes excluded, from `match_teams` and `matches.platform`. Two rows per patch and platform; the side edge of the draft evaluation (the request's platform, or all of them summed).

**Mastery curve** (`0018_mastery_curve.sql`, rebuilt by `0035_mastery_pre_game.sql` and `0038_participant_pre_game_mastery.sql`). `stats_champion_mastery (patch, position, champion_id, bucket, games, wins)`, unique `(patch, position, champion_id, bucket)`: games and wins of each champion + role by the player's mastery points on the champion, in buckets 0–6 (`width_bucket` over the edges 5k / 20k / 50k / 100k / 200k / 500k: 0 = under 5k … 6 = 500k and more; mirrored by `ENGINE_CONFIG.mastery.bucketEdges`). Source: non-remake participants with a position, by `participants.pre_game_mastery_points` (the points of the player's mastery row when it was fetched before the game, copied when the match is stored), or else by the current `champion_masteries` row on puuid + champion when it was **fetched before the game**: `cm.last_played_at < m.started_at` (`last_played_at` is Riot's `lastPlayTime`, the end of the player's last game on the champion: within a minute of `started_at + duration_s` of that game on production). The points are the player's mastery when their masteries were last fetched, not at match time; until 0035 every row counted, but a row fetched after the game (the worker asks for it when it stores a first game on a champion) has points that include the game and later ones: a lost first game on a champion stays under 1,000 points (5.4 % of those slots won, against 43.6 % fetched before the game), and the curve was ~2.8× too steep. Participants without such points, or whose row was fetched after the game, are left out. Counting the current row alone decayed (30,656 participants of 16.22 against 551,967 of 16.23 on 2026-11-28, since each player's next fetch made their slot post-game); frozen points should cover about half of the slots of new matches (estimated on a 1 % sample of players). At most 7 rows per champion + role per patch; the mastery term of the picks. Its refresh took about 3 minutes at 300k matches per patch when `champion_masteries` held every champion of every player (10 GB); it now holds one row per (player, champion played).

**Experience curve** (`0040_experience_curve.sql`). `stats_champion_experience (patch, position, champion_id, bucket, games, wins)`, unique `(patch, position, champion_id, bucket)`, same columns and types as `stats_champion_mastery`: games and wins of each champion + role by the number of games the player has on the champion in the 14 days before the game (any patch, the game excluded), in buckets 0–6 (`width_bucket` over the edges 1 / 2 / 4 / 8 / 16 / 32: 0 = no game, 1 = one, 2 = 2–3, 3 = 4–7, 4 = 8–15, 5 = 16–31, 6 = 32 and more; mirrored by `ENGINE_CONFIG.experience.bucketEdges`, and the window by `EXPERIENCE_WINDOW_DAYS`: changing either needs a new migration rebuilding the view). Source: non-remake participants with a position of **listed players only** (`players.matches_synced_until IS NOT NULL`): the worker reads their match lists, so their stored history is nearly complete, while the other participants of a game only have a few random games stored, and comparing the two groups would measure who is listed (they also win more), not experience. The games of a frozen patch come from `stats_experience_history` (0041, "Frozen patches"). A window function over each player's games on a champion, about 55 s serial with hash joins at 835k matches, so it is refreshed with the other hash-join views. At most 7 rows per champion + role per patch; served to the picks only when the request has `experience` (desktop champion select).

**Results by game length** (`0019_game_length.sql`). `stats_champion_game_length (patch, position, champion_id, bucket, games, wins)`, unique `(patch, position, champion_id, bucket)`: games and wins of a champion + role by length of the match (`matches.duration_s`), bucket `0` = under 25 min (< 1500 s), `1` = 25 to under 32 min, `2` = 32 min or more (≥ 1920 s; mirrors `GAME_LENGTH_MINUTES` of the API contract). One pass over `stats_tierlist_participants`, participants without a position excluded. Served (the early / late profile of `GET /tierlist/champion` and `POST /recommendations/draft`); explains, never scores.

**Late-game swaps** (`0022_item_swaps.sql`). The completed item a champion + role sells once its build is full and the completed item it buys in its place:

```sql
-- Served. games = participants who made the swap (a pair counts once per participant);
-- minute_sum = sum of the game minutes (at_ms / 60000) of their first such sale.
stats_item_swaps (patch, position, champion_id, sold_item_id, bought_item_id, games, minute_sum)
-- unique (patch, position, champion_id, sold_item_id, bought_item_id)  → build
```

A swap is, for a participant of a non-remake match with a position: a sale (`'S'` in `participant_events.item_types`) of a completed item (`items.is_completed` on the match's patch, boots included) whose next event of that participant is the purchase (`'P'`) of another completed item at most 60 s later, that purchase not being undone right after (the event after it is not a `'U'` of the bought item), with at least 6 distinct completed items (boots included) purchased before the sale. A sale followed by its undo (`'u'`: 27 % of the sales of completed items) is a sale taken back and counts for nothing. On 8,000 matches the gap between the sale and the purchase has a median of 1.2 s and a 99th percentile of 34 s, and 1,200 of the 80,000 participants have a swap; without the 6-item rule most pairs are early boots changes and Mejai's sales. No `wins` column: players who can afford a swap are in long games they are winning, so the build shows the pair, its games and its average minute (`sum(minute_sum) / sum(games)` over the patches) and never a win rate. Unfiltered only.

The swaps of a participant are found once, when its match is first seen (`pl_stats_fill_swaps` → `stats_participant_swaps`, one row per participant and pair with the time of the first such sale): only the participants with a sale are looked into, each event with the two that follow it in the arrays, and whether the items are completed (a flag of the item array) and the items purchased before the sale are only looked up for the sales that pass the other rules. `stats_item_swaps` counts those rows: a few rows per champion + role per patch.

**Build stage of items** (`0015_items_done.sql`, kind `items_done`). One choice per participant: the number of completed items (`cardinality(stats_participants.core)`, 0–6, as text), in all five choice views (`stats_choice_duos` and `stats_choice_ally_traits` included). Players who complete more items win far more (≈ 37 % with one, 61 % with five on 16.22), so the build engine compares an item with the players who completed at least as many items as its usual slot (`avg_pos`, interpolated), not with every game. At most 7 rows per champion + role and per context.

**Ally contexts of items** (`0012_choice_ally_contexts.sql`). The items answering a game (which keep an item out of the late items a late-game swap may sell) also answer the user's own team: completed-item choices (kind `item` only, read from `stats_participants.core`: the rows of `stats_participant_choices` with kind `item`) with a duo partner and when the ally composition has a trait. The champion's totals in those contexts come from `stats_champion_with` and `stats_champion_comp_traits` (side `ally`).

```sql
-- Served. Duo partners only (DUO_ROLES: UTILITY<->BOTTOM, MIDDLE<->JUNGLE, TOP<->JUNGLE).
stats_choice_duos (patch, champion_id, position, partner_position, partner_id,
                   kind, choice, games, wins)          -- kind = 'item' (choice = item id) or 'items_done' (0015)
-- unique (patch, champion_id, position, partner_id, partner_position, kind, choice)  → build
-- Served. trait: one of stats_participant_traits.ally_traits (the composition of the 4 teammates).
stats_choice_ally_traits (patch, champion_id, position, trait, kind, choice, games, wins)
-- unique (patch, champion_id, position, trait, kind, choice)                          → build
```

Size: one row per (champion, role, partner, item) and per (champion, role, trait, item). A participant has one duo partner (two for junglers: 1.2 on average, vs 1.4 lane opponents in `stats_choice_matchups`) and ~1.75 ally traits (7 traits, each set for about a quarter of the teams), times ~3 completed items. The duo view is smaller than the item rows of `stats_choice_matchups`; the trait one is bounded by champions × roles × 7 traits × items (a few hundred thousand rows). Kept to kind `item` to keep the refresh short: these are only read by the items answering a game.

**Support quest upgrade** (`0007_support_quest_items.sql`, kind `quest_item`). The support item (World Atlas) is granted for free and upgrades itself through the quest: World Atlas → Runic Compass → Bounty of Worlds → the upgrade the player picks (Celestial Opposition, Dream Maker, Zaz'Zak's Realmspike, Solstice Sleigh, Bloodsong). The timeline only has `ITEM_DESTROYED` events for the first three; the picked upgrade almost never comes as `ITEM_PURCHASED`, and at 400 gold it is not a completed item. `stats_quest_items` (incremental table, one row per participant who had one) reads it from `final_items` (the first upgrade by slot), else from its last purchase in `participant_events` (sold before the end). Upgrades are recognised from Data Dragon, not by id: non-consumable, non-completed items tagged `GoldPer` that are built from an item and build into nothing (one of the item flags of `pl_stats_item_flags`).

**Deterministic composition traits** (`0008_deterministic_comp_traits.sql`). `stats_team_comp` sums the per-champion trait values of a team as `numeric` (exact, cast back to `float8`): float8 sums depended on the order rows reached the aggregate, so a team mean sitting on a `stats_comp_thresholds` percentile could switch traits between two refreshes of the same matches. The views built on it (`stats_comp_thresholds`, then `stats_participants` and everything derived from it; since 0030 `stats_team_traits` and the trait aggregates) are recreated unchanged otherwise. Also adds `stats_champion_with_champion (patch, champion_id, position)`, like `stats_champion_vs_champion`, for one champion's allies (`GET /tierlist/champion`).

**Lane phase** (`0010_lane_phase.sql`). The first reader of the per-minute frames (`gold_by_minute`, `xp_by_minute`, `cs_by_minute`; index 1 = minute 0, so minute 10 = index 11 and minute 15 = index 16):

```sql
-- Served. Lane opponents only: same position, and both enemy bot laners for BOTTOM / UTILITY.
stats_champion_lane_phase (patch, position, champion_id, enemy_position, enemy_id,
                           games,                                   -- matchups with frames at 10 min
                           gold_diff_10, xp_diff_10, cs_diff_10,    -- float8 averages, own − enemy
                           games_15,                                -- matchups with frames at 15 min
                           gold_diff_15, xp_diff_15, cs_diff_15)    -- NULL when games_15 = 0
-- unique (patch, position, enemy_id, enemy_position, champion_id)  → picks (candidates vs an enemy)
-- index  (patch, champion_id, position)                            → build, GET /tierlist/champion
```

TOP / JUNGLE / MIDDLE compare the two players (1v1). BOTTOM / UTILITY compare the bot lanes as a 2v2 (own + duo partner − enemy BOTTOM − enemy UTILITY): support gold alone says little about how the lane went; the rows vs the enemy ADC and vs the enemy support hold the same difference, each conditioned on that opponent. Remakes and participants without a position are excluded like everywhere; a lane counts only when both sides are complete (1 player, or 2 in the bot lane) and every player in it has the frame of that minute (shorter matches have shorter arrays), hence the separate `games_15`. Averages are exact `numeric` means cast to `float8`; patches are combined as `sum(avg × games) / sum(games)`. Each (match, lane) group holds both teams: since 0030 it is a row of `stats_lanes`, computed once when the match is first seen (`pl_stats_fill_lanes` reads the frames of `participants`), and the view only gives every own × enemy player pair of a lane the difference from its side. Unfiltered only: the tier list server/rank filters do not apply to it. The sums behind it (`stats_champion_lane_phase_sums`) have a second reader, the worker: storing a game of the ranked history, it reads the 15-minute sums of the game's champions over every patch held (`listLaneSums`, two passes over the table), for what each lane's matchup gives on average (`laneExpected`, Ranked history).

**Tier list filters** (`0006_tierlist_filters.sql`, last rebuilt by `0039_tierlist_lobby_rank.sql`):

```sql
-- rank_level = the match's level, the same for its ten participants: the rounded (halves up)
-- average of its players' levels, 3 CHALLENGER, 2 GRANDMASTER, 1 MASTER, 0 anything else
-- (Diamond, below, unknown), from players.solo_tier at refresh time (0039_tierlist_lobby_rank.sql;
-- each participant's own level from 0029_tierlist_master_filter.sql to 0039, which kept more
-- winners than losers). Filter "Master+" = rank_level >= 1, "Grandmaster+" = rank_level >= 2,
-- "Challenger only" = 3; "Diamond+" (default) and "all servers" read the unfiltered views.

-- Intermediate: one row per participant of a non-remake match (position may be NULL). Recomputed
-- whole by every refresh: the rank is the current one, and changes without any new match.
stats_tierlist_participants (patch, platform, rank_level, match_id, participant_id,
                             team_id, champion_id, position, win)           -- unique (match_id, participant_id)

-- Served, summed over the requested (platform, rank_level) segments at request time.
stats_tierlist_roles  (patch, platform, rank_level, position, champion_id, games, wins)
stats_tierlist_vs     (patch, platform, rank_level, position, champion_id,
                       enemy_position, enemy_id, games, wins)   -- lane opponents only (LANE_ROLES)
stats_tierlist_with   (patch, platform, rank_level, position, champion_id,
                       ally_position, ally_id, games, wins)     -- duo partners only (DUO_ROLES)
stats_tierlist_bans   (patch, platform, rank_level, champion_id,
                       participants)  -- counted participants whose match banned the champion
stats_tierlist_totals (patch, platform, rank_level, participants)  -- ban rate denominator
```

The segment of a vs/with row is the match's, shared by both players. Ban rates under filters are
weighted per counted participant (a match counts once per counted player in it), which is exactly
banned matches / matches since every counted match counts its ten participants.

## Not in the database

- **Your owned champions, your mastery, the live champion select, helper settings** (auto-apply toggle, API address): read from the League client by the desktop helper and kept on your machine. Your mastery points are sent with champion select picks requests (when "Rank picks for my mastery" is on) to compute the answer, and are not stored.
- **Recommendation results**: computed by the API from the tables above at request time (with in-memory caching, since data changes at most hourly).

## Size estimate

**Measured on production on 2026-11-23**, right after 0025–0028 and a `VACUUM FULL participants`: 453k matches in 10 GB (participants 3.2 GB, participant events 1.8 GB, stats views 3.6 GB of which `stats_participants` 1.7 GB, players 0.5 GB, bans 0.5 GB, masteries 0.4 GB) → **~22 KB/match**, down from 48 GB. A full stats refresh takes 22 min 44 s (44–46 min before; `stats_participants` 8.4 min instead of 26.6, `stats_champion_mastery` 6 s). The synthetic estimate below gave the same per-match figure. After 0030 (incremental per-participant tables), the same day at 477k matches: a full refresh takes 9 min 13 s, of which 7.6 s for the incremental step (9,322 matches, the remakes of both patches included) and the rest for the aggregate views (`stats_choice_matchups` 125 s, `stats_choices` 48 s, `stats_champion_comp_traits` 42 s, `stats_choice_traits` 42 s, `stats_tierlist_bans` 42 s); the migration itself took 17 min and left every stats view identical.

**The estimate made before the migration**: per match with indexes, from a synthetic database of 8,000 matches in the layout of 0028 (24 item events and 15 skill points per participant, as on production), the stats views excepted: participants ~7 KB, participant events ~4 KB, bans + teams + match ~1.5 KB, masteries ~0.7 KB (about 3 rows per match: one per (player, champion played)), plus ~9 KB of stats views (measured on production on 16.22, unchanged; `stats_participants` alone is ~4 KB) → **~22 KB/match**.

Before 0025–0028 it was ~62 KB/match plus ~8 GB of masteries whatever the number of matches (measured on 16.22, Nov 2026: item events ~26 KB and skill events ~16 KB per match — 46 KB and 16 KB on disk at 442k matches, with the space of the deleted `DESTROYED` rows —, participants ~12 KB, bans ~1 KB, stats views ~9 KB).

**Since 0030** the stats layer is about the same size: per match, `stats_participants` as a table without its two trait columns ~2.8 KB instead of ~3.8 KB, plus `stats_lanes` ~0.8 KB, `stats_team_traits` ~0.25 KB, `stats_matches` ~0.08 KB and `stats_participant_swaps` (a row for 1.5 % of the participants); `stats_quest_items` holds the same rows as before (measured on 40,000 synthetic matches: 900 MB before the migration, 917 MB after, of which 11 MB of swaps that synthetic matches have 15 times more of).

A full patch is ~300k matches (every Master+ player of the four servers over two weeks) → ~7 GB. Two full patches, at the end of a patch and before the older one is deleted → **~13 GB**, plus the players (~0.1 GB). The stats refresh also needs temporary space while it runs: `stats_participants` no longer does (it wrote 14 GB of temporary files at 442k matches); the hash joins and aggregates of the other views still spill to disk (a few GB, not measured since). The disk must hold both. There is no backup.

Low-priority enrichment volume: roughly 6–8 non-ladder players per match → tens of thousands of new players per region per patch, 2 requests each (mastery + rank), 1 since 0032 for the players whose rank the Diamond sweep or a check keeps fresh. At leftover budget this takes a few days to catch up after the first run, then keeps pace. Since 0027 a first stored game on a champion asks for the player's masteries again (about 3 new (player, champion) pairs per stored match on production at 442k matches, fewer once a player's usual champions are known): one more mastery request for a tracked player, a mastery + rank pair for the others, at the same priorities.

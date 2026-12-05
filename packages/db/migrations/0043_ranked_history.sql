-- Ranked history of the players who use the desktop app (app_users): their ranked solo/duo and
-- flex games from match-v5, with the ten players' figures. Tables of their own: the crawler's
-- matches / participants / players stay high-elo ladder data, which the stats read. A user's game
-- already stored by the crawler is fetched again into these tables.

CREATE TABLE history_matches (
  match_id     text PRIMARY KEY,                -- 'EUW1_1234567890'
  platform     platform NOT NULL,
  game_id      bigint NOT NULL,                 -- joins lobby_players: the ranks at the game
  queue_id     smallint NOT NULL CHECK (queue_id IN (420, 440)),
  started_at   timestamptz NOT NULL,
  duration_s   integer NOT NULL,
  game_version text NOT NULL,
  remake       boolean NOT NULL
);
CREATE UNIQUE INDEX history_matches_game_idx ON history_matches (platform, game_id);

CREATE TABLE history_participants (
  match_id       text NOT NULL REFERENCES history_matches ON DELETE CASCADE,
  participant_id smallint NOT NULL,             -- 1..10
  puuid          text NOT NULL,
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

-- Which stored games are in which user's history (two users of one game share its rows).
CREATE TABLE app_user_matches (
  puuid    text NOT NULL REFERENCES app_users ON DELETE CASCADE,
  match_id text NOT NULL REFERENCES history_matches ON DELETE CASCADE,
  PRIMARY KEY (puuid, match_id)
);
CREATE INDEX app_user_matches_match_idx ON app_user_matches (match_id);

ALTER TABLE app_users
  -- the next listing starts here (match-v5 startTime); NULL = never listed
  ADD COLUMN matches_synced_until timestamptz,
  -- the last 20 ranked games were listed (once, at registration)
  ADD COLUMN backfilled_at timestamptz,
  -- a listing is due (a game end, or a rank read that saw the counter move); NULL = none
  ADD COLUMN history_sync_at timestamptz,
  ADD COLUMN history_sync_tries smallint NOT NULL DEFAULT 0;
CREATE INDEX app_users_history_sync_idx ON app_users (platform, history_sync_at)
  WHERE history_sync_at IS NOT NULL OR backfilled_at IS NULL;

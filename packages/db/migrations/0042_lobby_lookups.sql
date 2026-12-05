-- Lobby lookups and rank snapshots: the desktop asks for the season record of the ten players of
-- the user's game (POST /lobby), and the ranks of the players who use the desktop app are kept
-- over time. Tables of their own: nothing here writes players, ladder_entries, matches or
-- participants, which the stats read (players.solo_* is only read, for a recent rank).

-- Players who use the desktop app: their rank is polled and their ranked history kept. A Riot ID
-- becomes a row only once its lookup found it in a Summoner's Rift game (spectator-v5), so an
-- imitator of the app can only register someone who is playing at that moment. Public by Riot ID.
CREATE TABLE app_users (
  puuid             text PRIMARY KEY,          -- Riot API puuid (from account-v1, not the client's)
  platform          platform NOT NULL,
  game_name         text NOT NULL,
  tag_line          text NOT NULL,
  registered_at     timestamptz NOT NULL DEFAULT now(),
  last_active_at    timestamptz NOT NULL DEFAULT now(),  -- last desktop request
  next_rank_poll_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX app_users_riot_id_idx
  ON app_users (platform, lower(game_name), lower(tag_line));
CREATE INDEX app_users_rank_poll_idx ON app_users (platform, next_rank_poll_at);

-- One row per (player, queue) each time the rank changed, and at each game start / end.
CREATE TABLE rank_snapshots (
  puuid      text NOT NULL REFERENCES app_users ON DELETE CASCADE,
  queue      smallint NOT NULL CHECK (queue IN (420, 440)),  -- 420 solo/duo, 440 flex
  taken_at   timestamptz NOT NULL,             -- when Riot's answer arrived
  tier       solo_tier,                        -- NULL = unranked / placements
  division   smallint,                         -- 1..4, NULL for Master+
  lp         integer,
  wins       integer NOT NULL,
  losses     integer NOT NULL,
  source     text NOT NULL CHECK (source IN ('poll', 'game_start', 'game_end')),
  PRIMARY KEY (puuid, queue, taken_at)
);

-- A lobby the desktop asked about (one per platform + game id), asked by the Riot ID it carries.
-- That Riot ID is not registered until the lookup finds it in a Summoner's Rift game.
CREATE TABLE lobby_lookups (
  platform     platform NOT NULL,
  game_id      bigint NOT NULL,
  game_name    text NOT NULL,                    -- the requester's Riot ID, as the desktop sent it
  tag_line     text NOT NULL,
  requester    text,                             -- their Riot API puuid, once known (no foreign key: not registered yet)
  ip_hash      text,                             -- keyed hash of the IP that asked: new Riot IDs per IP a day
  queue_id     integer,                          -- from spectator
  status       text NOT NULL DEFAULT 'finding'
    CHECK (status IN ('finding', 'found', 'done', 'not_found', 'failed')),
  attempts     smallint NOT NULL DEFAULT 0,
  last_error   text,
  requested_at timestamptz NOT NULL DEFAULT now(),
  next_try_at  timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (platform, game_id)
);
CREATE INDEX lobby_lookups_due_idx
  ON lobby_lookups (platform, next_try_at) WHERE status IN ('finding', 'found');
CREATE INDEX lobby_lookups_ip_idx ON lobby_lookups (ip_hash, requested_at) WHERE ip_hash IS NOT NULL;
CREATE INDEX lobby_lookups_requested_at_idx ON lobby_lookups (requested_at);

-- The players of a found lobby as they were at the start of the game (bots and hidden players
-- left out): the lobby view's answer and the ranks a ranked history shows.
CREATE TABLE lobby_players (
  platform      platform NOT NULL,
  game_id       bigint NOT NULL,
  puuid         text NOT NULL,
  team_id       smallint NOT NULL,              -- 100 / 200
  champion_id   smallint NOT NULL,
  game_name     text,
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
  fetched_at    timestamptz,                    -- NULL = not read yet
  rank_failed   boolean NOT NULL DEFAULT false, -- Riot refused this player's rank (fetched_at set)
  -- POST /games/ended of a registered user of the game: their rank is read again until the game
  -- is counted (+60 s, +3 min, +10 min)
  end_requested_at  timestamptz,
  end_checks        smallint NOT NULL DEFAULT 0,
  next_end_check_at timestamptz,
  PRIMARY KEY (platform, game_id, puuid),
  FOREIGN KEY (platform, game_id) REFERENCES lobby_lookups ON DELETE CASCADE
);
CREATE INDEX lobby_players_end_check_idx
  ON lobby_players (platform, next_end_check_at) WHERE next_end_check_at IS NOT NULL;

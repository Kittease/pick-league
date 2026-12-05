-- The ranked history from the moment the History tab opens: the desktop registers the account
-- logged into the League client (POST /history/register) without waiting for a game, and the
-- whole current season is listed in the background after the last 20 games. Tables of their own,
-- like 0042 / 0043: nothing here writes players, ladder_entries, matches or participants.

-- A Riot ID the desktop asked to register (its History tab opened): the worker resolves it
-- (account-v1), registers it in app_users and reads its rank. One row per Riot ID, deleted a day
-- after it was asked; its keyed IP hash counts, with the lobby lookups', the new Riot IDs an IP
-- brings in a day.
CREATE TABLE history_registrations (
  platform     platform NOT NULL,
  game_name    text NOT NULL,                 -- as the desktop sent it
  tag_line     text NOT NULL,
  ip_hash      text,                          -- keyed hash of the IP that asked
  status       text NOT NULL DEFAULT 'pending'
    CHECK (status IN ('pending', 'registered', 'failed')),
  attempts     smallint NOT NULL DEFAULT 0,   -- errors so far (5 at most)
  last_error   text,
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

-- The rank read right after a registration is a snapshot of its own.
ALTER TABLE rank_snapshots DROP CONSTRAINT rank_snapshots_source_check;
ALTER TABLE rank_snapshots ADD CONSTRAINT rank_snapshots_source_check
  CHECK (source IN ('poll', 'game_start', 'game_end', 'register'));

ALTER TABLE app_users
  -- the last POST /history/register that made a rank poll and a listing due (once per 5 min)
  ADD COLUMN refresh_asked_at timestamptz,
  -- the listing due follows a counted game: made again when it finds no new game
  ADD COLUMN history_expects_game boolean NOT NULL DEFAULT false,
  -- the season backfill: the next page starts at this match-v5 `start` (from the newest game)
  ADD COLUMN season_offset integer NOT NULL DEFAULT 0,
  -- the season's ranked games are stored, or the backfill ended (empty page, cap, given up)
  ADD COLUMN season_done_at timestamptz,
  -- the next page is due then (NULL: right after the first 20 games); error retries
  ADD COLUMN season_next_at timestamptz,
  -- a history page reached the end of the stored games: the next page at a higher priority
  ADD COLUMN season_asked_at timestamptz,
  ADD COLUMN season_tries smallint NOT NULL DEFAULT 0;
CREATE INDEX app_users_season_idx ON app_users (platform, season_next_at)
  WHERE season_done_at IS NULL;

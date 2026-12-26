-- The champion stats of the ranked history (GET /history/.../champions): each player's lane, the
-- control wards they bought and the masteries of the app's users.

ALTER TABLE history_participants
  ADD COLUMN position "position",             -- teamPosition; NULL = Riot could not tell, or not read yet
  ADD COLUMN control_wards_bought smallint;   -- visionWardsBoughtInGame; NULL = not read yet

-- The games stored before these columns are fetched once more, in the background.
ALTER TABLE history_matches
  ADD COLUMN refetch_at timestamptz,          -- due then; NULL = nothing to read again
  ADD COLUMN refetch_tries smallint NOT NULL DEFAULT 0;
UPDATE history_matches SET refetch_at = now();
CREATE INDEX history_matches_refetch_idx ON history_matches (platform, refetch_at)
  WHERE refetch_at IS NOT NULL;

ALTER TABLE app_users
  -- champion-mastery-v4 after the last listing: [{"championId", "level", "points"}]; NULL = never read
  ADD COLUMN masteries jsonb;

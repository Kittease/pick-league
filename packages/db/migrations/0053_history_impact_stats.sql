-- The impact score of the ranked history: what it reads of each player beyond the figures the
-- view shows (challenges, the timeline at 15 minutes, the part taken in each epic monster, what
-- the lane's matchup gives on average), kept as read so that the formula can change later.
ALTER TABLE history_participants
  ADD COLUMN impact_stats jsonb;              -- HistoryImpactStats; NULL = not read yet, or Riot did not send them

-- Every stored game is fetched once more, in the background.
UPDATE history_matches SET refetch_at = now(), refetch_tries = 0;

-- The worker's error texts named the Riot ID of a failed account lookup (the request path
-- `by-riot-id/{gameName}/{tagLine}`): it now redacts it like a puuid. This scrubs the texts
-- already stored, which GET /stats/status serves publicly (last_error) or keeps for ever (error).
-- Everything up to the next whitespace goes, since a Riot ID may hold `)`: an old message loses
-- the `)` that closed its request path, which does not matter.
UPDATE worker_runs
SET error = regexp_replace(error, '(by-riot-id/)[^[:space:]]+', '\1<riot-id>', 'g')
WHERE error LIKE '%by-riot-id/%';

UPDATE worker_status
SET last_error = regexp_replace(last_error, '(by-riot-id/)[^[:space:]]+', '\1<riot-id>', 'g')
WHERE last_error LIKE '%by-riot-id/%';

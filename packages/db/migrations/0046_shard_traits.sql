-- Stat shards against the enemy team's composition traits (tenacity against crowd control…), for
-- the rune page heatmap and the shards adapted to the game. Shaped like stats_choice_traits
-- (kind 'shard', choice '<row>:<shard id>', row 0 offense, 1 flex, 2 defense) so the build engine
-- reads both the same way; a view of its own so that stats_choice_traits is not rebuilt here.
--
-- WITH NO DATA, so this migration stays fast (filling it reads every participant of the live
-- patches, ~3 min on 16.23): the next stats refresh fills it, without CONCURRENTLY the first time
-- (refresh.ts), and the API reads nothing from it until then (repository.ts).
--
-- Served like the views of 0041_frozen_patches.sql: stats_shard_traits over the live view and the
-- copied rows of the frozen patches.

-- No stats refresh while this runs (STATS_REFRESH_LOCK_KEY of apps/api/src/stats/refresh.ts).
SELECT pg_advisory_xact_lock(7316221905);

CREATE MATERIALIZED VIEW stats_shard_traits_live AS
SELECT sp.patch, sp.champion_id, sp.position, t.trait, 'shard'::text AS kind,
       (s.ord - 1)::text || ':' || s.id AS choice,
       count(*)::int AS games, count(*) FILTER (WHERE sp.win)::int AS wins
FROM stats_participants sp
JOIN stats_team_traits et ON et.match_id = sp.match_id AND et.team_id <> sp.team_id
CROSS JOIN LATERAL unnest(et.traits) AS t(trait)
CROSS JOIN LATERAL unnest(string_to_array(split_part(sp.rune_page, '|', 4), ','))
  WITH ORDINALITY AS s(id, ord)
WHERE sp.rune_page IS NOT NULL AND s.id <> ''
GROUP BY sp.patch, sp.champion_id, sp.position, t.trait, s.ord, s.id
WITH NO DATA;
CREATE UNIQUE INDEX stats_shard_traits_pk
  ON stats_shard_traits_live (patch, champion_id, position, trait, kind, choice);

CREATE TABLE stats_shard_traits_frozen AS SELECT * FROM stats_shard_traits_live WITH NO DATA;
CREATE UNIQUE INDEX stats_shard_traits_pk_frozen
  ON stats_shard_traits_frozen (patch, champion_id, position, trait, kind, choice);
ALTER TABLE stats_shard_traits_frozen
  ADD FOREIGN KEY (patch) REFERENCES patches ON DELETE CASCADE;

CREATE VIEW stats_shard_traits AS
SELECT * FROM stats_shard_traits_live l
WHERE NOT EXISTS (SELECT 1 FROM patches f WHERE f.id = l.patch AND f.frozen_at IS NOT NULL)
UNION ALL SELECT * FROM stats_shard_traits_frozen;

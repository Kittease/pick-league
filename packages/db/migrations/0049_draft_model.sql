-- Draft pair model (docs/architecture.md, Engine, Draft pair model): a low-rank pair model of
-- P(blue wins) from the ten champions of a draft, fitted in TypeScript by
-- apps/api/scripts/fit-draft-model.ts (refitted daily by the API, after a stats refresh). Not used
-- for scoring yet.
--
-- A set = three models of one patch (seeds 1, 2, 3, whose logits are averaged), fitted from scratch
-- or fine-tuned from the stored set of the previous patch. One row per seed. Kept: the latest set of
-- each of the two newest patches that have one (saving a set replaces its patch's rows and deletes
-- the older patches' in the same transaction, packages/db/src/queries/draft-models.ts). The
-- previous patch's set is what scores a new patch until it has its own, and what every refit of
-- the new patch fine-tunes from: it must outlive that patch's raw matches (deleted 72 h after the
-- next patch appears) and its freeze, and even its `patches` row, so `patch` has no foreign key.
--
-- params: the model's parameters as float32, little-endian (apps/api/src/engine/pair-model/
-- serialize.ts): the dense arrays whole, the sparse pair tables as their non-zero entries
-- (~0.5 M), the champion list and the games per champion + role of the fit data. ~4 MB a row.
CREATE TABLE draft_models (
  patch        text        NOT NULL,
  seed         smallint    NOT NULL,
  kind         text        NOT NULL CHECK (kind IN ('scratch', 'finetune')),
  base_patch   text,                    -- finetune: the patch of the set it started from
  games        integer     NOT NULL,    -- games of `patch` it was fitted on
  fitted_at    timestamptz NOT NULL,    -- the same for the three rows of a set
  champion_ids smallint[]  NOT NULL,    -- Riot ids in the model's dense order (also in params)
  params       bytea       NOT NULL,
  metrics      jsonb       NOT NULL,    -- held-out log-loss of the candidates compared (the set's)
  PRIMARY KEY (patch, seed),
  CHECK ((kind = 'finetune') = (base_patch IS NOT NULL))
);

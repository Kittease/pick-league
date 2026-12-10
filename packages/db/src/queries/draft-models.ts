import { type PatchId, sortPatchesDesc } from '@pick-league/shared';
import { inTransaction, type Queryable } from '../client.ts';

/** Fitted from scratch, or fine-tuned from the previous patch's stored set. */
export type DraftModelKind = 'scratch' | 'finetune';

/** One seed of a set (`draft_models`, 0049_draft_model.sql). */
export interface DraftModelSeed {
  seed: number;
  /** Riot champion ids in the model's dense order. */
  championIds: number[];
  /** Serialised parameters (apps/api/src/engine/pair-model/serialize.ts). */
  params: Uint8Array;
}

/** The three models of a patch, fitted together. */
export interface DraftModelSet {
  patch: PatchId;
  kind: DraftModelKind;
  /** finetune: the patch of the set it started from. */
  basePatch: PatchId | null;
  games: number;
  fittedAt: Date;
  metrics: Record<string, unknown>;
  models: DraftModelSeed[];
}

/** A stored set without its parameters. */
export type DraftModelSetInfo = Omit<DraftModelSet, 'models'> & { seeds: number[] };

/** Patches whose latest set is kept: the newest two that have one. */
export const DRAFT_MODEL_PATCHES_KEPT = 2;

/**
 * Stores a set: replaces the rows of its patch, then deletes the sets of every patch but the
 * `DRAFT_MODEL_PATCHES_KEPT` newest ones that have a set, in one transaction.
 */
export async function saveDraftModelSet(q: Queryable, set: DraftModelSet): Promise<void> {
  await inTransaction(q, async (tx) => {
    await tx`DELETE FROM draft_models WHERE patch = ${set.patch}`;
    for (const m of set.models) {
      await tx`
        INSERT INTO draft_models
          (patch, seed, kind, base_patch, games, fitted_at, champion_ids, params, metrics)
        VALUES (${set.patch}, ${m.seed}, ${set.kind}, ${set.basePatch}, ${set.games},
                ${set.fittedAt}, ${m.championIds}::smallint[], ${Buffer.from(m.params.buffer, m.params.byteOffset, m.params.byteLength)},
                ${tx.json(set.metrics as Parameters<typeof tx.json>[0])})`;
    }
    const rows = await tx<{ patch: string }[]>`SELECT DISTINCT patch FROM draft_models`;
    const drop = sortPatchesDesc(rows.map((r) => r.patch)).slice(DRAFT_MODEL_PATCHES_KEPT);
    if (drop.length > 0) await tx`DELETE FROM draft_models WHERE patch = ANY(${drop}::text[])`;
  });
}

/** The stored sets without their parameters, newest patch first. */
export async function listDraftModelSets(q: Queryable): Promise<DraftModelSetInfo[]> {
  const rows = await q<
    {
      patch: string;
      kind: DraftModelKind;
      base_patch: string | null;
      games: number;
      fitted_at: Date;
      metrics: Record<string, unknown>;
      seeds: number[];
    }[]
  >`
    SELECT patch, min(kind) AS kind, min(base_patch) AS base_patch, min(games) AS games,
           max(fitted_at) AS fitted_at, (array_agg(metrics))[1] AS metrics,
           array_agg(seed::int ORDER BY seed) AS seeds
    FROM draft_models GROUP BY patch`;
  const byPatch = new Map(rows.map((r) => [r.patch, r]));
  return sortPatchesDesc(rows.map((r) => r.patch)).map((p) => {
    const r = byPatch.get(p) as (typeof rows)[number];
    return {
      patch: r.patch,
      kind: r.kind,
      basePatch: r.base_patch,
      games: r.games,
      fittedAt: r.fitted_at,
      metrics: r.metrics,
      seeds: r.seeds,
    };
  });
}

/** The stored set of `patch`, or null. */
export async function loadDraftModelSet(
  q: Queryable,
  patch: PatchId,
): Promise<DraftModelSet | null> {
  const rows = await q<
    {
      seed: number;
      kind: DraftModelKind;
      base_patch: string | null;
      games: number;
      fitted_at: Date;
      champion_ids: number[];
      params: Uint8Array;
      metrics: Record<string, unknown>;
    }[]
  >`
    SELECT seed, kind, base_patch, games, fitted_at, champion_ids, params, metrics
    FROM draft_models WHERE patch = ${patch} ORDER BY seed`;
  const first = rows[0];
  if (!first) return null;
  return {
    patch,
    kind: first.kind,
    basePatch: first.base_patch,
    games: first.games,
    fittedAt: first.fitted_at,
    metrics: first.metrics,
    models: rows.map((r) => ({
      seed: r.seed,
      championIds: r.champion_ids.map(Number),
      params: new Uint8Array(r.params),
    })),
  };
}

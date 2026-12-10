/**
 * The draft pair models in memory (docs/architecture.md, Engine, Draft pair model): the stored
 * set of each patch that has one (draft_models keeps two), as the decomposition of the average of
 * its three seeds. `reload` reads the list of sets and loads only the sets fitted since the last
 * load. `currentPairModel` gives the engine the model that scores picks and drafts (http/app.ts,
 * `draftModel`).
 */
import {
  type DraftModelKind,
  type DraftModelSet,
  listDraftModelSets,
  loadDraftModelSet,
  type Queryable,
} from '@pick-league/db';
import { comparePatches, type PatchId } from '@pick-league/shared';
import type { PairModelDecomposition } from '../engine/pair-model/index.ts';
import { setDecomposition } from '../stats/draft-model-job.ts';

export interface PairModelSnapshot {
  /** The patch the model was fitted on. */
  patch: PatchId;
  kind: DraftModelKind;
  games: number;
  fittedAt: Date;
  /** The average of the set's seeds. */
  model: PairModelDecomposition;
}

export interface CurrentPairModel extends PairModelSnapshot {
  /** True when this is an earlier patch's model applied as is (the asked patch has none yet). */
  previousPatch: boolean;
}

export class PairModelStore {
  private sets = new Map<PatchId, PairModelSnapshot>();
  private loading: Promise<void> | null = null;

  constructor(
    private readonly db: Queryable,
    private readonly log?: (msg: string, fields?: Record<string, unknown>) => void,
  ) {}

  /** Loads the sets stored since the last call (one at a time; a call during a load waits for it). */
  reload(): Promise<void> {
    if (this.loading) return this.loading;
    this.loading = this.load().finally(() => {
      this.loading = null;
    });
    return this.loading;
  }

  private async load(): Promise<void> {
    const listed = await listDraftModelSets(this.db);
    const next = new Map<PatchId, PairModelSnapshot>();
    for (const info of listed) {
      const have = this.sets.get(info.patch);
      if (have && have.fittedAt.getTime() === info.fittedAt.getTime()) {
        next.set(info.patch, have);
        continue;
      }
      const set: DraftModelSet | null = await loadDraftModelSet(this.db, info.patch);
      if (!set || set.models.length === 0) continue;
      next.set(info.patch, {
        patch: set.patch,
        kind: set.kind,
        games: set.games,
        fittedAt: set.fittedAt,
        model: setDecomposition(set),
      });
      this.log?.('draft model loaded', {
        patch: set.patch,
        kind: set.kind,
        games: set.games,
        seeds: set.models.length,
        fittedAt: set.fittedAt.toISOString(),
      });
    }
    this.sets = next;
  }

  /**
   * The model for drafts of `patch`: its own set, else the newest set of an earlier patch applied
   * as is (the specification's patch change: better than the engine's statistics on a young
   * patch), else null (the engine's statistics).
   */
  currentPairModel(patch: PatchId): CurrentPairModel | null {
    const own = this.sets.get(patch);
    if (own) return { ...own, previousPatch: false };
    let best: PairModelSnapshot | null = null;
    for (const s of this.sets.values()) {
      if (
        comparePatches(s.patch, patch) < 0 &&
        (!best || comparePatches(s.patch, best.patch) > 0)
      ) {
        best = s;
      }
    }
    return best ? { ...best, previousPatch: true } : null;
  }
}

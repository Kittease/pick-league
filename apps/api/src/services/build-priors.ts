/**
 * The sums behind the build's cross-champion priors (`engine/priors.ts`), per patch, held by the
 * API process. Loading them takes seconds to tens of seconds (every rune page row of a patch), so
 * a request never loads them: it reads what is here, and a patch without sums yet contributes
 * nothing (scores shrink toward 0 for it). They are (re)loaded in the background at start-up and
 * after each stats refresh; a frozen patch's sums cannot change, so they are loaded once.
 */
import { listUnfrozenPatchIds, type Queryable } from '@pick-league/db';
import type { PatchId } from '@pick-league/shared';
import type { PriorSum } from '../engine/priors.ts';
import * as repo from '../stats/repository.ts';
import { patchContext } from './recommendations.ts';

export interface PriorSource {
  /** The patches the builds use now, and which of them are frozen. */
  patches(): Promise<{ patches: readonly PatchId[]; frozen: ReadonlySet<PatchId> }>;
  load(patch: PatchId): Promise<PriorSum[]>;
}

/** The stats' current and previous patches, and their sums from `stats_choices`. */
export function dbPriorSource(q: Queryable): PriorSource {
  return {
    async patches() {
      const [ctx, unfrozen] = await Promise.all([patchContext(q), listUnfrozenPatchIds(q)]);
      return {
        patches: ctx.patches,
        frozen: new Set(ctx.patches.filter((p) => !unfrozen.includes(p))),
      };
    },
    load: (patch) => repo.loadChoicePriorSums(q, patch),
  };
}

export class BuildPriors {
  private readonly sums = new Map<PatchId, readonly PriorSum[]>();
  /** Frozen patches whose sums are loaded: never loaded again. */
  private readonly done = new Set<PatchId>();
  private running: Promise<void> | null = null;
  private again = false;

  constructor(
    private readonly source: PriorSource,
    private readonly onError: (err: unknown, patch: PatchId | null) => void = () => {},
  ) {}

  /** The sums of `patch` as last loaded, undefined before the first successful load. */
  get(patch: PatchId): readonly PriorSum[] | undefined {
    return this.sums.get(patch);
  }

  /**
   * Reloads in the background. One load at a time: asked during one, it runs once more after it
   * (the stats changed meanwhile). Resolves when no reload is left; never rejects.
   */
  reload(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.loadOnce();
      } while (this.again);
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async loadOnce(): Promise<void> {
    let inUse: Awaited<ReturnType<PriorSource['patches']>>;
    try {
      inUse = await this.source.patches();
    } catch (err) {
      this.onError(err, null);
      return;
    }
    for (const patch of inUse.patches) {
      if (this.done.has(patch)) continue;
      try {
        const sums = await this.source.load(patch);
        this.sums.set(patch, sums);
        if (inUse.frozen.has(patch)) this.done.add(patch);
      } catch (err) {
        // The previous sums (if any) stay.
        this.onError(err, patch);
      }
    }
    // Patches no longer used (deleted, or past the previous one) are let go.
    for (const patch of [...this.sums.keys()]) {
      if (!inUse.patches.includes(patch)) {
        this.sums.delete(patch);
        this.done.delete(patch);
      }
    }
  }
}

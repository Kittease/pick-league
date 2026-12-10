/**
 * Cross-champion priors of the rune and spell scores. A choice's score is its raw win-rate delta
 * (vs the other choices of its slot) shrunk toward `mu`, the same choice's games-weighted mean
 * delta over every champion + role of the patch, instead of toward 0:
 * `score = (n · rawDelta + k · mu) / (n + k)`. On 16.23 (held out by time) this kept the gain of
 * shrinking toward 0 and made the scores much more stable between two halves of the games
 * (split-half correlation: shards 0.96 vs 0.72, keystones 0.57 vs 0.39, spells 0.57 vs 0.44,
 * minor runes 0.50 vs 0.32).
 */
import { shrink } from './math.ts';

/**
 * Slots with a prior, each compared with its own group of games (the group the engine compares
 * the choice with): `keystone` (keystone id, vs every page of the champion + role), `minor`
 * (primary minor rune id, vs the pages of its keystone), `secondaryTree` (tree id, vs the pages of
 * the keystone), `secondaryPage` (`<tree>|<rune>,<rune>`, vs the pages of the keystone),
 * `secondaryRune` (rune id, vs the pages of the keystone with that secondary tree), `shard`
 * (`<row>:<shard id>`, row 0–2, vs every page) and `spells` (the pair as stored, vs every game).
 */
export type PriorSlot =
  | 'keystone'
  | 'minor'
  | 'secondaryTree'
  | 'secondaryPage'
  | 'secondaryRune'
  | 'shard'
  | 'spells';

/** One patch's sums for a choice: Σ games × (its win rate − its group's), and Σ games. */
export interface PriorSum {
  slot: PriorSlot;
  option: string;
  deltaSum: number;
  games: number;
}

/** `mu` of a slot's choice (0 when unknown: shrunk toward 0 as before). */
export type PriorLookup = (slot: PriorSlot, option: string) => number;

export const NO_PRIOR: PriorLookup = () => 0;

/**
 * The priors of a request from each patch's sums, each patch weighted like the champion's own
 * rows (`weight` 1 for the current patch, the previous patch's build weight otherwise).
 */
export function combinePriors(
  patches: readonly { weight: number; sums: readonly PriorSum[] }[],
): PriorLookup {
  const acc = new Map<string, { deltaSum: number; games: number }>();
  for (const { weight, sums } of patches) {
    if (weight <= 0) continue;
    for (const s of sums) {
      const key = `${s.slot}|${s.option}`;
      const seen = acc.get(key) ?? { deltaSum: 0, games: 0 };
      acc.set(key, {
        deltaSum: seen.deltaSum + weight * s.deltaSum,
        games: seen.games + weight * s.games,
      });
    }
  }
  const mu = new Map<string, number>();
  for (const [key, a] of acc) if (a.games > 0) mu.set(key, a.deltaSum / a.games);
  return (slot, option) => mu.get(`${slot}|${option}`) ?? 0;
}

/** `(n · raw + k · mu) / (n + k)`: `raw` shrunk toward `mu` (`mu` itself with an infinite `k`). */
export function shrinkToward(raw: number, games: number, k: number, mu: number): number {
  if (!Number.isFinite(k)) return mu;
  return mu + shrink(raw - mu, games, k);
}

/**
 * Pick tiers on the client: the API gives each candidate its `tier` (how far its score is below
 * the best candidate's, in 2.5-point steps); answers of older APIs are tiered here the same way.
 * The views group candidates under tier headers instead of showing a rank: candidates less than
 * ~2.5 points apart are not reliably ordered.
 */
import {
  PICK_TIER_WIDTH,
  PICK_TIERS,
  type PickCandidate,
  type PicksResponse,
  type PickTier,
  pickTierOf,
} from '@pick-league/shared';

/** One line under a picks list's title. */
export const PICK_TIERS_HINT =
  'Picks in the same tier are not reliably distinguishable · score ≈ win-rate points, shrunk by sample size';

const points = (x: number) => `${Number((x * 100).toFixed(1))}`;

/** "within 2.5 points of the best", "2.5–5 points below the best", … */
export const PICK_TIER_RANGE: Record<PickTier, string> = {
  1: `within ${points(PICK_TIER_WIDTH)} points of the best`,
  2: `${points(PICK_TIER_WIDTH)}–${points(2 * PICK_TIER_WIDTH)} points below the best`,
  3: `${points(2 * PICK_TIER_WIDTH)}–${points(3 * PICK_TIER_WIDTH)} points below the best`,
  4: `over ${points(3 * PICK_TIER_WIDTH)} points below the best`,
};

/** The best score of an answer (its candidates are sorted by score, best first). */
export function bestScore(candidates: readonly PickCandidate[]): number {
  return candidates.reduce((best, c) => Math.max(best, c.score), Number.NEGATIVE_INFINITY);
}

/** A candidate's tier: the API's, else computed against `best` (older APIs). */
export function candidateTier(candidate: PickCandidate, best: number): PickTier {
  return candidate.tier ?? pickTierOf(Math.max(0, best - candidate.score));
}

export interface TierGroup<T> {
  tier: PickTier;
  items: T[];
}

/** `items` under their tiers, best tier first, each in the given order; no empty tier. */
export function groupByTier<T>(items: readonly T[], tierOf: (item: T) => PickTier): TierGroup<T>[] {
  return PICK_TIERS.map((tier) => ({
    tier,
    items: items.filter((i) => tierOf(i) === tier),
  })).filter((g) => g.items.length > 0);
}

/** "3.1 points below the best", "the best score" (`gap` = points, as `pinned.pointsBelowBest`). */
export function belowBestText(gap: number): string {
  const rounded = Number(gap.toFixed(1));
  if (rounded <= 0) return 'the best score';
  return `${rounded.toFixed(1)} ${rounded === 1 ? 'point' : 'points'} below the best`;
}

/**
 * The pinned champion's tier and distance to the best, in points: the API's, else computed from
 * the candidates (an older API's answer, which only had its rank).
 */
export function pinnedStanding(
  response: Pick<PicksResponse, 'candidates' | 'pinned'>,
): { championId: number; tier: PickTier; pointsBelowBest: number } | null {
  const pinned = response.pinned;
  if (!pinned) return null;
  const candidate = response.candidates.find((c) => c.championId === pinned.championId);
  const best = bestScore(response.candidates);
  const gap =
    pinned.pointsBelowBest ?? (candidate ? Math.max(0, (best - candidate.score) * 100) : null);
  const tier = pinned.tier ?? (candidate ? candidateTier(candidate, best) : null);
  if (gap === null || tier === null) return null;
  return { championId: pinned.championId, tier, pointsBelowBest: gap };
}

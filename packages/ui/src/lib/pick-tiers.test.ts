import { describe, expect, test } from 'bun:test';
import type { PickCandidate } from '@pick-league/shared';
import {
  belowBestText,
  bestScore,
  candidateTier,
  groupByTier,
  PICK_TIER_RANGE,
  pinnedStanding,
} from './pick-tiers.ts';

function cand(championId: number, score: number, tier?: 1 | 2 | 3 | 4): PickCandidate {
  return {
    championId,
    score,
    ...(tier ? { tier } : {}),
    confidence: 0.5,
    patchesUsed: ['99.1'],
    games: 100,
    winRate: 0.5,
    reasons: [],
  };
}

describe('pick tiers on the client', () => {
  test("the API's tier wins; an older answer is tiered against the best", () => {
    const candidates = [cand(1, 0.04), cand(2, 0.01), cand(3, -0.04)];
    const best = bestScore(candidates);
    expect(best).toBe(0.04);
    expect(candidates.map((c) => candidateTier(c, best))).toEqual([1, 2, 4]);
    expect(candidateTier(cand(3, -0.04, 1), best)).toBe(1);
  });

  test('groups in tier order, items in the given order, no empty tier', () => {
    const groups = groupByTier(
      [cand(1, 0, 1), cand(2, 0, 3), cand(3, 0, 1), cand(4, 0, 3)],
      (c) => c.tier ?? 4,
    );
    expect(groups.map((g) => [g.tier, g.items.map((c) => c.championId)])).toEqual([
      [1, [1, 3]],
      [3, [2, 4]],
    ]);
    expect(groupByTier([], () => 1)).toEqual([]);
  });

  test('texts', () => {
    expect(PICK_TIER_RANGE).toEqual({
      1: 'within 2.5 points of the best',
      2: '2.5–5 points below the best',
      3: '5–7.5 points below the best',
      4: 'over 7.5 points below the best',
    });
    expect(belowBestText(3.14)).toBe('3.1 points below the best');
    expect(belowBestText(1)).toBe('1.0 point below the best');
    expect(belowBestText(0.02)).toBe('the best score');
  });

  test("the pinned pick's standing: the API's, else computed from its rank-only answer", () => {
    const candidates = [cand(1, 0.02), cand(2, -0.011)];
    expect(
      pinnedStanding({
        candidates,
        pinned: { championId: 2, rank: 2, of: 9, tier: 2, pointsBelowBest: 3.1 },
      }),
    ).toEqual({ championId: 2, tier: 2, pointsBelowBest: 3.1 });
    const old = pinnedStanding({ candidates, pinned: { championId: 2, rank: 2, of: 9 } });
    expect(old?.tier).toBe(2);
    expect(old?.pointsBelowBest).toBeCloseTo(3.1, 6);
    expect(pinnedStanding({ candidates })).toBeNull();
  });
});

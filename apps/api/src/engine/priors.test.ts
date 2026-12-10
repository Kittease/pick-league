import { describe, expect, test } from 'bun:test';
import { combinePriors, NO_PRIOR, type PriorSum, shrinkToward } from './priors.ts';

describe('shrinkToward', () => {
  test('(n · raw + k · mu) / (n + k), by hand', () => {
    // 300 games 3.3 points under the group, a prior of +2 points, k 1,000:
    // (300 × −0.0333… + 1000 × 0.02) / 1300 = 10 / 1300.
    expect(shrinkToward(-1 / 30, 300, 1000, 0.02)).toBeCloseTo(10 / 1300, 12);
    // mu = 0: the plain shrinkage toward 0.
    expect(shrinkToward(0.02, 1000, 1000, 0)).toBeCloseTo(0.01, 12);
  });

  test('no games: the prior; infinite k: the prior (0 without one)', () => {
    expect(shrinkToward(0.5, 0, 1000, 0.01)).toBe(0.01);
    expect(shrinkToward(0.5, 100, Number.POSITIVE_INFINITY, 0.01)).toBe(0.01);
    expect(shrinkToward(0.5, 100, Number.POSITIVE_INFINITY, 0)).toBe(0);
  });
});

describe('combinePriors', () => {
  const sum = (option: string, deltaSum: number, games: number): PriorSum => ({
    slot: 'keystone',
    option,
    deltaSum,
    games,
  });

  test('games-weighted mean delta, each patch weighted like the champion rows', () => {
    // Current patch: 1,000 games at +1 point; previous (weight 0.5): 2,000 games at −2 points.
    const mu = combinePriors([
      { weight: 1, sums: [sum('8439', 10, 1000)] },
      { weight: 0.5, sums: [sum('8439', -40, 2000)] },
    ]);
    // (10 − 20) / (1000 + 1000)
    expect(mu('keystone', '8439')).toBeCloseTo(-0.005, 12);
  });

  test('unknown choices, other slots and zero-weight patches give nothing', () => {
    const mu = combinePriors([
      { weight: 1, sums: [sum('8439', 10, 1000)] },
      { weight: 0, sums: [sum('8351', 10, 1000)] },
    ]);
    expect(mu('keystone', '8351')).toBe(0);
    expect(mu('minor', '8439')).toBe(0);
    expect(NO_PRIOR('spells', '4,14')).toBe(0);
  });
});

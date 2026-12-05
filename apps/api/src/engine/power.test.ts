import { describe, expect, test } from 'bun:test';
import { bandSum, LEVEL_XP, levelFromXp, minuteBands } from './power.ts';

describe('levelFromXp', () => {
  test('starts at level 1 and reaches 18 at the last threshold', () => {
    expect(levelFromXp(0)).toBe(1);
    expect(levelFromXp(279)).toBe(1);
    expect(levelFromXp(280)).toBe(2);
    expect(levelFromXp(659)).toBe(2);
    expect(levelFromXp(660)).toBe(3);
    expect(levelFromXp(18359)).toBe(17);
    expect(levelFromXp(18360)).toBe(18);
    expect(levelFromXp(40000)).toBe(18);
  });

  test('each level needs 180 + 100·n more XP than the previous one', () => {
    let previous = 0;
    LEVEL_XP.forEach((threshold, i) => {
      expect(threshold - previous).toBe(180 + 100 * (i + 1));
      previous = threshold;
    });
  });
});

describe('bands', () => {
  test('bandSum adds the inclusive range and treats missing points as 0', () => {
    expect(bandSum([1, 2, 3, 4], 1, 2)).toBe(5);
    expect(bandSum([1, null, 3], 0, 2)).toBe(4);
    expect(bandSum([1, 2], 1, 10)).toBe(2);
  });

  test('minute bands cover minutes 0–13, 14–23 and 24–35', () => {
    const points = Array.from(
      { length: 36 },
      (_, t) => 2 ** (t % 3) * (t < 14 ? 1 : t < 24 ? 10 : 100),
    );
    const expected = { early: 0, mid: 0, late: 0 };
    points.forEach((p, t) => {
      if (t <= 13) expected.early += p;
      else if (t <= 23) expected.mid += p;
      else expected.late += p;
    });
    expect(minuteBands(points)).toEqual(expected);
    const ones = minuteBands(Array.from({ length: 36 }, () => 1));
    expect(ones).toEqual({ early: 14, mid: 10, late: 12 });
  });
});

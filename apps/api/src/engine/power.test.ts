import { describe, expect, test } from 'bun:test';
import type { PatchId, Position } from '@pick-league/shared';
import { ENGINE_CONFIG } from './config.ts';
import {
  bandSum,
  championPower,
  indexPower,
  LEVEL_XP,
  levelFromXp,
  minuteBands,
  roleStyleCuts,
  teamPower,
} from './power.ts';
import type { PowerRow } from './types.ts';

const P = ENGINE_CONFIG.power;
const CUR = '15.22';
const PREV = '15.21';

/**
 * Minute rows of one champion+role: `games` participants, each step at minute t adding
 * `perStep(t)` of win probability; level rows: `games` steps at each level 1..18, `perStep(0)`.
 */
function curveRows(
  patch: PatchId,
  position: Position,
  championId: number,
  games: number,
  perStep: (t: number) => number,
): PowerRow[] {
  const minute = Array.from({ length: 36 }, (_, t) => ({
    patch,
    position,
    championId,
    axis: 0 as const,
    x: t,
    games,
    steps: games,
    dwpSum: Math.round(perStep(t) * 1e6 * games),
  }));
  const level = Array.from({ length: 18 }, (_, i) => ({
    patch,
    position,
    championId,
    axis: 1 as const,
    x: i + 1,
    games,
    steps: games,
    dwpSum: Math.round(perStep(0) * 1e6 * games),
  }));
  return [...minute, ...level];
}

const flat = (v: number) => () => v;
const shrunk = (raw: number, n: number, k: number) => (raw * n) / (n + k);

describe('championPower', () => {
  test('deltas are relative to the role, and points are shrunk on their steps', () => {
    const index = indexPower([
      ...curveRows(CUR, 'MIDDLE', 1, 2000, flat(0.001)),
      ...curveRows(CUR, 'MIDDLE', 2, 2000, flat(-0.001)),
    ]);
    const curve = championPower(index, 'MIDDLE', 1);
    expect(curve?.games).toBe(2000);
    expect(curve?.byMinute).toHaveLength(36);
    expect(curve?.byMinute[5]).toBeCloseTo(shrunk(0.001, 2000, P.pointK.minute), 6);
    expect(championPower(index, 'MIDDLE', 2)?.byMinute[5]).toBeCloseTo(
      shrunk(-0.001, 2000, P.pointK.minute),
      6,
    );
  });

  test('the rows of every patch given are summed', () => {
    const one = indexPower([
      ...curveRows(CUR, 'TOP', 1, 2000, flat(0.002)),
      ...curveRows(CUR, 'TOP', 2, 2000, flat(0)),
    ]);
    const two = indexPower([
      ...curveRows(CUR, 'TOP', 1, 1000, flat(0.002)),
      ...curveRows(PREV, 'TOP', 1, 1000, flat(0.002)),
      ...curveRows(CUR, 'TOP', 2, 1200, flat(0)),
      ...curveRows(PREV, 'TOP', 2, 800, flat(0)),
    ]);
    expect(championPower(two, 'TOP', 1)).toEqual(championPower(one, 'TOP', 1));
    expect(championPower(two, 'TOP', 1)?.games).toBe(2000);
  });

  test('no curve under minGames; a point is null under minSteps', () => {
    const rows = [
      ...curveRows(CUR, 'JUNGLE', 1, P.minGames - 1, flat(0.001)),
      ...curveRows(CUR, 'JUNGLE', 2, P.minGames, flat(0.001)),
      ...curveRows(CUR, 'JUNGLE', 3, 5000, flat(0)),
    ];
    // Champion 2 has only a few steps at level 18.
    for (const r of rows) if (r.championId === 2 && r.axis === 1 && r.x === 18) r.steps = 150;
    const index = indexPower(rows);
    expect(championPower(index, 'JUNGLE', 1)).toBeNull();
    expect(championPower(index, 'JUNGLE', 9)).toBeNull();
    const curve = championPower(index, 'JUNGLE', 2, undefined, { serveLevels: true });
    expect(curve?.byLevel?.[17]).toBeNull();
    expect(curve?.byLevel?.[16]).not.toBeNull();
    // A small sample is pulled far toward 0: 1,000 games keep 1000 / (1000 + k) of a point.
    expect(Math.abs(curve?.byMinute[0] ?? 1)).toBeLessThan(0.001 * 0.5);
  });

  test('bands sum the raw minute deltas of 0–13, 14–23, 24–35, shrunk once on the games', () => {
    const perStep = (t: number) => (t <= 13 ? 0.001 : t <= 23 ? -0.002 : 0.003);
    const index = indexPower([
      ...curveRows(CUR, 'BOTTOM', 1, 3000, perStep),
      ...curveRows(CUR, 'BOTTOM', 2, 3000, (t) => -perStep(t)),
    ]);
    const bands = championPower(index, 'BOTTOM', 1)?.bands;
    expect(bands?.early).toBeCloseTo(shrunk(14 * 0.001, 3000, P.bandK), 4);
    expect(bands?.mid).toBeCloseTo(shrunk(10 * -0.002, 3000, P.bandK), 4);
    expect(bands?.late).toBeCloseTo(shrunk(12 * 0.003, 3000, P.bandK), 4);
  });

  test("style: late − early in the role's lowest / highest third", () => {
    // Five champions from early to late, one more step each.
    const rows = [1, 2, 3, 4, 5].flatMap((c) =>
      curveRows(CUR, 'UTILITY', c, 4000, (t) => (t <= 13 ? -0.001 : 0.001) * (c - 3)),
    );
    const index = indexPower(rows);
    const cuts = roleStyleCuts(index, 'UTILITY');
    expect(cuts.low).toBeLessThan(cuts.high);
    const style = (c: number) => championPower(index, 'UTILITY', c, cuts)?.bands.style;
    expect([1, 2, 3, 4, 5].map(style)).toEqual(['early', 'early', 'even', 'late', 'late']);
    expect(championPower(index, 'UTILITY', 5)?.bands.style).toBe('late');
  });

  test('byLevel is served only when levels are', () => {
    const index = indexPower([
      ...curveRows(CUR, 'TOP', 1, 2000, flat(0.001)),
      ...curveRows(CUR, 'TOP', 2, 2000, flat(-0.001)),
    ]);
    expect(championPower(index, 'TOP', 1)).not.toHaveProperty('byLevel');
    const withLevels = championPower(index, 'TOP', 1, undefined, { serveLevels: true });
    expect(withLevels?.byLevel).toHaveLength(18);
    expect(withLevels?.byLevel?.[0]).toBeCloseTo(shrunk(0.001, 2000, P.pointK.level), 6);
  });
});

describe('teamPower', () => {
  test('sums the bands of the members with a curve, skips the others', () => {
    const index = indexPower([
      ...curveRows(CUR, 'TOP', 1, 2000, flat(0.001)),
      ...curveRows(CUR, 'TOP', 2, 2000, flat(-0.001)),
      ...curveRows(CUR, 'MIDDLE', 3, 2000, flat(0.002)),
      ...curveRows(CUR, 'MIDDLE', 4, 2000, flat(-0.002)),
      ...curveRows(CUR, 'MIDDLE', 5, 10, flat(0.05)),
    ]);
    const team = teamPower(index, [
      { championId: 1, role: 'TOP' },
      { championId: 3, role: 'MIDDLE' },
      { championId: 5, role: 'MIDDLE' },
      { championId: 77, role: 'JUNGLE' },
    ]);
    expect(team.champions).toBe(2);
    const b1 = championPower(index, 'TOP', 1)?.bands;
    const b3 = championPower(index, 'MIDDLE', 3)?.bands;
    expect(team.early).toBeCloseTo((b1?.early ?? 0) + (b3?.early ?? 0), 3);
    expect(team.late).toBeCloseTo((b1?.late ?? 0) + (b3?.late ?? 0), 3);
    expect(teamPower(index, [])).toEqual({ early: 0, mid: 0, late: 0, champions: 0 });
  });
});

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

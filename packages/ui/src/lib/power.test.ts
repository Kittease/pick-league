import { describe, expect, test } from 'bun:test';
import type { PowerBands, PowerCurve } from '@pick-league/shared';
import {
  availableAxis,
  bandsText,
  bandsTitle,
  candidateFits,
  duoHint,
  duoPlan,
  isBotLane,
  levelTicks,
  powerSummary,
  smooth,
  toPtsPerMin,
} from './power';

const bands = (style: PowerBands['style'], early = 0, late = 0): PowerBands => ({
  early,
  mid: 0,
  late,
  style,
});

function curve(byMinute: (number | null)[], extra: Partial<PowerCurve> = {}): PowerCurve {
  return { byMinute, bands: bands('even'), games: 5000, ...extra };
}

/** 36 minutes, `f(minute)` in pts/min. */
const minutes = (f: (m: number) => number | null) =>
  Array.from({ length: 36 }, (_, m) => {
    const v = f(m);
    return v === null ? null : v / 100;
  });

describe('smooth', () => {
  test('centred [1, 2, 1] / 4 average inside the series', () => {
    expect(smooth([0, 4, 8])[1]).toBe(4);
    expect(smooth([4, 0, 0, 4])).toEqual([8 / 3, 1, 1, 8 / 3]);
  });

  test('the weights are renormalised at the ends', () => {
    // First point: (2·3 + 6) / 3.
    expect(smooth([3, 6])).toEqual([4, 5]);
    expect(smooth([5])).toEqual([5]);
  });

  test('a null stays null and its neighbours ignore it', () => {
    expect(smooth([3, null, 6, 9])).toEqual([3, null, 7, 8]);
    expect(smooth([null, null])).toEqual([null, null]);
  });
});

test('units and ticks', () => {
  expect(toPtsPerMin(0.004)).toBeCloseTo(0.4);
  expect(levelTicks).toEqual([1, 3, 6, 9, 11, 13, 16, 18]);
});

test('the level axis needs level points', () => {
  expect(availableAxis(curve([0]), 'level')).toBe('minute');
  expect(availableAxis(curve([0], { byLevel: [0] }), 'level')).toBe('level');
  expect(availableAxis(curve([0], { byLevel: [0] }), 'minute')).toBe('minute');
});

describe('power summary', () => {
  test('weaker then stronger, with the best point', () => {
    const c = curve(minutes((m) => (m < 15 ? -0.5 : m === 22 ? 1 : 0.4)));
    expect(powerSummary(c, 'minute')).toBe(
      'Weaker until 14 min, stronger from 15 min (best +0.7 pts/min at 22 min)',
    );
  });

  test('on the level axis', () => {
    const byLevel = Array.from({ length: 18 }, (_, i) =>
      i < 9 ? -0.004 : i === 14 ? 0.008 : 0.006,
    );
    expect(
      powerSummary(
        curve(
          minutes(() => 0),
          { byLevel },
        ),
        'level',
      ),
    ).toBe('Weaker until level 9, stronger from level 10 (best +0.7 pts/min at level 15)');
  });

  test('stronger then fades', () => {
    const c = curve(minutes((m) => (m <= 20 ? 0.5 : -0.5)));
    expect(powerSummary(c, 'minute')).toBe(
      'Stronger early (best +0.5 pts/min at 0 min), fades after 20 min',
    );
  });

  test('a single point across is not a sustained change', () => {
    expect(powerSummary(curve(minutes((m) => (m === 10 ? -0.5 : 0.5))), 'minute')).toBe(
      'Above its role all game',
    );
    expect(powerSummary(curve(minutes(() => -0.3)), 'minute')).toBe('Below its role all game');
  });

  test('close to the role when every point is under 0.1 pts/min', () => {
    expect(powerSummary(curve(minutes((m) => (m % 2 ? 0.09 : -0.09))), 'minute')).toBe(
      'Close to its role all game',
    );
  });

  test('nulls are skipped, and a curve of nulls says so', () => {
    const c = curve(minutes((m) => (m > 30 ? null : 0.4)));
    expect(powerSummary(c, 'minute')).toBe('Above its role all game');
    expect(powerSummary(curve(minutes(() => null)), 'minute')).toBe(
      'Too few games for a power curve',
    );
  });
});

test('band text and its minute ranges', () => {
  expect(bandsText({ early: 0.012, mid: -0.003, late: -0.009, style: 'early' })).toBe(
    'Early +1.2 · Mid -0.3 · Late -0.9',
  );
  expect(bandsTitle()).toContain('early 0–13 min, mid 14–23 min, late 24+ min');
});

describe('duo hint', () => {
  const partner = (
    style: PowerBands['style'],
    role: 'BOTTOM' | 'UTILITY' | 'MIDDLE' = 'BOTTOM',
  ) => ({
    name: 'Fakechamp',
    role,
    power: curve([], { bands: bands(style) }),
  });

  test('support with a bot laner', () => {
    expect(duoHint(partner('early'), 'UTILITY')).toEqual({
      wants: 'early',
      text: 'Fakechamp is strongest early: a partner who can fight from level 1 fits that plan',
    });
    expect(duoHint(partner('late'), 'UTILITY')).toEqual({
      wants: 'safe',
      text: 'Fakechamp scales: a partner who keeps the early lane safe fits that plan',
    });
    expect(duoHint(partner('even'), 'UTILITY')).toBeNull();
  });

  test('bot laner with a support', () => {
    expect(duoHint(partner('early', 'UTILITY'), 'BOTTOM')?.wants).toBe('early');
    expect(duoHint(partner('late', 'UTILITY'), 'BOTTOM')?.wants).toBe('safe');
    expect(duoHint(partner('even', 'UTILITY'), 'BOTTOM')).toBeNull();
  });

  test('nothing outside the bot lane', () => {
    expect(duoHint(partner('late'), 'MIDDLE')).toBeNull();
    expect(duoHint(partner('late'), 'BOTTOM')).toBeNull();
    expect(duoHint(partner('late', 'MIDDLE'), 'UTILITY')).toBeNull();
    expect(duoHint(partner('early', 'UTILITY'), 'JUNGLE')).toBeNull();
  });
});

test('candidate fits', () => {
  const c = (style: PowerBands['style'], early: number) =>
    curve([], { bands: bands(style, early) });
  expect(candidateFits(c('early', 0.02), 'early')).toBe(true);
  expect(candidateFits(c('even', 0.02), 'early')).toBe(false);
  expect(candidateFits(c('late', 0), 'safe')).toBe(true);
  expect(candidateFits(c('even', 0.01), 'safe')).toBe(true);
  expect(candidateFits(c('late', -0.001), 'safe')).toBe(false);
});

describe('duoPlan', () => {
  const champ = (name: string, style: PowerBands['style']) => ({
    name,
    power: curve([], { bands: bands(style) }),
  });

  test('both early, both late, or one of each', () => {
    expect(duoPlan(champ('Draven', 'early'), champ('Leona', 'early'))).toMatch(
      /both strongest early/,
    );
    expect(duoPlan(champ('Jinx', 'late'), champ('Sona', 'late'))).toMatch(/You both scale/);
    expect(duoPlan(champ('Jinx', 'late'), champ('Leona', 'early'))).toBe(
      'Leona is strongest early and Jinx scales: look for kills while Leona is ahead, then play safe and let Jinx take over',
    );
  });

  test('one style only, or none', () => {
    expect(duoPlan(champ('Jinx', 'even'), champ('Leona', 'early'))).toMatch(
      /^Leona is strongest early/,
    );
    expect(duoPlan(champ('Jinx', 'late'), champ('Lulu', 'even'))).toMatch(/^Jinx scales/);
    expect(duoPlan(champ('Ezreal', 'even'), champ('Lulu', 'even'))).toMatch(/No timing edge/);
  });

  test('bot lane roles only', () => {
    expect(isBotLane('BOTTOM')).toBe(true);
    expect(isBotLane('UTILITY')).toBe(true);
    expect(isBotLane('MIDDLE')).toBe(false);
  });
});

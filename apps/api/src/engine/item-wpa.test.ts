import { describe, expect, test } from 'bun:test';
import { adaptation, flagOf, type WpaCell, wpaTable } from './item-wpa.ts';
import type { ItemWpaRow } from './types.ts';

const row = (
  itemId: number,
  stage: number,
  purchases: number,
  res: number,
  patch = 'P',
  kind: 'item' | 'boots' = 'item',
): ItemWpaRow => ({ patch, kind, stage, itemId, purchases, resSum: Math.round(res * 1e6) });

const ONE = { current: 'P', previous: null, previousWeight: 0 };

describe('wpaTable', () => {
  test('centred per stage, shrunk per item then per stage (hand-computed)', () => {
    const table = wpaTable(
      [
        // Stage 0: mean residual 40 / 400 = 0.1 → U = 30 − 10 = 20 and 10 − 30 = −20.
        row(1, 0, 100, 30),
        row(2, 0, 300, 10),
        // Stage 1: mean 0 → U = −10 and 10.
        row(1, 1, 200, -10),
        row(3, 1, 200, 10),
      ],
      'item',
      ONE,
    );
    const one = table.get(1);
    // Item 1: N = 300, ΣU = 10, A = 10 / (300 + 500).
    expect(one?.n).toBe(300);
    expect(one?.a).toBeCloseTo(10 / 800, 12);
    expect(one?.usualStage).toBe(1);
    const a = 10 / 800;
    const s0 = one?.cells.get(0);
    expect(s0?.u).toBeCloseTo(20, 9);
    expect(s0?.t).toBeCloseTo((20 + 3000 * a) / 3100, 12);
    expect(s0?.sd).toBeCloseTo(
      0.41 * Math.sqrt(100 / 3100 ** 2 + (3000 / 3100) ** 2 * (300 / 800 ** 2)),
      12,
    );
    expect(s0?.stageShare).toBe(0.25);
    const s1 = one?.cells.get(1);
    expect(s1?.t).toBeCloseTo((-10 + 3000 * a) / 3200, 12);
    expect(s1?.stageShare).toBe(0.5);
    // Item 2: N = 300, ΣU = −20.
    expect(table.get(2)?.cells.get(0)?.t).toBeCloseTo((-20 + (3000 * -20) / 800) / 3300, 12);
  });

  test('boots shrink harder toward 0 (λA 3,000)', () => {
    const table = wpaTable(
      [row(10, 1, 100, 10, 'P', 'boots'), row(11, 1, 100, -10, 'P', 'boots'), row(10, 1, 50, 5)],
      'boots',
      ONE,
    );
    const a = 10 / 3100;
    expect(table.get(10)?.n).toBe(100);
    expect(table.get(10)?.cells.get(1)?.t).toBeCloseTo((10 + 3000 * a) / 3100, 12);
  });

  test('patches centred apart, the previous one weighted; other patches ignored', () => {
    const rows = [
      // Current: mean 0 → U = 5.
      row(1, 0, 100, 5, 'C'),
      row(2, 0, 100, -5, 'C'),
      // Previous: mean 20 / 400 = 0.05 → U = 20 − 10 = 10 and −10.
      row(1, 0, 200, 20, 'P'),
      row(2, 0, 200, 0, 'P'),
      row(1, 0, 5000, 5000, 'X'),
    ];
    const half = wpaTable(rows, 'item', { current: 'C', previous: 'P', previousWeight: 0.5 });
    expect(half.get(1)?.cells.get(0)).toMatchObject({ n: 200, stageShare: 0.5 });
    expect(half.get(1)?.cells.get(0)?.u).toBeCloseTo(10, 9);
    expect(half.get(2)?.cells.get(0)?.u).toBeCloseTo(-10, 9);
    const none = wpaTable(rows, 'item', { current: 'C', previous: 'P', previousWeight: 0 });
    expect(none.get(1)?.cells.get(0)?.n).toBe(100);
    expect(none.get(1)?.cells.get(0)?.u).toBeCloseTo(5, 9);
  });

  test('usual stage: the most purchases, the earliest on a tie', () => {
    const table = wpaTable([row(1, 2, 100, 0), row(1, 1, 100, 0), row(1, 3, 50, 0)], 'item', ONE);
    expect(table.get(1)?.usualStage).toBe(1);
  });

  test('empty rows: an empty table', () => {
    expect(wpaTable([], 'item', ONE).size).toBe(0);
  });
});

describe('flagOf', () => {
  const cell = (p: Partial<WpaCell> = {}): WpaCell => ({
    stage: 1,
    n: 1000,
    u: 0,
    t: 0.02,
    sd: 0.004,
    stageShare: 0.2,
    ...p,
  });

  test('underrated: 300 purchases, T/sd ≥ 4, 114·T ≥ 1, 10 % of the stage', () => {
    expect(flagOf(1, cell())).toBe('underrated');
    expect(flagOf(1, cell({ n: 300, t: 0.0164, sd: 0.004 }))).toBe('underrated');
    expect(flagOf(1, cell({ n: 299 }))).toBeNull();
    expect(flagOf(1, cell({ t: 0.0156 }))).toBeNull();
    // z = 8.7 but 114 × 0.0087 = 0.99.
    expect(flagOf(1, cell({ t: 0.0087, sd: 0.001 }))).toBeNull();
    expect(flagOf(1, cell({ stageShare: 0.09 }))).toBeNull();
    expect(flagOf(1, cell({ stageShare: 0.1 }))).toBe('underrated');
  });

  test("never underrated: Mejai's Soulstealer", () => {
    expect(flagOf(3041, cell())).toBeNull();
    expect(flagOf(3041, cell({ t: -0.02 }))).toBe('avoid');
  });

  test('avoid: 300 purchases, T/sd ≤ −4, 114·T ≤ −1, whatever its share', () => {
    expect(flagOf(1, cell({ t: -0.02, stageShare: 0.01 }))).toBe('avoid');
    expect(flagOf(1, cell({ t: -0.02, n: 299 }))).toBeNull();
    expect(flagOf(1, cell({ t: -0.0156 }))).toBeNull();
    expect(flagOf(1, cell({ t: -0.0087, sd: 0.001 }))).toBeNull();
  });

  test('no cell, no flag', () => {
    expect(flagOf(1, undefined)).toBeNull();
  });
});

describe('adaptation', () => {
  test('57 % against the context, 24 % otherwise', () => {
    expect(adaptation({ bought: 570, games: 1000 }, { bought: 2970, games: 11_000 })).toEqual({
      share: 0.57,
      otherShare: 0.24,
    });
    // Less often in the context works the same way.
    expect(adaptation({ bought: 100, games: 1000 }, { bought: 2500, games: 11_000 })).toEqual({
      share: 0.1,
      otherShare: 0.24,
    });
  });

  test('each condition', () => {
    // Overall share under 1 %.
    expect(adaptation({ bought: 40, games: 400 }, { bought: 40, games: 10_400 })).toBeNull();
    // Fewer than 300 games in the context, or outside it.
    expect(adaptation({ bought: 170, games: 299 }, { bought: 2570, games: 10_299 })).toBeNull();
    expect(adaptation({ bought: 570, games: 1000 }, { bought: 570 + 72, games: 1299 })).toBeNull();
    // Shares 8 points apart (20 % vs 12 %), else not.
    expect(
      adaptation({ bought: 200, games: 1000 }, { bought: 1400, games: 11_000 }),
    ).not.toBeNull();
    expect(adaptation({ bought: 200, games: 1000 }, { bought: 1410, games: 11_000 })).toBeNull();
    // Higher share at least 1.5 × the lower: 70 % vs 60 %.
    expect(adaptation({ bought: 700, games: 1000 }, { bought: 6700, games: 11_000 })).toBeNull();
    // |z| ≥ 4: 18 % vs 10 % over 300 games each is z = 2.8.
    expect(adaptation({ bought: 54, games: 300 }, { bought: 84, games: 600 })).toBeNull();
    expect(adaptation({ bought: 75, games: 300 }, { bought: 105, games: 600 })).not.toBeNull();
  });
});

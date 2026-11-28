import { describe, expect, test } from 'bun:test';
import type { Position } from '@pick-league/shared';
import { ENGINE_CONFIG } from './config.ts';
import {
  buildExperienceModel,
  experienceBucket,
  experienceGames,
  experienceReason,
} from './experience.ts';
import type { ExperienceRow } from './types.ts';

const row = (
  championId: number,
  position: Position,
  bucket: number,
  games: number,
  wins: number,
): ExperienceRow => ({ patch: '15.22', championId, position, bucket, games, wins });

describe('experienceBucket', () => {
  test('number of edges at or below the games', () => {
    expect(experienceBucket(0)).toBe(0);
    expect(experienceBucket(1)).toBe(1);
    expect(experienceBucket(2)).toBe(2);
    expect(experienceBucket(3)).toBe(2);
    expect(experienceBucket(4)).toBe(3);
    expect(experienceBucket(7)).toBe(3);
    expect(experienceBucket(8)).toBe(4);
    expect(experienceBucket(15)).toBe(4);
    expect(experienceBucket(16)).toBe(5);
    expect(experienceBucket(31)).toBe(5);
    expect(experienceBucket(32)).toBe(6);
    expect(experienceBucket(5_000)).toBe(6);
  });

  test('negative or non-finite games are bucket 0', () => {
    expect(experienceBucket(-1)).toBe(0);
    expect(experienceBucket(Number.NaN)).toBe(0);
    expect(experienceBucket(Number.POSITIVE_INFINITY)).toBe(0);
  });
});

describe('experienceGames', () => {
  test('a champion listed twice keeps its highest count', () => {
    const games = experienceGames([
      { championId: 89, games: 3 },
      { championId: 40, games: 9 },
      { championId: 89, games: 12 },
      { championId: 89, games: 1 },
    ]);
    expect([...games.entries()].sort((a, b) => a[0] - b[0])).toEqual([
      [40, 9],
      [89, 12],
    ]);
  });
});

describe('buildExperienceModel', () => {
  // Two champions at 50 % on average: 40 % with no recent game and 60 % with 32 or more.
  const rows = [
    row(1, 'TOP', 0, 100, 40),
    row(1, 'TOP', 6, 100, 60),
    row(2, 'MIDDLE', 0, 300, 120),
    row(2, 'MIDDLE', 6, 300, 180),
  ];

  test('the curve of all champions is recovered, whatever the champion', () => {
    const model = buildExperienceModel(rows);
    for (const [id, role] of [
      [1, 'TOP'],
      [2, 'MIDDLE'],
      [999, 'JUNGLE'],
    ] as const) {
      expect(model.effect(id, role, 0).delta).toBeCloseTo(-0.1, 10);
      expect(model.effect(id, role, 6).delta).toBeCloseTo(0.1, 10);
    }
    expect(model.effect(1, 'TOP', 0)).toMatchObject({ allGames: 400, ownCurve: false });
    // A bucket without games has no effect.
    expect(model.effect(1, 'TOP', 3)).toMatchObject({ delta: 0, allGames: 0 });
  });

  test('rows outside the buckets are ignored', () => {
    const model = buildExperienceModel([
      ...rows,
      row(1, 'TOP', 7, 1000, 0),
      row(1, 'TOP', -1, 5, 5),
    ]);
    expect(model.effect(1, 'TOP', 0).allGames).toBe(400);
    expect(model.effect(1, 'TOP', 7)).toMatchObject({ delta: 0, allGames: 0 });
  });
});

describe('experienceReason', () => {
  const effect = { delta: 0.0123, championGames: 0, ownCurve: false, allGames: 12_345 };
  const days = 14;

  test('no game in the window', () => {
    const r = experienceReason({ ...effect, delta: -0.011 }, 0);
    expect(r).toMatchObject({ kind: 'experience', delta: -0.011, games: 12_345 });
    expect(r.label).toBe(
      `−1.1% with your recent games (no ranked game in ${days} days): players with no game on their champion in the last ${days} days vs its average (all champions, 12,345 games)`,
    );
  });

  test('one game', () => {
    expect(experienceReason(effect, 1).label).toStartWith(
      `+1.2% with your recent games (1 game): players with 1 game on their champion in the last ${days} days`,
    );
  });

  test('twelve games', () => {
    expect(experienceReason(effect, 12).label).toStartWith(
      `+1.2% with your recent games (12 games): players with 8–15 games on their champion in the last ${days} days`,
    );
  });

  test('the last bucket has no upper bound', () => {
    expect(experienceReason(effect, 40).label).toContain('players with 32+ games on their');
  });

  test('the edges are the ones the view counts with', () => {
    expect(ENGINE_CONFIG.experience.bucketEdges).toEqual([1, 2, 4, 8, 16, 32]);
  });
});

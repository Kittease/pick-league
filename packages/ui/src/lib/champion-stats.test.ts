import { describe, expect, test } from 'bun:test';
import type { HistoryChampionGame } from '@pick-league/shared';
import type { ImpactAxes } from '@pick-league/ui/lib/impact';
import {
  type ChampionStatsFilters,
  championStats,
  impactProfile,
  seasonsOf,
  sortChampionStats,
} from './champion-stats.ts';

let next = 0;
const game = (championId: number, over: Partial<HistoryChampionGame> = {}): HistoryChampionGame => {
  next++;
  return {
    matchId: `EUW1_${next}`,
    queueId: 420,
    season: 2026,
    startedAt: new Date(next * 3_600_000).toISOString(),
    durationS: 1800,
    championId,
    position: 'UTILITY',
    win: true,
    kills: 2,
    deaths: 4,
    assists: 10,
    teamKills: 24,
    goldEarned: 9000,
    cs: 60,
    visionScore: 60,
    wardsPlaced: 20,
    wardsKilled: 6,
    controlWardsBought: 4,
    lp: null,
    impact: null,
    opponentImpact: null,
    ...over,
  };
};
const exact = (delta: number) => ({ delta, run: `r${++next}`, games: 1 });
const impact = (score: number, over: Partial<ImpactAxes> = {}) => ({
  score,
  axes: {
    fighting: score,
    farming: score,
    early: score,
    vision: score,
    objectives: score,
    ...over,
  },
});
const ALL: ChampionStatsFilters = { queue: 'all', position: null, season: null };
const nameOf = (id: number) => `Champion ${id}`;

describe('championStats', () => {
  test('sums the games of each champion', () => {
    const [s] = championStats(
      [
        game(1),
        game(1, { win: false, durationS: 1200, kills: 4, deaths: 2, cs: 40, visionScore: 30 }),
        game(1, { position: 'MIDDLE', controlWardsBought: null }),
      ],
      [{ championId: 1, level: 12, points: 150_000 }],
      ALL,
    );
    expect(s).toMatchObject({ games: 3, wins: 2, losses: 1, position: 'UTILITY' });
    expect(s).toMatchObject({ kills: 8, deaths: 10, assists: 30, visionScore: 50 });
    expect(s?.killParticipation).toBeCloseTo(38 / 72);
    expect(s?.csPerMinute).toBeCloseTo(160 / 80);
    expect(s?.goldPerMinute).toBeCloseTo(27_000 / 80);
    // The game that does not say it is not counted as 0.
    expect(s?.controlWardsBought).toBe(4);
    expect(s?.mastery).toEqual({ championId: 1, level: 12, points: 150_000 });
    expect(s?.lp).toBeNull();
  });

  test('filters by queue, lane and season', () => {
    const games = [
      game(1),
      game(2, { queueId: 440 }),
      game(3, { position: 'TOP' }),
      game(4, { position: null }),
      game(5, { season: 2025 }),
    ];
    const ids = (f: Partial<ChampionStatsFilters>) =>
      championStats(games, null, { ...ALL, ...f }).map((s) => s.championId);
    expect(ids({})).toEqual([1, 2, 3, 4, 5]);
    expect(ids({ queue: '440' })).toEqual([2]);
    expect(ids({ position: 'TOP' })).toEqual([3]);
    expect(ids({ season: 2025 })).toEqual([5]);
    expect(seasonsOf(games)).toEqual([2026, 2025]);
  });

  test('LP: a run of games counts once, and only for a champion that played all of it', () => {
    const own = { delta: -30, run: 'own', games: 2 };
    const mixed = { delta: 40, run: 'mixed', games: 2 };
    const games = [
      game(1, { lp: exact(20) }),
      game(1, { lp: own }),
      game(1, { lp: own }),
      game(1, { lp: mixed }),
      game(2, { lp: mixed }),
      game(1, { lp: exact(15) }),
      game(1),
    ];
    const [one, two] = championStats(games, null, ALL);
    expect(one?.lp).toEqual({ delta: 5, games: 4, trend: [0, 20, -10, 5] });
    expect(two?.lp).toBeNull();
  });
});

describe('impact', () => {
  test('averages the games with a score, in wins and in losses, and their opponents', () => {
    const [s] = championStats(
      [
        game(1, { impact: impact(70, { vision: 20 }), opponentImpact: impact(40) }),
        game(1, { impact: impact(50, { vision: 40 }), opponentImpact: impact(60) }),
        // Its opponent has no score; then a game without any.
        game(1, { win: false, impact: impact(30, { vision: 30 }) }),
        game(1, { win: false }),
      ],
      null,
      ALL,
    );
    expect(s?.games).toBe(4);
    expect(s?.impact).toMatchObject({ average: 50, games: 3, inWins: 60, inLosses: 30 });
    expect(s?.impact?.axes).toMatchObject({ fighting: 50, vision: 30 });
    expect(s?.impact?.opponentAxes?.fighting).toBe(50);
  });

  test('a champion with only losses, without a scored opponent', () => {
    const [s] = championStats([game(1, { win: false, impact: impact(31) })], null, ALL);
    expect(s?.impact).toMatchObject({ average: 31, inWins: null, inLosses: 31 });
    expect(s?.impact?.opponentAxes).toBeNull();
  });

  test('no score at all, also when the answer does not have the fields', () => {
    const { impact: _, opponentImpact: __, ...old } = game(1);
    const games = [game(1), old as HistoryChampionGame];
    expect(championStats(games, null, ALL)[0]?.impact).toBeNull();
    expect(impactProfile(games, ALL)).toBeNull();
  });

  test('the profile follows the filters', () => {
    const games = [
      game(1, { impact: impact(60) }),
      game(2, { impact: impact(40), position: 'TOP' }),
      game(3, { impact: impact(20), queueId: 440, season: 2025 }),
    ];
    const average = (f: Partial<ChampionStatsFilters>) =>
      impactProfile(games, { ...ALL, ...f })?.average;
    expect(average({})).toBe(40);
    expect(average({ position: 'TOP' })).toBe(40);
    expect(average({ queue: '420' })).toBe(50);
    expect(average({ season: 2025 })).toBe(20);
    expect(average({ position: 'JUNGLE' })).toBeUndefined();
  });
});

describe('sortChampionStats', () => {
  const stats = championStats(
    [
      ...Array.from({ length: 2 }, () => game(1, { lp: exact(20), impact: impact(45) })),
      ...Array.from({ length: 30 }, (_, i) => game(2, { win: i < 20, deaths: 2 })),
      ...Array.from({ length: 10 }, (_, i) =>
        game(3, { win: i < 3, lp: exact(-10), impact: impact(55) }),
      ),
    ],
    null,
    ALL,
  );
  const order = (key: Parameters<typeof sortChampionStats>[1]['key'], desc = true) =>
    sortChampionStats(stats, { key, desc }, nameOf).map((s) => s.championId);

  test('a short perfect record does not beat a long good one', () => {
    expect(order('winRate')).toEqual([2, 1, 3]);
    expect(order('winRate', false)).toEqual([3, 1, 2]);
  });

  test('a champion without the figure is last either way', () => {
    expect(order('lp')).toEqual([1, 3, 2]);
    expect(order('lp', false)).toEqual([3, 1, 2]);
    expect(order('impact')).toEqual([3, 1, 2]);
    expect(order('impact', false)).toEqual([1, 3, 2]);
    // Nobody has a mastery: by games.
    expect(order('mastery')).toEqual([2, 3, 1]);
    expect(order('kda')).toEqual([2, 3, 1]);
    expect(order('name', false)).toEqual([1, 2, 3]);
  });
});

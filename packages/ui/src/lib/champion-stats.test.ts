import { describe, expect, test } from 'bun:test';
import type { HistoryChampionGame } from '@pick-league/shared';
import {
  type ChampionStatsFilters,
  championStats,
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

describe('sortChampionStats', () => {
  const stats = championStats(
    [
      ...Array.from({ length: 2 }, () => game(1, { lp: exact(20) })),
      ...Array.from({ length: 30 }, (_, i) => game(2, { win: i < 20, deaths: 2 })),
      ...Array.from({ length: 10 }, (_, i) => game(3, { win: i < 3, lp: exact(-10) })),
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
    // Nobody has a mastery: by games.
    expect(order('mastery')).toEqual([2, 3, 1]);
    expect(order('kda')).toEqual([2, 3, 1]);
    expect(order('name', false)).toEqual([1, 2, 3]);
  });
});

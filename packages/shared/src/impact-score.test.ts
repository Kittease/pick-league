import { describe, expect, test } from 'bun:test';
import type { Position } from './domain.ts';
import expectedFile from './fixtures/impact-expected.json';
import laneRowsFile from './fixtures/impact-lane-rows.json';
import vectorsFile from './fixtures/impact-vectors.json';
import {
  type HistoryImpactStats,
  IMPACT_AXES,
  type ImpactAxis,
  type ImpactInput,
  type ImpactPlayer,
  impactInput,
  impactPoints,
  impactRanks,
  impactScore,
  type LaneChampionSums,
  type LanePairSums,
  type LanePlayer,
  laneExpectation,
} from './impact-score.ts';

interface Vector {
  tags: string[];
  input: ImpactInput;
  expected: { points: Record<ImpactAxis, number>; axes: Record<ImpactAxis, number>; score: number };
}

const vectors = vectorsFile.vectors as Vector[];
const participants = expectedFile.participants as {
  participantId: number;
  stats: HistoryImpactStats;
}[];
const pairs = laneRowsFile.pairs as LanePairSums[];
const champions = laneRowsFile.champions as LaneChampionSums[];

/** The largest difference between two records of the axes. */
const offBy = (a: Record<ImpactAxis, number>, b: Record<ImpactAxis, number>) =>
  Math.max(...IMPACT_AXES.map((axis) => Math.abs(a[axis] - b[axis])));

describe('impactScore', () => {
  test('there are 151 vectors', () => {
    expect(vectors).toHaveLength(151);
  });

  test.each(vectors.map((v, i) => [`${i} ${v.input.position} ${v.tags.join(' ')}`, v] as const))(
    'vector %s',
    (_name, { input, expected }) => {
      expect(offBy(impactPoints(input), expected.points)).toBeLessThanOrEqual(0.005);
      const { score, axes } = impactScore(input);
      expect(offBy(axes, expected.axes)).toBeLessThanOrEqual(0.05);
      expect(Math.abs(score - expected.score)).toBeLessThanOrEqual(0.05);
    },
  );
});

describe('laneExpectation', () => {
  const roster: (LanePlayer & { participantId: number; teamId: number })[] = [
    { participantId: 1, teamId: 100, position: 'TOP', championId: 114 },
    { participantId: 2, teamId: 100, position: 'JUNGLE', championId: 154 },
    { participantId: 3, teamId: 100, position: 'MIDDLE', championId: 18 },
    { participantId: 4, teamId: 100, position: 'BOTTOM', championId: 112 },
    { participantId: 5, teamId: 100, position: 'UTILITY', championId: 526 },
    { participantId: 6, teamId: 200, position: 'TOP', championId: 887 },
    { participantId: 7, teamId: 200, position: 'JUNGLE', championId: 113 },
    { participantId: 8, teamId: 200, position: 'MIDDLE', championId: 234 },
    { participantId: 9, teamId: 200, position: 'BOTTOM', championId: 110 },
    { participantId: 10, teamId: 200, position: 'UTILITY', championId: 432 },
  ];
  const isBot = (p: LanePlayer) => p.position === 'BOTTOM' || p.position === 'UTILITY';

  test.each(roster)('player $participantId of a whole game', (me) => {
    const lane = roster.filter((p) => (isBot(me) ? isBot(p) : p.position === me.position));
    const duo = lane.find((p) => p.teamId === me.teamId && p !== me) ?? null;
    const enemies = lane.filter((p) => p.teamId !== me.teamId);
    const stats = participants.find((p) => p.participantId === me.participantId)?.stats;
    const expected = laneExpectation(me, duo, enemies, pairs, champions);
    expect(expected).not.toBeNull();
    expect(expected).toEqual(stats?.laneExpected ?? null);
  });

  const top = (championId: number): LanePlayer => ({ position: 'TOP', championId });
  const sums = (games15: number, gold: number, xp: number, cs: number) => ({
    games15,
    gold15Sum: gold,
    xp15Sum: xp,
    cs15Sum: cs,
  });

  test("a matchup never seen: the difference of the champions' averages", () => {
    const rows = [
      { ...top(1), ...sums(800, 100_000, 50_000, 2_000) },
      { ...top(2), ...sums(300, -50_000, -10_000, -500) },
    ];
    // Over 1,000 and 500 lanes: +100 against -100 gold, +50 / -20 experience, +2 / -1 CS.
    expect(laneExpectation(top(1), null, [top(2)], [], rows)).toEqual({ gold: 200, xp: 70, cs: 3 });
    expect(laneExpectation(top(2), null, [top(1)], [], rows)).toEqual({
      gold: -200,
      xp: -70,
      cs: -3,
    });
  });

  test("a matchup seen: its own average, leaning on the champions' averages", () => {
    const pair = { ...top(1), enemyPosition: 'TOP' as Position, enemyId: 2 };
    const seen = [{ ...pair, ...sums(70, 35_000, 7_000, 350) }];
    // 70 lanes, held back by 30 at the champions' difference (none known: 0).
    expect(laneExpectation(top(1), null, [top(2)], seen, [])).toEqual({
      gold: 350,
      xp: 70,
      cs: 3.5,
    });
  });

  test('nothing known: zeros', () => {
    expect(laneExpectation(top(1), null, [top(2)], [], [])).toEqual({ gold: 0, xp: 0, cs: 0 });
  });

  test('an incomplete lane: null', () => {
    const bot: LanePlayer = { position: 'BOTTOM', championId: 3 };
    const support: LanePlayer = { position: 'UTILITY', championId: 4 };
    expect(laneExpectation(top(1), null, [], pairs, champions)).toBeNull();
    expect(laneExpectation(bot, null, [bot, support], pairs, champions)).toBeNull();
    expect(laneExpectation(bot, support, [bot], pairs, champions)).toBeNull();
    expect(laneExpectation(bot, support, [bot, support], [], [])).toEqual({
      gold: 0,
      xp: 0,
      cs: 0,
    });
  });
});

describe('impactInput', () => {
  const statsOf = (over: Partial<HistoryImpactStats>): HistoryImpactStats => {
    const base = participants[0]?.stats;
    if (!base) throw new Error('empty fixture');
    return { ...base, laneExpected: null, ...over };
  };
  const player = (impactStats: HistoryImpactStats | null): ImpactPlayer => ({
    position: 'TOP',
    teamId: 100,
    kills: 1,
    deaths: 2,
    assists: 3,
    cs: 200,
    impactStats,
  });
  const mine = { gold15: 6000, xp15: 8000, cs15: 120, visionScorePerMinute: 1.5 };
  const me = player(statsOf(mine));
  const opponent = player(
    statsOf({ gold15: 5000, xp15: 8500, cs15: 110, visionScorePerMinute: 1 }),
  );

  test("the leads at 15 minutes and the vision ratio, with the player's own figures", () => {
    const input = impactInput(me, opponent, 1800);
    expect(input).toMatchObject({
      position: 'TOP',
      durationS: 1800,
      kills: 1,
      deaths: 2,
      assists: 3,
      cs: 200,
      goldLead15: 1000,
      xpLead15: -500,
      csLead15: 10,
      visionRatio: 1.5,
    });
    expect(input).not.toHaveProperty('gold15');
    expect(input).not.toHaveProperty('laneExpected');
  });

  test('what the matchup gives is taken off the leads', () => {
    const favoured = player(statsOf({ ...mine, laneExpected: { gold: 300, xp: -200, cs: 4.5 } }));
    expect(impactInput(favoured, opponent, 1800)).toMatchObject({
      goldLead15: 700,
      xpLead15: -300,
      csLead15: 5.5,
    });
  });

  test('no opponent, or one without stats: no lead and no ratio', () => {
    const none = { goldLead15: 0, xpLead15: 0, csLead15: 0, visionRatio: null };
    const favoured = player(statsOf({ ...mine, laneExpected: { gold: 300, xp: 200, cs: 4 } }));
    expect(impactInput(favoured, null, 1800)).toMatchObject(none);
    expect(impactInput(favoured, player(null), 1800)).toMatchObject(none);
  });

  test('an opponent without vision: leads, no ratio', () => {
    const blind = player(statsOf({ gold15: 5000, visionScorePerMinute: 0 }));
    expect(impactInput(me, blind, 1800)).toMatchObject({ goldLead15: 1000, visionRatio: null });
  });

  test('null without stats or without a position', () => {
    expect(impactInput(player(null), opponent, 1800)).toBeNull();
    expect(impactInput({ ...me, position: null }, opponent, 1800)).toBeNull();
  });
});

describe('impactRanks', () => {
  test('1 = best; equal scores share the better rank; no score, no rank', () => {
    expect(impactRanks([90, 90, 80])).toEqual([1, 1, 3]);
    expect(impactRanks([50, null, 70.5, 60])).toEqual([3, null, 1, 2]);
    expect(impactRanks([null, null])).toEqual([null, null]);
    expect(impactRanks([])).toEqual([]);
  });
});

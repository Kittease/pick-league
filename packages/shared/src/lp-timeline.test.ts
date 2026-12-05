import { describe, expect, test } from 'bun:test';
import {
  APEX_LADDER_LP,
  type LpGame,
  type LpSnapshot,
  ladderLp,
  lpSeries,
  lpTimeline,
  promotionOf,
  type RankPoint,
} from './lp-timeline.ts';

const MIN = 60_000;
const gold = (division: number, lp: number): RankPoint => ({ tier: 'GOLD', division, lp });

const snap = (at: number, rank: RankPoint | null, wins: number, losses: number): LpSnapshot => ({
  takenAt: at * MIN,
  rank,
  wins,
  losses,
});

/** A game that started at `start` minutes and lasted 30 minutes (5 for a remake). */
const game = (id: string, start: number, remake = false): LpGame => ({
  id,
  startedAt: start * MIN,
  endedAt: (start + (remake ? 5 : 30)) * MIN,
  remake,
});

describe('ladderLp', () => {
  test('one scale: Iron IV = 0, +100 a division, +400 a tier, apex from the top of Diamond I', () => {
    expect(ladderLp({ tier: 'IRON', division: 4, lp: 0 })).toBe(0);
    expect(ladderLp({ tier: 'IRON', division: 3, lp: 10 })).toBe(110);
    expect(ladderLp(gold(2, 54))).toBe(3 * 400 + 200 + 54);
    expect(ladderLp({ tier: 'DIAMOND', division: 1, lp: 99 })).toBe(APEX_LADDER_LP - 1);
    expect(ladderLp({ tier: 'MASTER', division: null, lp: 0 })).toBe(APEX_LADDER_LP);
    // Master, Grandmaster and Challenger share Master's scale.
    expect(ladderLp({ tier: 'GRANDMASTER', division: null, lp: 512 })).toBe(APEX_LADDER_LP + 512);
  });

  test('a promotion or demotion is a change of tier or division', () => {
    expect(promotionOf(gold(2, 90), gold(1, 10))).toBe('up');
    expect(promotionOf(gold(4, 5), { tier: 'SILVER', division: 1, lp: 75 })).toBe('down');
    expect(promotionOf(gold(2, 10), gold(2, 30))).toBeNull();
    expect(
      promotionOf(
        { tier: 'MASTER', division: null, lp: 480 },
        { tier: 'GRANDMASTER', division: null, lp: 520 },
      ),
    ).toBe('up');
  });
});

describe('lpTimeline', () => {
  test('one game between two snapshots is exact', () => {
    const t = lpTimeline(
      [snap(0, gold(2, 40), 10, 10), snap(40, gold(2, 61), 11, 10)],
      [game('A', 1)],
    );
    expect(t.games.get('A')).toEqual({
      kind: 'exact',
      delta: 21,
      before: gold(2, 40),
      after: gold(2, 61),
      promotion: null,
    });
    expect(t.points).toEqual([
      { at: 31 * MIN, ladderLp: ladderLp(gold(2, 61)), rank: gold(2, 61), matchId: 'A' },
    ]);
  });

  test('a run of games between the same two snapshots shares their total', () => {
    const t = lpTimeline(
      [snap(0, gold(3, 10), 10, 10), snap(200, gold(2, 52), 13, 10)],
      [game('A', 1), game('B', 40), game('C', 80)],
    );
    for (const id of ['A', 'B', 'C']) {
      expect(t.games.get(id)).toMatchObject({
        kind: 'combined',
        delta: 142,
        games: 3,
        promotion: 'up',
      });
    }
    // Only the last game of the run has a known rank after it.
    expect(t.points.map((p) => p.matchId)).toEqual(['C']);
  });

  test('a count that does not match the games is unknown', () => {
    const t = lpTimeline(
      [snap(0, gold(2, 40), 10, 10), snap(100, gold(2, 20), 11, 11)],
      [game('A', 1)],
    );
    expect(t.games.get('A')).toEqual({ kind: 'unknown' });
    expect(t.points).toEqual([]);
  });

  test('a remake counts only when the counter says it did', () => {
    const notCounted = lpTimeline(
      [snap(0, gold(2, 40), 10, 10), snap(100, gold(2, 59), 11, 10)],
      [game('R', 1, true), game('A', 10)],
    );
    expect(notCounted.games.get('A')).toMatchObject({ kind: 'exact', delta: 19 });
    expect(notCounted.games.get('R')).toEqual({ kind: 'unknown' });

    // The player who left: Riot counts the remake as a loss.
    const counted = lpTimeline(
      [snap(0, gold(2, 40), 10, 10), snap(20, gold(2, 25), 10, 11)],
      [game('R', 1, true)],
    );
    expect(counted.games.get('R')).toMatchObject({ kind: 'exact', delta: -15 });
  });

  test('promotion and demotion across tiers', () => {
    const t = lpTimeline(
      [
        snap(0, gold(1, 90), 10, 10),
        snap(40, { tier: 'PLATINUM', division: 4, lp: 0 }, 11, 10),
        snap(80, gold(1, 75), 11, 11),
      ],
      [game('A', 1), game('B', 41)],
    );
    expect(t.games.get('A')).toMatchObject({ kind: 'exact', delta: 10, promotion: 'up' });
    expect(t.games.get('B')).toMatchObject({ kind: 'exact', delta: -25, promotion: 'down' });
  });

  test('apex tiers share one LP scale', () => {
    const master = (lp: number): RankPoint => ({ tier: 'MASTER', division: null, lp });
    const t = lpTimeline(
      [
        snap(0, { tier: 'DIAMOND', division: 1, lp: 85 }, 50, 40),
        snap(40, master(5), 51, 40),
        snap(80, master(22), 52, 40),
        snap(120, { tier: 'GRANDMASTER', division: null, lp: 41 }, 53, 40),
      ],
      [game('A', 1), game('B', 41), game('C', 81)],
    );
    expect(t.games.get('A')).toMatchObject({ kind: 'exact', delta: 20, promotion: 'up' });
    expect(t.games.get('B')).toMatchObject({ kind: 'exact', delta: 17, promotion: null });
    expect(t.games.get('C')).toMatchObject({ kind: 'exact', delta: 19, promotion: 'up' });
  });

  test('an LP change without a game is an adjustment, never charged to a game', () => {
    const t = lpTimeline(
      [snap(0, gold(2, 40), 10, 10), snap(10, gold(2, 35), 10, 10), snap(60, gold(2, 55), 11, 10)],
      [game('A', 20)],
    );
    expect(t.adjustments).toEqual([
      { at: 10 * MIN, before: gold(2, 40), after: gold(2, 35), delta: -5 },
    ]);
    expect(t.games.get('A')).toMatchObject({ kind: 'exact', delta: 20 });
    expect(t.points.map((p) => p.matchId)).toEqual([null, 'A']);
  });

  test('no window across a season reset', () => {
    const t = lpTimeline(
      [snap(0, gold(2, 40), 100, 90), snap(100, { tier: 'SILVER', division: 1, lp: 10 }, 3, 2)],
      [game('A', 1)],
    );
    expect(t.games.get('A')).toEqual({ kind: 'unknown' });
  });

  test('games with no rank before or after are placements', () => {
    const t = lpTimeline(
      [snap(0, null, 0, 0), snap(200, gold(4, 30), 3, 2)],
      [game('A', 1), game('B', 40), game('C', 250)],
    );
    expect(t.games.get('A')).toEqual({ kind: 'placement', before: null, after: gold(4, 30) });
    expect(t.games.get('B')).toEqual({ kind: 'placement', before: null, after: gold(4, 30) });
    // After the last snapshot, ranked: nothing known yet.
    expect(t.games.get('C')).toEqual({ kind: 'unknown' });
    expect(t.points.map((p) => p.matchId)).toEqual(['B']);

    const stillUnranked = lpTimeline([snap(0, null, 0, 0)], [game('A', 1)]);
    expect(stillUnranked.games.get('A')).toEqual({ kind: 'placement', before: null, after: null });
  });

  test('games before the first snapshot are unknown', () => {
    const t = lpTimeline([snap(100, gold(2, 40), 10, 10)], [game('A', 1)]);
    expect(t.games.get('A')).toEqual({ kind: 'unknown' });
  });

  test('a game played without the app between a game end and the next poll is exact', () => {
    // Snapshot at the start of game A, one at its end, game B played without the app, then the
    // next poll's snapshot.
    const t = lpTimeline(
      [snap(0, gold(2, 40), 10, 10), snap(32, gold(2, 61), 11, 10), snap(150, gold(2, 43), 11, 11)],
      [game('A', -1), game('B', 60)],
    );
    expect(t.games.get('A')).toMatchObject({ kind: 'exact', delta: 21 });
    expect(t.games.get('B')).toMatchObject({ kind: 'exact', delta: -18 });
  });

  test('a snapshot equal to the one before does not split the window', () => {
    // Game A ended just before the game start snapshot of B, which Riot had not counted yet.
    const t = lpTimeline(
      [snap(0, gold(2, 40), 10, 10), snap(31, gold(2, 40), 10, 10), snap(90, gold(2, 62), 11, 10)],
      [game('A', 0.5)],
    );
    expect(t.games.get('A')).toMatchObject({ kind: 'exact', delta: 22 });
  });
});

describe('lpSeries', () => {
  test('the last N games and the adjustments among them, after the rank they started from', () => {
    const snaps = [snap(0, gold(2, 0), 0, 0)];
    const games: LpGame[] = [];
    for (let i = 1; i <= 5; i++) {
      games.push(game(`G${i}`, i * 100));
      snaps.push(snap(i * 100 + 40, gold(2, i * 10), i, 0));
      // An adjustment after the second game.
      if (i === 2) snaps.push(snap(i * 100 + 50, gold(2, i * 10 - 3), i, 0));
    }
    const t = lpTimeline(snaps, games);
    expect(lpSeries(t, 2).map((p) => p.matchId)).toEqual(['G3', 'G4', 'G5']);
    expect(lpSeries(t, 3).map((p) => p.matchId)).toEqual([null, 'G3', 'G4', 'G5']);
    expect(lpSeries(t, 4).map((p) => p.matchId)).toEqual(['G1', 'G2', null, 'G3', 'G4', 'G5']);
    expect(lpSeries(t, 50)).toHaveLength(6);
  });
});

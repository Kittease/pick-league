import { describe, expect, test } from 'bun:test';
import type { HistoryLp } from '@pick-league/shared';
import {
  csPerMinute,
  durationText,
  kdaRatio,
  kdaTone,
  killParticipation,
  lpGrid,
  lpLine,
  rankAtGameParts,
  rankAtGameText,
  rankAtLadderLp,
  rankShort,
  rankText,
  seriesChange,
} from './ranked-history.ts';

const lp = (over: Partial<HistoryLp>): HistoryLp => ({
  kind: 'exact',
  delta: 21,
  games: 1,
  before: { tier: 'GOLD', division: 2, lp: 40 },
  after: { tier: 'GOLD', division: 2, lp: 61 },
  promotion: null,
  ...over,
});

describe('ranked history formatting', () => {
  test('ranks, short and long', () => {
    expect(rankShort({ tier: 'GOLD', division: 2 })).toBe('G2');
    expect(rankShort({ tier: 'GRANDMASTER', division: null })).toBe('GM');
    expect(rankText({ tier: 'EMERALD', division: 4, lp: 7 })).toBe('Emerald 4 · 7 LP');
    expect(rankText({ tier: 'MASTER', division: null, lp: 312 })).toBe('Master · 312 LP');
  });

  test('the rank at the time of the game', () => {
    expect(rankAtGameText(null)).toBe('—');
    expect(
      rankAtGameText({ tier: null, division: null, lp: 0, wins: 0, losses: 0, winRate: 0 }),
    ).toBe('Unranked');
    expect(
      rankAtGameText({ tier: 'GOLD', division: 2, lp: 54, wins: 27, losses: 23, winRate: 0.54 }),
    ).toBe('G2 · 54%');
    expect(
      rankAtGameText({
        tier: 'MASTER',
        division: null,
        lp: 312,
        wins: 61,
        losses: 39,
        winRate: 0.61,
      }),
    ).toBe('M 312 · 61%');
  });

  test('the rank at the time of the game, as a tier pill and what follows it', () => {
    expect(rankAtGameParts(null)).toEqual({ pill: null, tier: null, rest: '—' });
    expect(
      rankAtGameParts({ tier: 'GOLD', division: 2, lp: 54, wins: 27, losses: 23, winRate: 0.54 }),
    ).toEqual({ pill: 'G2', tier: 'GOLD', rest: '54%' });
    expect(
      rankAtGameParts({ tier: 'MASTER', division: null, lp: 312, wins: 0, losses: 0, winRate: 0 }),
    ).toEqual({ pill: 'M 312', tier: 'MASTER', rest: null });
  });

  test('KDA tone and kill participation', () => {
    expect(kdaTone(1, 11, 17)).toBe('plain');
    expect(kdaTone(2, 7, 28)).toBe('good');
    expect(kdaTone(2, 5, 22)).toBe('good');
    expect(kdaTone(14, 4, 6)).toBe('great');
    expect(kdaTone(3, 0, 1)).toBe('great');
    const team = [
      { teamId: 100, kills: 10 },
      { teamId: 100, kills: 6 },
      { teamId: 200, kills: 30 },
    ];
    expect(killParticipation({ teamId: 100, kills: 2, assists: 4 }, team)).toBe('38%');
    expect(killParticipation({ teamId: 200, kills: 0, assists: 0 }, [])).toBe('0%');
  });

  test('the LP line of a game', () => {
    expect(lpLine(lp({}))).toEqual({ text: '▲ 21 LP', tone: 'up', badge: null, tooltip: null });
    expect(
      lpLine(lp({ delta: -18, after: { tier: 'SILVER', division: 1, lp: 82 }, promotion: 'down' })),
    ).toMatchObject({ text: '▼ 18 LP', tone: 'down', badge: '▼ S1' });
    expect(
      lpLine(lp({ delta: 9, after: { tier: 'GOLD', division: 1, lp: 0 }, promotion: 'up' })),
    ).toMatchObject({ badge: '▲ G1' });
    const combined = lpLine(lp({ kind: 'combined', delta: 42, games: 3 }));
    expect(combined?.text).toBe('+42 LP over 3');
    expect(combined?.tooltip).toStartWith('+42 LP over 3 games');
    expect(lpLine(lp({ kind: 'placement', delta: null }))?.text).toBe('Placement');
    expect(lpLine(lp({ kind: 'unknown', delta: null }))).toBeNull();
  });

  test('duration, KDA and CS per minute', () => {
    expect(durationText(1864)).toBe('31:04');
    expect(kdaRatio(4, 2, 6)).toBe('5.00');
    expect(kdaRatio(4, 0, 6)).toBe('Perfect');
    expect(csPerMinute(186, 1860)).toBe('6.0');
  });
});

describe('LP graph', () => {
  test('the rank at a ladder LP', () => {
    expect(rankAtLadderLp(0)).toEqual({ tier: 'IRON', division: 4, lp: 0 });
    expect(rankAtLadderLp(1461)).toEqual({ tier: 'GOLD', division: 2, lp: 61 });
    expect(rankAtLadderLp(2850)).toEqual({ tier: 'MASTER', division: null, lp: 50 });
  });

  test('lines at each division of the domain, labelled', () => {
    const grid = lpGrid([{ ladderLp: 1340 }, { ladderLp: 1461 }, { ladderLp: 1620 }]);
    expect(grid.min).toBe(1300);
    expect(grid.max).toBe(1700);
    expect(grid.lines.map((l) => l.label)).toEqual(['G3', 'G2', 'G1', 'P4', 'P3']);
    expect(grid.lines.filter((l) => l.tier).map((l) => l.label)).toEqual(['P4']);
  });

  test('a wide domain keeps the tier lines only; above Master every 100 LP', () => {
    expect(lpGrid([{ ladderLp: 300 }, { ladderLp: 2000 }]).lines.map((l) => l.label)).toEqual([
      'B4',
      'S4',
      'G4',
      'P4',
      'E4',
    ]);
    expect(lpGrid([{ ladderLp: 2750 }, { ladderLp: 2920 }]).lines.map((l) => l.label)).toEqual([
      'D1',
      'M',
      'M+100',
      'M+200',
    ]);
  });

  test('the change a graph covers', () => {
    expect(
      seriesChange([
        { ladderLp: 1400, matchId: null },
        { ladderLp: 1421, matchId: 'A' },
        { ladderLp: 1416, matchId: null },
        { ladderLp: 1440, matchId: 'B' },
      ]),
    ).toEqual({ games: 2, delta: 40 });
    expect(seriesChange([{ ladderLp: 1400, matchId: 'A' }])).toBeNull();
  });
});

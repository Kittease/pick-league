import { describe, expect, test } from 'bun:test';
import type { HistoryLp } from '@pick-league/shared';
import {
  csPerMinute,
  durationText,
  kdaRatio,
  kdaTone,
  killParticipation,
  lpBands,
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

  test('LP graph bands: one per division, from the one below the lowest to the one above the highest', () => {
    const { min, max, bands } = lpBands([
      { ladderLp: 1440, tier: 'GOLD' },
      { ladderLp: 1582, tier: 'GOLD' },
    ]);
    expect([min, max]).toEqual([1300, 1700]);
    expect(bands).toEqual([
      { from: 1300, to: 1400, tier: 'GOLD', label: 'G3' },
      { from: 1400, to: 1500, tier: 'GOLD', label: 'G2' },
      { from: 1500, to: 1600, tier: 'GOLD', label: 'G1' },
      { from: 1600, to: 1700, tier: 'PLATINUM', label: 'P4' },
    ]);
  });

  test('0 LP in a division still shows that division; nothing below Iron 4', () => {
    expect(lpBands([{ ladderLp: 1600, tier: 'PLATINUM' }]).bands.map((b) => b.label)).toEqual([
      'G1',
      'P4',
      'P3',
    ]);
    expect(lpBands([{ ladderLp: 20, tier: 'IRON' }]).bands.map((b) => b.label)).toEqual([
      'I4',
      'I3',
    ]);
  });

  test('a wide range has one band per tier, cut at its ends', () => {
    const { bands } = lpBands([
      { ladderLp: 410, tier: 'BRONZE' },
      { ladderLp: 1720, tier: 'PLATINUM' },
    ]);
    expect(bands.map((b) => [b.label, b.from, b.to])).toEqual([
      ['I', 300, 400],
      ['B', 400, 800],
      ['S', 800, 1200],
      ['G', 1200, 1600],
      ['P', 1600, 1900],
    ]);
  });

  test('above Diamond: every 100 LP, in the last apex tier of the player', () => {
    const { bands } = lpBands([
      { ladderLp: 2790, tier: 'DIAMOND' },
      { ladderLp: 2850, tier: 'MASTER' },
      { ladderLp: 2920, tier: 'GRANDMASTER' },
    ]);
    expect(bands.map((b) => [b.label, b.tier])).toEqual([
      ['D2', 'DIAMOND'],
      ['D1', 'DIAMOND'],
      ['GM', 'GRANDMASTER'],
      ['100 LP', 'GRANDMASTER'],
      ['200 LP', 'GRANDMASTER'],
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

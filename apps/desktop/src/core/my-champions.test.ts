import { describe, expect, test } from 'bun:test';
import { MAX_INCLUDE_CHAMPION_IDS } from '@pick-league/shared';
import { isMyChampion, MY_CHAMPIONS, myChampionIds } from './my-champions.ts';

const m = (points: number) => ({ level: 5, points });

describe('my champions', () => {
  test('20,000 mastery points or 4 ranked games in the window, edges included', () => {
    expect(MY_CHAMPIONS).toEqual({ minMasteryPoints: 20_000, minRecentGames: 4 });
    const mastery = { 1: m(20_000), 2: m(19_999), 3: m(500) };
    const experience = [
      { championId: 3, games: 4 },
      { championId: 4, games: 3 },
    ];
    expect(isMyChampion(1, mastery, experience)).toBe(true);
    expect(isMyChampion(2, mastery, experience)).toBe(false);
    expect(isMyChampion(3, mastery, experience)).toBe(true);
    expect(isMyChampion(4, mastery, experience)).toBe(false);
    expect(isMyChampion(5, mastery, experience)).toBe(false);
    // No history read: mastery alone.
    expect(isMyChampion(1, mastery, null)).toBe(true);
    expect(isMyChampion(3, mastery, null)).toBe(false);
  });

  test('the ids sent with the request, ascending; none without data', () => {
    expect(
      myChampionIds({ 89: m(123_456), 40: m(8_000), 12: m(25_000) }, [
        { championId: 40, games: 1 },
        { championId: 7, games: 6 },
      ]),
    ).toEqual([7, 12, 89]);
    expect(myChampionIds({}, null)).toEqual([]);
    expect(myChampionIds({ 1: m(100) }, [])).toEqual([]);
  });

  test('capped like the request, the most mastered kept', () => {
    const mastery = Object.fromEntries(
      Array.from({ length: MAX_INCLUDE_CHAMPION_IDS + 5 }, (_, i) => [i + 1, m(20_000 + i)]),
    );
    const ids = myChampionIds(mastery, null);
    expect(ids).toHaveLength(MAX_INCLUDE_CHAMPION_IDS);
    expect(ids[0]).toBe(6);
    expect(ids.at(-1)).toBe(MAX_INCLUDE_CHAMPION_IDS + 5);
  });
});

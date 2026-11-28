import { describe, expect, test } from 'bun:test';
import { MAX_EXPERIENCE } from '@pick-league/shared';
import { countRecentGames, type HistoryGame, parseMatchHistory } from './experience.ts';

const ME = 'fake-puuid-me';
const DAY = 86_400_000;
const NOW = Date.UTC(2026, 10, 28, 12);

/** A game as the client reports it: the user is participant 3 on `championId`. */
const game = (championId: number, queueId = 420, gameCreation: number = NOW - DAY) => ({
  gameId: 1,
  gameCreation,
  queueId,
  participants: [
    { participantId: 1, championId: 1 },
    { participantId: 3, championId },
  ],
  participantIdentities: [
    { participantId: 1, player: { puuid: 'fake-puuid-other' } },
    { participantId: 3, player: { puuid: ME } },
  ],
});

describe('parseMatchHistory', () => {
  test('accepts the nested, the flat and the bare list', () => {
    const games = [game(89), game(40)];
    const expected = [
      { championId: 89, queueId: 420, startedAt: NOW - DAY },
      { championId: 40, queueId: 420, startedAt: NOW - DAY },
    ];
    expect(parseMatchHistory({ games: { games } }, ME)).toEqual(expected);
    expect(parseMatchHistory({ games }, ME)).toEqual(expected);
    expect(parseMatchHistory(games, ME)).toEqual(expected);
    expect(parseMatchHistory(null, ME)).toEqual([]);
    expect(parseMatchHistory({ games: 'no' }, ME)).toEqual([]);
  });

  test("finds the user's champion by puuid, else takes the only participant", () => {
    expect(parseMatchHistory([game(89)], ME)[0]?.championId).toBe(89);
    // Unknown puuid and two participants: nothing to say about the user.
    expect(parseMatchHistory([game(89)], 'fake-puuid-unknown')).toEqual([]);
    expect(parseMatchHistory([game(89)], null)).toEqual([]);
    // A history of the user's own games lists only them.
    const own = { ...game(89), participants: [{ participantId: 1, championId: 89 }] };
    expect(parseMatchHistory([{ ...own, participantIdentities: [] }], null)[0]?.championId).toBe(
      89,
    );
  });

  test('the start is gameCreation or the ISO date', () => {
    const iso = {
      ...game(89),
      gameCreation: undefined,
      gameCreationDate: '2026-11-27T12:00:00.000Z',
    };
    expect(parseMatchHistory([iso], ME)[0]?.startedAt).toBe(NOW - DAY);
  });

  test('malformed games are skipped', () => {
    const noStart = { ...game(89), gameCreation: undefined };
    const noQueue = { ...game(89), queueId: undefined };
    const noChampion = { ...game(89), participants: [{ participantId: 3 }] };
    const badDate = { ...noStart, gameCreationDate: 'yesterday' };
    expect(
      parseMatchHistory([null, 'x', 7, noStart, noQueue, noChampion, badDate, game(40)], ME),
    ).toEqual([{ championId: 40, queueId: 420, startedAt: NOW - DAY }]);
  });
});

describe('countRecentGames', () => {
  const g = (championId: number, daysAgo: number, queueId = 420): HistoryGame => ({
    championId,
    queueId,
    startedAt: NOW - daysAgo * DAY,
  });

  test('counts ranked solo games per champion, sorted by champion id', () => {
    expect(countRecentGames([g(89, 1), g(40, 2), g(89, 3), g(40, 4), g(89, 5)], NOW, 14)).toEqual([
      { championId: 40, games: 2 },
      { championId: 89, games: 3 },
    ]);
    expect(countRecentGames([], NOW, 14)).toEqual([]);
  });

  test('the window includes its first instant and leaves older games out', () => {
    expect(countRecentGames([g(89, 14), g(40, 14.001)], NOW, 14)).toEqual([
      { championId: 89, games: 1 },
    ]);
  });

  test('other queues are ignored', () => {
    expect(countRecentGames([g(89, 1, 440), g(89, 1, 450), g(40, 1, 420)], NOW, 14)).toEqual([
      { championId: 40, games: 1 },
    ]);
  });

  test('over MAX_EXPERIENCE champions, keeps the ones with the most games', () => {
    const games: HistoryGame[] = [];
    for (let id = 1; id <= MAX_EXPERIENCE + 1; id++) games.push(g(id, 1));
    // The last champion has a second game: it must survive the cut.
    games.push(g(MAX_EXPERIENCE + 1, 2));
    const counted = countRecentGames(games, NOW, 14);
    expect(counted).toHaveLength(MAX_EXPERIENCE);
    expect(counted.find((c) => c.championId === MAX_EXPERIENCE + 1)?.games).toBe(2);
    expect(counted.map((c) => c.championId)).toEqual(
      [...counted.map((c) => c.championId)].sort((a, b) => a - b),
    );
  });
});

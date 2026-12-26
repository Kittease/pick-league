import { describe, expect, test } from 'bun:test';
import type { MatchDto } from '@pick-league/shared';
import matchFixture from './fixtures/match.json';
import { parseHistoryMatch } from './parse-history-match.ts';
import { MatchParseError } from './parse-match.ts';

const fixture = () => structuredClone(matchFixture) as unknown as MatchDto;

describe('parseHistoryMatch', () => {
  test("keeps the game and the ten players' end-of-game figures", () => {
    const m = fixture();
    const first = m.info.participants[0];
    if (first) {
      first.detectorWardsPlaced = 3;
      first.visionWardsBoughtInGame = 5;
    }
    const parsed = parseHistoryMatch(m);
    expect(parsed?.match).toEqual({
      matchId: 'EUW1_7000000001',
      platform: 'EUW1',
      gameId: 7000000001,
      queueId: 420,
      startedAt: new Date(1762000060000),
      durationS: 1834,
      gameVersion: '15.22.715.1234',
      remake: false,
    });
    expect(parsed?.participants).toHaveLength(10);
    expect(parsed?.participants[0]).toEqual({
      participantId: 1,
      puuid: first?.puuid ?? '',
      gameName: 'Fake Player 1',
      tagLine: 'FAKE',
      teamId: 100,
      win: true,
      championId: 266,
      position: 'TOP',
      champLevel: 15,
      spell1Id: 4,
      spell2Id: 14,
      keystoneId: 8010,
      primaryStyleId: 8000,
      subStyleId: 8400,
      items: [3078, 3047, 6610, 0, 1036, 0, 3340],
      kills: 4,
      deaths: 3,
      assists: 5,
      damageToChampions: 19000,
      goldEarned: 12000,
      cs: 158,
      visionScore: 30,
      wardsPlaced: 12,
      wardsKilled: 4,
      controlWardsPlaced: 3,
      controlWardsBought: 5,
    });
    // A field Riot left out is 0.
    expect(parsed?.participants[1]?.controlWardsPlaced).toBe(0);
  });

  test('flex games are kept, other queues are not', () => {
    const flex = fixture();
    flex.info.queueId = 440;
    expect(parseHistoryMatch(flex)?.match.queueId).toBe(440);
    const normal = fixture();
    normal.info.queueId = 400;
    expect(parseHistoryMatch(normal)).toBeNull();
  });

  test('a remake is marked', () => {
    const m = fixture();
    m.info.gameDuration = 200;
    for (const p of m.info.participants) p.gameEndedInEarlySurrender = true;
    expect(parseHistoryMatch(m)?.match.remake).toBe(true);
  });

  test('a malformed match is a parse error', () => {
    const m = fixture();
    m.info.participants = m.info.participants.slice(0, 9);
    expect(() => parseHistoryMatch(m)).toThrow(MatchParseError);
  });
});

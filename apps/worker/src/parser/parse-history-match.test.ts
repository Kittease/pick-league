import { describe, expect, test } from 'bun:test';
import {
  type HistoryImpactStats,
  IMPACT_AXES,
  type ImpactInput,
  type ImpactScore,
  impactInput,
  impactPoints,
  impactRanks,
  impactScore,
  type LaneChampionSums,
  type LanePairSums,
  laneExpectation,
  type MatchDto,
  type Position,
  type TimelineDto,
} from '@pick-league/shared';
import impactExpected from './fixtures/history-impact-expected.json';
import laneRows from './fixtures/history-lane-rows.json';
import challengesFixture from './fixtures/history-match-challenges.json';
import historyTimelineFixture from './fixtures/history-timeline.json';
import matchFixture from './fixtures/match.json';
import { parseHistoryMatch } from './parse-history-match.ts';
import { MatchParseError } from './parse-match.ts';

const fixture = () => structuredClone(matchFixture) as unknown as MatchDto;
/** A whole ranked game as match-v5 serves it, with its challenges and timeline. */
const wholeGame = () => ({
  match: structuredClone(challengesFixture) as unknown as MatchDto,
  timeline: structuredClone(historyTimelineFixture) as unknown as TimelineDto,
});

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
      impactStats: null,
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

interface ExpectedParticipant {
  participantId: number;
  stats: HistoryImpactStats;
  input: ImpactInput;
  expected: ImpactScore & { points: ImpactScore['axes']; rank: number };
}
const expectedPlayers = impactExpected.participants as ExpectedParticipant[];

/** The largest difference between the numbers of two objects of the same shape. */
function offBy(actual: unknown, expected: unknown): number {
  if (typeof expected === 'number' && typeof actual === 'number') {
    return Math.abs(actual - expected);
  }
  if (typeof expected === 'object' && expected !== null && typeof actual === 'object') {
    const a = (actual ?? {}) as Record<string, unknown>;
    const e = expected as Record<string, unknown>;
    if (Object.keys(a).sort().join() !== Object.keys(e).sort().join()) return Infinity;
    return Math.max(0, ...Object.keys(e).map((k) => offBy(a[k], e[k])));
  }
  return actual === expected ? 0 : Infinity;
}

describe("parseHistoryMatch: the impact score's inputs", () => {
  test('a whole game: the stats of each player, their input, score and rank', () => {
    const { match, timeline } = wholeGame();
    const parsed = parseHistoryMatch(match, timeline);
    const players = parsed?.participants ?? [];
    expect(players).toHaveLength(10);
    expect(expectedPlayers).toHaveLength(10);
    const isBot = (position: Position | null) => position === 'BOTTOM' || position === 'UTILITY';
    const lanePlayer = (p: { position: Position | null; championId: number }) => {
      if (!p.position) throw new Error('every player of the game has a position');
      return { position: p.position, championId: p.championId };
    };

    for (const p of players) {
      const expected = expectedPlayers.find((e) => e.participantId === p.participantId);
      if (!p.impactStats || !expected) throw new Error(`nothing for player ${p.participantId}`);
      expect(p.impactStats.laneExpected).toBeNull();
      expect(p.impactStats.objectives).toEqual(expected.stats.objectives);
      expect(offBy(p.impactStats, { ...expected.stats, laneExpected: null })).toBeLessThan(1e-9);

      const lane = players.filter((o) =>
        isBot(p.position) ? isBot(o.position) : o.position === p.position,
      );
      const duo = lane.find((o) => o.teamId === p.teamId && o !== p);
      p.impactStats.laneExpected = laneExpectation(
        lanePlayer(p),
        duo ? lanePlayer(duo) : null,
        lane.filter((o) => o.teamId !== p.teamId).map(lanePlayer),
        laneRows.pairs as LanePairSums[],
        laneRows.champions as LaneChampionSums[],
      );
      expect(p.impactStats.laneExpected).toEqual(expected.stats.laneExpected);
    }

    const scores = players.map((p) => {
      const expected = expectedPlayers.find((e) => e.participantId === p.participantId);
      const opponent = players.find((o) => o.teamId !== p.teamId && o.position === p.position);
      const input = impactInput(p, opponent ?? null, parsed?.match.durationS ?? 0);
      if (!input || !expected) throw new Error(`nothing for player ${p.participantId}`);
      expect(offBy(input, expected.input)).toBeLessThan(1e-6);
      const points = impactPoints(input);
      const score = impactScore(input);
      for (const axis of IMPACT_AXES) {
        expect(Math.abs(points[axis] - expected.expected.points[axis])).toBeLessThanOrEqual(0.005);
        expect(Math.abs(score.axes[axis] - expected.expected.axes[axis])).toBeLessThanOrEqual(0.05);
      }
      expect(Math.abs(score.score - expected.expected.score)).toBeLessThanOrEqual(0.05);
      return score.score;
    });
    expect(impactRanks(scores)).toEqual(
      players.map(
        (p) =>
          expectedPlayers.find((e) => e.participantId === p.participantId)?.expected.rank ?? null,
      ),
    );
  });

  test("the three ways the top laner was part of their team's monsters", () => {
    const { match, timeline } = wholeGame();
    expect(parseHistoryMatch(match, timeline)?.participants[0]?.impactStats?.objectives).toEqual({
      dragon: { taken: 0, setUp: 1, priority: 0 },
      baron: { taken: 0, setUp: 1, priority: 0 },
      herald: { taken: 0, setUp: 0, priority: 1 },
      grub: { taken: 2, setUp: 0, priority: 1 },
    });
  });

  test('without a timeline there is nothing to score', () => {
    const { match } = wholeGame();
    for (const timeline of [undefined, null]) {
      const players = parseHistoryMatch(match, timeline)?.participants ?? [];
      expect(players).toHaveLength(10);
      expect(players.every((p) => p.impactStats === null)).toBe(true);
    }
  });

  test('a player without challenges, or without a frame, has none; the others do', () => {
    const { match, timeline } = wholeGame();
    delete match.info.participants[2]?.challenges;
    for (const f of timeline.info.frames) delete f.participantFrames['4'];
    const players = parseHistoryMatch(match, timeline)?.participants ?? [];
    expect(players.filter((p) => p.impactStats === null).map((p) => p.participantId)).toEqual([
      3, 4,
    ]);
  });

  test('a challenge Riot left out is 0', () => {
    const { match, timeline } = wholeGame();
    const first = match.info.participants[0];
    if (first) first.challenges = { goldPerMinute: 400 };
    expect(parseHistoryMatch(match, timeline)?.participants[0]?.impactStats).toMatchObject({
      goldPerMinute: 400,
      soloKills: 0,
      supportQuestInTime: false,
    });
  });

  test('the lane is read at 15 minutes, or where a shorter game ended', () => {
    const at = (frames: number) => {
      const { match, timeline } = wholeGame();
      timeline.info.frames = timeline.info.frames.slice(0, frames);
      const last = timeline.info.frames[Math.min(15, frames - 1)]?.participantFrames['1'];
      const stats = parseHistoryMatch(match, timeline)?.participants[0]?.impactStats;
      expect(stats).toMatchObject({
        gold15: last?.totalGold ?? -1,
        xp15: last?.xp ?? -1,
        cs15: (last?.minionsKilled ?? -1) + (last?.jungleMinionsKilled ?? 0),
      });
      return stats?.gold15 ?? 0;
    };
    expect(at(10)).toBeLessThan(at(16));
    expect(at(28)).toBe(at(16));
  });
});

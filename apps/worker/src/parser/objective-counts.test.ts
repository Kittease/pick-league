import { describe, expect, test } from 'bun:test';
import {
  IMPACT_OBJECTIVES,
  POSITIONS,
  type TimelineEventDto,
  type TimelineFrameDto,
} from '@pick-league/shared';
import { type ObjectivePlayer, objectiveCounts } from './objective-counts.ts';

/** Players 1..5 (team 100) and 6..10 (team 200), top to support. */
const PLAYERS: ObjectivePlayer[] = Array.from({ length: 10 }, (_, i) => ({
  participantId: i + 1,
  teamId: i < 5 ? 100 : 200,
  position: POSITIONS[i % 5] ?? null,
}));
const [TOP, JUNGLE, MIDDLE, BOTTOM, SUPPORT] = [1, 2, 3, 4, 5] as const;
const ENEMY_MIDDLE = 8;

/** The monster of every test dies here: minute 8. */
const T = 8 * 60_000 + 20_000;

const monster = (
  monsterType: string,
  killerId: number,
  opts: { assists?: number[]; team?: number } = {},
): TimelineEventDto => ({
  type: 'ELITE_MONSTER_KILL',
  timestamp: T,
  killerId,
  killerTeamId: opts.team ?? 100,
  monsterType,
  ...(opts.assists ? { assistingParticipantIds: opts.assists } : {}),
});

const kill = (
  at: number,
  killerId: number,
  victimId: number,
  assists?: number[],
): TimelineEventDto => ({
  type: 'CHAMPION_KILL',
  timestamp: at,
  killerId,
  victimId,
  ...(assists ? { assistingParticipantIds: assists } : {}),
});

/**
 * Ten frames where every pair of opponents stands level, mid-map. `ahead`: players with more
 * experience than their opponent who stand further up the map at minute 8.
 */
function counts(events: TimelineEventDto[], ahead: readonly number[] = [], frameCount = 10) {
  const frames = Array.from(
    { length: frameCount },
    (_, minute): TimelineFrameDto => ({
      timestamp: minute * 60_000,
      events: minute === frameCount - 1 ? events : [],
      participantFrames: Object.fromEntries(
        PLAYERS.map(({ participantId, teamId }) => {
          const leads = ahead.includes(participantId) && minute === Math.min(8, frameCount - 1);
          const step = leads ? (teamId === 100 ? 1000 : -1000) : 0;
          return [
            String(participantId),
            {
              participantId,
              totalGold: 3000,
              xp: leads ? 4000 : 3500,
              minionsKilled: 50,
              jungleMinionsKilled: 0,
              position: { x: 7400 + step, y: 7400 + step },
            },
          ];
        }),
      ),
    }),
  );
  return objectiveCounts(PLAYERS, frames);
}

const nothing = { taken: 0, setUp: 0, priority: 0 };

/** Every count of every player, summed. */
const total = (all: ReturnType<typeof counts>) =>
  [...all.values()].reduce(
    (sum, own) =>
      sum +
      IMPACT_OBJECTIVES.reduce((s, k) => s + own[k].taken + own[k].setUp + own[k].priority, 0),
    0,
  );

describe('objectiveCounts', () => {
  test('one credit per monster, the most direct part first', () => {
    const all = counts(
      [
        // The middle laner assisted, had a takedown before and holds priority.
        kill(T - 20_000, MIDDLE, 7, [BOTTOM]),
        monster('DRAGON', JUNGLE, { assists: [MIDDLE] }),
      ],
      [MIDDLE, BOTTOM, SUPPORT],
    );
    expect(all.get(JUNGLE)?.dragon).toEqual({ taken: 1, setUp: 0, priority: 0 });
    expect(all.get(MIDDLE)?.dragon).toEqual({ taken: 1, setUp: 0, priority: 0 });
    // An assist on a kill is a takedown; it comes before priority.
    expect(all.get(BOTTOM)?.dragon).toEqual({ taken: 0, setUp: 1, priority: 0 });
    expect(all.get(SUPPORT)?.dragon).toEqual({ taken: 0, setUp: 0, priority: 1 });
    expect(all.get(TOP)?.dragon).toEqual(nothing);
    expect(total(all)).toBe(4);
  });

  test('the takedown is at most 60 s before the monster, and before it', () => {
    const setUp = (at: number) =>
      counts([kill(at, TOP, 6), monster('BARON_NASHOR', JUNGLE)]).get(TOP)?.baron.setUp;
    expect(setUp(T - 60_000)).toBe(1);
    expect(setUp(T - 60_001)).toBe(0);
    expect(setUp(T - 1)).toBe(1);
    expect(setUp(T)).toBe(0);
  });

  test('a player who died in the 30 s before holds no priority', () => {
    const priority = (at: number) =>
      counts([kill(at, 7, MIDDLE), monster('DRAGON', JUNGLE)], [MIDDLE]).get(MIDDLE)?.dragon
        .priority;
    expect(priority(T - 30_001)).toBe(1);
    expect(priority(T - 30_000)).toBe(0);
    expect(priority(T)).toBe(0);
  });

  test('priority counts in the lanes next to the monster only', () => {
    const withPriority = (type: string) => {
      const everyone = [TOP, JUNGLE, MIDDLE, BOTTOM, SUPPORT];
      const all = counts([monster(type, 0)], everyone);
      return everyone.filter((id) => total(new Map([...all].filter(([p]) => p === id))) > 0);
    };
    expect(withPriority('DRAGON')).toEqual([MIDDLE, BOTTOM, SUPPORT]);
    expect(withPriority('RIFTHERALD')).toEqual([TOP, MIDDLE]);
    expect(withPriority('HORDE')).toEqual([TOP, MIDDLE]);
    expect(withPriority('BARON_NASHOR')).toEqual([]);
  });

  test('priority needs both the experience and the ground, for either team', () => {
    const red = counts([monster('DRAGON', 7, { team: 200 })], [ENEMY_MIDDLE]);
    expect(red.get(ENEMY_MIDDLE)?.dragon).toEqual({ taken: 0, setUp: 0, priority: 1 });
    // Level with the opponent: none.
    expect(counts([monster('DRAGON', JUNGLE)]).get(MIDDLE)?.dragon).toEqual(nothing);
    // The enemy ahead gives nothing to the team that took it.
    expect(total(counts([monster('DRAGON', JUNGLE)], [ENEMY_MIDDLE]))).toBe(1);
  });

  test("the ground is measured from each player's own base", () => {
    /** The middle laners face each other at `x + y` = `own` and `theirs`. */
    const priorityAt = (own: number, theirs: number) => {
      const at = (participantId: number, sum: number, xp: number) => ({
        participantId,
        totalGold: 3000,
        xp,
        minionsKilled: 50,
        jungleMinionsKilled: 0,
        position: { x: sum / 2, y: sum / 2 },
      });
      const frame: TimelineFrameDto = {
        timestamp: 0,
        events: [monster('DRAGON', JUNGLE)],
        participantFrames: {
          [MIDDLE]: at(MIDDLE, own, 4000),
          [ENEMY_MIDDLE]: at(ENEMY_MIDDLE, theirs, 3500),
        },
      };
      return objectiveCounts(PLAYERS, [frame]).get(MIDDLE)?.dragon.priority;
    };
    // The middle of the map is at 14,800. They meet on the red half, then on the blue one.
    expect(priorityAt(15_000, 16_000)).toBe(1);
    expect(priorityAt(13_000, 14_000)).toBe(0);
  });

  test('a timeline that ends early is read at its last frame', () => {
    const all = counts([monster('DRAGON', JUNGLE)], [MIDDLE], 5);
    expect(all.get(MIDDLE)?.dragon.priority).toBe(1);
  });

  test('a player without a position or an opponent holds no priority', () => {
    const frame: TimelineFrameDto = {
      timestamp: 0,
      events: [monster('DRAGON', JUNGLE)],
      participantFrames: {},
    };
    const alone = PLAYERS.filter((p) => p.participantId !== ENEMY_MIDDLE).map((p) =>
      p.participantId === BOTTOM ? { ...p, position: null } : p,
    );
    const all = objectiveCounts(alone, [frame]);
    expect(all.get(MIDDLE)?.dragon).toEqual(nothing);
    expect(all.get(BOTTOM)?.dragon).toEqual(nothing);
  });

  test('a monster neither team killed, and other monsters, count for nobody', () => {
    const kills = [kill(T - 1000, TOP, 6)];
    expect(total(counts([...kills, monster('RIFTHERALD', 0, { team: 300 })], [TOP]))).toBe(0);
    expect(total(counts([...kills, monster('ATAKHAN', JUNGLE)], [TOP]))).toBe(0);
  });

  test('void grubs come one by one; an enemy who hit the monster gets nothing', () => {
    const grub = monster('HORDE', JUNGLE, { assists: [TOP, 7] });
    const all = counts([grub, grub, grub]);
    expect(all.get(JUNGLE)?.grub.taken).toBe(3);
    expect(all.get(TOP)?.grub.taken).toBe(3);
    expect(all.get(7)?.grub).toEqual(nothing);
  });

  test('no frames: no counts', () => {
    expect(total(objectiveCounts(PLAYERS, []))).toBe(0);
  });
});

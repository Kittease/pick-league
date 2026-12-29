/**
 * Which of their team's epic monsters each player is credited with, from the timeline (the
 * impact score's `objectives`). Pure. A monster a team kills is not the merit of its five
 * players, nor only of those who hit it: a player who took an enemy down just before, or who held
 * priority in the lane next to it, made it possible.
 */
import {
  type ChampionKillEventDto,
  type EliteMonsterKillEventDto,
  type HistoryImpactStats,
  type ImpactObjective,
  isTimelineEvent,
  type Position,
  type TimelineFrameDto,
} from '@pick-league/shared';

/** The monsters credited, by Riot's type (void grubs come one event each). */
const OBJECTIVE_OF: Readonly<Record<string, ImpactObjective>> = {
  DRAGON: 'dragon',
  BARON_NASHOR: 'baron',
  RIFTHERALD: 'herald',
  HORDE: 'grub',
};

/** The lanes next to each monster: priority there lets the team take it. */
const LANES_NEXT_TO: Readonly<Record<ImpactObjective, readonly Position[]>> = {
  dragon: ['MIDDLE', 'BOTTOM', 'UTILITY'],
  baron: [],
  herald: ['TOP', 'MIDDLE'],
  grub: ['TOP', 'MIDDLE'],
};

/** An enemy taken down this long before the monster died set it up. */
const SET_UP_MS = 60_000;
/** A player who died this long before the monster did holds no priority. */
const DEAD_MS = 30_000;
const FRAME_MS = 60_000;
/** `x + y` of a point plus that of its mirror image across the map. */
const MAP_SPAN = 29_600;

export interface ObjectivePlayer {
  participantId: number;
  teamId: number;
  position: Position | null;
}

const noCounts = (): HistoryImpactStats['objectives'] => ({
  dragon: { taken: 0, setUp: 0, priority: 0 },
  baron: { taken: 0, setUp: 0, priority: 0 },
  herald: { taken: 0, setUp: 0, priority: 0 },
  grub: { taken: 0, setUp: 0, priority: 0 },
});

/** How far a player stands from their own base: the blue one (team 100) is at (0, 0). */
const advance = (player: ObjectivePlayer, { x, y }: { x: number; y: number }): number =>
  player.teamId === 100 ? x + y : MAP_SPAN - (x + y);

const tookPart = (
  e: { killerId: number; assistingParticipantIds?: number[] },
  participantId: number,
): boolean =>
  e.killerId === participantId || (e.assistingParticipantIds ?? []).includes(participantId);

/** The counts of each player, by participant id. */
export function objectiveCounts(
  players: readonly ObjectivePlayer[],
  frames: readonly TimelineFrameDto[],
): Map<number, HistoryImpactStats['objectives']> {
  const counts = new Map(players.map((p) => [p.participantId, noCounts()]));
  const kills: ChampionKillEventDto[] = [];
  const monsters: EliteMonsterKillEventDto[] = [];
  for (const e of frames.flatMap((f) => f.events ?? [])) {
    if (isTimelineEvent(e, 'CHAMPION_KILL')) kills.push(e);
    else if (isTimelineEvent(e, 'ELITE_MONSTER_KILL')) monsters.push(e);
  }

  /**
   * Alive, ahead of the lane opponent in experience, and further up the lane: further from their
   * own base than the opponent is from theirs (they meet on the opponent's half).
   */
  const heldPriority = (p: ObjectivePlayer, objective: ImpactObjective, at: number): boolean => {
    if (p.position === null || !LANES_NEXT_TO[objective].includes(p.position)) return false;
    const opponent = players.find((o) => o.teamId !== p.teamId && o.position === p.position);
    if (!opponent) return false;
    const died = kills.some(
      (k) => k.victimId === p.participantId && k.timestamp >= at - DEAD_MS && k.timestamp <= at,
    );
    if (died) return false;
    const frame = frames[Math.min(Math.floor(at / FRAME_MS), frames.length - 1)];
    const own = frame?.participantFrames?.[String(p.participantId)];
    const theirs = frame?.participantFrames?.[String(opponent.participantId)];
    if (!own?.position || !theirs?.position || !(own.xp > theirs.xp)) return false;
    return advance(p, own.position) > advance(opponent, theirs.position);
  };

  for (const monster of monsters) {
    const objective = OBJECTIVE_OF[monster.monsterType];
    if (!objective) continue;
    const at = monster.timestamp;
    const setUp = kills.filter((k) => k.timestamp >= at - SET_UP_MS && k.timestamp < at);
    // A monster neither team killed has another team id: nobody's.
    for (const p of players.filter((q) => q.teamId === monster.killerTeamId)) {
      const own = counts.get(p.participantId)?.[objective];
      if (!own) continue;
      // Once per monster: the most direct part counts.
      if (tookPart(monster, p.participantId)) own.taken++;
      else if (setUp.some((k) => tookPart(k, p.participantId))) own.setUp++;
      else if (heldPriority(p, objective, at)) own.priority++;
    }
  }
  return counts;
}

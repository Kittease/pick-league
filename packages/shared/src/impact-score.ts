/**
 * Impact score of a ranked game: 0..100, how much a player weighed on the game, for their role.
 * Pure: the worker stores what the score reads of each player (`HistoryImpactStats`), the API
 * computes the score on every read, so a change of numbers here applies to every stored game.
 *
 * Five axes, each a sum of points per statistic (`IMPACT_CONFIG.points`), mapped to 0..100
 * between a floor and a top that depend on the role (`IMPACT_CONFIG.ranges`). The score is the
 * share of all attainable points the player got, so an axis weighs by the width of its range.
 *
 * It is about the player, not the result: no term reads who won, an epic monster is credited to
 * the players who made it possible (`ImpactObjective`), and the lane is read at 15 minutes
 * against what its matchup gives on average (`laneExpectation`).
 */
import type { Position } from './domain.ts';

export const IMPACT_AXES = ['fighting', 'farming', 'early', 'vision', 'objectives'] as const;
export type ImpactAxis = (typeof IMPACT_AXES)[number];

export const IMPACT_OBJECTIVES = ['dragon', 'baron', 'herald', 'grub'] as const;
export type ImpactObjective = (typeof IMPACT_OBJECTIVES)[number];

/** How many of the team's kills of one kind of epic monster the player is credited with, and why. */
export interface ObjectiveCounts {
  /** Killed it or assisted. */
  taken: number;
  /** Not there, but took an enemy champion down in the minute before. */
  setUp: number;
  /** Neither, but held priority in the lane next to it. */
  priority: number;
}

/** What is kept of a participant for the score (history_participants.impact_stats). */
export interface HistoryImpactStats {
  // The participant itself.
  /** damageDealtToObjectives */
  objectiveDamage: number;
  /** firstBloodKill or firstBloodAssist */
  firstBlood: boolean;
  /** firstTowerKill or firstTowerAssist */
  firstTurretTakedown: boolean;

  // Its challenges.
  goldPerMinute: number;
  damagePerMinute: number;
  visionScorePerMinute: number;
  /** 0..1 */
  killParticipation: number;
  /** damageTakenOnTeamPercentage, 0..1 */
  damageTakenShare: number;
  /** teamDamagePercentage, 0..1 */
  damageShare: number;
  soloKills: number;
  /** pickKillWithAlly */
  pickKills: number;
  /** saveAllyFromDeath */
  savedAllies: number;
  /** laneMinionsFirst10Minutes */
  laneMinionsAt10: number;
  /** jungleCsBefore10Minutes */
  jungleCsAt10: number;
  /** enemyJungleMonsterKills */
  enemyJungleKills: number;
  buffsStolen: number;
  /** completeSupportQuestInTime */
  supportQuestInTime: boolean;
  /** turretPlatesTaken */
  turretPlates: number;
  /** initialCrabCount */
  initialCrabs: number;
  /** scuttleCrabKills */
  scuttleCrabs: number;
  /** controlWardTimeCoverageInRiverOrEnemyHalf, 0..1 */
  controlWardCoverage: number;
  controlWardsPlaced: number;
  wardTakedowns: number;
  stealthWardsPlaced: number;
  epicMonsterSteals: number;
  turretTakedowns: number;

  // The timeline.
  /** The epic monsters the player's team killed, by what the player did for each. */
  objectives: Record<ImpactObjective, ObjectiveCounts>;
  /** Total gold, experience and CS at 15 minutes (at the end of a shorter game). */
  gold15: number;
  xp15: number;
  /** Lane minions + monsters. */
  cs15: number;

  // The lane statistics, read when the game is stored.
  /** What the lane's matchup gives one player at 15 minutes on average; null when unknown. */
  laneExpected: LaneLead | null;
}

/** Gold, experience and CS ahead of the lane opponent. */
export interface LaneLead {
  gold: number;
  xp: number;
  cs: number;
}

/** Everything the score reads about one player of one game. */
export interface ImpactInput
  extends Omit<HistoryImpactStats, 'gold15' | 'xp15' | 'cs15' | 'laneExpected'> {
  position: Position;
  durationS: number;
  kills: number;
  deaths: number;
  assists: number;
  /** Lane minions + monsters, end of game. */
  cs: number;
  /**
   * At 15 minutes: own minus the lane opponent's (the other team's player in the same position),
   * minus what the matchup gives on average (`laneExpected`, 0 when null). 0 without an opponent.
   */
  goldLead15: number;
  xpLead15: number;
  csLead15: number;
  /** Own vision score per minute over the opponent's; null without an opponent or when theirs is 0. */
  visionRatio: number | null;
}

export interface ImpactScore {
  /** 0..100, one decimal. */
  score: number;
  /** Each axis, 0..100, one decimal. */
  axes: Record<ImpactAxis, number>;
}

type PerRole<T> = Record<Position, T>;
type Range = readonly [floor: number, top: number];

const perRole = <T>(TOP: T, JUNGLE: T, MIDDLE: T, BOTTOM: T, UTILITY: T): PerRole<T> => ({
  TOP,
  JUNGLE,
  MIDDLE,
  BOTTOM,
  UTILITY,
});

/**
 * Every number of the score. `k`: points per unit; `bench`: the value worth 0 points; `max`: the
 * most a term gives; `short…`: the value in a game under `shortGameS`. A term a role does not
 * have is 0 for it (`k: 0`), or is listed under the only roles that have it.
 */
export const IMPACT_CONFIG = {
  /** Games shorter than this use the `short…` numbers. */
  shortGameS: 20 * 60,
  /** Kills, deaths and assists count per this many minutes of game… */
  kdaMinutes: 30,
  /** …of a game of at least this many. */
  kdaMinMinutes: 15,
  points: {
    fighting: {
      kills: perRole(0.8, 0.75, 0.75, 0.75, 0.85),
      deaths: perRole(1.5, 1.5, 1.5, 1.5, 1.25),
      deathless: 4,
      assists: perRole(0.4, 0.375, 0.375, 0.375, 0.45),
      damagePerMinute: {
        k: perRole(0.00705, 0.0072, 0.00675, 0.00675, 0.0045),
        shortFactor: 5 / 3,
        max: 10,
      },
      /** On percentages, like the two shares. */
      killParticipation: { k: perRole(0.28, 0.25, 0.26, 0.24, 0.28), bench: 25 },
      damageTakenShare: perRole(0.07, 0.05, 0.05, 0.03, 0.06),
      damageShare: perRole(0.09, 0.05, 0.07, 0.1, 0.06),
      firstBlood: 2,
      soloKills: { k: perRole(0.75, 0, 0.85, 1.5, 0), max: 10 },
      /** Per minute of game. */
      picks: {
        k: perRole(0, 7.5, 0, 0, 6),
        shortK: perRole(0, 7.5, 0, 0, 10),
        max: perRole(0, 5, 0, 0, 4),
      },
      savedAllies: { k: perRole(0, 0, 0, 0, 1), shortK: perRole(0, 0, 0, 0, 1.5), max: 3 },
    },
    farming: {
      /** Both benches, per minute, are lower in a short game. */
      shortBenchFactor: 10 / 13,
      goldPerMinute: {
        k: perRole(0.055, 0.045, 0.045, 0.04, 0.06),
        bench: perRole(350, 350, 350, 350, 270),
        max: 10,
      },
      csPerMinute: { k: perRole(2.2, 1.5, 1.8, 1.8, 0), bench: perRole(5.5, 6, 5.7, 6.1, 0) },
      laneMinionsAt10: { k: perRole(0.35, 0, 0.35, 0.37, 0), bench: perRole(54, 0, 53, 51, 0) },
      jungleCsAt10: {
        k: perRole(0, 0.2, 0, 0, 0),
        shortK: perRole(0, 0.32, 0, 0, 0),
        bench: 45,
      },
      enemyJungleKills: perRole(0, 0.1, 0, 0, 0),
      buffsStolen: { k: perRole(0, 0.5, 0, 0, 0), max: 2.5 },
      supportQuest: { inTime: perRole(0, 0, 0, 0, 1.5), late: perRole(0, 0, 0, 0, -3) },
    },
    early: {
      goldLead15: perRole(0.002, 0.002, 0.002, 0.002, 0.004),
      xpLead15: perRole(0.0015, 0.0015, 0.0015, 0.0015, 0.003),
      csLead15: perRole(0.06, 0.06, 0.06, 0.06, 0),
      turretPlates: { k: perRole(0.3, 0, 0.3, 0.3, 0), max: 2.5 },
      /** By the number of first crabs taken: 0, 1, 2 or more. */
      initialCrabs: perRole<readonly [number, number, number]>(
        [0, 0, 0],
        [-2.5, 1.5, 3],
        [0, 0, 0],
        [0, 0, 0],
        [0, 0, 0],
      ),
    },
    vision: {
      visionScorePerMinute: {
        k: perRole(7.1, 7.1, 7, 7, 5.2),
        bench: perRole(0.5, 0.68, 0.55, 0.55, 1.45),
        shortBench: perRole(0.2273, 0.3091, 0.25, 0.25, 0.6591),
        max: 8.5,
      },
      /** On the ratio to the opponent's, 1 = the same vision. At most ± `max`. */
      visionRatio: { k: perRole(2, 3, 2, 2, 4), max: 4 },
      controlWardCoverage: perRole(0, 0, 0, 0, 3),
      /** The three wards terms: per minute of game. */
      controlWards: {
        k: perRole(0, 0, 0, 0, 17.5),
        none: perRole(0, 0, 0, 0, -3),
        max: 3.5,
      },
      wardTakedowns: {
        k: perRole(0, 0, 0, 0, 35 / 3),
        shortK: perRole(0, 0, 0, 0, 13.417),
        max: 3.5,
      },
      stealthWards: { k: perRole(0, 0, 0, 0, 5.25), shortK: perRole(0, 0, 0, 0, 7), max: 3.5 },
    },
    objectives: {
      /** What one epic monster counts for, by what the player did for it. */
      credit: { taken: 1, setUp: 1, priority: 1 } satisfies Record<keyof ObjectiveCounts, number>,
      dragon: { k: 2, shortK: 4, max: Number.POSITIVE_INFINITY },
      baron: { k: 2, shortK: 2, max: 4 },
      herald: { k: 3, shortK: 3, max: 3 },
      grub: { k: 0.5, shortK: 0.5, max: 1.5 },
      objectiveDamage: { k: perRole(0.00024, 0.00005, 0.00024, 0.00012, 0), max: 4 },
      steals: { k: 3.5, max: 5 },
      turretTakedowns: perRole(0.85, 0, 0.75, 0.75, 0),
      firstTurret: 3,
      scuttleCrabs: { k: perRole(0, 0.5, 0, 0, 0), max: 2 },
    },
  },
  /** The points worth 0 and 100 on each axis: nearly every high-elo player of the role is between. */
  ranges: {
    TOP: {
      fighting: [-10, 37],
      farming: [-3.5, 35.5],
      early: [-13.5, 17],
      vision: [-1, 10],
      objectives: [0, 20.5],
    },
    JUNGLE: {
      fighting: [-4.5, 43.5],
      farming: [2, 30.5],
      early: [-12, 14],
      vision: [-2.5, 10.5],
      objectives: [0, 20],
    },
    MIDDLE: {
      fighting: [-9.5, 40.5],
      farming: [1.5, 34.5],
      early: [-10.5, 14],
      vision: [-2.5, 8],
      objectives: [0, 22],
    },
    BOTTOM: {
      fighting: [-9.5, 42.5],
      farming: [0, 32.5],
      early: [-13.5, 16.5],
      vision: [-2.5, 8.5],
      objectives: [0, 23],
    },
    UTILITY: {
      fighting: [-4, 38.5],
      farming: [-4.5, 11.5],
      early: [-10.5, 10.5],
      vision: [4, 23.5],
      objectives: [0, 15],
    },
  } satisfies PerRole<Record<ImpactAxis, Range>>,
  lane: {
    /** Lanes at the average (no lead) added to a champion's own: few lanes say little. */
    championLanes: 200,
    /** Lanes at the two champions' averages added to those of the matchup. */
    pairLanes: 30,
  },
} as const;

const clamp = (v: number, lo: number, hi: number): number => Math.min(hi, Math.max(lo, v));

/** Rounded to `decimals`; never -0. */
const round = (v: number, decimals: number): number =>
  Math.round(v * 10 ** decimals) / 10 ** decimals + 0;

function fightingPoints(i: ImpactInput, minutes: number, short: boolean): number {
  const c = IMPACT_CONFIG.points.fighting;
  const role = i.position;
  const per30 = IMPACT_CONFIG.kdaMinutes / Math.max(minutes, IMPACT_CONFIG.kdaMinMinutes);
  const damageK = c.damagePerMinute.k[role] * (short ? c.damagePerMinute.shortFactor : 1);
  const pickK = (short ? c.picks.shortK : c.picks.k)[role];
  const savedK = (short ? c.savedAllies.shortK : c.savedAllies.k)[role];
  return (
    c.kills[role] * i.kills * per30 -
    c.deaths[role] * i.deaths * per30 +
    (i.deaths === 0 ? c.deathless : 0) +
    c.assists[role] * i.assists * per30 +
    Math.min(c.damagePerMinute.max, damageK * i.damagePerMinute) +
    c.killParticipation.k[role] * (100 * i.killParticipation - c.killParticipation.bench) +
    c.damageTakenShare[role] * 100 * i.damageTakenShare +
    c.damageShare[role] * 100 * i.damageShare +
    (i.firstBlood ? c.firstBlood : 0) +
    Math.min(c.soloKills.max, c.soloKills.k[role] * i.soloKills) +
    Math.min(c.picks.max[role], (pickK * i.pickKills) / minutes) +
    Math.min(c.savedAllies.max, savedK * i.savedAllies)
  );
}

function farmingPoints(i: ImpactInput, minutes: number, short: boolean): number {
  const c = IMPACT_CONFIG.points.farming;
  const role = i.position;
  const benchFactor = short ? c.shortBenchFactor : 1;
  const goldBench = c.goldPerMinute.bench[role] * benchFactor;
  const csBench = c.csPerMinute.bench[role] * benchFactor;
  const jungleK = (short ? c.jungleCsAt10.shortK : c.jungleCsAt10.k)[role];
  return (
    Math.min(c.goldPerMinute.max, c.goldPerMinute.k[role] * (i.goldPerMinute - goldBench)) +
    c.csPerMinute.k[role] * (i.cs / minutes - csBench) +
    c.laneMinionsAt10.k[role] * (i.laneMinionsAt10 - c.laneMinionsAt10.bench[role]) +
    jungleK * (i.jungleCsAt10 - c.jungleCsAt10.bench) +
    c.enemyJungleKills[role] * i.enemyJungleKills +
    Math.min(c.buffsStolen.max, c.buffsStolen.k[role] * i.buffsStolen) +
    (i.supportQuestInTime ? c.supportQuest.inTime : c.supportQuest.late)[role]
  );
}

function earlyPoints(i: ImpactInput): number {
  const c = IMPACT_CONFIG.points.early;
  const role = i.position;
  const [noCrab, oneCrab, twoCrabs] = c.initialCrabs[role];
  return (
    c.goldLead15[role] * i.goldLead15 +
    c.xpLead15[role] * i.xpLead15 +
    c.csLead15[role] * i.csLead15 +
    Math.min(c.turretPlates.max, c.turretPlates.k[role] * i.turretPlates) +
    (i.initialCrabs >= 2 ? twoCrabs : i.initialCrabs >= 1 ? oneCrab : noCrab)
  );
}

function visionPoints(i: ImpactInput, minutes: number, short: boolean): number {
  const c = IMPACT_CONFIG.points.vision;
  const role = i.position;
  const bench = (short ? c.visionScorePerMinute.shortBench : c.visionScorePerMinute.bench)[role];
  const ratioPoints = i.visionRatio === null ? 0 : c.visionRatio.k[role] * (i.visionRatio - 1);
  const takedownK = (short ? c.wardTakedowns.shortK : c.wardTakedowns.k)[role];
  const stealthK = (short ? c.stealthWards.shortK : c.stealthWards.k)[role];
  return (
    Math.min(
      c.visionScorePerMinute.max,
      c.visionScorePerMinute.k[role] * (i.visionScorePerMinute - bench),
    ) +
    clamp(ratioPoints, -c.visionRatio.max, c.visionRatio.max) +
    c.controlWardCoverage[role] * i.controlWardCoverage +
    (i.controlWardsPlaced === 0
      ? c.controlWards.none[role]
      : Math.min(c.controlWards.max, (c.controlWards.k[role] * i.controlWardsPlaced) / minutes)) +
    Math.min(c.wardTakedowns.max, (takedownK * i.wardTakedowns) / minutes) +
    Math.min(c.stealthWards.max, (stealthK * i.stealthWardsPlaced) / minutes)
  );
}

function objectivesPoints(i: ImpactInput, short: boolean): number {
  const c = IMPACT_CONFIG.points.objectives;
  const role = i.position;
  let monsters = 0;
  for (const kind of IMPACT_OBJECTIVES) {
    const { taken, setUp, priority } = i.objectives[kind];
    const credit = c.credit.taken * taken + c.credit.setUp * setUp + c.credit.priority * priority;
    monsters += Math.min(c[kind].max, (short ? c[kind].shortK : c[kind].k) * credit);
  }
  return (
    monsters +
    Math.min(c.objectiveDamage.max, c.objectiveDamage.k[role] * i.objectiveDamage) +
    Math.min(c.steals.max, c.steals.k * i.epicMonsterSteals) +
    c.turretTakedowns[role] * i.turretTakedowns +
    (i.firstTurretTakedown ? c.firstTurret : 0) +
    Math.min(c.scuttleCrabs.max, c.scuttleCrabs.k[role] * i.scuttleCrabs)
  );
}

/** The raw points of each axis, before their floor and top. */
export function impactPoints(input: ImpactInput): Record<ImpactAxis, number> {
  const minutes = input.durationS / 60;
  const short = input.durationS < IMPACT_CONFIG.shortGameS;
  return {
    fighting: fightingPoints(input, minutes, short),
    farming: farmingPoints(input, minutes, short),
    early: earlyPoints(input),
    vision: visionPoints(input, minutes, short),
    objectives: objectivesPoints(input, short),
  };
}

export function impactScore(input: ImpactInput): ImpactScore {
  const points = impactPoints(input);
  const ranges: Record<ImpactAxis, Range> = IMPACT_CONFIG.ranges[input.position];
  const axes = {} as Record<ImpactAxis, number>;
  let got = 0;
  let attainable = 0;
  for (const axis of IMPACT_AXES) {
    const [floor, top] = ranges[axis];
    const width = top - floor;
    const own = clamp(points[axis] - floor, 0, width);
    axes[axis] = round((100 * own) / width, 1);
    got += own;
    attainable += width;
  }
  return { score: round((100 * got) / attainable, 1), axes };
}

/** A player's row as the score needs it (what the worker stored, plus columns it already had). */
export interface ImpactPlayer {
  position: Position | null;
  teamId: number;
  kills: number;
  deaths: number;
  assists: number;
  cs: number;
  impactStats: HistoryImpactStats | null;
}

/**
 * The score's input for `me`; `opponent` is the other team's player in the same position (null
 * when there is none). Null when `me` has no position or no stored stats.
 */
export function impactInput(
  me: ImpactPlayer,
  opponent: ImpactPlayer | null,
  durationS: number,
): ImpactInput | null {
  if (me.position === null || me.impactStats === null) return null;
  const { gold15, xp15, cs15, laneExpected, ...stats } = me.impactStats;
  const theirs = opponent?.impactStats ?? null;
  return {
    ...stats,
    position: me.position,
    durationS,
    kills: me.kills,
    deaths: me.deaths,
    assists: me.assists,
    cs: me.cs,
    goldLead15: theirs ? gold15 - theirs.gold15 - (laneExpected?.gold ?? 0) : 0,
    xpLead15: theirs ? xp15 - theirs.xp15 - (laneExpected?.xp ?? 0) : 0,
    csLead15: theirs ? cs15 - theirs.cs15 - (laneExpected?.cs ?? 0) : 0,
    visionRatio:
      theirs && theirs.visionScorePerMinute > 0
        ? stats.visionScorePerMinute / theirs.visionScorePerMinute
        : null,
  };
}

/** Ranks by score, 1 = best; equal scores share the better rank (90, 90, 80 → 1, 1, 3). */
export function impactRanks(scores: readonly (number | null)[]): (number | null)[] {
  return scores.map((score) =>
    score === null ? null : 1 + scores.filter((s) => s !== null && s > score).length,
  );
}

/** One row of the lane statistics at 15 minutes: own minus enemy, summed over the lanes played. */
export interface LaneSums {
  games15: number;
  gold15Sum: number;
  xp15Sum: number;
  cs15Sum: number;
}

export interface LanePlayer {
  position: Position;
  championId: number;
}

export interface LanePairSums extends LaneSums, LanePlayer {
  enemyPosition: Position;
  enemyId: number;
}

/** The same sums over every enemy of the champion's own position. */
export interface LaneChampionSums extends LaneSums, LanePlayer {}

/**
 * What the matchup gives `me` at 15 minutes on average (gold, experience, CS ahead of the lane
 * opponent). `duo`: the teammate in the other bot position (bot lane only). `enemies`: the enemy
 * in the same position, or both enemy bot laners. Null when the lane is not complete.
 */
export function laneExpectation(
  me: LanePlayer,
  duo: LanePlayer | null,
  enemies: readonly LanePlayer[],
  pairs: readonly LanePairSums[],
  champions: readonly LaneChampionSums[],
): LaneLead | null {
  const [enemy, otherEnemy] = enemies;
  if (!enemy) return null;
  const { championLanes, pairLanes } = IMPACT_CONFIG.lane;
  type Stat = 'gold15Sum' | 'xp15Sum' | 'cs15Sum';

  /** The champion's average lead, held back while it has few lanes. */
  const effect = (p: LanePlayer, stat: Stat): number => {
    const row = champions.find((c) => c.position === p.position && c.championId === p.championId);
    return row ? row[stat] / (row.games15 + championLanes) : 0;
  };
  /** The matchup's own average, leaning on the two champions' while it has few lanes. */
  const matchup = (a: LanePlayer, b: LanePlayer, stat: Stat): number => {
    const row = pairs.find(
      (p) =>
        p.position === a.position &&
        p.championId === a.championId &&
        p.enemyPosition === b.position &&
        p.enemyId === b.championId,
    );
    const prior = effect(a, stat) - effect(b, stat);
    return ((row?.[stat] ?? 0) + pairLanes * prior) / ((row?.games15 ?? 0) + pairLanes);
  };

  let lead: (stat: Stat) => number;
  if (me.position === 'BOTTOM' || me.position === 'UTILITY') {
    if (!duo || !otherEnemy) return null;
    // The bot lane's rows hold the lead of the two players together: half the sum of the four
    // pairs estimates it, and half of that is one player's share.
    lead = (stat) =>
      (matchup(me, enemy, stat) +
        matchup(me, otherEnemy, stat) +
        matchup(duo, enemy, stat) +
        matchup(duo, otherEnemy, stat)) /
      4;
  } else {
    lead = (stat) => matchup(me, enemy, stat);
  }
  return {
    gold: round(lead('gold15Sum'), 1),
    xp: round(lead('xp15Sum'), 1),
    cs: round(lead('cs15Sum'), 2),
  };
}

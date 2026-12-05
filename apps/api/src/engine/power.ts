/**
 * Power curves: how a champion+role's team win probability moves minute by minute (and level by
 * level) compared with the role, from a champion-blind win-probability model on team gold and XP
 * (stats_wp_model). It explains a champion or a draft and never changes a score.
 */
import {
  POWER_BAND_MINUTES,
  type Position,
  type PowerBands,
  type PowerCurve,
  type TeamPower,
} from '@pick-league/shared';
import { ENGINE_CONFIG } from './config.ts';
import { round, shrink } from './math.ts';
import type { PowerRow } from './types.ts';

const P = ENGINE_CONFIG.power;
const MINUTES = 36;
const LEVELS = 18;

/**
 * Cumulative XP needed to reach level 2 … 18: level n+1 needs 180 + 100·n more than level n.
 * The level itself is not stored (`level_by_minute` was dropped), so it is derived from
 * `xp_by_minute` with these thresholds, in SQL and here.
 */
export const LEVEL_XP = [
  280, 660, 1140, 1720, 2400, 3180, 4060, 5040, 6120, 7300, 8580, 9960, 11440, 13020, 14700, 16480,
  18360,
] as const;

/** Champion level (1 … 18) for a cumulative XP total. */
export function levelFromXp(xp: number): number {
  let level = 1;
  for (const threshold of LEVEL_XP) {
    if (xp < threshold) break;
    level++;
  }
  return level;
}

/**
 * Sum of `points[from..to]` (both included); a missing or null point counts 0. The bands of a power
 * curve are such sums, so early + mid + late add up to the whole minute curve.
 */
export function bandSum(
  points: ArrayLike<number | null | undefined>,
  from: number,
  to: number,
): number {
  let sum = 0;
  for (let i = from; i <= to && i < points.length; i++) sum += points[i] ?? 0;
  return sum;
}

/** Early / mid / late sums of a minute curve (index = minute), over `POWER_BAND_MINUTES`. */
export function minuteBands(points: ArrayLike<number | null | undefined>): {
  early: number;
  mid: number;
  late: number;
} {
  const { early, mid, late } = POWER_BAND_MINUTES;
  return {
    early: bandSum(points, early[0], early[1]),
    mid: bandSum(points, mid[0], mid[1]),
    late: bandSum(points, late[0], late[1]),
  };
}

/** Steps and Σ change of win probability (millionths) at one minute or level. */
interface Cell {
  steps: number;
  dwp: number;
}

/** A champion+role's (or a whole role's) cells: index = minute 0..35, level − 1. */
interface Cells {
  minute: Cell[];
  level: Cell[];
}

export interface PowerIndex {
  /** Per `position|championId`. */
  champions: Map<string, Cells>;
  /** Per position: every champion of the role. */
  roles: Map<Position, Cells>;
}

/** The 1/3 and 2/3 quantiles of late − early over a role's champions with a curve. */
export interface PowerStyleCuts {
  low: number;
  high: number;
}

const championKey = (role: Position, championId: number) => `${role}|${championId}`;

const emptyCells = (): Cells => ({
  minute: Array.from({ length: MINUTES }, () => ({ steps: 0, dwp: 0 })),
  level: Array.from({ length: LEVELS }, () => ({ steps: 0, dwp: 0 })),
});

/** No "-0" in responses. */
const noNegativeZero = (x: number) => (x === 0 ? 0 : x);

/** Sums `rows` (every patch given) per champion+role and per role, on both axes. */
export function indexPower(rows: readonly PowerRow[]): PowerIndex {
  const champions = new Map<string, Cells>();
  const roles = new Map<Position, Cells>();
  for (const r of rows) {
    const i = r.axis === 0 ? r.x : r.x - 1;
    if (i < 0 || i >= (r.axis === 0 ? MINUTES : LEVELS)) continue;
    const key = championKey(r.position, r.championId);
    const own = champions.get(key) ?? emptyCells();
    champions.set(key, own);
    const role = roles.get(r.position) ?? emptyCells();
    roles.set(r.position, role);
    for (const cells of [own, role]) {
      const cell = (r.axis === 0 ? cells.minute : cells.level)[i] as Cell;
      cell.steps += r.steps;
      cell.dwp += r.dwpSum;
    }
  }
  return { champions, roles };
}

/** Raw (unshrunk) delta of a cell vs the role's, in win probability per step; null without steps. */
function rawDelta(own: Cell, role: Cell): number | null {
  if (own.steps === 0 || role.steps === 0) return null;
  return own.dwp / 1e6 / own.steps - role.dwp / 1e6 / role.steps;
}

/** A champion's games: its participants at minute 0 (every counted game has a step there). */
const gamesOf = (own: Cells) => own.minute[0]?.steps ?? 0;

/** Early / mid / late: Σ of the raw minute deltas over each band, shrunk once on the games. */
function bandsOf(own: Cells, role: Cells): { early: number; mid: number; late: number } {
  const sums = minuteBands(own.minute.map((cell, t) => rawDelta(cell, role.minute[t] as Cell)));
  const games = gamesOf(own);
  return {
    early: shrink(sums.early, games, P.bandK),
    mid: shrink(sums.mid, games, P.bandK),
    late: shrink(sums.late, games, P.bandK),
  };
}

function quantile(sorted: readonly number[], q: number): number {
  if (sorted.length === 0) return 0;
  const pos = (sorted.length - 1) * q;
  const lo = Math.floor(pos);
  const a = sorted[lo] as number;
  const b = sorted[Math.ceil(pos)] as number;
  return a + (b - a) * (pos - lo);
}

/** The 1/3 and 2/3 quantiles of late − early over `role`'s champions with a curve. */
export function roleStyleCuts(index: PowerIndex, role: Position): PowerStyleCuts {
  const roleCells = index.roles.get(role);
  const scales: number[] = [];
  if (roleCells) {
    const prefix = `${role}|`;
    for (const [key, own] of index.champions) {
      if (!key.startsWith(prefix) || gamesOf(own) < P.minGames) continue;
      const b = bandsOf(own, roleCells);
      scales.push(b.late - b.early);
    }
  }
  scales.sort((a, b) => a - b);
  return { low: quantile(scales, 1 / 3), high: quantile(scales, 2 / 3) };
}

/**
 * Power curve of `championId` in `role`: null without rows or under `power.minGames` games.
 * Points are shrunk on their own steps, bands once on the games (never twice). `cuts` (the role's
 * terciles of late − early, `roleStyleCuts`) can be passed when several champions of a role are
 * asked for.
 */
export function championPower(
  index: PowerIndex,
  role: Position,
  championId: number,
  cuts?: PowerStyleCuts,
  options: { serveLevels: boolean } = { serveLevels: P.serveLevels },
): PowerCurve | null {
  const own = index.champions.get(championKey(role, championId));
  const roleCells = index.roles.get(role);
  if (!own || !roleCells) return null;
  const games = gamesOf(own);
  if (games < P.minGames) return null;
  const points = (cells: Cell[], roleOf: Cell[], k: number) =>
    cells.map((cell, i) => {
      const raw = rawDelta(cell, roleOf[i] as Cell);
      if (raw === null || cell.steps < P.minSteps) return null;
      return noNegativeZero(round(shrink(raw, cell.steps, k), 6));
    });
  const b = bandsOf(own, roleCells);
  const { low, high } = cuts ?? roleStyleCuts(index, role);
  const scale = b.late - b.early;
  const bands: PowerBands = {
    early: noNegativeZero(round(b.early, 4)),
    mid: noNegativeZero(round(b.mid, 4)),
    late: noNegativeZero(round(b.late, 4)),
    style: scale <= low ? 'early' : scale >= high ? 'late' : 'even',
  };
  const curve: PowerCurve = {
    byMinute: points(own.minute, roleCells.minute, P.pointK.minute),
    bands,
    games,
  };
  if (options.serveLevels) curve.byLevel = points(own.level, roleCells.level, P.pointK.level);
  return curve;
}

/** Sum of the team members' bands (a champion without a curve counts 0). */
export function teamPower(
  index: PowerIndex,
  team: readonly { championId: number; role: Position }[],
): TeamPower {
  let early = 0;
  let mid = 0;
  let late = 0;
  let champions = 0;
  for (const m of team) {
    const own = index.champions.get(championKey(m.role, m.championId));
    const roleCells = index.roles.get(m.role);
    if (!own || !roleCells || gamesOf(own) < P.minGames) continue;
    const b = bandsOf(own, roleCells);
    champions += 1;
    early += b.early;
    mid += b.mid;
    late += b.late;
  }
  return {
    early: noNegativeZero(round(early, 4)),
    mid: noNegativeZero(round(mid, 4)),
    late: noNegativeZero(round(late, 4)),
    champions,
  };
}

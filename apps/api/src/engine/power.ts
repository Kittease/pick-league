/**
 * Power curves: how a champion+role's team win probability moves minute by minute (and level by
 * level) compared with the role, from a champion-blind win-probability model on team gold and XP
 * (stats_wp_model). It explains a champion or a draft and never changes a score.
 */
import { POWER_BAND_MINUTES } from '@pick-league/shared';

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

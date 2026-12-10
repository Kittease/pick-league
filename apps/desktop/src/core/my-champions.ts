import { MAX_INCLUDE_CHAMPION_IDS } from '@pick-league/shared';
import type { MasteryEntry } from './app-state.ts';

/**
 * "My champions": the champions the user plays, shown first in champion select (setting
 * `myChampionsFirst`). Both thresholds follow the engine's own curves (docs/architecture.md,
 * Picks): the mastery term stops costing much from its 20k bucket (−2.2 points for 5k–20k,
 * −1.0 for 20k–50k, positive from 100k), the experience term turns positive from 4–7 ranked games
 * in the window (+0.5).
 */
export const MY_CHAMPIONS = {
  /** Mastery points from which a champion is one of the user's. */
  minMasteryPoints: 20_000,
  /** Or this many ranked games on it over the last `EXPERIENCE_WINDOW_DAYS` days. */
  minRecentGames: 4,
} as const;

/** Whether the user plays `championId` (see `MY_CHAMPIONS`). */
export function isMyChampion(
  championId: number,
  mastery: Readonly<Record<number, MasteryEntry>>,
  experience: readonly { championId: number; games: number }[] | null,
): boolean {
  if ((mastery[championId]?.points ?? 0) >= MY_CHAMPIONS.minMasteryPoints) return true;
  const games = (experience ?? [])
    .filter((e) => e.championId === championId)
    .reduce((n, e) => n + e.games, 0);
  return games >= MY_CHAMPIONS.minRecentGames;
}

/**
 * Every champion the user plays, ascending, at most `MAX_INCLUDE_CHAMPION_IDS` (the most
 * mastered first if there are more): sent as the picks request's `includeChampionIds`, so those
 * past the top still come with their score. The role is the API's: it returns only those with
 * data in the role being picked.
 */
export function myChampionIds(
  mastery: Readonly<Record<number, MasteryEntry>>,
  experience: readonly { championId: number; games: number }[] | null,
): number[] {
  const ids = new Set<number>();
  for (const key of Object.keys(mastery)) ids.add(Number(key));
  for (const e of experience ?? []) ids.add(e.championId);
  const mine = [...ids].filter(
    (id) => Number.isInteger(id) && id > 0 && isMyChampion(id, mastery, experience),
  );
  const kept =
    mine.length > MAX_INCLUDE_CHAMPION_IDS
      ? mine
          .sort((a, b) => (mastery[b]?.points ?? 0) - (mastery[a]?.points ?? 0))
          .slice(0, MAX_INCLUDE_CHAMPION_IDS)
      : mine;
  return kept.sort((a, b) => a - b);
}

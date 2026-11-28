/**
 * Experience term of the picks: how players with the user's recent games on a champion do
 * compared with the champion's average (stats_champion_experience, listed players only). Like the
 * mastery term, every champion gets the curve of all champions.
 */
import { EXPERIENCE_WINDOW_DAYS, type Reason } from '@pick-league/shared';
import { ENGINE_CONFIG } from './config.ts';
import { buildCurveModel, type MasteryEffect, type MasteryModel } from './mastery.ts';
import { formatDelta, formatGames, round } from './math.ts';
import type { ExperienceRow } from './types.ts';

const EDGES: readonly number[] = ENGINE_CONFIG.experience.bucketEdges;
/** Buckets 0 … edges.length (the last one has no upper bound). */
const BUCKETS = EDGES.length + 1;

/** Bucket (0–6) of a number of games on the champion in the window. */
export function experienceBucket(games: number): number {
  if (!Number.isFinite(games) || games < 0) return 0;
  let bucket = 0;
  for (const edge of EDGES) if (edge <= games) bucket++;
  return bucket;
}

/** Games per champion; a champion listed twice keeps its highest count. */
export function experienceGames(
  list: readonly { championId: number; games: number }[],
): Map<number, number> {
  const out = new Map<number, number>();
  for (const { championId, games } of list) {
    const prev = out.get(championId);
    if (prev === undefined || games > prev) out.set(championId, games);
  }
  return out;
}

/** The experience model of `rows`: the curve of all champions (no champion's own deviation). */
export function buildExperienceModel(rows: readonly ExperienceRow[]): MasteryModel {
  return buildCurveModel(rows, BUCKETS, Number.POSITIVE_INFINITY);
}

/** "no game", "1 game", "2–3 games", …, "32+ games". */
function bucketRange(bucket: number): string {
  if (bucket <= 0) return 'no game';
  if (bucket >= EDGES.length) return `${EDGES[EDGES.length - 1]}+ games`;
  const lo = EDGES[bucket - 1] ?? 0;
  const hi = (EDGES[bucket] ?? 0) - 1;
  if (lo === hi) return lo === 1 ? '1 game' : `${lo} games`;
  return `${lo}–${hi} games`;
}

/** The `experience` reason of a candidate the user played `games` times in the window. */
export function experienceReason(effect: MasteryEffect, games: number): Reason {
  const delta = round(effect.delta);
  const days = EXPERIENCE_WINDOW_DAYS;
  const mine =
    games <= 0 ? `no ranked game in ${days} days` : games === 1 ? '1 game' : `${games} games`;
  return {
    kind: 'experience',
    label: `${formatDelta(delta)} with your recent games (${mine}): players with ${bucketRange(experienceBucket(games))} on their champion in the last ${days} days vs its average (all champions, ${formatGames(effect.allGames)})`,
    delta,
    games: effect.allGames,
  };
}

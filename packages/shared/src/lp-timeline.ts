/**
 * LP gained or lost in each ranked game of a player, from the snapshots of their rank in that
 * queue (taken at game starts, after game ends and by a half-hourly poll) and their stored games.
 * Pure: the API computes it on every read, so a late snapshot or a late match fixes the past by
 * itself.
 *
 * Between two consecutive snapshots, `d` is the change of `wins + losses`. The games of the
 * window are those that ended after the first snapshot and at or before the second. When `d` is
 * the number of games, the LP change of the window is theirs: one game → `exact`, several →
 * `combined` (their total). A remake counts only when `d` says it did (Riot counts a remake as a
 * loss for the player who left). Any other count is `unknown`. A window with no rank on one side
 * is `placement`. An LP change with `d = 0` (a dodge, decay) is an adjustment: shown on the
 * graph, never charged to a game. `wins + losses` going down is a new season or split: no window
 * across it.
 */
import { APEX_TIERS, SOLO_TIERS, type SoloTier } from './domain.ts';

/** A rank in one queue: tier, division (1..4, null for Master and above) and LP. */
export interface RankPoint {
  tier: SoloTier;
  division: number | null;
  lp: number;
}

export interface LpSnapshot {
  /** Epoch ms. */
  takenAt: number;
  /** Null: unranked (or in placements). */
  rank: RankPoint | null;
  wins: number;
  losses: number;
}

export interface LpGame {
  id: string;
  /** Epoch ms. */
  startedAt: number;
  /** Epoch ms (start + duration). */
  endedAt: number;
  remake: boolean;
}

export type Promotion = 'up' | 'down' | null;

export type LpChange =
  | { kind: 'exact'; delta: number; before: RankPoint; after: RankPoint; promotion: Promotion }
  | {
      kind: 'combined';
      /** The total of the run of games. */
      delta: number;
      /** How many games share it. */
      games: number;
      before: RankPoint;
      after: RankPoint;
      promotion: Promotion;
    }
  | { kind: 'placement'; before: RankPoint | null; after: RankPoint | null }
  | { kind: 'unknown' };

/** An LP change no game explains (dodge penalty, decay): a point of the graph only. */
export interface LpAdjustment {
  /** Epoch ms of the snapshot that saw it. */
  at: number;
  before: RankPoint;
  after: RankPoint;
  delta: number;
}

/** A point of the LP graph: the rank after a game (matchId) or after an adjustment (null). */
export interface LpPoint {
  at: number;
  ladderLp: number;
  rank: RankPoint;
  matchId: string | null;
}

export interface LpTimeline {
  /** Every game given, by id. */
  games: Map<string, LpChange>;
  adjustments: LpAdjustment[];
  /** The ranks after games and adjustments, oldest first (see `lpSeries`). */
  points: LpPoint[];
}

const DIVISION_TIERS = SOLO_TIERS.filter((t) => !APEX_TIERS.includes(t));
/** Ladder LP where Master starts: the top of Diamond I. */
export const APEX_LADDER_LP = DIVISION_TIERS.length * 400;

/**
 * One LP scale across tiers: Iron IV = 0, +100 per division, +400 per tier; Master and above
 * share one scale from Master's start (their LP alone orders them).
 */
export function ladderLp(rank: RankPoint): number {
  if (APEX_TIERS.includes(rank.tier)) return APEX_LADDER_LP + rank.lp;
  const tier = DIVISION_TIERS.indexOf(rank.tier);
  const division = Math.min(Math.max(rank.division ?? 4, 1), 4);
  return tier * 400 + (4 - division) * 100 + rank.lp;
}

/** Tier then division, comparable: higher is better (apex tiers by tier only). */
function standing(rank: RankPoint): number {
  const tier = SOLO_TIERS.indexOf(rank.tier);
  return tier * 10 + (APEX_TIERS.includes(rank.tier) ? 0 : 4 - (rank.division ?? 4));
}

/** A change of tier or division between two ranks. */
export function promotionOf(before: RankPoint, after: RankPoint): Promotion {
  const a = standing(before);
  const b = standing(after);
  return b > a ? 'up' : b < a ? 'down' : null;
}

const sameSnapshot = (a: LpSnapshot, b: LpSnapshot) =>
  a.wins === b.wins &&
  a.losses === b.losses &&
  a.rank?.tier === b.rank?.tier &&
  a.rank?.division === b.rank?.division &&
  a.rank?.lp === b.rank?.lp;

/**
 * The LP change of each game. `snapshots` and `games` are one player's in one queue; they are
 * sorted here (oldest first). A snapshot equal to the one before it is the same state seen
 * again: it does not split the window (a game that ended just before it may be counted later).
 */
export function lpTimeline(snapshots: readonly LpSnapshot[], games: readonly LpGame[]): LpTimeline {
  const sorted = [...snapshots].sort((a, b) => a.takenAt - b.takenAt);
  const states: LpSnapshot[] = [];
  for (const s of sorted) {
    const last = states.at(-1);
    if (!last || !sameSnapshot(last, s)) states.push(s);
  }
  const ordered = [...games].sort((a, b) => a.endedAt - b.endedAt || a.startedAt - b.startedAt);
  const result: LpTimeline = { games: new Map(), adjustments: [], points: [] };
  for (const g of ordered) result.games.set(g.id, { kind: 'unknown' });

  let next = 0;
  // Games that ended before the first snapshot: no rank before them.
  while (next < ordered.length && (ordered[next]?.endedAt ?? 0) <= (states[0]?.takenAt ?? 0)) {
    next++;
  }
  for (let i = 1; i < states.length; i++) {
    const from = states[i - 1] as LpSnapshot;
    const to = states[i] as LpSnapshot;
    const window: LpGame[] = [];
    while (next < ordered.length && (ordered[next]?.endedAt ?? 0) <= to.takenAt) {
      const g = ordered[next++] as LpGame;
      if (g.endedAt > from.takenAt) window.push(g);
    }
    chargeWindow(result, from, to, window);
  }
  const last = states.at(-1);
  if (last && last.rank === null) {
    // Still unranked: the games since are placements.
    for (; next < ordered.length; next++) {
      const g = ordered[next] as LpGame;
      result.games.set(g.id, { kind: 'placement', before: null, after: null });
    }
  }
  return result;
}

function chargeWindow(
  result: LpTimeline,
  from: LpSnapshot,
  to: LpSnapshot,
  window: readonly LpGame[],
): void {
  const d = to.wins + to.losses - (from.wins + from.losses);
  if (from.rank === null || to.rank === null) {
    for (const g of window) {
      result.games.set(g.id, { kind: 'placement', before: from.rank, after: to.rank });
    }
    const lastGame = window.at(-1);
    if (to.rank && lastGame && d > 0) {
      result.points.push({
        at: lastGame.endedAt,
        ladderLp: ladderLp(to.rank),
        rank: to.rank,
        matchId: lastGame.id,
      });
    }
    return;
  }
  // A new season or split: the counters started over.
  if (d < 0) return;
  const before = from.rank;
  const after = to.rank;
  const delta = ladderLp(after) - ladderLp(before);
  const played = window.filter((g) => !g.remake);
  // Remakes count only when the counter says they did.
  const counted = d === window.length ? window : d === played.length ? played : null;
  if (counted === null) return;
  if (counted.length === 0) {
    if (delta !== 0) {
      result.adjustments.push({ at: to.takenAt, before, after, delta });
      result.points.push({ at: to.takenAt, ladderLp: ladderLp(after), rank: after, matchId: null });
    }
    return;
  }
  const promotion = promotionOf(before, after);
  for (const g of counted) {
    result.games.set(
      g.id,
      counted.length === 1
        ? { kind: 'exact', delta, before, after, promotion }
        : { kind: 'combined', delta, games: counted.length, before, after, promotion },
    );
  }
  const lastGame = counted.at(-1) as LpGame;
  result.points.push({
    at: lastGame.endedAt,
    ladderLp: ladderLp(after),
    rank: after,
    matchId: lastGame.id,
  });
}

/**
 * The points of the graph: the last `games` points that follow a game and the adjustments among
 * them, oldest first, after the point just before them (the rank the first of those games
 * started from), when there is one.
 */
export function lpSeries(timeline: LpTimeline, games: number): LpPoint[] {
  const points = [...timeline.points].sort((a, b) => a.at - b.at);
  let kept = 0;
  let start = points.length;
  while (start > 0 && kept < games) {
    start--;
    if (points[start]?.matchId !== null) kept++;
  }
  while (start < points.length && points[start]?.matchId === null) start++;
  return points.slice(Math.max(0, start - 1));
}

import type {
  HistoryChampionGame,
  HistoryMasteryDto,
  HistoryQueue,
  Position,
} from '@pick-league/shared';
import { averageAxes, type ImpactAxes } from '@pick-league/ui/lib/impact';

/** Pure view logic of the champion stats of the ranked history (`components/champion-stats.tsx`). */

export interface ChampionStatsFilters {
  queue: HistoryQueue;
  /** Null: every lane, games whose lane is unknown included. */
  position: Position | null;
  /** The year of the ranked season; null: all of them. */
  season: number | null;
}

/** The impact scores of some games, averaged. */
export interface ImpactAverage {
  average: number;
  /** The games with a score: the others are left out of every average. */
  games: number;
  /** The averages in wins and in losses; null without such a game. */
  inWins: number | null;
  inLosses: number | null;
  axes: ImpactAxes;
  /** Their lane opponents' average, over the games where the opponent has a score. */
  opponentAxes: ImpactAxes | null;
}

/** A player's figures on one champion over the games the filters keep. */
export interface ChampionStats {
  championId: number;
  games: number;
  wins: number;
  losses: number;
  /** The lane they played it in most; null when none is known. */
  position: Position | null;
  mastery: HistoryMasteryDto | null;
  /**
   * The LP won or lost on the champion, over the `games` games whose LP is known to come from it
   * alone; `trend` is the running total, from 0. Null without any.
   */
  lp: { delta: number; games: number; trend: number[] } | null;
  /** Null when no game has a score. */
  impact: ImpactAverage | null;
  /** Totals. */
  kills: number;
  deaths: number;
  assists: number;
  /** Share of the team's kills the player took part in, 0..1. */
  killParticipation: number;
  csPerMinute: number;
  goldPerMinute: number;
  /** Per game. */
  visionScore: number;
  wardsPlaced: number;
  wardsKilled: number;
  /** Null when no game says it. */
  controlWardsBought: number | null;
}

/** The seasons with games, newest first. */
export function seasonsOf(games: readonly HistoryChampionGame[]): number[] {
  return [...new Set(games.map((g) => g.season))].sort((a, b) => b - a);
}

const sum = <T>(list: readonly T[], of: (item: T) => number) =>
  list.reduce((total, item) => total + of(item), 0);

/** The champion's LP: only runs of games between two known ranks that it played alone count. */
function lpOf(games: readonly HistoryChampionGame[]): ChampionStats['lp'] {
  const played = new Map<string, number>();
  for (const g of games) if (g.lp) played.set(g.lp.run, (played.get(g.lp.run) ?? 0) + 1);
  const trend = [0];
  let counted = 0;
  const seen = new Set<string>();
  for (const g of games) {
    if (!g.lp || seen.has(g.lp.run) || played.get(g.lp.run) !== g.lp.games) continue;
    seen.add(g.lp.run);
    trend.push((trend.at(-1) ?? 0) + g.lp.delta);
    counted += g.lp.games;
  }
  return counted > 0 ? { delta: trend.at(-1) ?? 0, games: counted, trend } : null;
}

/** `impact` and `opponentImpact` may be missing: an API older than the client does not send them. */
function impactOf(games: readonly HistoryChampionGame[]): ImpactAverage | null {
  const scored = games.flatMap((g) => {
    const impact = g.impact ?? null;
    return impact ? [{ win: g.win, impact, opponent: g.opponentImpact ?? null }] : [];
  });
  const axes = averageAxes(scored.map((g) => g.impact.axes));
  if (!axes) return null;
  const average = (list: typeof scored) =>
    list.length > 0 ? sum(list, (g) => g.impact.score) / list.length : null;
  return {
    average: sum(scored, (g) => g.impact.score) / scored.length,
    games: scored.length,
    inWins: average(scored.filter((g) => g.win)),
    inLosses: average(scored.filter((g) => !g.win)),
    axes,
    opponentAxes: averageAxes(scored.flatMap((g) => (g.opponent ? [g.opponent.axes] : []))),
  };
}

function mainPosition(games: readonly HistoryChampionGame[]): Position | null {
  const counts = new Map<Position, number>();
  for (const g of games) if (g.position) counts.set(g.position, (counts.get(g.position) ?? 0) + 1);
  return [...counts].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null;
}

function keptGames(
  games: readonly HistoryChampionGame[],
  { queue, position, season }: ChampionStatsFilters,
): HistoryChampionGame[] {
  return games.filter(
    (g) =>
      (queue === 'all' || String(g.queueId) === queue) &&
      (position === null || g.position === position) &&
      (season === null || g.season === season),
  );
}

/** The player's impact over the games the filters keep; null when none has a score. */
export function impactProfile(
  games: readonly HistoryChampionGame[],
  filters: ChampionStatsFilters,
): ImpactAverage | null {
  return impactOf(keptGames(games, filters));
}

/** One entry per champion played in the games the filters keep (`games`: oldest first). */
export function championStats(
  games: readonly HistoryChampionGame[],
  masteries: readonly HistoryMasteryDto[] | null,
  filters: ChampionStatsFilters,
): ChampionStats[] {
  const byChampion = new Map<number, HistoryChampionGame[]>();
  for (const g of keptGames(games, filters)) {
    const list = byChampion.get(g.championId);
    if (list) list.push(g);
    else byChampion.set(g.championId, [g]);
  }
  return [...byChampion].map(([championId, list]) => {
    const n = list.length;
    const wins = list.filter((g) => g.win).length;
    const kills = sum(list, (g) => g.kills);
    const assists = sum(list, (g) => g.assists);
    const teamKills = sum(list, (g) => g.teamKills);
    const minutes = sum(list, (g) => g.durationS) / 60;
    const bought = list.flatMap((g) => (g.controlWardsBought === null ? [] : g.controlWardsBought));
    return {
      championId,
      games: n,
      wins,
      losses: n - wins,
      position: mainPosition(list),
      mastery: masteries?.find((m) => m.championId === championId) ?? null,
      lp: lpOf(list),
      impact: impactOf(list),
      kills,
      deaths: sum(list, (g) => g.deaths),
      assists,
      killParticipation: teamKills > 0 ? (kills + assists) / teamKills : 0,
      csPerMinute: minutes > 0 ? sum(list, (g) => g.cs) / minutes : 0,
      goldPerMinute: minutes > 0 ? sum(list, (g) => g.goldEarned) / minutes : 0,
      visionScore: sum(list, (g) => g.visionScore) / n,
      wardsPlaced: sum(list, (g) => g.wardsPlaced) / n,
      wardsKilled: sum(list, (g) => g.wardsKilled) / n,
      controlWardsBought: bought.length > 0 ? sum(bought, (b) => b) / bought.length : null,
    };
  });
}

export type ChampionSortKey =
  'winRate' | 'name' | 'games' | 'mastery' | 'lp' | 'impact' | 'kda' | 'cs' | 'gold' | 'vision';

/** Even games added to a champion's record to rank it: 2 wins in 2 games do not beat 18 in 30. */
const EVEN_GAMES = 10;

/** The win rate champions are ranked by: short records are pulled towards 50 %. */
export function rankedWinRate(s: Pick<ChampionStats, 'wins' | 'games'>): number {
  return (s.wins + EVEN_GAMES / 2) / (s.games + EVEN_GAMES);
}

function sortValue(s: ChampionStats, key: Exclude<ChampionSortKey, 'name'>): number | null {
  switch (key) {
    case 'winRate':
      return rankedWinRate(s);
    case 'games':
      return s.games;
    case 'mastery':
      return s.mastery?.points ?? null;
    case 'lp':
      return s.lp?.delta ?? null;
    case 'impact':
      return s.impact?.average ?? null;
    case 'kda':
      return (s.kills + s.assists) / Math.max(s.deaths, 1);
    case 'cs':
      return s.csPerMinute;
    case 'gold':
      return s.goldPerMinute;
    case 'vision':
      return s.visionScore;
  }
}

/** Sorted copy; a champion without the figure goes last either way, ties by games then name. */
export function sortChampionStats(
  stats: readonly ChampionStats[],
  sort: { key: ChampionSortKey; desc: boolean },
  nameOf: (championId: number) => string,
): ChampionStats[] {
  const sign = sort.desc ? -1 : 1;
  const byName = (a: ChampionStats, b: ChampionStats) =>
    nameOf(a.championId).localeCompare(nameOf(b.championId));
  return [...stats].sort((a, b) => {
    if (sort.key === 'name') return sign * byName(a, b);
    const x = sortValue(a, sort.key);
    const y = sortValue(b, sort.key);
    if (x !== y) {
      if (x === null) return 1;
      if (y === null) return -1;
      return sign * (x - y);
    }
    return b.games - a.games || byName(a, b);
  });
}

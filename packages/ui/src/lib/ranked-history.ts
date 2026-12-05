import {
  APEX_LADDER_LP,
  APEX_TIERS,
  type HistoryLp,
  type HistoryPlayer,
  type HistoryQueue,
  type HistoryRank,
  type HistoryRankAtGame,
  type HistorySeriesPoint,
  SOLO_TIERS,
  type SoloTier,
} from '@pick-league/shared';

/** Pure view logic of the ranked history (`components/ranked-history.tsx`). */

export const HISTORY_QUEUE_NAME: Record<number, string> = {
  420: 'Ranked Solo',
  440: 'Ranked Flex',
};

/** A player of a game that just ended, as the app saw it in game (Riot ID only, never a puuid). */
export interface PendingGamePlayer {
  /** Stable within the game. */
  key: string;
  teamId: 100 | 200;
  championId: number | null;
  /** Null for a hidden player, or one whose Riot ID was never read. */
  riotId: { gameName: string; tagLine: string } | null;
  hidden: boolean;
  me: boolean;
}

/**
 * A game the user just finished that the history does not list yet: shown as a placeholder at
 * the top of the games from what the app knows, until the server lists it.
 */
export interface PendingGame {
  player: HistoryPlayer;
  /** `<platform>_<gameId>`, the id the history will list it under. */
  matchId: string;
  /** 420 or 440; null when the client did not say. */
  queueId: number | null;
  endedAt: number;
  players: PendingGamePlayer[];
}

/** The pending game belongs in the list of `queue` (a game of an unknown queue shows in every list). */
export function pendingInQueue(game: PendingGame, queue: HistoryQueue): boolean {
  return queue === 'all' || game.queueId === null || String(game.queueId) === queue;
}

/** Same account, whatever the case of the Riot ID. */
export function samePlayer(a: HistoryPlayer, b: HistoryPlayer): boolean {
  return (
    a.platform === b.platform &&
    a.gameName.toLowerCase() === b.gameName.toLowerCase() &&
    a.tagLine.toLowerCase() === b.tagLine.toLowerCase()
  );
}

export const TIER_NAME: Record<SoloTier, string> = {
  IRON: 'Iron',
  BRONZE: 'Bronze',
  SILVER: 'Silver',
  GOLD: 'Gold',
  PLATINUM: 'Platinum',
  EMERALD: 'Emerald',
  DIAMOND: 'Diamond',
  MASTER: 'Master',
  GRANDMASTER: 'Grandmaster',
  CHALLENGER: 'Challenger',
};

export const TIER_SHORT: Record<SoloTier, string> = {
  IRON: 'I',
  BRONZE: 'B',
  SILVER: 'S',
  GOLD: 'G',
  PLATINUM: 'P',
  EMERALD: 'E',
  DIAMOND: 'D',
  MASTER: 'M',
  GRANDMASTER: 'GM',
  CHALLENGER: 'C',
};

const isApex = (tier: SoloTier) => APEX_TIERS.includes(tier);

/** `G2`, `M` (apex tiers have no division). */
export function rankShort(rank: Pick<HistoryRank, 'tier' | 'division'>): string {
  return isApex(rank.tier)
    ? TIER_SHORT[rank.tier]
    : `${TIER_SHORT[rank.tier]}${rank.division ?? ''}`;
}

/** `Gold 2`, `Master` (no LP). */
export function rankName(rank: Pick<HistoryRank, 'tier' | 'division'>): string {
  return isApex(rank.tier)
    ? TIER_NAME[rank.tier]
    : `${TIER_NAME[rank.tier]} ${rank.division ?? ''}`;
}

/** `Gold 2 · 54 LP`, `Master · 312 LP`. */
export function rankText(rank: HistoryRank): string {
  return `${rankName(rank)} · ${rank.lp} LP`;
}

/** A player's rank at the game: `G2 · 54%`, `M 312 · 61%`, `Unranked`, or `—` when unknown. */
export function rankAtGameText(rank: HistoryRankAtGame | null): string {
  if (!rank) return '—';
  if (!rank.tier) return 'Unranked';
  const short = isApex(rank.tier)
    ? `${TIER_SHORT[rank.tier]} ${rank.lp}`
    : rankShort({ tier: rank.tier, division: rank.division });
  return rank.wins + rank.losses > 0 ? `${short} · ${Math.round(rank.winRate * 100)}%` : short;
}

/**
 * A player's rank at the game in two parts, for a tier pill and the text after it: `G2` + `54%`,
 * `M 312` + `61%`; `Unranked` or `—` (unknown) with no pill.
 */
export function rankAtGameParts(rank: HistoryRankAtGame | null): {
  pill: string | null;
  tier: SoloTier | null;
  rest: string | null;
} {
  if (!rank) return { pill: null, tier: null, rest: '—' };
  if (!rank.tier) return { pill: null, tier: null, rest: 'Unranked' };
  const pill = isApex(rank.tier)
    ? `${TIER_SHORT[rank.tier]} ${rank.lp}`
    : rankShort({ tier: rank.tier, division: rank.division });
  const rest = rank.wins + rank.losses > 0 ? `${Math.round(rank.winRate * 100)}%` : null;
  return { pill, tier: rank.tier, rest };
}

/** `▲ 21 LP`, `▼ 18 LP`, `= 0 LP`. */
export function lpDeltaText(delta: number): string {
  return `${delta > 0 ? '▲' : delta < 0 ? '▼' : '='} ${Math.abs(delta)} LP`;
}

/** `+42 LP`, `−18 LP`. */
export function signedLp(delta: number): string {
  return `${delta > 0 ? '+' : delta < 0 ? '−' : '±'}${Math.abs(delta)} LP`;
}

/** What the LP line of a game card shows; null for nothing (`unknown`). */
export function lpLine(lp: HistoryLp): {
  text: string;
  tone: 'up' | 'down' | 'flat';
  badge: string | null;
  tooltip: string | null;
} | null {
  if (lp.kind === 'placement')
    return { text: 'Placement', tone: 'flat', badge: null, tooltip: null };
  if ((lp.kind !== 'exact' && lp.kind !== 'combined') || lp.delta === null) return null;
  const tone = lp.delta > 0 ? 'up' : lp.delta < 0 ? 'down' : 'flat';
  const badge =
    lp.promotion && lp.after ? `${lp.promotion === 'up' ? '▲' : '▼'} ${rankShort(lp.after)}` : null;
  if (lp.kind === 'exact') return { text: lpDeltaText(lp.delta), tone, badge, tooltip: null };
  const games = lp.games ?? 0;
  return {
    text: `${signedLp(lp.delta)} over ${games}`,
    tone,
    badge,
    tooltip: `${signedLp(lp.delta)} over ${games} games: PickLeague saw your rank before and after them, not between them`,
  };
}

/** `31:04`. */
export function durationText(seconds: number): string {
  const s = Math.max(0, Math.round(seconds));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/** `(K + A) / D`, to two decimals; `Perfect` without deaths. */
export function kdaRatio(kills: number, deaths: number, assists: number): string {
  return deaths === 0 ? 'Perfect' : ((kills + assists) / deaths).toFixed(2);
}

/** How a KDA ratio reads: `great` from 5 (and without deaths), `good` from 3. */
export function kdaTone(
  kills: number,
  deaths: number,
  assists: number,
): 'great' | 'good' | 'plain' {
  if (deaths === 0) return kills + assists > 0 ? 'great' : 'plain';
  const ratio = (kills + assists) / deaths;
  return ratio >= 5 ? 'great' : ratio >= 3 ? 'good' : 'plain';
}

/** Kill participation: the player's kills and assists over their team's kills, `38%`. */
export function killParticipation(
  player: { teamId: number; kills: number; assists: number },
  participants: readonly { teamId: number; kills: number }[],
): string {
  const teamKills = participants
    .filter((p) => p.teamId === player.teamId)
    .reduce((sum, p) => sum + p.kills, 0);
  return teamKills > 0
    ? `${Math.round(((player.kills + player.assists) / teamKills) * 100)}%`
    : '0%';
}

/** `14.5k` (gold totals). */
export function thousands(value: number): string {
  return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

export function csPerMinute(cs: number, durationS: number): string {
  return durationS > 0 ? (cs / (durationS / 60)).toFixed(1) : '0.0';
}

export function winRateText(wins: number, losses: number): string {
  const games = wins + losses;
  return games > 0 ? `${Math.round((wins / games) * 100)}%` : '—';
}

/** The rank at a ladder LP (`ladderLp`'s inverse; apex tiers read as Master). */
export function rankAtLadderLp(ladderLp: number): {
  tier: SoloTier;
  division: number | null;
  lp: number;
} {
  if (ladderLp >= APEX_LADDER_LP)
    return { tier: 'MASTER', division: null, lp: ladderLp - APEX_LADDER_LP };
  const v = Math.max(0, ladderLp);
  const tier = SOLO_TIERS[Math.floor(v / 400)] ?? 'IRON';
  return { tier, division: 4 - Math.floor((v % 400) / 100), lp: v % 100 };
}

export interface LpGridLine {
  ladderLp: number;
  label: string;
  /** The start of a tier (drawn a little stronger). */
  tier: boolean;
}

/**
 * The horizontal lines of an LP graph: the domain, rounded out to whole divisions, and a line at
 * each division start (`G1`…; above Master, every 100 LP), every tier only when there are many.
 */
export function lpGrid(series: readonly Pick<HistorySeriesPoint, 'ladderLp'>[]): {
  min: number;
  max: number;
  lines: LpGridLine[];
} {
  const values = series.map((p) => p.ladderLp);
  const lo = Math.floor(Math.min(...values) / 100) * 100;
  let hi = Math.ceil(Math.max(...values) / 100) * 100;
  if (hi === lo) hi = lo + 100;
  const step = hi - lo > 1200 ? 400 : 100;
  const lines: LpGridLine[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) {
    const apex = v >= APEX_LADDER_LP;
    const rank = rankAtLadderLp(v);
    lines.push({
      ladderLp: v,
      label: apex ? (v === APEX_LADDER_LP ? 'M' : `M+${v - APEX_LADDER_LP}`) : rankShort(rank),
      tier: apex ? v === APEX_LADDER_LP : v % 400 === 0,
    });
  }
  return { min: lo, max: hi, lines };
}

/**
 * The LP change a rank card's graph covers: from its first point to its last, and the games in
 * between (the first point is the rank the first of them started from).
 */
export function seriesChange(
  series: readonly Pick<HistorySeriesPoint, 'ladderLp' | 'matchId'>[],
): { games: number; delta: number } | null {
  const first = series[0];
  const last = series.at(-1);
  if (!first || !last || series.length < 2) return null;
  return {
    games: series.slice(1).filter((p) => p.matchId !== null).length,
    delta: last.ladderLp - first.ladderLp,
  };
}

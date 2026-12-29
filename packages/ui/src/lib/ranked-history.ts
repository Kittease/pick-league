import {
  APEX_LADDER_LP,
  APEX_TIERS,
  type HistoryLp,
  type HistoryParticipant,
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

/** Who the player met in lane: the other team's player of the same position, when both are known. */
export function laneOpponent<P extends Pick<HistoryParticipant, 'teamId' | 'position'>>(
  player: P,
  participants: readonly P[],
): P | null {
  // It may be missing: an API older than the client does not send the position.
  const position = player.position ?? null;
  if (!position) return null;
  return participants.find((p) => p.teamId !== player.teamId && p.position === position) ?? null;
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

/** Tier colours on the dark theme: the rank pills' text, the LP graph's line and bands. */
export const TIER_COLOR: Record<SoloTier, string> = {
  IRON: '#a99f97',
  BRONZE: '#c98d69',
  SILVER: '#b4c2ca',
  GOLD: 'var(--gold)',
  PLATINUM: '#64c8be',
  EMERALD: '#52c785',
  DIAMOND: '#8ea7f5',
  MASTER: '#c38ced',
  GRANDMASTER: '#ec7a7f',
  CHALLENGER: '#9fe0f5',
};

export interface LpBand {
  /** Ladder LP where the band starts and ends. */
  from: number;
  to: number;
  tier: SoloTier;
  /** `G1`; `G` when bands are whole tiers; `M`, then `100 LP`, above Diamond. */
  label: string;
}

/** Above this many LP the bands of an LP graph are whole tiers: divisions would be too thin. */
const DIVISION_BANDS_MAX_LP = 1000;

/**
 * The background of an LP graph: one band per division from the one under the lowest point to the
 * one over the highest (what is next on the climb), or per tier over a wide range; every 100 LP
 * above Diamond. The ladder LP does not say where Grandmaster and Challenger start, so all of it
 * above Diamond takes the tier of the last point there.
 */
export function lpBands(series: readonly Pick<HistorySeriesPoint, 'ladderLp' | 'tier'>[]): {
  min: number;
  max: number;
  bands: LpBand[];
} {
  const values = series.map((p) => p.ladderLp);
  const min = Math.max(0, Math.floor(Math.min(...values) / 100) * 100 - 100);
  const max = Math.floor(Math.max(...values) / 100) * 100 + 200;
  const apexTier = series.findLast((p) => isApex(p.tier))?.tier ?? 'MASTER';
  const step = max - min > DIVISION_BANDS_MAX_LP ? 400 : 100;
  const bands: LpBand[] = [];
  for (let from = min; from < max; ) {
    const to = Math.min((Math.floor(from / step) + 1) * step, max);
    const rank = rankAtLadderLp(from);
    if (from >= APEX_LADDER_LP) {
      const label = from === APEX_LADDER_LP ? TIER_SHORT[apexTier] : `${rank.lp} LP`;
      bands.push({ from, to, tier: apexTier, label });
    } else {
      const label = step === 100 ? rankShort(rank) : TIER_SHORT[rank.tier];
      bands.push({ from, to, tier: rank.tier, label });
    }
    from = to;
  }
  return { min, max, bands };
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

/**
 * The user's recent ranked games per champion, read from the League client's match history for
 * the picks' experience term. The endpoint is not documented: its shape is parsed defensively
 * and anything unexpected is skipped.
 */
import { MAX_EXPERIENCE } from '@pick-league/shared';
import type { LcuMatchHistoryGame } from './lcu-types.ts';

/** One game of the user's history, reduced to what the count needs. */
export interface HistoryGame {
  championId: number;
  queueId: number;
  /** Start of the game, ms since the epoch. */
  startedAt: number;
}

/** Ranked solo / duo, the only queue the curve counts. */
export const RANKED_SOLO_QUEUE_ID = 420;

const DAY_MS = 86_400_000;

/** The list of games in any of the shapes a client version has been seen to answer with. */
function gamesOf(json: unknown): unknown[] {
  if (Array.isArray(json)) return json;
  const outer = (json as { games?: unknown } | null)?.games;
  if (Array.isArray(outer)) return outer;
  const inner = (outer as { games?: unknown } | null)?.games;
  return Array.isArray(inner) ? inner : [];
}

const isPositiveInt = (x: unknown): x is number =>
  typeof x === 'number' && Number.isInteger(x) && x > 0;

/** Start of a game in ms: `gameCreation`, else the ISO `gameCreationDate`. */
function startOf(game: LcuMatchHistoryGame): number | null {
  if (typeof game.gameCreation === 'number' && Number.isFinite(game.gameCreation)) {
    return game.gameCreation;
  }
  if (typeof game.gameCreationDate === 'string') {
    const t = Date.parse(game.gameCreationDate);
    if (Number.isFinite(t)) return t;
  }
  return null;
}

/** The champion the user played: the participant whose identity is `puuid`, else the only one. */
function championOf(game: LcuMatchHistoryGame, puuid: string | null): number | null {
  const participants = Array.isArray(game.participants) ? game.participants : [];
  if (puuid && Array.isArray(game.participantIdentities)) {
    const mine = game.participantIdentities.find((i) => i?.player?.puuid === puuid);
    if (mine) {
      const p = participants.find((x) => x?.participantId === mine.participantId);
      if (p && isPositiveInt(p.championId)) return p.championId;
    }
  }
  const only = participants.length === 1 ? participants[0] : undefined;
  return only && isPositiveInt(only.championId) ? only.championId : null;
}

/** The games of a match history answer; malformed ones are skipped. */
export function parseMatchHistory(json: unknown, puuid: string | null): HistoryGame[] {
  const out: HistoryGame[] = [];
  for (const raw of gamesOf(json)) {
    if (!raw || typeof raw !== 'object') continue;
    const game = raw as LcuMatchHistoryGame;
    const startedAt = startOf(game);
    const championId = championOf(game, puuid);
    if (startedAt === null || championId === null || typeof game.queueId !== 'number') continue;
    out.push({ championId, queueId: game.queueId, startedAt });
  }
  return out;
}

/**
 * Ranked solo games per champion over the `windowDays` days before `nowMs`, sorted by champion
 * id; over `MAX_EXPERIENCE` champions, the ones with the most games.
 */
export function countRecentGames(
  games: readonly HistoryGame[],
  nowMs: number,
  windowDays: number,
): { championId: number; games: number }[] {
  const since = nowMs - windowDays * DAY_MS;
  const counts = new Map<number, number>();
  for (const g of games) {
    if (g.queueId !== RANKED_SOLO_QUEUE_ID || g.startedAt < since) continue;
    counts.set(g.championId, (counts.get(g.championId) ?? 0) + 1);
  }
  const all = [...counts].map(([championId, n]) => ({ championId, games: n }));
  const kept =
    all.length > MAX_EXPERIENCE
      ? all.sort((a, b) => b.games - a.games).slice(0, MAX_EXPERIENCE)
      : all;
  return kept.sort((a, b) => a.championId - b.championId);
}

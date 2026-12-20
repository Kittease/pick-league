/**
 * Pure parsing for the in-game lobby view: the League client's answers about the players of the
 * game in progress (Riot ID, rank, mastery) and the server's season records, reduced to what the
 * board shows. Every client field is optional: anything malformed gives null, not an exception.
 *
 * Only for a Summoner's Rift game in progress, never in champion select (the game hides the
 * other players there on purpose). A player the client hides (no puuid, no Riot ID, or a
 * privacy other than public) shows no Riot ID and no rank; their mastery on the champion played
 * is still shown when the client gives a puuid, as the game's loading screen shows it to all.
 * Puuids stay in the main process: `LobbyEntry` (what the renderer gets) carries none.
 */

import {
  APEX_TIERS,
  divisionToNumber,
  isSoloTier,
  type LobbyQueueRank,
  type LobbyTeam,
  POSITIONS,
  RANKED_FLEX_QUEUE_ID,
  type SoloTier,
} from '@pick-league/shared';
import type { PendingGamePlayer } from '@pick-league/ui/lib/ranked-history';
import type { MasteryEntry } from '@pick-league/ui/lib/types';
import type { ChampSelectView, SelectPlayerView } from './champ-select.ts';
import { isMe } from './game-flow.ts';
import type { LcuCurrentSummoner, LcuGameflowSession } from './lcu-types.ts';

/** The ranked queue a game's records are shown for. */
export type RankQueue = 'solo' | 'flex';

/** A player's standing in one ranked queue. */
export interface QueueRecord {
  tier: SoloTier;
  /** 1..4; null for Master and above. */
  division: number | null;
  lp: number;
  wins: number;
  /** Null when only the client answered: it says 0 for every other player. */
  losses: number | null;
}

export interface RiotId {
  gameName: string;
  tagLine: string;
}

export interface LobbyPlayerInfo {
  riotId: RiotId;
  /** Account level; null when the client did not say. */
  level: number | null;
  /** On the champion played in this game; null = never played it, or not read. */
  mastery: MasteryEntry | null;
  /**
   * The game's ranked queue (`record` null = unranked there). `source: 'client'` until the server
   * answers (losses unknown then). Null = not read.
   */
  rank: { queue: RankQueue; record: QueueRecord | null; source: 'client' | 'server' } | null;
}

export type LobbyEntry =
  | { status: 'loading' }
  /** No Riot ID, no rank; `mastery` on the champion played (null: no puuid, never played). */
  | { status: 'hidden'; mastery: MasteryEntry | null }
  /** A bot (Riot fills some Swiftplay games with them): nothing to read. */
  | { status: 'bot' }
  /** `serverPending`: the season record may still come from the server. */
  | { status: 'done'; info: LobbyPlayerInfo; serverPending: boolean };

/** A player of the game in progress, as the main process keeps it (client ids included). */
export interface LobbyPlayer {
  team: LobbyTeam;
  championId: number;
  /** The client gave no puuid: nothing is read or shown for this player. */
  hidden: boolean;
  /** A bot (no puuid either): shown as one. */
  bot: boolean;
  /** For the League client's own endpoints only; never leaves the main process. */
  puuid: string | null;
  /** The user. */
  me: boolean;
}

const isObject = (x: unknown): x is Record<string, unknown> =>
  typeof x === 'object' && x !== null && !Array.isArray(x);

const isCount = (x: unknown): x is number => typeof x === 'number' && Number.isInteger(x) && x >= 0;

const nonEmpty = (x: unknown): string | null =>
  typeof x === 'string' && x.trim() !== '' ? x.trim() : null;

/**
 * Riot ID of `/lol-summoner/v2/summoners/puuid/{puuid}`; null when the player is hidden (no game
 * name, or a privacy other than `PUBLIC`) or the answer is not a summoner.
 */
export function parseSummoner(json: unknown): RiotId | null {
  if (!isObject(json)) return null;
  const gameName = nonEmpty(json.gameName);
  if (!gameName || json.privacy !== 'PUBLIC') return null;
  return { gameName, tagLine: nonEmpty(json.tagLine) ?? '' };
}

/** Account level of the same answer; null when it gives none. Only shown with the Riot ID. */
export function parseSummonerLevel(json: unknown): number | null {
  if (!isObject(json)) return null;
  const level = json.summonerLevel;
  return typeof level === 'number' && Number.isInteger(level) && level > 0 ? level : null;
}

const CLIENT_QUEUE_KEY: Record<RankQueue, string> = {
  solo: 'RANKED_SOLO_5x5',
  flex: 'RANKED_FLEX_SR',
};

/**
 * One queue of `/lol-ranked/v1/ranked-stats/{puuid}`: `null` = unranked there (empty tier or
 * division `NA`), `undefined` = the answer does not say. The client's losses are ignored: it
 * gives 0 for every player but the user.
 */
export function parseClientRank(json: unknown, queue: RankQueue): QueueRecord | null | undefined {
  if (!isObject(json) || !isObject(json.queueMap)) return undefined;
  const entry = json.queueMap[CLIENT_QUEUE_KEY[queue]];
  if (!isObject(entry)) return null;
  const tier = typeof entry.tier === 'string' ? entry.tier.toUpperCase() : '';
  if (!isSoloTier(tier)) return null;
  // Apex tiers have no division, whatever the client puts there; below them, `NA` is unranked.
  const apex = APEX_TIERS.includes(tier);
  const division = apex
    ? null
    : divisionToNumber(tier, typeof entry.division === 'string' ? entry.division : undefined);
  if (division === null && !apex) return null;
  return {
    tier,
    division,
    lp: isCount(entry.leaguePoints) ? entry.leaguePoints : 0,
    wins: isCount(entry.wins) ? entry.wins : 0,
    losses: null,
  };
}

/** The server's record of one queue (losses known). */
export function serverRecord(rank: LobbyQueueRank | null): QueueRecord | null {
  if (!rank) return null;
  return {
    tier: rank.tier,
    division: rank.division,
    lp: rank.lp,
    wins: rank.wins,
    losses: rank.losses,
  };
}

/**
 * Mastery on `championId` from `/lol-champion-mastery/v1/{puuid}/champion-mastery` (a plain
 * list, or `{ masteries }` on some client versions); null when never played or malformed.
 */
export function parseMasteryOn(json: unknown, championId: number): MasteryEntry | null {
  const list = Array.isArray(json) ? json : isObject(json) ? json.masteries : null;
  if (!Array.isArray(list)) return null;
  const entry = list.find((m) => isObject(m) && m.championId === championId);
  if (!isObject(entry) || !isCount(entry.championLevel) || entry.championLevel <= 0) return null;
  return {
    level: entry.championLevel,
    points: isCount(entry.championPoints) ? entry.championPoints : 0,
  };
}

/** Flex in a flex game (queue 440), solo/duo for anything else. */
export function rankQueueOf(queueId: number | null | undefined): RankQueue {
  return queueId === RANKED_FLEX_QUEUE_ID ? 'flex' : 'solo';
}

export const RANK_QUEUE_NAME: Record<RankQueue, string> = {
  solo: 'Ranked Solo/Duo',
  flex: 'Ranked Flex',
};

/**
 * The players of a game in progress, teams relative to the user, in the client's order: its
 * `teamOne` (the blue side) first. Null when the user is not one of them (spectating) or the
 * client sent no teams.
 */
export function lobbyPlayers(
  gameflow: LcuGameflowSession | null,
  me: LcuCurrentSummoner | null,
): LobbyPlayer[] | null {
  if (!gameflow || !me || !isObject(gameflow.gameData)) return null;
  const teamOne = Array.isArray(gameflow.gameData.teamOne) ? gameflow.gameData.teamOne : [];
  const teamTwo = Array.isArray(gameflow.gameData.teamTwo) ? gameflow.gameData.teamTwo : [];
  const mineIsOne = teamOne.some((p) => isObject(p) && isMe(p, me));
  if (!mineIsOne && !teamTwo.some((p) => isObject(p) && isMe(p, me))) return null;
  const out: LobbyPlayer[] = [];
  for (const [list, team] of [
    [teamOne, mineIsOne ? 'ally' : 'enemy'],
    [teamTwo, mineIsOne ? 'enemy' : 'ally'],
  ] as const) {
    for (const p of list) {
      if (!isObject(p) || typeof p.championId !== 'number' || p.championId <= 0) continue;
      const puuid = nonEmpty(p.puuid);
      out.push({
        team,
        championId: p.championId,
        hidden: puuid === null,
        bot: p.bot === true,
        puuid,
        me: isMe(p, me),
      });
    }
  }
  return out;
}

/**
 * The board row (`cellId`) of a player of the game: same team, same champion (unique on
 * Summoner's Rift); null when the board has no such row.
 */
export function cellOf(
  view: { me: SelectPlayerView; allies: SelectPlayerView[]; enemies: SelectPlayerView[] },
  player: Pick<LobbyPlayer, 'team' | 'championId'>,
): number | null {
  const rows = player.team === 'ally' ? [view.me, ...view.allies] : view.enemies;
  return rows.find((r) => r.championId === player.championId)?.cellId ?? null;
}

/**
 * The players of a game that just ended, for the history's placeholder until the server lists
 * it: blue side first, our team in its champion select role order, Riot IDs of the players the
 * client showed (a hidden player stays hidden), never a puuid. `players` come in the client's
 * order (`lobbyPlayers`), which gives the side when champion select did not.
 */
export function lastGamePlayers(
  players: readonly (Pick<LobbyPlayer, 'team' | 'championId' | 'hidden' | 'me'> & {
    riotId?: RiotId | 'hidden' | 'failed';
  })[],
  view: Pick<ChampSelectView, 'me' | 'allies' | 'side'> | null,
): PendingGamePlayer[] {
  const allyIsBlue = view?.side ? view.side === 'blue' : players[0]?.team === 'ally';
  const roleOf = new Map<number, number>();
  for (const p of view ? [view.me, ...view.allies] : []) {
    if (p.championId !== null && p.role) roleOf.set(p.championId, POSITIONS.indexOf(p.role));
  }
  const out = players.map((p, i) => {
    const hidden = p.hidden || p.riotId === 'hidden';
    const riotId = !hidden && typeof p.riotId === 'object' ? p.riotId : null;
    const teamId: 100 | 200 = (p.team === 'ally') === allyIsBlue ? 100 : 200;
    return {
      player: {
        key: `${teamId}:${p.championId}:${i}`,
        teamId,
        championId: p.championId,
        riotId: riotId ? { gameName: riotId.gameName, tagLine: riotId.tagLine } : null,
        hidden,
        me: p.me,
      },
      order: p.team === 'ally' ? (roleOf.get(p.championId) ?? POSITIONS.length) : 0,
      i,
    };
  });
  out.sort((a, b) => a.player.teamId - b.player.teamId || a.order - b.order || a.i - b.i);
  return out.map((x) => x.player);
}

const TIER_NAME: Record<SoloTier, string> = {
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

const DIVISION_NAME = ['I', 'II', 'III', 'IV'];

/** `Gold I`, `Master` (no division above Diamond). */
export function rankName(record: QueueRecord): string {
  const division = record.division === null ? '' : ` ${DIVISION_NAME[record.division - 1] ?? ''}`;
  return `${TIER_NAME[record.tier]}${division}`;
}

/** `Gold I · 71 LP`, `Master · 312 LP` (no division above Diamond), `Unranked`. */
export function rankText(record: QueueRecord | null): string {
  if (!record) return 'Unranked';
  return `${rankName(record)} · ${record.lp} LP`;
}

/** `73W 61L · 54%`; null while the losses are unknown. */
export function seasonText(record: QueueRecord | null): string | null {
  if (!record || record.losses === null) return null;
  const games = record.wins + record.losses;
  const rate = games > 0 ? Math.round((record.wins / games) * 100) : 0;
  return `${record.wins}W ${record.losses}L · ${rate}%`;
}

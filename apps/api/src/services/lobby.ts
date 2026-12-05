/**
 * POST /lobby and POST /games/ended: the API only queues work for the worker (which holds the
 * Riot key) and answers with what is already in. The desktop repeats `POST /lobby` until a final
 * status. Players are matched to the game's participants (Riot API puuids, from spectator-v5) by
 * team and champion: the League client's player ids are not the API's, and no puuid is ever
 * answered.
 *
 * Registration: a lookup's Riot ID becomes an `app_users` row once the worker found it in a
 * Summoner's Rift game (the History tab registers one without a game: services/history.ts). A
 * request cannot prove it comes from the real app, so an IP may bring at most
 * `LOBBY_NEW_RIOT_IDS_PER_IP_PER_DAY` Riot IDs that are not registered yet a day, lookups and
 * registration requests together. The IP itself is never stored: only a keyed hash, deleted with
 * the lookups and requests.
 */
import { createHmac } from 'node:crypto';
import {
  countRiotIdsOfIp,
  findAppUserByRiotId,
  getLobbyLookup,
  getLobbyPlayers,
  type LobbyPlayer,
  listWorkerStatus,
  type Queryable,
  requestGameEndCheck,
  requestLobbyLookup,
  type SoloRankInput,
  touchAppUser,
  type WorkerStatus,
} from '@pick-league/db';
import {
  COLLECTION_STALL_MS,
  type GameEndedRequest,
  type GameEndedResponse,
  LOBBY_NEW_RIOT_IDS_PER_IP_PER_DAY,
  type LobbyPlayerRequest,
  type LobbyPlayerResult,
  type LobbyQueueRank,
  type LobbyRequest,
  type LobbyResponse,
  type LobbyStatus,
  type LobbyWorkerState,
  type Platform,
} from '@pick-league/shared';

const DAY = 86_400_000;
/** The first rank check after a game end (the worker then checks at +3 and +10 min). */
export const GAME_END_FIRST_CHECK_MS = 60_000;
/** A registered user's rank poll while the app is used (the worker's active pace). */
export const ACTIVE_RANK_POLL_MS = 30 * 60_000;

/** Keyed hash of a client IP: enough to count an IP's Riot IDs, not to read the IP back. */
export function ipHash(ip: string, key: string): string {
  return createHmac('sha256', key).update(ip).digest('hex').slice(0, 32);
}

/** Whether the worker can serve this platform's lookups (from its `worker_status` row). */
export function lobbyWorkerState(
  rows: readonly WorkerStatus[],
  platform: Platform,
  now: Date,
): LobbyWorkerState {
  const row = rows.find((r) => r.platform === platform);
  if (!row) return 'unsupported';
  if (row.authRejectedSince) return 'key_rejected';
  if (now.getTime() - row.heartbeatAt.getTime() > COLLECTION_STALL_MS) return 'stalled';
  return 'ok';
}

/**
 * The stored player a requested one is: same champion, on the user's team for an ally and on
 * the other one for an enemy (either team when the user's team is unknown). Null when there is
 * no such player, or several.
 */
export function matchPlayer<P extends Pick<LobbyPlayer, 'teamId' | 'championId'>>(
  req: LobbyPlayerRequest,
  players: readonly P[],
  myTeamId: number | null,
): P | null {
  const found = players.filter(
    (p) =>
      p.championId === req.championId &&
      (myTeamId === null || (req.team === 'ally') === (p.teamId === myTeamId)),
  );
  return found.length === 1 ? (found[0] ?? null) : null;
}

/**
 * The team of the user who sent this request: a lookup is shared by every app user of the game,
 * so the first requester's team is not everyone's. Found by the request's Riot ID
 * (case-insensitive) among the stored players, else the lookup's requester; null when neither.
 */
export function requesterTeam(
  players: readonly Pick<LobbyPlayer, 'puuid' | 'teamId' | 'gameName' | 'tagLine'>[],
  me: { gameName: string; tagLine: string },
  requesterPuuid: string | null,
): number | null {
  const name = me.gameName.toLowerCase();
  const tag = me.tagLine.toLowerCase();
  const byRiotId = players.find(
    (p) => p.gameName?.toLowerCase() === name && p.tagLine?.toLowerCase() === tag,
  );
  if (byRiotId) return byRiotId.teamId;
  return players.find((p) => p.puuid === requesterPuuid)?.teamId ?? null;
}

export function toQueueRank(rank: SoloRankInput | null): LobbyQueueRank | null {
  if (!rank) return null;
  const games = rank.wins + rank.losses;
  return { ...rank, winRate: games > 0 ? rank.wins / games : 0 };
}

function unmatched(players: readonly LobbyPlayerRequest[], loaded: boolean): LobbyPlayerResult[] {
  return players.map((_, index) => ({ index, matched: false, loaded, rank: null }));
}

export async function lobby(
  db: Queryable,
  req: LobbyRequest,
  clientIpHash: string,
  now: Date = new Date(),
): Promise<LobbyResponse> {
  const worker = lobbyWorkerState(await listWorkerStatus(db), req.platform, now);
  if (worker === 'unsupported') {
    // No worker runs this platform: nothing is queued (it would never be looked up).
    return { status: 'unsupported', worker, queueId: null, players: unmatched(req.players, true) };
  }
  const { gameName, tagLine } = req.me;
  const user = await findAppUserByRiotId(db, req.platform, gameName, tagLine);
  if (user) await touchAppUser(db, user.puuid, now, ACTIVE_RANK_POLL_MS);
  let lookup = await getLobbyLookup(db, req.platform, req.gameId);
  if (!lookup) {
    if (!user) {
      const others = await countRiotIdsOfIp(db, clientIpHash, new Date(now.getTime() - DAY), {
        gameName,
        tagLine,
      });
      if (others >= LOBBY_NEW_RIOT_IDS_PER_IP_PER_DAY) {
        return { status: 'refused', worker, queueId: null, players: unmatched(req.players, true) };
      }
    }
    lookup = await requestLobbyLookup(
      db,
      { platform: req.platform, gameId: req.gameId, gameName, tagLine, ipHash: clientIpHash },
      now,
    );
  }
  const status: LobbyStatus = lookup.status;
  if (status !== 'found' && status !== 'done') {
    return {
      status,
      worker,
      queueId: lookup.queueId,
      players: unmatched(req.players, status !== 'finding'),
    };
  }
  const stored = await getLobbyPlayers(db, req.platform, req.gameId);
  const myTeamId = requesterTeam(stored, req.me, lookup.requester);
  return {
    status,
    worker,
    queueId: lookup.queueId,
    players: req.players.map((p, index): LobbyPlayerResult => {
      const player = matchPlayer(p, stored, myTeamId);
      // Not in the game Riot shows (another champion, a bot, a hidden player): nothing to read.
      if (!player) return { index, matched: false, loaded: true, rank: null };
      return {
        index,
        matched: true,
        loaded: player.fetchedAt !== null,
        rank: player.ranks
          ? { solo: toQueueRank(player.ranks.solo), flex: toQueueRank(player.ranks.flex) }
          : null,
      };
    }),
  };
}

export async function gameEnded(
  db: Queryable,
  req: GameEndedRequest,
  now: Date = new Date(),
): Promise<GameEndedResponse> {
  const worker = lobbyWorkerState(await listWorkerStatus(db), req.platform, now);
  if (worker === 'unsupported') return { status: 'unsupported' };
  const user = await findAppUserByRiotId(db, req.platform, req.me.gameName, req.me.tagLine);
  if (!user) return { status: 'ignored' };
  await touchAppUser(db, user.puuid, now, ACTIVE_RANK_POLL_MS);
  const scheduled = await requestGameEndCheck(
    db,
    req.platform,
    req.gameId,
    user.puuid,
    now,
    new Date(now.getTime() + GAME_END_FIRST_CHECK_MS),
  );
  return { status: scheduled ? 'scheduled' : 'ignored' };
}

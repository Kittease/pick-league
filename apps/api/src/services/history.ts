/**
 * GET /history/:platform/:gameName/:tagLine (a page of games), .../ranks (the rank cards) and
 * .../champions (every game from the player's side, for the champion stats): the ranked history of a player who uses the desktop app, public by Riot ID. Stored by the
 * worker (games from match-v5, rank snapshots, the lobby lookups made when the games started);
 * the LP of each game is computed here on every read from the snapshots (`lpTimeline`), so a late
 * snapshot or a late game fixes the past by itself; the impact scores are computed here too
 * (`impactScore`), from what the worker stored of each player. A few hundred rows at most per player. Each
 * answer says where the worker stands (`sync`); a page that reaches the end of the stored games
 * while the season backfill runs asks for the next season page.
 *
 * POST /history/register: the desktop's History tab opened. A registered user's rank poll and
 * listing are made due (once per `HISTORY_REFRESH_THROTTLE_MS`); any other Riot ID is queued for
 * the worker, within the same limit of new Riot IDs per IP and day as the lobby lookups. A
 * request cannot prove it comes from the real app: anyone may register a stranger, whose ranked
 * games are public anyway; the IP limit bounds what that costs.
 */
import {
  type AppUser,
  askSeasonPage,
  countRiotIdsOfIp,
  getAppUserByRiotId,
  getAppUserMasteries,
  getHistoryRegistration,
  type HistoryGameRow,
  type HistoryParticipantRow,
  type HistorySyncInfo,
  historySyncInfo,
  listHistoryGames,
  listHistoryGamesOfQueue,
  listHistoryOwnGames,
  listHistoryParticipants,
  listRankSnapshots,
  listWorkerStatus,
  type Queryable,
  type RankSnapshot,
  refreshAppUser,
  requestHistoryRegistration,
  touchAppUser,
} from '@pick-league/db';
import {
  HISTORY_SERIES_GAMES,
  type HistoryChampionLp,
  type HistoryChampionsResponse,
  type HistoryGame,
  type HistoryImpact,
  type HistoryLp,
  type HistoryParticipant,
  type HistoryPlayer,
  type HistoryPlayerInfo,
  type HistoryQuery,
  type HistoryQueueRanks,
  type HistoryRankAtGame,
  type HistoryRanksResponse,
  type HistoryRegisterRequest,
  type HistoryRegisterResponse,
  type HistoryResponse,
  type HistorySync,
  type ImpactPlayer,
  type ImpactScore,
  impactInput,
  impactRanks,
  impactScore,
  LOBBY_NEW_RIOT_IDS_PER_IP_PER_DAY,
  type LpChange,
  type LpSnapshot,
  type LpTimeline,
  lpSeries,
  lpTimeline,
  RANKED_FLEX_QUEUE_ID,
  RANKED_QUEUE_IDS,
} from '@pick-league/shared';
import { ApiError } from '../errors.ts';
import { ACTIVE_RANK_POLL_MS, lobbyWorkerState } from './lobby.ts';

const DAY = 86_400_000;
/** A registered user's rank and games are read again at most this often on opening the tab. */
export const HISTORY_REFRESH_THROTTLE_MS = 5 * 60_000;
/** A history page reaching the end of the stored games asks for a season page at most this often. */
export const SEASON_ASK_THROTTLE_MS = 60_000;

/** The `sync` block: the most urgent thing the worker has left to do for the player. */
export function toHistorySync(info: HistorySyncInfo): HistorySync {
  const state = info.firstPage
    ? 'first_page'
    : info.updating
      ? 'updating'
      : info.seasonDone
        ? 'done'
        : 'season';
  return { state, games: info.games, seasonGames: info.seasonGames };
}

async function syncOf(db: Queryable, puuid: string, now: Date): Promise<HistorySync> {
  const info = await historySyncInfo(db, puuid, now);
  return info ? toHistorySync(info) : { state: 'done', games: 0, seasonGames: null };
}

async function userOf(db: Queryable, player: HistoryPlayer): Promise<AppUser> {
  const user = await getAppUserByRiotId(db, player.platform, player.gameName, player.tagLine);
  if (!user) throw new ApiError('NOT_FOUND', 'No ranked history for this Riot ID');
  return user;
}

const playerInfo = (u: AppUser): HistoryPlayerInfo => ({
  gameName: u.gameName,
  tagLine: u.tagLine,
  platform: u.platform,
});

const toLpSnapshot = (s: RankSnapshot): LpSnapshot => ({
  takenAt: s.takenAt.getTime(),
  rank: s.rank ? { tier: s.rank.tier, division: s.rank.division, lp: s.rank.lp } : null,
  wins: s.rank?.wins ?? 0,
  losses: s.rank?.losses ?? 0,
});

/** The LP timeline of one queue: every stored game of it against the snapshots of it. */
async function timelineOf(
  db: Queryable,
  puuid: string,
  queueId: number,
  snapshots: readonly RankSnapshot[],
) {
  const games = await listHistoryGamesOfQueue(db, puuid, queueId);
  return lpTimeline(
    snapshots.filter((s) => s.queue === queueId).map(toLpSnapshot),
    games.map((g) => ({
      id: g.matchId,
      startedAt: g.startedAt.getTime(),
      endedAt: g.startedAt.getTime() + g.durationS * 1000,
      remake: g.remake,
    })),
  );
}

export function toHistoryLp(change: LpChange | undefined): HistoryLp {
  switch (change?.kind) {
    case 'exact':
    case 'combined':
      return {
        kind: change.kind,
        delta: change.delta,
        games: change.kind === 'combined' ? change.games : 1,
        before: change.before,
        after: change.after,
        promotion: change.promotion,
      };
    case 'placement':
      return {
        kind: 'placement',
        delta: null,
        games: null,
        before: change.before,
        after: change.after,
        promotion: null,
      };
    default:
      return {
        kind: 'unknown',
        delta: null,
        games: null,
        before: null,
        after: null,
        promotion: null,
      };
  }
}

function rankAtGame(p: HistoryParticipantRow, queueId: number): HistoryRankAtGame | null {
  if (!p.ranksAtGame) return null;
  const rank = queueId === RANKED_FLEX_QUEUE_ID ? p.ranksAtGame.flex : p.ranksAtGame.solo;
  if (!rank) return { tier: null, division: null, lp: 0, wins: 0, losses: 0, winRate: 0 };
  const games = rank.wins + rank.losses;
  return { ...rank, winRate: games > 0 ? rank.wins / games : 0 };
}

/** A player's impact score against their lane opponent; null without the score's inputs. */
function impactOf(
  player: ImpactPlayer | null,
  opponent: ImpactPlayer | null,
  durationS: number,
): ImpactScore | null {
  const input = player && impactInput(player, opponent, durationS);
  return input && impactScore(input);
}

/** The impact score and rank of each player of a game, in the order of `rows`. */
function gameImpacts(
  rows: readonly HistoryParticipantRow[],
  game: HistoryGameRow,
): (HistoryImpact | null)[] {
  if (game.remake) return rows.map(() => null);
  const scores = rows.map((p) => {
    const opponent = rows.find((o) => o.teamId !== p.teamId && o.position === p.position);
    return impactOf(p, opponent ?? null, game.durationS);
  });
  const ranks = impactRanks(scores.map((s) => s?.score ?? null));
  return scores.map((s, i) => {
    const rank = ranks[i] ?? null;
    return s && rank !== null ? { ...s, rank } : null;
  });
}

function toParticipant(
  p: HistoryParticipantRow,
  game: HistoryGameRow,
  me: string,
  impact: HistoryImpact | null,
): HistoryParticipant {
  return {
    participantId: p.participantId,
    me: p.puuid === me,
    gameName: p.gameName,
    tagLine: p.tagLine,
    teamId: p.teamId,
    win: p.win,
    championId: p.championId,
    position: p.position,
    champLevel: p.champLevel,
    spell1Id: p.spell1Id,
    spell2Id: p.spell2Id,
    keystoneId: p.keystoneId,
    primaryStyleId: p.primaryStyleId,
    subStyleId: p.subStyleId,
    items: p.items,
    kills: p.kills,
    deaths: p.deaths,
    assists: p.assists,
    damageToChampions: p.damageToChampions,
    goldEarned: p.goldEarned,
    cs: p.cs,
    visionScore: p.visionScore,
    wardsPlaced: p.wardsPlaced,
    wardsKilled: p.wardsKilled,
    controlWardsPlaced: p.controlWardsPlaced,
    impact,
    rankAtGame: rankAtGame(p, game.queueId),
  };
}

export async function history(
  db: Queryable,
  player: HistoryPlayer,
  query: HistoryQuery,
  now: Date = new Date(),
): Promise<HistoryResponse> {
  const user = await userOf(db, player);
  const rows = await listHistoryGames(db, user.puuid, {
    queueId: query.queue === 'all' ? null : Number(query.queue),
    before: query.before ?? null,
    limit: query.limit + 1,
  });
  const page = rows.slice(0, query.limit);
  const participants = await listHistoryParticipants(
    db,
    page.map((g) => g.matchId),
  );
  const byMatch = new Map<string, HistoryParticipantRow[]>();
  for (const p of participants) byMatch.set(p.matchId, [...(byMatch.get(p.matchId) ?? []), p]);

  const snapshots = await listRankSnapshots(db, user.puuid);
  const timelines = new Map<number, Awaited<ReturnType<typeof timelineOf>>>();
  for (const queueId of new Set(page.map((g) => g.queueId))) {
    timelines.set(queueId, await timelineOf(db, user.puuid, queueId, snapshots));
  }

  const games = page.flatMap((g): HistoryGame[] => {
    const rows = byMatch.get(g.matchId) ?? [];
    const impacts = gameImpacts(rows, g);
    const players = rows.map((p, i) => toParticipant(p, g, user.puuid, impacts[i] ?? null));
    const me = players.find((p) => p.me);
    if (!me) return [];
    return [
      {
        matchId: g.matchId,
        queueId: g.queueId,
        startedAt: g.startedAt.toISOString(),
        durationS: g.durationS,
        win: me.win,
        remake: g.remake,
        lp: toHistoryLp(timelines.get(g.queueId)?.games.get(g.matchId)),
        me,
        participants: players,
      },
    ];
  });
  const nextBefore = rows.length > query.limit ? (page.at(-1)?.matchId ?? null) : null;
  // The viewer scrolled past the last stored game: the next season page is wanted now.
  if (query.before && nextBefore === null) {
    await askSeasonPage(db, user.puuid, now, SEASON_ASK_THROTTLE_MS);
  }
  return {
    player: playerInfo(user),
    games,
    nextBefore,
    sync: await syncOf(db, user.puuid, now),
  };
}

export async function historyRanks(
  db: Queryable,
  player: HistoryPlayer,
  now: Date = new Date(),
): Promise<HistoryRanksResponse> {
  const user = await userOf(db, player);
  const snapshots = await listRankSnapshots(db, user.puuid);
  const queues: HistoryQueueRanks[] = [];
  for (const queueId of RANKED_QUEUE_IDS) {
    const latest = snapshots.filter((s) => s.queue === queueId).at(-1)?.rank ?? null;
    const games = latest ? latest.wins + latest.losses : 0;
    const timeline = await timelineOf(db, user.puuid, queueId, snapshots);
    queues.push({
      queueId,
      current: latest ? { ...latest, winRate: games > 0 ? latest.wins / games : 0 } : null,
      series: lpSeries(timeline, HISTORY_SERIES_GAMES).map((p) => ({
        at: new Date(p.at).toISOString(),
        ladderLp: p.ladderLp,
        tier: p.rank.tier,
        division: p.rank.division,
        lp: p.rank.lp,
        matchId: p.matchId,
      })),
    });
  }
  return { player: playerInfo(user), queues, sync: await syncOf(db, user.puuid, now) };
}

/** The ranked season of a game version: Riot numbers them by year ('16.23…' is 2026). */
export function seasonOfVersion(gameVersion: string): number {
  return 2010 + (Number.parseInt(gameVersion, 10) || 0);
}

/**
 * The LP change of each game that has one, with the run of games that shares it. The games of a
 * run follow each other in the timeline (by end time), but for a remake Riot did not count.
 */
export function lpRuns(timeline: Pick<LpTimeline, 'games'>): Map<string, HistoryChampionLp> {
  const out = new Map<string, HistoryChampionLp>();
  let run: HistoryChampionLp | null = null;
  let left = 0;
  for (const [id, change] of timeline.games) {
    if (change.kind === 'exact') {
      out.set(id, { delta: change.delta, run: id, games: 1 });
    } else if (change.kind === 'combined') {
      if (!run || left === 0) {
        run = { delta: change.delta, run: id, games: change.games };
        left = change.games;
      }
      out.set(id, run);
      left--;
    }
  }
  return out;
}

export async function historyChampions(
  db: Queryable,
  player: HistoryPlayer,
  now: Date = new Date(),
): Promise<HistoryChampionsResponse> {
  const user = await userOf(db, player);
  const snapshots = await listRankSnapshots(db, user.puuid);
  const lp = new Map<string, HistoryChampionLp>();
  for (const queueId of RANKED_QUEUE_IDS) {
    const timeline = await timelineOf(db, user.puuid, queueId, snapshots);
    for (const [id, change] of lpRuns(timeline)) lp.set(id, change);
  }
  const games = await listHistoryOwnGames(db, user.puuid);
  return {
    player: playerInfo(user),
    games: games.map(({ gameVersion, startedAt, teamId, impactStats, opponent, ...g }) => {
      const me = { ...g, teamId, impactStats };
      const theirs = opponent && { ...opponent, position: g.position };
      return {
        ...g,
        season: seasonOfVersion(gameVersion),
        startedAt: startedAt.toISOString(),
        lp: lp.get(g.matchId) ?? null,
        impact: impactOf(me, theirs, g.durationS),
        opponentImpact: impactOf(theirs, me, g.durationS),
      };
    }),
    masteries: await getAppUserMasteries(db, user.puuid),
    sync: await syncOf(db, user.puuid, now),
  };
}

/**
 * POST /history/register. `refreshed`: a registered user's rank and games were made due (the
 * cached answers of their history are stale).
 */
export async function registerHistory(
  db: Queryable,
  req: HistoryRegisterRequest,
  clientIpHash: string,
  now: Date = new Date(),
): Promise<{ response: HistoryRegisterResponse; refreshed: boolean }> {
  const worker = lobbyWorkerState(await listWorkerStatus(db), req.platform, now);
  if (worker === 'unsupported') {
    return { response: { status: 'unsupported', sync: null }, refreshed: false };
  }
  const { gameName, tagLine } = req.me;
  const user = await getAppUserByRiotId(db, req.platform, gameName, tagLine);
  if (user) {
    await touchAppUser(db, user.puuid, now, ACTIVE_RANK_POLL_MS);
    const refreshed = await refreshAppUser(db, user.puuid, now, HISTORY_REFRESH_THROTTLE_MS);
    return {
      response: { status: 'registered', sync: await syncOf(db, user.puuid, now) },
      refreshed,
    };
  }
  let registration = await getHistoryRegistration(db, req.platform, gameName, tagLine);
  if (!registration) {
    const others = await countRiotIdsOfIp(db, clientIpHash, new Date(now.getTime() - DAY), {
      gameName,
      tagLine,
    });
    if (others >= LOBBY_NEW_RIOT_IDS_PER_IP_PER_DAY) {
      return { response: { status: 'refused', sync: null }, refreshed: false };
    }
  }
  if (registration?.status !== 'pending') {
    registration = await requestHistoryRegistration(
      db,
      { platform: req.platform, gameName, tagLine, ipHash: clientIpHash },
      now,
    );
  }
  if (registration.status === 'pending') {
    return {
      response: { status: 'pending', sync: { state: 'registering', games: 0, seasonGames: null } },
      refreshed: false,
    };
  }
  return { response: { status: 'failed', sync: null }, refreshed: false };
}

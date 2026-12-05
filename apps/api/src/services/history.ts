/**
 * GET /history/:platform/:gameName/:tagLine (a page of games) and .../ranks (the rank cards):
 * the ranked history of a player who uses the desktop app, public by Riot ID. Stored by the
 * worker (games from match-v5, rank snapshots, the lobby lookups made when the games started);
 * the LP of each game is computed here on every read from the snapshots (`lpTimeline`), so a late
 * snapshot or a late game fixes the past by itself. A few hundred rows at most per player.
 */
import {
  type AppUser,
  getAppUserByRiotId,
  type HistoryGameRow,
  type HistoryParticipantRow,
  listHistoryGames,
  listHistoryGamesOfQueue,
  listHistoryParticipants,
  listRankSnapshots,
  type Queryable,
  type RankSnapshot,
} from '@pick-league/db';
import {
  HISTORY_SERIES_GAMES,
  type HistoryGame,
  type HistoryLp,
  type HistoryParticipant,
  type HistoryPlayer,
  type HistoryPlayerInfo,
  type HistoryQuery,
  type HistoryQueueRanks,
  type HistoryRankAtGame,
  type HistoryRanksResponse,
  type HistoryResponse,
  type LpChange,
  type LpSnapshot,
  lpSeries,
  lpTimeline,
  RANKED_FLEX_QUEUE_ID,
  RANKED_QUEUE_IDS,
} from '@pick-league/shared';
import { ApiError } from '../errors.ts';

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

function toParticipant(
  p: HistoryParticipantRow,
  game: HistoryGameRow,
  me: string,
): HistoryParticipant {
  return {
    participantId: p.participantId,
    me: p.puuid === me,
    gameName: p.gameName,
    tagLine: p.tagLine,
    teamId: p.teamId,
    win: p.win,
    championId: p.championId,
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
    rankAtGame: rankAtGame(p, game.queueId),
  };
}

export async function history(
  db: Queryable,
  player: HistoryPlayer,
  query: HistoryQuery,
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
    const players = (byMatch.get(g.matchId) ?? []).map((p) => toParticipant(p, g, user.puuid));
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
  return {
    player: playerInfo(user),
    games,
    nextBefore: rows.length > query.limit ? (page.at(-1)?.matchId ?? null) : null,
  };
}

export async function historyRanks(
  db: Queryable,
  player: HistoryPlayer,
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
  return { player: playerInfo(user), queues };
}

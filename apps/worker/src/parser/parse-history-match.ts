/**
 * MatchDto + TimelineDto → a game of the ranked history of the app's users (`history_matches` and
 * `history_participants`). Pure. The timeline is read for the impact score only (the figures at
 * 15 minutes and the part each player took in the epic monsters): without it, or without a
 * player's challenges, their `impactStats` is null (no score rather than a wrong one).
 * Like `parse-match.ts`, every numeric field falls back to 0.
 */
import type { HistoryParticipantInput, ParsedHistoryMatch } from '@pick-league/db';
import {
  type HistoryImpactStats,
  isPlatform,
  type MatchDto,
  type MatchParticipantDto,
  type Platform,
  parsePosition,
  platformFromMatchId,
  RANKED_QUEUE_IDS,
  type RankedQueueId,
  type TimelineDto,
} from '@pick-league/shared';
import { objectiveCounts } from './objective-counts.ts';
import { durationSeconds, isRemakeMatch, MatchParseError } from './parse-match.ts';

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
/** The impact score reads the lane at this minute (frame 15: one frame a minute, from 0). */
const LANE_MINUTE = 15;

const optionalId = (v: unknown): number | null => (num(v) > 0 ? num(v) : null);

/** Whether a match-v5 queue id is a ranked queue the history keeps (420 or 440). */
export function isHistoryQueue(queueId: number): queueId is RankedQueueId {
  return (RANKED_QUEUE_IDS as readonly number[]).includes(queueId);
}

/** Null for a game of another queue (the history keeps ranked solo/duo and flex only). */
export function parseHistoryMatch(
  match: MatchDto,
  timeline?: TimelineDto | null,
): ParsedHistoryMatch | null {
  const info = match.info;
  const matchId = match.metadata?.matchId;
  if (!matchId || !info) throw new MatchParseError('match has no metadata.matchId');
  const queueId = num(info.queueId);
  if (!isHistoryQueue(queueId)) return null;
  const platformId = (info.platformId ?? '').toUpperCase();
  const platform: Platform | null = isPlatform(platformId)
    ? platformId
    : platformFromMatchId(matchId);
  if (!platform) throw new MatchParseError(`unknown platform for ${matchId}`);
  if (!info.gameVersion) throw new MatchParseError(`${matchId} has no gameVersion`);
  const participants = (info.participants ?? []).map(parseParticipant);
  if (participants.length !== 10) {
    throw new MatchParseError(`${matchId} has ${participants.length} participants, expected 10`);
  }
  if (new Set(participants.map((p) => p.participantId)).size !== 10) {
    throw new MatchParseError(`${matchId} has duplicate participant ids`);
  }
  const impact = timeline ? impactStatsOf(info.participants, participants, timeline) : null;
  return {
    match: {
      matchId,
      platform,
      gameId: num(info.gameId),
      queueId,
      startedAt: new Date(num(info.gameStartTimestamp) || num(info.gameCreation)),
      durationS: durationSeconds(info),
      gameVersion: info.gameVersion,
      remake: isRemakeMatch(info),
    },
    participants: participants.map((p) => ({
      ...p,
      impactStats: impact?.get(p.participantId) ?? null,
    })),
  };
}

/** What the impact score reads of each player who has challenges and a frame at 15 minutes. */
function impactStatsOf(
  dtos: readonly MatchParticipantDto[],
  players: readonly HistoryParticipantInput[],
  timeline: TimelineDto,
): Map<number, HistoryImpactStats> {
  const frames = timeline.info?.frames ?? [];
  // A shorter game: where it ended.
  const laneFrame = frames[Math.min(LANE_MINUTE, frames.length - 1)];
  const counts = objectiveCounts(players, frames);
  const out = new Map<number, HistoryImpactStats>();
  for (const p of dtos) {
    const id = num(p.participantId);
    const c = p.challenges;
    const frame = laneFrame?.participantFrames?.[String(id)];
    const objectives = counts.get(id);
    if (!c || !frame || !objectives) continue;
    out.set(id, {
      objectiveDamage: num(p.damageDealtToObjectives),
      firstBlood: p.firstBloodKill === true || p.firstBloodAssist === true,
      firstTurretTakedown: p.firstTowerKill === true || p.firstTowerAssist === true,
      goldPerMinute: num(c.goldPerMinute),
      damagePerMinute: num(c.damagePerMinute),
      visionScorePerMinute: num(c.visionScorePerMinute),
      killParticipation: num(c.killParticipation),
      damageTakenShare: num(c.damageTakenOnTeamPercentage),
      damageShare: num(c.teamDamagePercentage),
      soloKills: num(c.soloKills),
      pickKills: num(c.pickKillWithAlly),
      savedAllies: num(c.saveAllyFromDeath),
      laneMinionsAt10: num(c.laneMinionsFirst10Minutes),
      jungleCsAt10: num(c.jungleCsBefore10Minutes),
      enemyJungleKills: num(c.enemyJungleMonsterKills),
      buffsStolen: num(c.buffsStolen),
      supportQuestInTime: num(c.completeSupportQuestInTime) > 0,
      turretPlates: num(c.turretPlatesTaken),
      initialCrabs: num(c.initialCrabCount),
      scuttleCrabs: num(c.scuttleCrabKills),
      controlWardCoverage: num(c.controlWardTimeCoverageInRiverOrEnemyHalf),
      controlWardsPlaced: num(c.controlWardsPlaced),
      wardTakedowns: num(c.wardTakedowns),
      stealthWardsPlaced: num(c.stealthWardsPlaced),
      epicMonsterSteals: num(c.epicMonsterSteals),
      turretTakedowns: num(c.turretTakedowns),
      objectives,
      gold15: num(frame.totalGold),
      xp15: num(frame.xp),
      cs15: num(frame.minionsKilled) + num(frame.jungleMinionsKilled),
      // Filled when the game is stored: the lane statistics are in the database.
      laneExpected: null,
    });
  }
  return out;
}

/** The end-of-game figures of a player. */
function parseParticipant(p: MatchParticipantDto): HistoryParticipantInput {
  const primary = p.perks?.styles?.find((s) => s.description === 'primaryStyle');
  const sub = p.perks?.styles?.find((s) => s.description === 'subStyle');
  return {
    participantId: num(p.participantId),
    puuid: p.puuid,
    gameName: p.riotIdGameName || null,
    tagLine: p.riotIdTagline || null,
    teamId: num(p.teamId),
    win: p.win === true,
    championId: num(p.championId),
    position: parsePosition(p.teamPosition),
    champLevel: num(p.champLevel),
    spell1Id: num(p.summoner1Id),
    spell2Id: num(p.summoner2Id),
    keystoneId: optionalId(primary?.selections?.[0]?.perk),
    primaryStyleId: optionalId(primary?.style),
    subStyleId: optionalId(sub?.style),
    items: [p.item0, p.item1, p.item2, p.item3, p.item4, p.item5, p.item6].map(num),
    kills: num(p.kills),
    deaths: num(p.deaths),
    assists: num(p.assists),
    damageToChampions: num(p.totalDamageDealtToChampions),
    goldEarned: num(p.goldEarned),
    cs: num(p.totalMinionsKilled) + num(p.neutralMinionsKilled),
    visionScore: num(p.visionScore),
    wardsPlaced: num(p.wardsPlaced),
    wardsKilled: num(p.wardsKilled),
    controlWardsPlaced: num(p.detectorWardsPlaced),
    controlWardsBought: num(p.visionWardsBoughtInGame),
    impactStats: null,
  };
}

/**
 * MatchDto → a game of the ranked history of the app's users (`history_matches` and
 * `history_participants`). Pure. No timeline: the history shows end-of-game figures only.
 * Like `parse-match.ts`, every numeric field falls back to 0.
 */
import type { HistoryParticipantInput, ParsedHistoryMatch } from '@pick-league/db';
import {
  isPlatform,
  type MatchDto,
  type MatchParticipantDto,
  type Platform,
  parsePosition,
  platformFromMatchId,
  RANKED_QUEUE_IDS,
  type RankedQueueId,
} from '@pick-league/shared';
import { durationSeconds, isRemakeMatch, MatchParseError } from './parse-match.ts';

const num = (v: unknown): number => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const optionalId = (v: unknown): number | null => (num(v) > 0 ? num(v) : null);

/** Whether a match-v5 queue id is a ranked queue the history keeps (420 or 440). */
export function isHistoryQueue(queueId: number): queueId is RankedQueueId {
  return (RANKED_QUEUE_IDS as readonly number[]).includes(queueId);
}

/** Null for a game of another queue (the history keeps ranked solo/duo and flex only). */
export function parseHistoryMatch(match: MatchDto): ParsedHistoryMatch | null {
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
    participants,
  };
}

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
  };
}

import type { QueueRanks, SoloRankInput } from '@pick-league/db';
import {
  divisionToNumber,
  isSoloTier,
  type LeagueEntryDto,
  RANKED_FLEX_QUEUE,
  RANKED_SOLO_QUEUE,
} from '@pick-league/shared';

function toRank(entries: readonly LeagueEntryDto[], queueType: string): SoloRankInput | null {
  const entry = entries.find((e) => e.queueType === queueType);
  if (!entry || !isSoloTier(entry.tier)) return null;
  return {
    tier: entry.tier,
    division: divisionToNumber(entry.tier, entry.rank),
    lp: entry.leaguePoints ?? 0,
    wins: entry.wins ?? 0,
    losses: entry.losses ?? 0,
  };
}

/** Solo queue entry of a league-v4 `entries/by-puuid` answer; null when unranked. */
export function toSoloRank(entries: readonly LeagueEntryDto[]): SoloRankInput | null {
  return toRank(entries, RANKED_SOLO_QUEUE);
}

/** Both ranked queues of a league-v4 `entries/by-puuid` answer (null: unranked in that queue). */
export function toQueueRanks(entries: readonly LeagueEntryDto[]): QueueRanks {
  return { solo: toRank(entries, RANKED_SOLO_QUEUE), flex: toRank(entries, RANKED_FLEX_QUEUE) };
}

/**
 * Riot API response shapes (DTOs) — only the fields PickLeague reads, with Riot's names.
 * Riot may add fields at any time: never rely on exhaustiveness of these objects.
 */

// ---------------------------------------------------------------------------
// league-v4
// ---------------------------------------------------------------------------

/** Entry of `GET /lol/league/v4/{challenger|grandmaster|master}leagues/by-queue/{queue}`. */
export interface LeagueItemDto {
  puuid: string;
  /** Deprecated by Riot, may be absent. */
  summonerId?: string;
  leaguePoints: number;
  /** Division ('I') — meaningless for apex tiers. */
  rank: string;
  wins: number;
  losses: number;
  veteran: boolean;
  inactive: boolean;
  freshBlood: boolean;
  hotStreak: boolean;
}

/** `GET /lol/league/v4/{challenger|grandmaster|master}leagues/by-queue/RANKED_SOLO_5x5`. */
export interface LeagueListDto {
  leagueId: string;
  /** 'CHALLENGER' | 'GRANDMASTER' | 'MASTER' */
  tier: string;
  name: string;
  queue: string;
  entries: LeagueItemDto[];
}

/** Element of `GET /lol/league/v4/entries/by-puuid/{puuid}` (an array, one per queue). */
export interface LeagueEntryDto {
  leagueId?: string;
  puuid: string;
  summonerId?: string;
  /** 'RANKED_SOLO_5x5' | 'RANKED_FLEX_SR' | ... */
  queueType: string;
  /** 'IRON' ... 'CHALLENGER' */
  tier: string;
  /** 'I' | 'II' | 'III' | 'IV' */
  rank: string;
  leaguePoints: number;
  wins: number;
  losses: number;
  hotStreak: boolean;
  veteran: boolean;
  freshBlood: boolean;
  inactive: boolean;
}

// ---------------------------------------------------------------------------
// champion-mastery-v4
// ---------------------------------------------------------------------------

/** Element of `GET /lol/champion-mastery/v4/champion-masteries/by-puuid/{puuid}`. */
export interface ChampionMasteryDto {
  puuid: string;
  championId: number;
  championLevel: number;
  championPoints: number;
  /** Epoch milliseconds. */
  lastPlayTime: number;
  championPointsSinceLastLevel: number;
  championPointsUntilNextLevel: number;
  tokensEarned?: number;
  chestGranted?: boolean;
}

// ---------------------------------------------------------------------------
// account-v1
// ---------------------------------------------------------------------------

/** `GET /riot/account/v1/accounts/by-riot-id/{gameName}/{tagLine}` (regional host). */
export interface AccountDto {
  /** The Riot API puuid (encrypted for this key: not the League client's). */
  puuid: string;
  gameName?: string;
  tagLine?: string;
}

// ---------------------------------------------------------------------------
// spectator-v5
// ---------------------------------------------------------------------------

/** Player of `GET /lol/spectator/v5/active-games/by-summoner/{puuid}`. */
export interface CurrentGameParticipantDto {
  championId: number;
  /** 100 (blue) or 200 (red). */
  teamId: number;
  /** The Riot API puuid; null when Riot hides the player, absent for bots. */
  puuid?: string | null;
  /** 'gameName#tagLine'. */
  riotId?: string;
  bot?: boolean;
}

/** `GET /lol/spectator/v5/active-games/by-summoner/{puuid}` (404 when not in a game). */
export interface CurrentGameInfoDto {
  gameId: number;
  /** 11 = Summoner's Rift. */
  mapId?: number;
  gameMode?: string;
  /** Queue id: 420 solo/duo, 440 flex, 400/430/490 normals… */
  gameQueueConfigId?: number;
  participants: CurrentGameParticipantDto[];
}

// ---------------------------------------------------------------------------
// match-v5: match
// ---------------------------------------------------------------------------

/** `GET /lol/match/v5/matches/by-puuid/{puuid}/ids` */
export type MatchIdsDto = string[];

export interface MatchDto {
  metadata: MatchMetadataDto;
  info: MatchInfoDto;
}

export interface MatchMetadataDto {
  dataVersion: string;
  /** 'EUW1_7234567890' */
  matchId: string;
  /** PUUIDs in participant order. */
  participants: string[];
}

export interface MatchInfoDto {
  /** e.g. 'GameComplete'; absent in older payloads. */
  endOfGameResult?: string;
  /** Epoch ms. */
  gameCreation: number;
  /** Seconds (since patch 11.20, always when `gameEndTimestamp` is present). */
  gameDuration: number;
  /** Epoch ms. */
  gameEndTimestamp?: number;
  gameId: number;
  gameMode: string;
  /** Epoch ms. */
  gameStartTimestamp: number;
  gameType: string;
  /** '15.22.715.1234' */
  gameVersion: string;
  mapId: number;
  /** 'EUW1' */
  platformId: string;
  queueId: number;
  participants: MatchParticipantDto[];
  teams: MatchTeamDto[];
}

export interface PerkSelectionDto {
  perk: number;
  var1: number;
  var2: number;
  var3: number;
}

export interface PerkStyleDto {
  /** 'primaryStyle' (4 selections) | 'subStyle' (2 selections) */
  description: 'primaryStyle' | 'subStyle' | string;
  /** Rune tree id, e.g. 8000. */
  style: number;
  selections: PerkSelectionDto[];
}

export interface PerkStatsDto {
  offense: number;
  flex: number;
  defense: number;
}

export interface PerksDto {
  statPerks: PerkStatsDto;
  styles: PerkStyleDto[];
}

export interface MatchParticipantDto {
  participantId: number;
  puuid: string;
  /** Riot ID (may be empty string). */
  riotIdGameName?: string;
  riotIdTagline?: string;
  teamId: number;
  championId: number;
  championName: string;
  /** 'TOP' | 'JUNGLE' | 'MIDDLE' | 'BOTTOM' | 'UTILITY' | '' */
  teamPosition: string;
  individualPosition: string;
  win: boolean;

  summoner1Id: number;
  summoner2Id: number;
  perks: PerksDto;
  item0: number;
  item1: number;
  item2: number;
  item3: number;
  item4: number;
  item5: number;
  item6: number;

  totalDamageDealtToChampions: number;
  physicalDamageDealtToChampions: number;
  magicDamageDealtToChampions: number;
  trueDamageDealtToChampions: number;
  totalDamageTaken: number;
  damageSelfMitigated: number;
  totalHeal: number;
  timeCCingOthers: number;

  // End-of-game figures the ranked history shows (the crawler does not store them).
  champLevel?: number;
  kills?: number;
  deaths?: number;
  assists?: number;
  goldEarned?: number;
  totalMinionsKilled?: number;
  neutralMinionsKilled?: number;
  visionScore?: number;
  wardsPlaced?: number;
  wardsKilled?: number;
  /** Control wards placed. */
  detectorWardsPlaced?: number;
  /** Control wards bought. */
  visionWardsBoughtInGame?: number;

  // What the ranked history's impact score reads.
  damageDealtToObjectives?: number;
  firstBloodKill?: boolean;
  firstBloodAssist?: boolean;
  firstTowerKill?: boolean;
  firstTowerAssist?: boolean;
  /**
   * 120 to 135 figures of the game, not always the same ones; the yes / no ones are 0 or 1. A
   * few keys hold a list (none of those is read).
   */
  challenges?: Record<string, number | undefined>;

  /** True for remakes. */
  gameEndedInEarlySurrender: boolean;
  gameEndedInSurrender: boolean;
  teamEarlySurrendered: boolean;
}

export interface BanDto {
  /** -1 = no ban */
  championId: number;
  pickTurn: number;
}

export interface ObjectiveDto {
  first: boolean;
  kills: number;
}

export interface ObjectivesDto {
  baron: ObjectiveDto;
  champion: ObjectiveDto;
  dragon: ObjectiveDto;
  /** Voidgrubs. */
  horde?: ObjectiveDto;
  inhibitor: ObjectiveDto;
  riftHerald: ObjectiveDto;
  tower: ObjectiveDto;
  /** Present since patch 25.S1.1 (Atakhan). */
  atakhan?: ObjectiveDto;
}

export interface MatchTeamDto {
  /** 100 | 200 */
  teamId: number;
  win: boolean;
  bans: BanDto[];
  objectives: ObjectivesDto;
}

// ---------------------------------------------------------------------------
// match-v5: timeline
// ---------------------------------------------------------------------------

export interface TimelineDto {
  metadata: MatchMetadataDto;
  info: TimelineInfoDto;
}

export interface TimelineInfoDto {
  /** Usually 60000. */
  frameInterval: number;
  frames: TimelineFrameDto[];
  gameId: number;
  participants: { participantId: number; puuid: string }[];
}

export interface TimelineFrameDto {
  /** ms since game start. */
  timestamp: number;
  /** Keyed by participant id as a string: '1'..'10'. */
  participantFrames: Record<string, ParticipantFrameDto>;
  events: TimelineEventDto[];
}

export interface ParticipantFrameDto {
  participantId: number;
  totalGold: number;
  xp: number;
  minionsKilled: number;
  jungleMinionsKilled: number;
  /** Game units, from the blue base (0, 0) to the red one (about 14,800 each way). */
  position?: { x: number; y: number };
}

interface EventBase {
  /** ms since game start. */
  timestamp: number;
}

export interface ItemPurchasedEventDto extends EventBase {
  type: 'ITEM_PURCHASED';
  participantId: number;
  itemId: number;
}

export interface ItemSoldEventDto extends EventBase {
  type: 'ITEM_SOLD';
  participantId: number;
  itemId: number;
}

export interface ItemUndoEventDto extends EventBase {
  type: 'ITEM_UNDO';
  participantId: number;
  /** Item the undo reverted (0 when undoing a sell). */
  beforeId: number;
  /** Item restored by the undo (0 when undoing a purchase). */
  afterId: number;
  goldGain: number;
}

export interface SkillLevelUpEventDto extends EventBase {
  type: 'SKILL_LEVEL_UP';
  participantId: number;
  /** 1=Q 2=W 3=E 4=R */
  skillSlot: number;
  /** 'NORMAL' | 'EVOLVE' */
  levelUpType: string;
}

export interface ChampionKillEventDto extends EventBase {
  type: 'CHAMPION_KILL';
  /** 0: killed by no champion (a turret, minions, a monster). */
  killerId: number;
  victimId: number;
  /** Left out when nobody assisted. */
  assistingParticipantIds?: number[];
}

export interface EliteMonsterKillEventDto extends EventBase {
  type: 'ELITE_MONSTER_KILL';
  killerId: number;
  /** 100 | 200; another number (300) when neither team killed it. */
  killerTeamId: number;
  /** Players of both teams who hit it; left out when nobody assisted. */
  assistingParticipantIds?: number[];
  /** 'DRAGON' | 'BARON_NASHOR' | 'RIFTHERALD' | 'HORDE' (one event per void grub) | ... */
  monsterType: string;
}

/** Any other event (ITEM_DESTROYED, BUILDING_KILL, WARD_PLACED, LEVEL_UP, GAME_END, ...): kept loosely typed. */
export interface OtherTimelineEventDto extends EventBase {
  type: string;
  [key: string]: unknown;
}

export type KnownTimelineEventDto =
  | ItemPurchasedEventDto
  | ItemSoldEventDto
  | ItemUndoEventDto
  | SkillLevelUpEventDto
  | ChampionKillEventDto
  | EliteMonsterKillEventDto;

export type TimelineEventDto = KnownTimelineEventDto | OtherTimelineEventDto;

export type TimelineEventType = KnownTimelineEventDto['type'];

export type TimelineEventOf<T extends TimelineEventType> = Extract<
  KnownTimelineEventDto,
  { type: T }
>;

/**
 * Narrows a timeline event to a known type. Needed because the catch-all member
 * (`type: string`) prevents plain `event.type === '...'` narrowing.
 */
export function isTimelineEvent<T extends TimelineEventType>(
  event: TimelineEventDto,
  type: T,
): event is TimelineEventOf<T> {
  return event.type === type;
}

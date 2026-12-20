/**
 * Minimal shapes of the League client (LCU) endpoints we use. Only the fields we read are
 * typed; the client sends many more. Identity fields (names, puuids) are deliberately absent,
 * except the user's own Riot ID and, only for a Summoner's Rift game in progress (never in
 * champion select), the other players' puuids (`LcuGameflowPlayer`) and what the client says
 * about them by puuid (`LcuSummoner`, `LcuRankedStats`, mastery). Their Riot IDs, ranks and
 * mastery reach the renderer only for players who are not hidden; their puuids never leave the
 * main process.
 */

/** `assignedPosition` in champion select; '' in blind/custom games. */
export type LcuAssignedPosition = 'top' | 'jungle' | 'middle' | 'bottom' | 'utility' | '';

export interface LcuChampSelectPlayer {
  cellId: number;
  /** Selected champion (hovered or locked for allies, revealed for enemies); 0 = none. */
  championId: number;
  /** Champion declared during the planning phase; 0 = none. */
  championPickIntent: number;
  assignedPosition: LcuAssignedPosition | string;
  spell1Id: number;
  spell2Id: number;
  team: number;
}

export type LcuActionType = 'ban' | 'pick' | 'ten_bans_reveal' | string;

export interface LcuChampSelectAction {
  id: number;
  actorCellId: number;
  championId: number;
  completed: boolean;
  isAllyAction: boolean;
  isInProgress: boolean;
  type: LcuActionType;
}

export type LcuChampSelectPhase =
  'PLANNING' | 'BAN_PICK' | 'FINALIZATION' | 'GAME_STARTING' | string;

export interface LcuChampSelectSession {
  gameId: number;
  localPlayerCellId: number;
  myTeam: LcuChampSelectPlayer[];
  theirTeam: LcuChampSelectPlayer[];
  /** Action groups, in turn order. */
  actions: LcuChampSelectAction[][];
  bans: {
    myTeamBans: number[];
    theirTeamBans: number[];
    numBans: number;
  };
  timer: {
    phase: LcuChampSelectPhase;
    adjustedTimeLeftInPhase: number;
  };
}

/** `GET /lol-champions/v1/owned-champions-minimal` entry. */
export interface LcuOwnedChampion {
  id: number;
  freeToPlay?: boolean;
  ownership?: {
    owned?: boolean;
    rental?: { rented?: boolean };
  };
}

/** `GET /lol-champion-mastery/v1/local-player/champion-mastery` entry. */
export interface LcuChampionMastery {
  championId: number;
  championLevel: number;
  championPoints: number;
}

/** `GET /lol-summoner/v1/current-summoner` (the user's own account only). */
export interface LcuCurrentSummoner {
  summonerId: number;
  puuid?: string;
  gameName?: string;
  tagLine?: string;
  displayName?: string;
  summonerLevel?: number;
}

/**
 * `GET /lol-summoner/v2/summoners/puuid/{puuid}`: any player of the game in progress. A player
 * without `gameName`, or with a `privacy` other than `PUBLIC`, is hidden.
 */
export interface LcuSummoner {
  gameName?: string;
  tagLine?: string;
  privacy?: string;
  summonerLevel?: number;
}

/** One queue of `GET /lol-ranked/v1/ranked-stats/{puuid}` (unranked: `tier` '', `division` 'NA'). */
export interface LcuRankedQueue {
  tier?: string;
  division?: string;
  leaguePoints?: number;
  wins?: number;
  /** Always 0 for anyone but the user: never read. */
  losses?: number;
}

/** `GET /lol-ranked/v1/ranked-stats/{puuid}`. */
export interface LcuRankedStats {
  queueMap?: Record<string, LcuRankedQueue | undefined>;
}

/** `GET /lol-perks/v1/pages` entry. */
export interface LcuPerkPage {
  id: number;
  name: string;
  isEditable: boolean;
  isDeletable: boolean;
  current: boolean;
  primaryStyleId: number;
  subStyleId: number;
  selectedPerkIds: number[];
}

/** `GET /lol-perks/v1/inventory`. */
export interface LcuPerkInventory {
  /** Custom page slots the account owns. */
  ownedPageCount: number;
}

/** Body of `POST /lol-perks/v1/pages` / `PUT /lol-perks/v1/pages/{id}`. */
export interface LcuPerkPageInput {
  name: string;
  primaryStyleId: number;
  subStyleId: number;
  selectedPerkIds: number[];
  current: boolean;
}

/** Body of `PATCH /lol-champ-select/v1/session/my-selection`. */
export interface LcuMySelectionPatch {
  spell1Id: number;
  spell2Id: number;
}

/**
 * `GET /lol-gameflow/v1/gameflow-phase`: 'None', 'Lobby', 'Matchmaking', 'ReadyCheck',
 * 'ChampSelect', 'GameStart', 'InProgress', 'Reconnect', 'WaitingForStats', 'PreEndOfGame',
 * 'EndOfGame'…
 */
export type LcuGameflowPhase = string;

/** Player of a game in progress (`gameData.teamOne` / `teamTwo`). */
export interface LcuGameflowPlayer {
  championId: number;
  /** 'TOP' … 'UTILITY'; 'NONE' or absent outside role queues. */
  selectedPosition?: string;
  /**
   * Compared with the user's own, and used to read the player's Riot ID, rank and mastery from
   * the client (main process only). Absent = hidden player.
   */
  puuid?: string;
  summonerId?: number;
  /** A bot (never sent by the client: set when the teams are rebuilt from the game's list). */
  bot?: boolean;
}

/**
 * One player of the game's Live Client Data API (`GET https://127.0.0.1:2999/liveclientdata/
 * playerlist`, served by the game itself once it has loaded). Only the fields used.
 */
export interface LiveGamePlayer {
  /** 'ORDER' (blue, the gameflow's `teamOne`) or 'CHAOS' (red). */
  team?: string;
  /** 'TOP' … 'UTILITY'; '' when the game does not say. */
  position?: string;
  /** Data Dragon id in a localization key: `game_character_displayname_LeeSin`. */
  rawChampionName?: string;
  /** The champion's name in the client's language. */
  championName?: string;
  riotIdGameName?: string;
  riotIdTagLine?: string;
  isBot?: boolean;
}

/** `GET /lol-gameflow/v1/session`, read to recover the teams when the app starts in game. */
export interface LcuGameflowSession {
  phase: LcuGameflowPhase;
  /** Map of the queue (11 = Summoner's Rift, 12 = Howling Abyss, 30 = Arena…). */
  map?: { id: number; name?: string };
  gameData: {
    gameId: number;
    /** Queue of the lobby, set from champion select on. */
    queue?: { id: number; mapId: number; gameMode?: string; description?: string };
    teamOne: LcuGameflowPlayer[];
    teamTwo: LcuGameflowPlayer[];
    playerChampionSelections?: {
      championId: number;
      puuid?: string;
      spell1Id: number;
      spell2Id: number;
    }[];
  };
}

/**
 * One game of `GET /lol-match-history/v1/products/lol/current-summoner/matches` (the user's own
 * history). The shape is not documented and could not be checked against a live client: every
 * field is optional and parsed defensively (`core/experience.ts`).
 */
export interface LcuMatchHistoryGame {
  gameId?: number;
  /** Start of the game, ms since the epoch. */
  gameCreation?: number;
  /** Start of the game, ISO 8601. */
  gameCreationDate?: string;
  queueId?: number;
  participants?: { participantId?: number; championId?: number }[];
  participantIdentities?: { participantId?: number; player?: { puuid?: string } }[];
}

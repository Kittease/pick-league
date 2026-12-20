/**
 * State shared between the main process (owner) and the renderer (display), plus the typed
 * IPC bridge exposed by the preload script as `window.pickleague`.
 */

import type {
  BuildResponse,
  HistoryPlayer,
  PicksResponse,
  Position,
  StaticDataResponse,
  StatsStatusResponse,
} from '@pick-league/shared';
import type { PickLeagueData } from '@pick-league/ui/lib/data';
import type { PendingGamePlayer } from '@pick-league/ui/lib/ranked-history';
import type { ApiResult, Loadable, MasteryEntry } from '@pick-league/ui/lib/types';
import type { ChampSelectView } from './champ-select.ts';
import type { LobbyEntry } from './lobby-info.ts';
import type { FlashKey } from './spells.ts';
import type { UpdateBridge } from './update.ts';

export type { ApiResult, Loadable, LobbyEntry, MasteryEntry };

export interface Settings {
  /** PickLeague API base URL: the public gateway by default, http://localhost:3000 in dev. */
  apiUrl: string;
  /** Apply runes + summoner spells automatically when the user locks in. */
  autoApply: boolean;
  /** Role used when champion select has no assigned position (blind pick, customs). */
  fallbackRole: Position;
  /** Only recommend champions the account can play. */
  ownedOnly: boolean;
  /** Rank champion select picks for the user's own mastery of each champion. */
  masteryPicks: boolean;
  /**
   * Champion select picks: the user's own champions (`isMyChampion`) in a first section, then the
   * other candidates. Works on data the app already has, whether or not `masteryPicks` sends it.
   */
  myChampionsFirst: boolean;
  /** Zoom factor of the whole UI (1 = 100%), one of ZOOM_LEVELS. */
  zoom: number;
  /** Key Flash goes on when summoner spells are applied. */
  flashKey: FlashKey;
  /**
   * The account last logged into the League client (Riot ID and platform): whose ranked history
   * the History view shows, also while the client is closed. Null until one was seen.
   */
  lastAccount: HistoryPlayer | null;
}

export interface LcuStatus {
  state: 'searching' | 'connected';
  /** The user's own Riot ID (never other players'). */
  account: string | null;
  /** The user's account level; null when unknown. */
  level: number | null;
  message: string | null;
}

export interface ApiStatus {
  state: 'checking' | 'ok' | 'no_data' | 'down';
  url: string;
  /** Patch the stats are served from (the API's `/health`). */
  latestPatch: string | null;
  matchCount: number | null;
  /** Matches on `latestPatch` (what the stats of the current patch are built on). */
  patchMatchCount: number | null;
  message: string | null;
}

/** Freshness of the API's stats views (GET /stats/status), polled by the main process. */
export interface StatsState {
  /** null until the first answer (or when the API does not serve /stats/status). */
  status: StatsStatusResponse | null;
  /** A refresh of the stats views is running on the API (it refreshes them on a timer). */
  refreshing: boolean;
}

export interface ApplyStatus {
  state: 'idle' | 'applying' | 'done' | 'warning' | 'error';
  /** One line per step, e.g. "Runes → PickLeague page (replaced)". */
  messages: string[];
  auto: boolean;
  championId: number | null;
  at: string | null;
}

export interface AppState {
  settings: Settings;
  lcu: LcuStatus;
  api: ApiStatus;
  stats: StatsState;
  champSelect: ChampSelectView | null;
  /**
   * The lobby's queue is not on Summoner's Rift (ARAM, Arena…): its champion select is ignored
   * (`champSelect` stays null, nothing is fetched or applied). The queue's name, or '' unknown.
   */
  unsupportedQueue: string | null;
  /**
   * The game started: `champSelect` is the champion select it came from, kept with its build
   * until the game ends. Nothing is fetched (picks) nor applied anymore.
   */
  inGame: boolean;
  /**
   * The game on the board is over (gameflow `PreEndOfGame` / `WaitingForStats`): the board stays
   * up, headed "Game over", until the end of game screen clears it.
   */
  gameOver: boolean;
  /**
   * The user's last finished ranked game the server was told about (`POST /games/ended`): the
   * History view shows it as a placeholder, from what the app saw in game, until the history
   * lists it; kept until the next champion select starts. Null before any game, or for a game
   * the history cannot list (a queue other than ranked solo/duo or flex).
   */
  lastGame: {
    player: HistoryPlayer;
    matchId: string;
    /** 420 or 440; null when the client did not say. */
    queueId: number | null;
    endedAt: number;
    /** The ten players as the board showed them: Riot IDs only, hidden players hidden. */
    players: PendingGamePlayer[];
  } | null;
  /**
   * The players of the game in progress, keyed by the board's `cellId`: Riot ID, mastery on
   * their champion, rank and season record of the game's ranked queue (League client, then the
   * server's `POST /lobby`). Only for a Summoner's Rift game, read once it started (never in
   * champion select); a hidden player is `hidden` and nothing about them is shown. No puuid.
   * Null outside a game.
   */
  lobby: Record<number, LobbyEntry> | null;
  /** championId → the user's mastery. */
  mastery: Record<number, MasteryEntry>;
  /**
   * The user's ranked games per champion over the last `EXPERIENCE_WINDOW_DAYS` days, from the
   * client's match history; null = not read (or the client would not give it).
   */
  experience: { championId: number; games: number }[] | null;
  /** Number of champions the account can play; null when unknown. */
  availableCount: number | null;
  /** Champions the account can play (owned, rented, free rotation); null when unknown. */
  ownedChampionIds: number[] | null;
  picks: Loadable<PicksResponse>;
  build: Loadable<BuildResponse>;
  /** Champion whose build is shown; `preview` = chosen in the list, not locked in. */
  buildTarget: { championId: number; preview: boolean } | null;
  apply: ApplyStatus;
  /** Data Dragon version of the cached static data; changes → renderer re-fetches it. */
  staticVersion: string | null;
}

/**
 * The runes and spells the user picked on the build's page, written instead of the build's own
 * by a manual apply (auto-apply always writes the recommendation).
 */
export interface ApplyChoice {
  runes?: { primaryTreeId: number; secondaryTreeId: number; selectedPerkIds: number[] };
  spellIds?: [number, number];
}

const isId = (x: unknown): x is number => Number.isInteger(x) && (x as number) > 0;

/** An `ApplyChoice` from the renderer, its malformed parts left out (IPC input). */
export function parseApplyChoice(x: unknown): ApplyChoice {
  if (typeof x !== 'object' || x === null) return {};
  const { runes, spellIds } = x as Record<string, unknown>;
  const out: ApplyChoice = {};
  if (typeof runes === 'object' && runes !== null) {
    const r = runes as Record<string, unknown>;
    const perks = r.selectedPerkIds;
    if (
      isId(r.primaryTreeId) &&
      isId(r.secondaryTreeId) &&
      r.primaryTreeId !== r.secondaryTreeId &&
      Array.isArray(perks) &&
      perks.length === 9 &&
      perks.every(isId)
    ) {
      out.runes = {
        primaryTreeId: r.primaryTreeId,
        secondaryTreeId: r.secondaryTreeId,
        selectedPerkIds: [...perks],
      };
    }
  }
  if (Array.isArray(spellIds) && spellIds.length === 2) {
    const [d, f] = spellIds as unknown[];
    if (isId(d) && isId(f) && d !== f) out.spellIds = [d, f];
  }
  return out;
}

export const IPC = {
  state: 'pickleague:state',
  getState: 'pickleague:get-state',
  getStatic: 'pickleague:get-static',
  updateSettings: 'pickleague:update-settings',
  applyNow: 'pickleague:apply-now',
  previewBuild: 'pickleague:preview-build',
  refresh: 'pickleague:refresh',
  getWindowState: 'window:get-state',
  windowState: 'window:state',
  windowMinimize: 'window:minimize',
  windowToggleMaximize: 'window:toggle-maximize',
  windowClose: 'window:close',
  tierList: 'pickleague:tier-list',
  tierListChampion: 'pickleague:tier-list-champion',
  genericBuild: 'pickleague:generic-build',
  draftPicks: 'pickleague:draft-picks',
  draftBuild: 'pickleague:draft-build',
  evaluateDraft: 'pickleague:evaluate-draft',
  patchNotesIndex: 'pickleague:patch-notes-index',
  patchNotes: 'pickleague:patch-notes',
  rankedHistory: 'pickleague:ranked-history',
  rankedHistoryRanks: 'pickleague:ranked-history-ranks',
  registerRankedHistory: 'pickleague:register-ranked-history',
} as const;

/** Window chrome drawn by the app itself (frameless window on Windows and Linux). */
export interface WindowState {
  /** No native title bar: the header is the drag region and shows minimize/maximize/close. */
  customControls: boolean;
  maximized: boolean;
}

/** `window.pickleague` in the renderer: the shared views' API calls (`PickLeagueData`) and more. */
export interface PickLeagueBridge extends PickLeagueData {
  getState(): Promise<AppState>;
  getStatic(): Promise<StaticDataResponse | null>;
  updateSettings(patch: Partial<Settings>): Promise<AppState>;
  /** Writes the build's runes + spells, or the user's `choice` of them. */
  applyNow(choice?: ApplyChoice): Promise<ApplyStatus>;
  /** Show the build of a candidate before locking in (null = back to the locked champion). */
  previewBuild(championId: number | null): Promise<void>;
  /** Re-run API calls (after fixing the API URL, for instance). */
  refresh(): Promise<void>;
  /** Frameless window controls. */
  window: {
    getState(): Promise<WindowState>;
    minimize(): void;
    toggleMaximize(): void;
    close(): void;
    onState(listener: (state: WindowState) => void): () => void;
  };
  /** Auto-update (packaged builds only). */
  update: UpdateBridge;
  onState(listener: (state: AppState) => void): () => void;
}

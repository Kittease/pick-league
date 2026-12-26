/**
 * Main-process orchestrator: League client events → derived champion select → API calls
 * (picks, build) → auto-apply on lock-in, then the same champion select kept on screen while
 * its game is played. Owns `AppState` and pushes every change to the UI.
 */

import {
  type BuildRequestInput,
  type BuildResponse,
  buildRequestSchema,
  type DraftEvaluationResponse,
  draftRequestSchema,
  EXPERIENCE_WINDOW_DAYS,
  type HistoryChampionsResponse,
  type HistoryPlayer,
  type HistoryRanksResponse,
  type HistoryResponse,
  historyPlayerSchema,
  historyQuerySchema,
  historyRegisterRequestSchema,
  isPlatform,
  LOBBY_FINAL_STATUSES,
  LOBBY_POLL_MAX_MS,
  LOBBY_POLL_MS,
  type LobbyPlayerRank,
  type LobbyRequest,
  type LobbyResponse,
  type PatchChangesIndexResponse,
  type PatchNotesResponse,
  type PicksRequestInput,
  type PicksResponse,
  type Platform,
  type Position,
  patchNotesQuerySchema,
  picksRequestSchema,
  RANKED_QUEUE_IDS,
  riotIdSchema,
  type StaticDataResponse,
  type TierListChampionResponse,
  type TierListFilters,
  type TierListResponse,
} from '@pick-league/shared';
import type { RankedHistoryRegistration } from '@pick-league/ui/lib/data';
import type {
  ApiResult,
  ApplyChoice,
  AppState,
  Loadable,
  LobbyEntry,
  MasteryEntry,
  Settings,
  StatsState,
} from '../core/app-state.ts';
import {
  availableChampionIds,
  buildBuildRequest,
  buildPicksRequest,
  deriveChampSelect,
  requestKey,
} from '../core/champ-select.ts';
import { countRecentGames } from '../core/experience.ts';
import {
  isInGamePhase,
  type Lobby,
  type LobbyEvent,
  NO_LOBBY,
  nextLobby,
  queueSupport,
  sessionFromGameflow,
  withGameTeams,
} from '../core/game-flow.ts';
import type {
  LcuChampSelectSession,
  LcuCurrentSummoner,
  LcuGameflowSession,
} from '../core/lcu-types.ts';
import { gameflowTeamsTrusted, teamsFromLive } from '../core/live-game.ts';
import {
  cellOf,
  type LobbyPlayer,
  lastGamePlayers,
  lobbyPlayers,
  parseClientRank,
  parseMasteryOn,
  parseSummoner,
  parseSummonerLevel,
  type QueueRecord,
  type RankQueue,
  type RiotId,
  rankQueueOf,
  serverRecord,
} from '../core/lobby-info.ts';
import { myChampionIds } from '../core/my-champions.ts';
import { type ApiClient, ApiClientError } from './api-client.ts';
import { type ApplyResult, applyBuild } from './apply.ts';
import type { LcuApi } from './lcu/api.ts';
import type { LcuConnectionStatus, LcuSource } from './lcu/source.ts';
import { sanitizeSettings } from './settings.ts';

const DEBOUNCE_MS = 250;
const HEALTH_INTERVAL_MS = 20_000;
/** Stats freshness poll: slow in the background, fast while a refresh runs. */
const STATS_IDLE_POLL_MS = 60_000;
const STATS_ACTIVE_POLL_MS = 2_000;
/** Champion select ended but the client did not say whether a game started: give up after. */
const LEAVING_TIMEOUT_MS = 3_000;
/** A failed auto-apply (e.g. the client briefly busy) is tried again, this many times in all. */
const AUTO_APPLY_ATTEMPTS = 3;
const AUTO_APPLY_RETRY_MS = 3_000;
/** The lobby's client reads that failed are tried once more after this. */
const LOBBY_RETRY_MS = 5_000;
/** League client requests at a time while the lobby is read. */
const LOBBY_CLIENT_CONCURRENCY = 4;
/** Failed `POST /lobby` in a row after which the server is taken as down for this game. */
const LOBBY_SERVER_ERRORS = 3;
/**
 * How long the teams of a game are waited for (asked every `LOBBY_RETRY_MS`): its loading screen,
 * when the client's teams have to be checked against the game's own player list.
 */
const LIVE_WAIT_MS = 5 * 60_000;
/**
 * Gameflow phases that start the lobby's lookups: the game is loading or running. Never champion
 * select, where the game hides the other players on purpose.
 */
const LOBBY_LOOKUP_PHASES = new Set(['GameStart', 'InProgress', 'Reconnect']);
/** The game is over (sent once: `POST /games/ended`). */
const GAME_END_PHASES = new Set(['PreEndOfGame', 'WaitingForStats', 'EndOfGame']);
/**
 * A final answer of `POST /history/register` is reused this long for the same account: entering
 * the History tab again costs nothing (the server reads a registered user again at most every
 * 5 minutes too). A pending one is always asked again: the view polls it until it is final.
 */
const HISTORY_REGISTER_THROTTLE_MS = 5 * 60_000;

/** A player of the lobby, with what was read about them (main process only: puuids). */
interface LobbyRunPlayer extends LobbyPlayer {
  /** Board row; null = not on the board (nothing shown). */
  cell: number | null;
  /** Index in the `POST /lobby` request; null = not sent. */
  index: number | null;
  /** Undefined = not read yet; `failed` = the client would not say (nothing shown). */
  riotId?: RiotId | 'hidden' | 'failed';
  /** Account level, read with the Riot ID; null = not given. */
  level?: number | null;
  /** Undefined = not read yet; null = could not be read. */
  clientRank?: { record: QueueRecord | null } | null;
  /** Undefined = not read yet; null = never played, or could not be read. */
  mastery?: MasteryEntry | null;
  serverRank: LobbyPlayerRank | null;
  /** The server has nothing more to say about this player. */
  serverLoaded: boolean;
}

interface LobbyRun {
  gameId: number;
  /** The client's queue id; null when it did not say. */
  queueId: number | null;
  queue: RankQueue;
  players: LobbyRunPlayer[];
  /** The game's teams as a champion select (`sessionFromGameflow`); null when not read. */
  teams: LcuChampSelectSession | null;
  /** Null when the server cannot be asked (platform PickLeague does not crawl, no Riot ID). */
  request: LobbyRequest | null;
  startedAt: number;
  clientDone: boolean;
  /** The server lookup stopped (final status, down, timed out). */
  serverDone: boolean;
  /** The game reached its end (`POST /games/ended` sent if it could be). */
  over: boolean;
}

/**
 * The game in progress and the user. `waiting`: its teams are not known yet (the game still
 * loading, or the client's teams to be checked against the game's own player list).
 */
type TeamsRead =
  | { status: 'ok'; gameflow: LcuGameflowSession; me: LcuCurrentSummoner }
  | { status: 'not_rift'; name: string | null }
  | { status: 'waiting' };

type GameRead = LobbyRun | 'not_rift' | 'spectating' | 'waiting';

export interface ControllerDeps {
  settings: Settings;
  createSource(): LcuSource;
  createApi(baseUrl: string): ApiClient;
  /** Static data straight from Data Dragon, used when the API is unreachable. */
  loadDdragonStatic(): Promise<StaticDataResponse>;
  saveSettings(settings: Settings): Promise<void>;
  log(message: string): void;
  /** Delay before a failed auto-apply is tried again (tests shorten it). */
  autoApplyRetryMs?: number;
  /** Lobby view delays (tests shorten them). */
  lobbyTimings?: { retryMs: number; pollMs: number; pollMaxMs: number; liveWaitMs?: number };
  /** How long a final register answer is reused (tests shorten it). */
  historyRegisterThrottleMs?: number;
  /** An API call was refused as coming from a too old version (called once per run). */
  onUpdateRequired?(): void;
}

const UPDATE_REQUIRED_MESSAGE =
  'This version of PickLeague is too old for the server. Restart the app to install the update.';

function errorInfo(e: unknown): { message: string; code: string | null } {
  if (e instanceof ApiClientError) {
    const message =
      e.code === 'NO_DATA'
        ? 'The API has no match data yet — let the worker crawl for a while.'
        : e.code === 'UPDATE_REQUIRED'
          ? UPDATE_REQUIRED_MESSAGE
          : e.message;
    return { message, code: e.code };
  }
  return { message: e instanceof Error ? e.message : String(e), code: null };
}

async function toResult<T>(call: Promise<T>): Promise<ApiResult<T>> {
  try {
    return { ok: true, data: await call };
  } catch (e) {
    return { ok: false, ...errorInfo(e) };
  }
}

function badDraftRequest(what: 'picks' | 'build' | 'evaluation'): ApiResult<never> {
  return { ok: false, code: 'BAD_REQUEST', message: `Invalid draft ${what} request` };
}

function dataOf<T>(l: Loadable<T>): T | null {
  return l.status === 'idle' ? null : l.data;
}

export class Controller {
  private state: AppState;
  private listeners = new Set<(s: AppState) => void>();
  private source: LcuSource | null = null;
  private lcuApi: LcuApi | null = null;
  private api: ApiClient;
  private lobby: Lobby = NO_LOBBY;
  private leavingTimer: ReturnType<typeof setTimeout> | null = null;
  private recovering = false;
  private available: number[] | null = null;
  /** Platform of the logged-in account, when the client says and PickLeague crawls it. */
  private platform: Platform | null = null;
  /** The account logged into the client on a platform PickLeague crawls (its Riot ID). */
  private account: HistoryPlayer | null = null;
  /** The last register answer, reused for the same account (see HISTORY_REGISTER_THROTTLE_MS). */
  private lastRegister: { key: string; at: number; result: RankedHistoryRegistration } | null =
    null;
  private staticData: StaticDataResponse | null = null;
  private staticLoading: Promise<void> | null = null;
  /** Increments for every champion select (session appears). */
  private selectSeq = 0;
  /**
   * Queue of the current champion select: shown only once known to be on Summoner's Rift
   * (`checking` while the League client is asked, after which it is shown or ignored).
   */
  private queue: 'checking' | 'supported' | 'unsupported' = 'supported';
  /** `selectSeq` whose locked champion's build was applied (auto or by hand). */
  private autoAppliedSeq = -1;
  /** Auto-apply runs started in the current champion select. */
  private autoApplyAttempts = 0;
  private autoApplyRetryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The apply in progress; only one at a time. */
  private applying: Promise<void> | null = null;
  private previewChampionId: number | null = null;
  private picksKey = '';
  private buildKey = '';
  private picksTimer: ReturnType<typeof setTimeout> | null = null;
  private buildTimer: ReturnType<typeof setTimeout> | null = null;
  private healthTimer: ReturnType<typeof setInterval> | null = null;
  private statsTimer: ReturnType<typeof setTimeout> | null = null;
  /** Increments for every lobby lookup started or dropped: older answers are ignored. */
  private lobbySeq = 0;
  /** A lobby lookup was started for the game shown. */
  private lobbyStarted = false;
  private lobbyRun: LobbyRun | null = null;
  /** The last game's lookup, kept when its game stops being shown: reused for the same game. */
  private lobbyCache: LobbyRun | null = null;
  /**
   * The teams of the game shown, read from the gameflow once it runs: they complete a champion
   * select that did not know every champion (Swiftplay, blind pick). Null until read.
   */
  private gameTeams: LcuChampSelectSession | null = null;
  /** `onUpdateRequired` was called (once per run is enough: the update is on its way). */
  private updateRequested = false;

  constructor(private readonly deps: ControllerDeps) {
    this.api = this.connect(deps.settings.apiUrl);
    this.state = {
      settings: deps.settings,
      lcu: { state: 'searching', account: null, message: null },
      api: {
        state: 'checking',
        url: this.api.baseUrl,
        latestPatch: null,
        matchCount: null,
        patchMatchCount: null,
        message: null,
      },
      stats: { status: null, refreshing: false },
      champSelect: null,
      unsupportedQueue: null,
      inGame: false,
      gameOver: false,
      lastGame: null,
      lobby: null,
      mastery: {},
      experience: null,
      availableCount: null,
      ownedChampionIds: null,
      picks: { status: 'idle' },
      build: { status: 'idle' },
      buildTarget: null,
      apply: { state: 'idle', messages: [], auto: false, championId: null, at: null },
      staticVersion: null,
    };
  }

  // ---------------------------------------------------------------------------
  // Public API (IPC)
  // ---------------------------------------------------------------------------

  start(): void {
    this.startSource();
    void this.checkHealth();
    this.healthTimer = setInterval(() => void this.checkHealth(), HEALTH_INTERVAL_MS);
    void this.ensureStatic();
    void this.pollStats();
  }

  stop(): void {
    this.source?.stop();
    if (this.healthTimer) clearInterval(this.healthTimer);
    if (this.statsTimer) clearTimeout(this.statsTimer);
    if (this.picksTimer) clearTimeout(this.picksTimer);
    if (this.buildTimer) clearTimeout(this.buildTimer);
    if (this.leavingTimer) clearTimeout(this.leavingTimer);
    this.cancelAutoApplyRetry();
    this.lobbySeq++;
  }

  getState(): AppState {
    return this.state;
  }

  onChange(listener: (s: AppState) => void): () => void {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }

  async getStatic(): Promise<StaticDataResponse | null> {
    await this.ensureStatic();
    return this.staticData;
  }

  /** The account whose ranked history the History view shows, kept for when the client is closed. */
  private async rememberAccount(account: HistoryPlayer): Promise<void> {
    const last = this.state.settings.lastAccount;
    if (
      last?.platform === account.platform &&
      last.gameName === account.gameName &&
      last.tagLine === account.tagLine
    )
      return;
    await this.updateSettings({ lastAccount: account });
  }

  async updateSettings(patch: Partial<Settings>): Promise<AppState> {
    const prev = this.state.settings;
    const next = sanitizeSettings({ ...prev, ...patch });
    this.state = { ...this.state, settings: next };
    await this.deps.saveSettings(next).catch((e) => this.deps.log(`settings not saved: ${e}`));

    if (next.apiUrl !== prev.apiUrl) {
      this.api = this.connect(next.apiUrl);
      this.staticData = null;
      this.patch({
        api: { ...this.state.api, state: 'checking', url: this.api.baseUrl, message: null },
        staticVersion: null,
      });
      void this.checkHealth();
      void this.ensureStatic();
      this.patch({ stats: { status: null, refreshing: false } });
      void this.pollStats();
      this.refetch();
    }
    if (
      next.fallbackRole !== prev.fallbackRole ||
      next.ownedOnly !== prev.ownedOnly ||
      next.masteryPicks !== prev.masteryPicks ||
      next.myChampionsFirst !== prev.myChampionsFirst
    ) {
      if (this.lobby.stage === 'select') this.showSelect(false);
    }
    this.emit();
    return this.state;
  }

  /** A manual apply: the build's runes + spells, or the user's `choice` of them. */
  async applyNow(choice: ApplyChoice = {}): Promise<AppState['apply']> {
    await this.runApply(false, choice);
    return this.state.apply;
  }

  previewBuild(championId: number | null): void {
    if (this.state.inGame) return;
    this.previewChampionId = championId;
    this.scheduleBuild(true);
  }

  refresh(): void {
    void this.checkHealth();
    if (!this.staticData) void this.ensureStatic();
    this.refetch();
  }

  // ---------------------------------------------------------------------------
  // Tier list (one-off calls, not part of AppState)
  // ---------------------------------------------------------------------------

  tierList(role: Position, filters?: TierListFilters): Promise<ApiResult<TierListResponse>> {
    return toResult(this.api.tierList(role, filters));
  }

  tierListChampion(
    role: Position,
    championId: number,
    filters?: TierListFilters,
  ): Promise<ApiResult<TierListChampionResponse>> {
    return toResult(this.api.tierListChampion(role, championId, filters));
  }

  genericBuild(championId: number, role: Position): Promise<ApiResult<BuildResponse>> {
    return toResult(this.api.build({ championId, role, allies: [], enemies: [] }));
  }

  // ---------------------------------------------------------------------------
  // Draft planner (one-off calls with bodies built by the renderer: validated first)
  // ---------------------------------------------------------------------------

  async draftPicks(request: unknown): Promise<ApiResult<PicksResponse>> {
    const parsed = picksRequestSchema.safeParse(request);
    if (!parsed.success) return badDraftRequest('picks');
    return toResult(this.api.picks(parsed.data));
  }

  async draftBuild(request: unknown): Promise<ApiResult<BuildResponse>> {
    const parsed = buildRequestSchema.safeParse(request);
    if (!parsed.success) return badDraftRequest('build');
    return toResult(this.api.build(parsed.data));
  }

  /**
   * Win probability and damage split of a draft (draft planner or champion select). The side
   * edge is the account's platform's when the client told it and the request does not say.
   */
  async evaluateDraft(request: unknown): Promise<ApiResult<DraftEvaluationResponse>> {
    const parsed = draftRequestSchema.safeParse(request);
    if (!parsed.success) return badDraftRequest('evaluation');
    const body = parsed.data;
    return toResult(this.api.draft({ ...body, platform: body.platform ?? this.platform }));
  }

  // ---------------------------------------------------------------------------
  // Patch notes (one-off calls; the query comes from the renderer: validated first)
  // ---------------------------------------------------------------------------

  patchNotesIndex(): Promise<ApiResult<PatchChangesIndexResponse>> {
    return toResult(this.api.patchNotesIndex());
  }

  async patchNotes(patch: unknown, build: unknown): Promise<ApiResult<PatchNotesResponse>> {
    const parsed = patchNotesQuerySchema.safeParse({ patch, build: build ?? undefined });
    if (!parsed.success)
      return { ok: false, code: 'BAD_REQUEST', message: 'Invalid patch notes request' };
    return toResult(this.api.patchNotes(parsed.data));
  }

  // ---------------------------------------------------------------------------
  // Ranked history (one-off calls; the player and query come from the renderer: validated first)
  // ---------------------------------------------------------------------------

  async rankedHistory(player: unknown, query: unknown): Promise<ApiResult<HistoryResponse>> {
    const p = historyPlayerSchema.safeParse(player);
    const q = historyQuerySchema.safeParse(query ?? {});
    if (!p.success || !q.success)
      return { ok: false, code: 'BAD_REQUEST', message: 'Invalid ranked history request' };
    return toResult(this.api.history(p.data, q.data));
  }

  async rankedHistoryChampions(player: unknown): Promise<ApiResult<HistoryChampionsResponse>> {
    const p = historyPlayerSchema.safeParse(player);
    if (!p.success)
      return { ok: false, code: 'BAD_REQUEST', message: 'Invalid ranked history request' };
    return toResult(this.api.historyChampions(p.data));
  }

  async rankedHistoryRanks(player: unknown): Promise<ApiResult<HistoryRanksResponse>> {
    const p = historyPlayerSchema.safeParse(player);
    if (!p.success)
      return { ok: false, code: 'BAD_REQUEST', message: 'Invalid ranked history request' };
    return toResult(this.api.historyRanks(p.data));
  }

  /**
   * The History view became visible: registers the account logged into the League client (the
   * main process's own reading of it, never a Riot ID from the renderer). Null when no client is
   * connected: the view shows the last account's stored history and nothing is sent.
   */
  async registerRankedHistory(): Promise<ApiResult<RankedHistoryRegistration | null>> {
    const account = this.lcuApi ? this.account : null;
    const parsed = historyRegisterRequestSchema.safeParse(
      account && {
        platform: account.platform,
        me: { gameName: account.gameName, tagLine: account.tagLine },
      },
    );
    if (!account || !parsed.success) return { ok: true, data: null };
    const key = JSON.stringify(parsed.data);
    const now = Date.now();
    const last = this.lastRegister;
    const throttle = this.deps.historyRegisterThrottleMs ?? HISTORY_REGISTER_THROTTLE_MS;
    if (last?.key === key && last.result.status !== 'pending' && now - last.at < throttle) {
      return { ok: true, data: last.result };
    }
    const r = await toResult(this.api.registerHistory(parsed.data));
    if (!r.ok) return r;
    const result: RankedHistoryRegistration = { ...r.data, player: account };
    this.lastRegister = { key, at: now, result };
    return { ok: true, data: result };
  }

  // ---------------------------------------------------------------------------
  // League client
  // ---------------------------------------------------------------------------

  private startSource(): void {
    if (this.source) return;
    const source = this.deps.createSource();
    this.source = source;
    source.start({
      onStatus: (status) => this.onLcuStatus(status),
      onSession: (session) => this.dispatch({ type: 'session', session }),
      onPhase: (phase) => this.dispatch({ type: 'phase', phase }),
    });
  }

  private onLcuStatus(status: LcuConnectionStatus): void {
    if (status.state === 'searching') {
      this.lcuApi = null;
      this.platform = null;
      this.account = null;
      this.patch({
        lcu: { state: 'searching', account: null, message: status.message },
      });
      return;
    }
    const wasConnected = this.lcuApi !== null;
    this.lcuApi = status.api;
    this.patch({ lcu: { ...this.state.lcu, state: 'connected', message: null } });
    if (!wasConnected) void this.loadAccount();
  }

  private async loadAccount(): Promise<void> {
    const api = this.lcuApi;
    if (!api) return;
    const [summoner, owned, mastery, platform] = await Promise.allSettled([
      api.getCurrentSummoner(),
      api.getOwnedChampions(),
      api.getMastery(),
      api.getPlatformId(),
    ]);
    if (api !== this.lcuApi) return;
    if (platform.status === 'fulfilled' && platform.value && isPlatform(platform.value)) {
      this.platform = platform.value;
    }
    if (summoner.status === 'fulfilled' && summoner.value) {
      const s = summoner.value;
      const account = s.gameName ? `${s.gameName}#${s.tagLine ?? ''}` : (s.displayName ?? null);
      this.patch({ lcu: { ...this.state.lcu, account } });
      if (this.platform && s.gameName && s.tagLine) {
        this.account = { platform: this.platform, gameName: s.gameName, tagLine: s.tagLine };
        void this.rememberAccount(this.account);
      }
    }
    if (owned.status === 'fulfilled') {
      this.available = availableChampionIds(owned.value);
      this.patch({ availableCount: this.available.length, ownedChampionIds: this.available });
    }
    if (mastery.status === 'fulfilled') {
      const map: AppState['mastery'] = {};
      for (const m of mastery.value) {
        map[m.championId] = { level: m.championLevel, points: m.championPoints };
      }
      this.patch({ mastery: map });
    }
    if (this.lobby.stage === 'select') this.schedulePicks();
    // After the other reads: the history is up to five requests and must not delay the picks.
    // The summoner's puuid picks the user's champion in each game of the history.
    const now = Date.now();
    const puuid = summoner.status === 'fulfilled' ? (summoner.value?.puuid ?? null) : null;
    const games = await api
      .getRecentGames(puuid, now - EXPERIENCE_WINDOW_DAYS * 86_400_000)
      .catch(() => null);
    if (api !== this.lcuApi) return;
    this.patch({
      experience: games ? countRecentGames(games, now, EXPERIENCE_WINDOW_DAYS) : null,
    });
    if (this.lobby.stage === 'select') this.schedulePicks();
  }

  /** Applies a League client event to the lobby, then shows what it says. */
  private dispatch(event: LobbyEvent): void {
    const prev = this.lobby;
    if (event.type === 'phase' && event.phase !== null && GAME_END_PHASES.has(event.phase)) {
      this.endLobbyGame();
    }
    const next = nextLobby(prev, event);
    this.lobby = next;
    if (next.stage === 'game' && this.state.inGame && !this.state.gameOver && this.gameIsOver()) {
      this.patch({ gameOver: true });
    }
    if (next.stage !== 'leaving' && this.leavingTimer) {
      clearTimeout(this.leavingTimer);
      this.leavingTimer = null;
    } else if (next.stage === 'leaving' && !this.leavingTimer) {
      this.leavingTimer = setTimeout(() => {
        this.leavingTimer = null;
        this.dispatch({ type: 'timeout' });
      }, LEAVING_TIMEOUT_MS);
    }
    // A game is running but we did not see its champion select (app started in game).
    if (event.type === 'phase' && next.stage === 'none' && isInGamePhase(next.phase)) {
      void this.recoverGame();
    }

    if (next.stage === 'none') {
      if (prev.stage !== 'none') this.clearSelect();
      // A game of another map read at startup (`recoverGame`) is over.
      else if (this.state.unsupportedQueue !== null && !isInGamePhase(next.phase)) {
        this.patch({ unsupportedQueue: null });
      }
    } else if (next.stage === 'select') {
      // `leaving` → `select`: the same champion select carries on.
      if (next.session !== prev.session) {
        this.showSelect(prev.stage === 'none' || prev.stage === 'game');
      }
    } else if (next.stage === 'game') {
      if (prev.stage !== 'game' || next.session !== prev.session) {
        this.showGame(prev.stage !== 'game');
      }
    }
    // `leaving`: the last champion select stays as it is until the next phase tells.
  }

  private showSelect(isNew: boolean): void {
    const session = this.lobby.session;
    if (!session) return;
    if (isNew) {
      this.selectSeq++;
      this.autoApplyAttempts = 0;
      this.cancelAutoApplyRetry();
      this.previewChampionId = null;
      this.patch({
        apply: { state: 'idle', messages: [], auto: false, championId: null, at: null },
      });
      // A new game is on its way: the last one's result is no longer the news.
      if (this.state.lastGame) this.patch({ lastGame: null });
      // Owned champions / mastery may have changed since the last game.
      void this.loadAccount();
      this.queue = 'checking';
      void this.checkQueue(this.selectSeq);
    }
    if (this.queue !== 'supported') return;
    const view = deriveChampSelect(session, this.state.settings.fallbackRole);
    this.patch({ champSelect: view, inGame: false });
    this.schedulePicks();
    this.scheduleBuild();
  }

  /**
   * Asks the League client which map the champion select `seq` is for, then shows it (Summoner's
   * Rift, or unknown) or ignores it (any other map: no data there).
   */
  private async checkQueue(seq: number): Promise<void> {
    const api = this.lcuApi;
    let support: ReturnType<typeof queueSupport> = { supported: true, name: null };
    try {
      support = queueSupport(api ? await api.getGameflowSession() : null);
    } catch (e) {
      this.deps.log(`queue not read, champion select shown: ${errorInfo(e).message}`);
    }
    if (seq !== this.selectSeq || this.queue !== 'checking') return;
    this.queue = support.supported ? 'supported' : 'unsupported';
    if (!support.supported) {
      this.deps.log(`champion select ignored: not on Summoner's Rift (${support.name ?? '?'})`);
      this.patch({ unsupportedQueue: support.name ?? '' });
      return;
    }
    if (this.lobby.stage === 'select') this.showSelect(false);
    else if (this.lobby.stage === 'game') this.showGame(true);
  }

  /** Game started: keep its champion select and the locked champion's build, stop the picks. */
  private showGame(entering: boolean): void {
    const shown = this.lobby.session;
    if (!shown || this.queue !== 'supported') return;
    const session = withGameTeams(shown, this.gameTeams);
    if (entering) {
      if (this.picksTimer) clearTimeout(this.picksTimer);
      this.picksKey = '';
      this.previewChampionId = null;
      this.cancelAutoApplyRetry();
    }
    const view = deriveChampSelect(session, this.state.settings.fallbackRole);
    this.patch({
      champSelect: view,
      inGame: true,
      gameOver: this.gameIsOver(),
      picks: { status: 'idle' },
    });
    // Same request as the last build of champion select → nothing is fetched again.
    this.scheduleBuild();
    if (entering) void this.startLobby();
  }

  private gameIsOver(): boolean {
    return this.lobby.phase !== null && GAME_END_PHASES.has(this.lobby.phase);
  }

  private clearSelect(): void {
    this.lobbySeq++;
    this.lobbyStarted = false;
    this.lobbyRun = null;
    this.gameTeams = null;
    this.queue = 'supported';
    this.picksKey = '';
    this.buildKey = '';
    this.previewChampionId = null;
    this.cancelAutoApplyRetry();
    this.patch({
      champSelect: null,
      unsupportedQueue: null,
      inGame: false,
      gameOver: false,
      lobby: null,
      picks: { status: 'idle' },
      build: { status: 'idle' },
      buildTarget: null,
    });
  }

  /**
   * Teams of the game in progress, read from the client when its champion select was missed;
   * asked again while they are not known yet (the game loading), as long as the game is on.
   */
  private async recoverGame(): Promise<void> {
    const api = this.lcuApi;
    if (!api || this.recovering) return;
    this.recovering = true;
    const started = Date.now();
    try {
      for (;;) {
        const read = await this.readTeams(api);
        if (api !== this.lcuApi || this.lobby.stage !== 'none' || !isInGamePhase(this.lobby.phase))
          return;
        if (read.status === 'not_rift') {
          if (this.state.unsupportedQueue === null)
            this.patch({ unsupportedQueue: read.name ?? '' });
          return;
        }
        if (read.status === 'ok') {
          const session = sessionFromGameflow(read.gameflow, read.me);
          if (session) {
            this.deps.log('game in progress: teams read from the League client');
            this.dispatch({ type: 'recovered', session });
          }
          return;
        }
        if (Date.now() - started >= this.lobbyTimings.liveWaitMs) return;
        await new Promise((r) => setTimeout(r, this.lobbyTimings.retryMs));
      }
    } catch (e) {
      this.deps.log(`game in progress not read: ${errorInfo(e).message}`);
    } finally {
      this.recovering = false;
    }
  }

  /**
   * The game in progress and the user, its teams checked against its champion selections. Teams
   * that disagree (seen in Swiftplay) are rebuilt from the game's own player list, `waiting` until
   * the game has loaded and serves it.
   */
  private async readTeams(api: LcuApi): Promise<TeamsRead> {
    const [gameflow, me] = await Promise.all([api.getGameflowSession(), api.getCurrentSummoner()]);
    const support = queueSupport(gameflow);
    if (!support.supported) return { status: 'not_rift', name: support.name };
    if (!gameflow || !me) return { status: 'waiting' };
    if (gameflowTeamsTrusted(gameflow, me)) return { status: 'ok', gameflow, me };
    const live = await api.getLivePlayers();
    if (!live || live.length === 0) return { status: 'waiting' };
    await this.ensureStatic();
    const rebuilt = teamsFromLive(gameflow, live, me, (slug, name) =>
      this.championIdOf(slug, name),
    );
    if (!rebuilt) return { status: 'waiting' };
    this.deps.log("teams read from the game's player list: the client's did not add up");
    return { status: 'ok', gameflow: rebuilt, me };
  }

  /** A champion's id from its Data Dragon id, else its name (static data); null when unknown. */
  private championIdOf(slug: string | null, name: string | null): number | null {
    const champions = this.staticData?.champions ?? [];
    const lower = (x: string) => x.toLowerCase();
    const found =
      (slug && champions.find((c) => lower(c.slug) === lower(slug))) ||
      (name && champions.find((c) => lower(c.name) === lower(name)));
    return found ? found.id : null;
  }

  // ---------------------------------------------------------------------------
  // Lobby view (game in progress)
  // ---------------------------------------------------------------------------

  private get lobbyTimings() {
    return {
      retryMs: LOBBY_RETRY_MS,
      pollMs: LOBBY_POLL_MS,
      pollMaxMs: LOBBY_POLL_MAX_MS,
      liveWaitMs: LIVE_WAIT_MS,
      ...this.deps.lobbyTimings,
    };
  }

  /**
   * Once per game shown, as soon as it is loading or running: reads who the players are from the
   * gameflow (never from champion select), then their Riot ID, rank and mastery from the client
   * and their season records from the server, side by side.
   */
  private async startLobby(): Promise<void> {
    const phase = this.lobby.phase;
    if (this.lobbyStarted || phase === null || !LOBBY_LOOKUP_PHASES.has(phase)) return;
    if (!this.lcuApi || this.queue !== 'supported') return;
    this.lobbyStarted = true;
    const seq = ++this.lobbySeq;
    const started = Date.now();
    // A failed read is tried once more a little later; teams not known yet (the game loading)
    // are asked again until the game serves them, for at most `liveWaitMs`.
    for (let failures = 0; ; ) {
      const api = this.lcuApi;
      if (!api) return;
      let read: GameRead | null = null;
      try {
        read = await this.readGame(api);
      } catch (e) {
        if (seq !== this.lobbySeq) return;
        this.deps.log(`lobby not read: ${errorInfo(e).message}`);
        failures++;
      }
      if (seq !== this.lobbySeq) return;
      if (read === 'not_rift' || read === 'spectating') return;
      if (read === null || read === 'waiting') {
        if (failures >= 2) return;
        if (Date.now() - started >= this.lobbyTimings.liveWaitMs) {
          this.deps.log('lobby not read: the teams of the game are not known');
          return;
        }
        await new Promise((r) => setTimeout(r, this.lobbyTimings.retryMs));
        if (seq !== this.lobbySeq) return;
        continue;
      }
      // The game's teams first: the board rows the lobby is shown on may come from them.
      if (read.teams && this.lobby.stage === 'game') {
        this.gameTeams = read.teams;
        this.showGame(false);
      }
      this.runLobby(read, seq);
      return;
    }
  }

  /** The game in progress, as a lobby run (the same one when this game was read before). */
  private async readGame(api: LcuApi): Promise<GameRead> {
    const [teams, platformId] = await Promise.all([
      this.readTeams(api),
      api.getPlatformId().catch(() => null),
    ]);
    if (teams.status !== 'ok') return teams.status;
    const { gameflow, me } = teams;
    const players = lobbyPlayers(gameflow, me);
    if (!players) return 'spectating';
    const gameId = gameflow.gameData.gameId;
    const cached = this.lobbyCache;
    if (cached && cached.gameId === gameId) return cached;
    // Only players the client does not hide are asked about, each team + champion once.
    const seen = new Set<string>();
    let next = 0;
    const run: LobbyRun = {
      gameId,
      queueId: gameflow.gameData.queue?.id ?? null,
      queue: rankQueueOf(gameflow.gameData.queue?.id),
      players: players.map((p) => {
        const key = `${p.team}:${p.championId}`;
        const asked = !p.hidden && !seen.has(key);
        seen.add(key);
        return {
          ...p,
          cell: null,
          index: asked ? next++ : null,
          serverRank: null,
          serverLoaded: false,
        };
      }),
      teams: sessionFromGameflow(gameflow, me),
      request: null,
      startedAt: Date.now(),
      clientDone: false,
      serverDone: true,
      over: false,
    };
    const platform = platformId && isPlatform(platformId) ? platformId : null;
    const riotId = riotIdSchema.safeParse({ gameName: me?.gameName, tagLine: me?.tagLine });
    const asked = run.players.filter((p) => p.index !== null);
    if (platform && riotId.success && Number.isSafeInteger(gameId) && gameId > 0 && asked.length) {
      run.request = {
        platform,
        gameId,
        me: riotId.data,
        players: asked.map((p) => ({ championId: p.championId, team: p.team })),
      };
      run.serverDone = false;
    }
    return run;
  }

  private runLobby(run: LobbyRun, seq: number): void {
    const view = this.state.champSelect;
    for (const p of run.players) p.cell = view ? cellOf(view, p) : null;
    this.lobbyRun = run;
    this.lobbyCache = run;
    const hidden = run.players.filter((p) => p.hidden).length;
    this.deps.log(
      `lobby: ${run.players.length} players (${hidden} hidden), server ${run.request ? 'asked' : 'not asked'}`,
    );
    this.showLobby();
    if (!run.clientDone) void this.readLobbyClient(run, seq);
    if (!run.serverDone && !run.over) void this.pollLobbyServer(run, seq);
  }

  /**
   * The players' Riot ID, then rank and mastery (only the mastery for a private player), at
   * most `LOBBY_CLIENT_CONCURRENCY` requests at a time; the failures once more after a while.
   */
  private async readLobbyClient(run: LobbyRun, seq: number): Promise<void> {
    let running = 0;
    const waiting: (() => void)[] = [];
    const limited = async <T>(call: () => Promise<T>): Promise<T> => {
      while (running >= LOBBY_CLIENT_CONCURRENCY) await new Promise<void>((r) => waiting.push(r));
      running++;
      try {
        return await call();
      } finally {
        running--;
        waiting.shift()?.();
      }
    };
    const stale = () => seq !== this.lobbySeq;
    const unread = (p: LobbyRunPlayer) =>
      !p.hidden &&
      p.cell !== null &&
      (p.riotId === undefined ||
        (p.riotId === 'hidden' && p.mastery === undefined) ||
        (typeof p.riotId === 'object' && (p.clientRank === undefined || p.mastery === undefined)));

    const readPlayer = async (p: LobbyRunPlayer): Promise<void> => {
      const api = this.lcuApi;
      const puuid = p.puuid;
      if (!api || !puuid) return;
      if (p.riotId === undefined) {
        try {
          const summoner = await limited(() => api.getSummonerByPuuid(puuid));
          if (stale()) return;
          p.riotId = parseSummoner(summoner) ?? 'hidden';
          p.level = parseSummonerLevel(summoner);
          this.showLobby();
        } catch {
          return;
        }
      }
      if (p.riotId === 'failed') return;
      // A private player's rank is not even read; their mastery is, as the loading screen shows it.
      const open = typeof p.riotId === 'object';
      await Promise.all([
        open &&
          p.clientRank === undefined &&
          limited(() => api.getRankedStats(puuid)).then(
            (json) => {
              if (stale()) return;
              const record = parseClientRank(json, run.queue);
              p.clientRank = record === undefined ? null : { record };
              this.showLobby();
            },
            () => undefined,
          ),
        p.mastery === undefined &&
          limited(() => api.getMasteryOf(puuid)).then(
            (json) => {
              if (stale()) return;
              p.mastery = parseMasteryOn(json, p.championId);
              this.showLobby();
            },
            () => undefined,
          ),
      ]);
    };

    await Promise.all(run.players.filter(unread).map(readPlayer));
    if (stale()) return;
    if (run.players.some(unread)) {
      await new Promise((r) => setTimeout(r, this.lobbyTimings.retryMs));
      if (stale()) return;
      await Promise.all(run.players.filter(unread).map(readPlayer));
      if (stale()) return;
      for (const p of run.players) {
        if (p.riotId === undefined) p.riotId = 'failed';
        if (p.clientRank === undefined) p.clientRank = null;
        if (p.mastery === undefined) p.mastery = null;
      }
    }
    run.clientDone = true;
    this.showLobby();
  }

  /**
   * `POST /lobby` every `LOBBY_POLL_MS` until a final status, for at most `LOBBY_POLL_MAX_MS`
   * from the game's start, until the game ends. A server that keeps failing, or whose worker
   * cannot serve the lookup, leaves the client's data as it is.
   */
  private async pollLobbyServer(run: LobbyRun, seq: number): Promise<void> {
    const request = run.request;
    if (!request) return;
    const { pollMs, pollMaxMs } = this.lobbyTimings;
    let errors = 0;
    while (seq === this.lobbySeq && !run.over && Date.now() - run.startedAt < pollMaxMs) {
      let answer: LobbyResponse | null = null;
      try {
        answer = await this.api.lobby(request);
      } catch (e) {
        if (seq !== this.lobbySeq) return;
        errors++;
        this.deps.log(`lobby lookup failed: ${errorInfo(e).message}`);
        if (errors >= LOBBY_SERVER_ERRORS) break;
      }
      if (seq !== this.lobbySeq || run.over) return;
      if (answer) {
        errors = 0;
        for (const result of answer.players) {
          const p = run.players.find((x) => x.index === result.index);
          if (!p) continue;
          if (result.rank) p.serverRank = result.rank;
          if (result.loaded) p.serverLoaded = true;
        }
        this.showLobby();
        if (LOBBY_FINAL_STATUSES.includes(answer.status) || answer.worker !== 'ok') {
          if (answer.status !== 'done') {
            this.deps.log(`lobby lookup: ${answer.status} (worker ${answer.worker})`);
          }
          break;
        }
      }
      await new Promise((r) => setTimeout(r, pollMs));
    }
    if (seq !== this.lobbySeq) return;
    run.serverDone = true;
    this.showLobby();
  }

  /** The game shown is over: no more lookups; the server is told once, for its rank snapshots. */
  private endLobbyGame(): void {
    const run = this.lobbyRun;
    if (!run || run.over) return;
    run.over = true;
    this.showLobby();
    const request = run.request;
    if (!request) return;
    // Only a game the ranked history can list is kept for it (the server is told either way).
    const queueId = run.queueId;
    if (queueId === null || (RANKED_QUEUE_IDS as readonly number[]).includes(queueId)) {
      this.patch({
        lastGame: {
          player: { platform: request.platform, ...request.me },
          matchId: `${request.platform}_${request.gameId}`,
          queueId,
          endedAt: Date.now(),
          players: lastGamePlayers(run.players, this.state.champSelect),
        },
      });
    }
    this.api
      .gameEnded({ platform: request.platform, gameId: request.gameId, me: request.me })
      .catch((e) => this.deps.log(`game end not sent: ${errorInfo(e).message}`));
  }

  /** `AppState.lobby` from the run: no puuid; of a hidden player, only the mastery. */
  private showLobby(): void {
    const run = this.lobbyRun;
    if (!run) return;
    const serverRunning = !run.serverDone && !run.over;
    const lobby: Record<number, LobbyEntry> = {};
    for (const p of run.players) {
      if (p.cell === null || p.riotId === 'failed') continue;
      if (p.bot) {
        lobby[p.cell] = { status: 'bot' };
        continue;
      }
      if (p.hidden || p.riotId === 'hidden') {
        lobby[p.cell] = { status: 'hidden', mastery: p.hidden ? null : (p.mastery ?? null) };
        continue;
      }
      if (p.riotId === undefined) {
        lobby[p.cell] = { status: 'loading' };
        continue;
      }
      const queue = run.queue;
      const rank = p.serverRank
        ? { queue, record: serverRecord(p.serverRank[queue]), source: 'server' as const }
        : p.clientRank
          ? { queue, record: p.clientRank.record, source: 'client' as const }
          : null;
      lobby[p.cell] = {
        status: 'done',
        info: { riotId: p.riotId, level: p.level ?? null, mastery: p.mastery ?? null, rank },
        serverPending: serverRunning && !p.serverLoaded && !p.serverRank,
      };
    }
    this.patch({ lobby });
  }

  // ---------------------------------------------------------------------------
  // API calls
  // ---------------------------------------------------------------------------

  /**
   * The API client for `url`, watched: every call goes through it, so a refusal of this version
   * (`UPDATE_REQUIRED`) asks for the update whichever call met it, before the caller sees it.
   */
  private connect(url: string): ApiClient {
    const api = this.deps.createApi(url);
    const watch = (e: unknown): never => {
      if (e instanceof ApiClientError && e.code === 'UPDATE_REQUIRED' && !this.updateRequested) {
        this.updateRequested = true;
        this.deps.log('this version is refused by the server: checking for an update');
        this.deps.onUpdateRequired?.();
      }
      throw e;
    };
    return new Proxy(api, {
      get(target, prop) {
        const value = Reflect.get(target, prop);
        if (typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const result: unknown = value.apply(target, args);
          return result instanceof Promise ? result.catch(watch) : result;
        };
      },
    });
  }

  private refetch(): void {
    if (this.state.inGame) {
      // The build stays as it was at the end of champion select; only a failed one is retried.
      if (this.state.build.status !== 'error') return;
      this.buildKey = '';
      this.scheduleBuild();
      return;
    }
    this.picksKey = '';
    this.buildKey = '';
    this.schedulePicks();
    this.scheduleBuild();
  }

  private async checkHealth(): Promise<void> {
    const api = this.api;
    try {
      const h = await api.health();
      if (api !== this.api) return;
      const hasData = h.ok && h.latestPatch !== null && h.matchCount > 0;
      this.patch({
        api: {
          state: hasData ? 'ok' : h.ok ? 'no_data' : 'down',
          url: api.baseUrl,
          latestPatch: h.latestPatch,
          matchCount: h.matchCount,
          patchMatchCount: h.patchMatchCount ?? null,
          message: hasData
            ? null
            : h.ok
              ? 'No match data yet'
              : h.db
                ? 'API not ready'
                : 'API cannot reach its database',
        },
      });
      if (this.state.picks.status === 'error') this.refetch();
    } catch (e) {
      if (api !== this.api) return;
      this.patch({
        api: {
          state: 'down',
          url: api.baseUrl,
          latestPatch: null,
          matchCount: null,
          patchMatchCount: null,
          message: errorInfo(e).message,
        },
      });
    }
  }

  private scheduleStatsPoll(delayMs: number): void {
    if (this.statsTimer) clearTimeout(this.statsTimer);
    this.statsTimer = setTimeout(() => void this.pollStats(), delayMs);
  }

  /** Reads /stats/status; re-fetches picks/build when the API finished a refresh. */
  private async pollStats(): Promise<void> {
    const api = this.api;
    const prev = this.state.stats;
    try {
      const status = await api.statsStatus();
      if (api !== this.api) return;
      const refreshed =
        prev.status !== null && status.lastRefreshedAt !== prev.status.lastRefreshedAt;
      this.patch({ stats: { status, refreshing: status.refreshing } });
      // New stats on the API (its response cache was cleared).
      if (refreshed) {
        this.deps.log(`stats refreshed on the API (${status.matchesIncluded} matches)`);
        this.refetch();
      }
      this.scheduleStatsPoll(status.refreshing ? STATS_ACTIVE_POLL_MS : STATS_IDLE_POLL_MS);
    } catch {
      if (api !== this.api) return;
      // API down or too old to serve /stats/status: keep the last known value, retry later.
      if (prev.refreshing) this.patchStats({ refreshing: false });
      this.scheduleStatsPoll(STATS_IDLE_POLL_MS);
    }
  }

  private patchStats(partial: Partial<StatsState>): void {
    this.patch({ stats: { ...this.state.stats, ...partial } });
  }

  private ensureStatic(): Promise<void> {
    if (this.staticData) return Promise.resolve();
    if (this.staticLoading) return this.staticLoading;
    const api = this.api;
    this.staticLoading = (async () => {
      let data: StaticDataResponse | null = null;
      try {
        data = await api.staticData('latest');
      } catch (e) {
        this.deps.log(`static data from API failed (${errorInfo(e).message}), using Data Dragon`);
        try {
          data = await this.deps.loadDdragonStatic();
        } catch (e2) {
          this.deps.log(`Data Dragon static data failed: ${errorInfo(e2).message}`);
        }
      }
      if (data && api === this.api) {
        this.staticData = data;
        this.patch({ staticVersion: data.ddragonVersion });
      }
    })().finally(() => {
      this.staticLoading = null;
    });
    return this.staticLoading;
  }

  private schedulePicks(): void {
    if (this.picksTimer) clearTimeout(this.picksTimer);
    this.picksTimer = setTimeout(() => void this.fetchPicks(), DEBOUNCE_MS);
  }

  private async fetchPicks(): Promise<void> {
    const view = this.state.champSelect;
    if (!view || this.state.inGame) return;
    const request: PicksRequestInput = buildPicksRequest(
      view,
      this.state.settings.ownedOnly ? this.available : null,
      this.state.settings.masteryPicks ? this.state.mastery : null,
      this.state.settings.masteryPicks ? this.state.experience : null,
      // Grouped on the client from data it has, sent or not for the scoring.
      this.state.settings.myChampionsFirst
        ? myChampionIds(this.state.mastery, this.state.experience)
        : null,
    );
    const key = requestKey(request);
    if (key === this.picksKey) return;
    this.picksKey = key;
    const previous = dataOf(this.state.picks);
    this.patch({ picks: { status: 'loading', data: previous } });
    try {
      const data: PicksResponse = await this.api.picks(request);
      if (key !== this.picksKey) return;
      this.patch({ picks: { status: 'ok', data } });
    } catch (e) {
      if (key !== this.picksKey) return;
      this.picksKey = ''; // retry on the next change / refresh
      this.patch({ picks: { status: 'error', ...errorInfo(e), data: previous } });
    }
  }

  private scheduleBuild(immediate = false): void {
    if (this.buildTimer) clearTimeout(this.buildTimer);
    this.buildTimer = setTimeout(() => void this.fetchBuild(), immediate ? 0 : DEBOUNCE_MS);
  }

  private async fetchBuild(): Promise<void> {
    const view = this.state.champSelect;
    const lockedId = view?.lockedChampionId ?? null;
    const targetId = lockedId ?? this.previewChampionId;
    const request: BuildRequestInput | null = view ? buildBuildRequest(view, targetId) : null;
    if (!request || targetId === null) {
      this.buildKey = '';
      if (this.state.buildTarget) this.patch({ build: { status: 'idle' }, buildTarget: null });
      return;
    }
    const key = requestKey(request);
    const buildTarget = { championId: targetId, preview: lockedId === null };
    if (key === this.buildKey) {
      // Same request, e.g. the previewed champion just got locked in: the build (loaded or on
      // its way) is the right one, only its target changed.
      const shown = this.state.buildTarget;
      if (shown?.championId !== targetId || shown.preview !== buildTarget.preview) {
        this.patch({ buildTarget });
      }
      this.maybeAutoApply();
      return;
    }
    this.buildKey = key;
    const previous = dataOf(this.state.build);
    const keep = previous?.championId === targetId ? previous : null;
    this.patch({ build: { status: 'loading', data: keep }, buildTarget });
    try {
      const data: BuildResponse = await this.api.build(request);
      if (key !== this.buildKey) return;
      this.patch({ build: { status: 'ok', data } });
      this.maybeAutoApply();
    } catch (e) {
      if (key !== this.buildKey) return;
      this.buildKey = '';
      this.patch({ build: { status: 'error', ...errorInfo(e), data: keep } });
    }
  }

  // ---------------------------------------------------------------------------
  // Apply
  // ---------------------------------------------------------------------------

  /**
   * Once per champion select, as soon as the locked champion's build is known (never in game).
   * A failed run is tried again a few times while the user stays locked in.
   */
  private maybeAutoApply(): void {
    const view = this.state.champSelect;
    const build = this.state.build;
    if (!this.state.settings.autoApply || !view?.lockedIn || this.state.inGame) return;
    if (build.status !== 'ok' || build.data.championId !== view.lockedChampionId) return;
    if (this.autoAppliedSeq === this.selectSeq) return;
    // One apply at a time; a failed one waits for its retry, and not forever.
    if (this.applying || this.autoApplyRetryTimer) return;
    if (this.autoApplyAttempts >= AUTO_APPLY_ATTEMPTS) return;
    this.autoApplyAttempts++;
    void this.runApply(true);
  }

  private scheduleAutoApplyRetry(): void {
    this.cancelAutoApplyRetry();
    if (this.autoApplyAttempts >= AUTO_APPLY_ATTEMPTS) return;
    this.autoApplyRetryTimer = setTimeout(() => {
      this.autoApplyRetryTimer = null;
      this.maybeAutoApply();
    }, this.deps.autoApplyRetryMs ?? AUTO_APPLY_RETRY_MS);
  }

  private cancelAutoApplyRetry(): void {
    if (this.autoApplyRetryTimer) clearTimeout(this.autoApplyRetryTimer);
    this.autoApplyRetryTimer = null;
  }

  /** Single flight: a request made while an apply runs gets that apply's outcome. */
  private runApply(auto: boolean, choice: ApplyChoice = {}): Promise<void> {
    if (this.applying) return this.applying;
    const run = this.applyOnce(auto, choice).finally(() => {
      this.applying = null;
      // An auto-apply skipped while this one ran (it may have been a preview's build).
      this.maybeAutoApply();
    });
    this.applying = run;
    return run;
  }

  private async applyOnce(auto: boolean, choice: ApplyChoice): Promise<void> {
    const seq = this.selectSeq;
    const build = withChoice(dataOf(this.state.build), choice);
    const view = this.state.champSelect;
    const api = this.lcuApi;
    const championId = build?.championId ?? null;
    if (!api || !view || !build || this.state.inGame) {
      this.patch({
        apply: {
          state: 'error',
          messages: [
            !api
              ? 'League client not connected'
              : !view || this.state.inGame
                ? 'Not in champion select'
                : 'No build loaded yet',
          ],
          auto,
          championId,
          at: new Date().toISOString(),
        },
      });
      if (auto) this.scheduleAutoApplyRetry();
      return;
    }
    this.patch({ apply: { state: 'applying', messages: [], auto, championId, at: null } });
    const result = await applyBuild(api, build, view.mySpells, this.state.settings.flashKey).catch(
      (e): ApplyResult => ({ state: 'error', messages: [`Not applied: ${errorInfo(e).message}`] }),
    );
    this.deps.log(`apply (${auto ? 'auto' : 'manual'}): ${result.messages.join(' | ')}`);
    if (seq !== this.selectSeq) return; // a newer champion select started meanwhile
    this.patch({ apply: { ...result, auto, championId, at: new Date().toISOString() } });
    if (result.state !== 'error') {
      // The locked champion's build is in the client: nothing left to auto-apply.
      if (view.lockedIn && championId === view.lockedChampionId) this.autoAppliedSeq = seq;
    } else if (auto) {
      this.scheduleAutoApplyRetry();
    }
  }

  // ---------------------------------------------------------------------------

  private patch(partial: Partial<AppState>): void {
    this.state = { ...this.state, ...partial };
    this.emit();
  }

  private emit(): void {
    for (const l of this.listeners) l(this.state);
  }
}

/** The build with the user's runes and spells in place of its own (the parts they chose). */
function withChoice(build: BuildResponse | null, choice: ApplyChoice): BuildResponse | null {
  if (!build) return null;
  return {
    ...build,
    runes: choice.runes
      ? {
          ...build.runes,
          primaryTreeId: choice.runes.primaryTreeId,
          secondaryTreeId: choice.runes.secondaryTreeId,
          runeIds: choice.runes.selectedPerkIds.slice(0, 6),
          statShardIds: choice.runes.selectedPerkIds.slice(6),
          selectedPerkIds: choice.runes.selectedPerkIds,
        }
      : build.runes,
    summonerSpells: choice.spellIds
      ? { ...build.summonerSpells, spellIds: choice.spellIds }
      : build.summonerSpells,
  };
}

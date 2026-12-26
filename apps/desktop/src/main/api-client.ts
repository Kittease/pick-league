/** HTTP client for the PickLeague API (contract in @pick-league/shared/api-contract). */

import {
  API_ROUTES,
  type ApiErrorResponse,
  type BuildRequestInput,
  type BuildResponse,
  CLIENT_HEADER,
  clientHeaderValue,
  DEFAULT_TIER_LIST_FILTERS,
  type DraftEvaluationResponse,
  type DraftRequestInput,
  GAME_ENDED_ROUTE,
  type GameEndedRequest,
  type GameEndedResponse,
  type HealthResponse,
  HISTORY_REGISTER_ROUTE,
  type HistoryChampionsResponse,
  type HistoryPlayer,
  type HistoryQuery,
  type HistoryRanksResponse,
  type HistoryRegisterRequest,
  type HistoryRegisterResponse,
  type HistoryResponse,
  historyChampionsRoute,
  historyRanksRoute,
  historyRoute,
  LOBBY_ROUTE,
  type LobbyRequest,
  type LobbyResponse,
  PATCH_CHANGES_INDEX_ROUTE,
  PATCH_NOTES_ROUTE,
  type PatchChangesIndexResponse,
  type PatchNotesQuery,
  type PatchNotesResponse,
  type PicksRequestInput,
  type PicksResponse,
  type Position,
  type StaticDataResponse,
  type StatsStatusResponse,
  TIER_LIST_CHAMPION_ROUTE,
  TIER_LIST_ROUTE,
  type TierListChampionResponse,
  type TierListFilters,
  type TierListResponse,
} from '@pick-league/shared';

const TIMEOUT_MS = 10_000;

export class ApiClientError extends Error {
  constructor(
    /** Contract error code, or UNREACHABLE / TIMEOUT / BAD_RESPONSE for transport failures. */
    readonly code: string,
    message: string,
    readonly status: number | null = null,
  ) {
    super(message);
    this.name = 'ApiClientError';
  }
}

export interface ApiClient {
  readonly baseUrl: string;
  health(): Promise<HealthResponse>;
  staticData(patch?: string): Promise<StaticDataResponse>;
  picks(request: PicksRequestInput): Promise<PicksResponse>;
  build(request: BuildRequestInput): Promise<BuildResponse>;
  /** Win probability and damage split of a draft in any state. */
  draft(request: DraftRequestInput): Promise<DraftEvaluationResponse>;
  statsStatus(): Promise<StatsStatusResponse>;
  tierList(role: Position, filters?: TierListFilters, patch?: string): Promise<TierListResponse>;
  tierListChampion(
    role: Position,
    championId: number,
    filters?: TierListFilters,
    patch?: string,
  ): Promise<TierListChampionResponse>;
  patchNotesIndex(): Promise<PatchChangesIndexResponse>;
  patchNotes(query: PatchNotesQuery): Promise<PatchNotesResponse>;
  /**
   * Season records of the players of the user's game in progress (asked again every
   * `LOBBY_POLL_MS` until a final status). Carries the user's own Riot ID, never a player id.
   */
  lobby(request: LobbyRequest): Promise<LobbyResponse>;
  /** The user's game is over: the server reads their rank again once Riot counted it. */
  gameEnded(request: GameEndedRequest): Promise<GameEndedResponse>;
  /** A page of the ranked history of a player who uses the app (public by Riot ID). */
  history(player: HistoryPlayer, query: HistoryQuery): Promise<HistoryResponse>;
  /** The rank cards of the same player. */
  historyRanks(player: HistoryPlayer): Promise<HistoryRanksResponse>;
  /** Every stored game of the same player from their side, for the champion stats. */
  historyChampions(player: HistoryPlayer): Promise<HistoryChampionsResponse>;
  /**
   * The History tab opened: registers the account logged into the League client (or reads its
   * rank and games again). Carries the user's own Riot ID only.
   */
  registerHistory(request: HistoryRegisterRequest): Promise<HistoryRegisterResponse>;
}

export function normaliseApiUrl(url: string): string {
  return url.trim().replace(/\/+$/, '');
}

/** A 503 `/health` answer: the API is up, its database is not. */
function isDownHealth(status: number, json: unknown): boolean {
  const h = json as Partial<HealthResponse> | undefined;
  return status === 503 && h?.ok === false && typeof h.db === 'boolean';
}

export interface ApiClientOptions {
  /** The app's version, sent with every request so the gateway can refuse a too old one. */
  version?: string;
}

export function createApiClient(
  baseUrl: string,
  doFetch: typeof fetch = globalThis.fetch,
  options: ApiClientOptions = {},
): ApiClient {
  const base = normaliseApiUrl(baseUrl);
  const client: Record<string, string> = options.version
    ? { [CLIENT_HEADER]: clientHeaderValue('desktop', options.version) }
    : {};

  /**
   * `accept`: a non-2xx answer it says yes to is returned like a 2xx one (every other one throws
   * an `ApiClientError`).
   */
  async function call<T>(
    path: string,
    body?: unknown,
    accept?: (status: number, json: unknown) => boolean,
  ): Promise<T> {
    let res: Response;
    try {
      res = await doFetch(`${base}${path}`, {
        method: body === undefined ? 'GET' : 'POST',
        headers: body === undefined ? client : { ...client, 'Content-Type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
    } catch (e) {
      const timeout = e instanceof Error && e.name === 'TimeoutError';
      throw new ApiClientError(
        timeout ? 'TIMEOUT' : 'UNREACHABLE',
        timeout
          ? `API did not answer within ${TIMEOUT_MS / 1000}s`
          : `Cannot reach the API at ${base}`,
      );
    }
    const text = await res.text();
    let json: unknown;
    try {
      json = text ? JSON.parse(text) : undefined;
    } catch {
      throw new ApiClientError('BAD_RESPONSE', `API returned non-JSON (${res.status})`, res.status);
    }
    if (!res.ok && !accept?.(res.status, json)) {
      const err = (json as ApiErrorResponse | undefined)?.error;
      throw new ApiClientError(
        err?.code ?? 'INTERNAL',
        err?.message ?? `API error ${res.status}`,
        res.status,
      );
    }
    return json as T;
  }

  return {
    baseUrl: base,
    // An API that cannot reach its database answers 503 with a health body: shown, not thrown.
    health: () => call(API_ROUTES.health, undefined, isDownHealth),
    staticData: (patch = 'latest') => call(API_ROUTES.static(patch)),
    picks: (request) => call(API_ROUTES.picks, request),
    build: (request) => call(API_ROUTES.build, request),
    draft: (request) => call(API_ROUTES.draft, request),
    statsStatus: () => call(API_ROUTES.statsStatus),
    tierList: (role, filters = DEFAULT_TIER_LIST_FILTERS, patch = 'latest') =>
      call(`${TIER_LIST_ROUTE}?${new URLSearchParams({ role, patch, ...filters })}`),
    tierListChampion: (role, championId, filters = DEFAULT_TIER_LIST_FILTERS, patch = 'latest') =>
      call(
        `${TIER_LIST_CHAMPION_ROUTE}?${new URLSearchParams({ role, championId: String(championId), patch, ...filters })}`,
      ),
    patchNotesIndex: () => call(PATCH_CHANGES_INDEX_ROUTE),
    patchNotes: ({ patch, build }) =>
      call(`${PATCH_NOTES_ROUTE}?${new URLSearchParams(build ? { patch, build } : { patch })}`),
    lobby: (request) => call(LOBBY_ROUTE, request),
    gameEnded: (request) => call(GAME_ENDED_ROUTE, request),
    history: (p, { queue, before, limit }) =>
      call(
        `${historyRoute(p.platform, p.gameName, p.tagLine)}?${new URLSearchParams({
          queue,
          limit: String(limit),
          ...(before ? { before } : {}),
        })}`,
      ),
    historyChampions: (p) => call(historyChampionsRoute(p.platform, p.gameName, p.tagLine)),
    historyRanks: (p) => call(historyRanksRoute(p.platform, p.gameName, p.tagLine)),
    registerHistory: (request) => call(HISTORY_REGISTER_ROUTE, request),
  };
}

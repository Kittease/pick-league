/**
 * Typed LCU endpoints. Reads: champion select, gameflow, owned champions, mastery, match
 * history, current summoner and its platform, rune pages, and for a Summoner's Rift game in
 * progress (never champion select) each player's Riot ID, ranked stats and mastery by puuid, and
 * the game's own player list (Live Client Data API) when the client's teams do not add up.
 * Writes are limited to the PickLeague rune page and the local player's summoner spells — the
 * helper never picks, bans, locks in, accepts or reveals hidden players' identities: the Riot IDs
 * and ranks of hidden players are never shown (only their mastery on the champion played, which
 * the game's loading screen shows to all), and puuids never leave the main process.
 */

import { type HistoryGame, parseMatchHistory } from '../../core/experience.ts';
import type {
  LcuChampionMastery,
  LcuChampSelectSession,
  LcuCurrentSummoner,
  LcuGameflowPhase,
  LcuGameflowSession,
  LcuMySelectionPatch,
  LcuOwnedChampion,
  LcuPerkInventory,
  LcuPerkPage,
  LcuPerkPageInput,
  LcuRankedStats,
  LcuSummoner,
  LiveGamePlayer,
} from '../../core/lcu-types.ts';

export type LcuMethod = 'GET' | 'POST' | 'PUT' | 'PATCH';

/** Sends one request to the client; resolves with the parsed JSON body (undefined if empty). */
export type LcuTransport = (method: LcuMethod, path: string, body?: unknown) => Promise<unknown>;

export class LcuHttpError extends Error {
  constructor(
    readonly method: string,
    readonly path: string,
    readonly status: number,
    readonly body: string,
  ) {
    super(`LCU ${method} ${path} → ${status}${body ? `: ${body.slice(0, 200)}` : ''}`);
    this.name = 'LcuHttpError';
  }
}

export const CHAMP_SELECT_SESSION_PATH = '/lol-champ-select/v1/session';
export const GAMEFLOW_PHASE_PATH = '/lol-gameflow/v1/gameflow-phase';
export const GAMEFLOW_SESSION_PATH = '/lol-gameflow/v1/session';

export interface LcuApi {
  getChampSelectSession(): Promise<LcuChampSelectSession | null>;
  getGameflowPhase(): Promise<LcuGameflowPhase | null>;
  getGameflowSession(): Promise<LcuGameflowSession | null>;
  getOwnedChampions(): Promise<LcuOwnedChampion[]>;
  getMastery(): Promise<LcuChampionMastery[]>;
  getCurrentSummoner(): Promise<LcuCurrentSummoner | null>;
  /** Any player of the game in progress, by the client's puuid; null when unknown. */
  getSummonerByPuuid(puuid: string): Promise<LcuSummoner | null>;
  getRankedStats(puuid: string): Promise<LcuRankedStats | null>;
  /** Every champion's mastery of the player (a plain list); null when unknown. */
  getMasteryOf(puuid: string): Promise<unknown>;
  /**
   * The user's recent games (newest first) from the client's match history, read page by page
   * until a game older than `sinceMs` or the end of the history. Null when the first page cannot
   * be read (the endpoint is not documented: no experience term then); a later page that fails
   * ends the read with what came before it.
   */
  getRecentGames(puuid: string | null, sinceMs: number): Promise<HistoryGame[] | null>;
  /**
   * The logged-in account's platform (`EUW1`, `KR`, `NA1`, `VN2`…, as the client spells it), or
   * null when the client does not say. Not checked against the platforms PickLeague crawls.
   */
  getPlatformId(): Promise<string | null>;
  getPerkPages(): Promise<LcuPerkPage[]>;
  getPerkInventory(): Promise<LcuPerkInventory>;
  createPerkPage(page: LcuPerkPageInput): Promise<LcuPerkPage>;
  replacePerkPage(id: number, page: LcuPerkPageInput): Promise<void>;
  setCurrentPerkPage(id: number): Promise<void>;
  patchMySelection(patch: LcuMySelectionPatch): Promise<void>;
  /**
   * The players of the game in progress as the game itself lists them (Live Client Data API, not
   * the League client): null until the game has loaded, or when it cannot be read.
   */
  getLivePlayers(): Promise<LiveGamePlayer[] | null>;
}

export const LIVE_PLAYER_LIST_PATH = '/liveclientdata/playerlist';

async function orNullOn404<T>(p: Promise<unknown>): Promise<T | null> {
  try {
    return ((await p) as T | undefined) ?? null;
  } catch (e) {
    if (e instanceof LcuHttpError && e.status === 404) return null;
    throw e;
  }
}

/** Games per page of the match history, and pages read at most (100 games). */
const HISTORY_PAGE = 20;
const HISTORY_PAGES = 5;

/**
 * `send` talks to the League client, `live` to the game's Live Client Data API (none: the live
 * player list is never read).
 */
export function createLcuApi(send: LcuTransport, live?: LcuTransport): LcuApi {
  return {
    getChampSelectSession: () => orNullOn404(send('GET', CHAMP_SELECT_SESSION_PATH)),
    async getGameflowPhase() {
      const phase = await orNullOn404(send('GET', GAMEFLOW_PHASE_PATH));
      return typeof phase === 'string' ? phase : null;
    },
    getGameflowSession: () => orNullOn404(send('GET', GAMEFLOW_SESSION_PATH)),
    async getOwnedChampions() {
      const list = await send('GET', '/lol-champions/v1/owned-champions-minimal');
      return Array.isArray(list) ? (list as LcuOwnedChampion[]) : [];
    },
    async getMastery() {
      const res = await send('GET', '/lol-champion-mastery/v1/local-player/champion-mastery');
      if (Array.isArray(res)) return res as LcuChampionMastery[];
      // Some client versions wrap the list.
      const wrapped = (res as { masteries?: unknown } | null)?.masteries;
      return Array.isArray(wrapped) ? (wrapped as LcuChampionMastery[]) : [];
    },
    getCurrentSummoner: () => orNullOn404(send('GET', '/lol-summoner/v1/current-summoner')),
    getSummonerByPuuid: (puuid) =>
      orNullOn404(send('GET', `/lol-summoner/v2/summoners/puuid/${encodeURIComponent(puuid)}`)),
    getRankedStats: (puuid) =>
      orNullOn404(send('GET', `/lol-ranked/v1/ranked-stats/${encodeURIComponent(puuid)}`)),
    getMasteryOf: (puuid) =>
      orNullOn404(
        send('GET', `/lol-champion-mastery/v1/${encodeURIComponent(puuid)}/champion-mastery`),
      ),
    async getRecentGames(puuid, sinceMs) {
      const games: HistoryGame[] = [];
      for (let page = 0; page < HISTORY_PAGES; page++) {
        const begIndex = page * HISTORY_PAGE;
        const path = `/lol-match-history/v1/products/lol/current-summoner/matches?begIndex=${begIndex}&endIndex=${begIndex + HISTORY_PAGE - 1}`;
        let read: HistoryGame[];
        try {
          read = parseMatchHistory(await send('GET', path), puuid);
        } catch {
          return page === 0 ? null : games;
        }
        games.push(...read);
        // A short page is the end of the history; the list is newest first, so a game older than
        // the window means every later page is older too.
        if (read.length < HISTORY_PAGE || read.some((g) => g.startedAt < sinceMs)) break;
      }
      return games;
    },
    async getPlatformId() {
      // The chat's own entry carries the platform id; older clients also expose the login
      // packet's. Either may be missing: the platform is optional for everything it serves.
      const platformOf = (value: unknown) =>
        typeof value === 'string' && value.trim() !== '' ? value.trim().toUpperCase() : null;
      const me = await orNullOn404<{ platformId?: unknown }>(send('GET', '/lol-chat/v1/me')).catch(
        () => null,
      );
      const fromChat = platformOf(me?.platformId);
      if (fromChat) return fromChat;
      const packet = await orNullOn404(
        send('GET', '/lol-platform-config/v1/namespaces/LoginDataPacket/platformId'),
      ).catch(() => null);
      return platformOf(packet);
    },
    async getPerkPages() {
      const pages = await send('GET', '/lol-perks/v1/pages');
      return Array.isArray(pages) ? (pages as LcuPerkPage[]) : [];
    },
    async getPerkInventory() {
      return (await send('GET', '/lol-perks/v1/inventory')) as LcuPerkInventory;
    },
    async createPerkPage(page) {
      return (await send('POST', '/lol-perks/v1/pages', page)) as LcuPerkPage;
    },
    async replacePerkPage(id, page) {
      await send('PUT', `/lol-perks/v1/pages/${id}`, { ...page, id });
    },
    async setCurrentPerkPage(id) {
      await send('PUT', '/lol-perks/v1/currentpage', id);
    },
    async patchMySelection(patch) {
      await send('PATCH', `${CHAMP_SELECT_SESSION_PATH}/my-selection`, patch);
    },
    async getLivePlayers() {
      if (!live) return null;
      // Refused or 404 while the game loads: not up yet.
      const list = await live('GET', LIVE_PLAYER_LIST_PATH).catch(() => null);
      return Array.isArray(list)
        ? list.filter((p): p is LiveGamePlayer => typeof p === 'object' && p !== null)
        : null;
    },
  };
}

import {
  API_ROUTES,
  type ApiErrorCode,
  type ApiErrorResponse,
  compareVersions,
  GAME_ENDED_ROUTE,
  HISTORY_REGISTER_ROUTE,
  HISTORY_ROUTE,
  historyChampionsRoute,
  historyPlayerSchema,
  historyRanksRoute,
  historyRoute,
  isClientVersion,
  LOBBY_ROUTE,
  PATCH_CHANGES_INDEX_ROUTE,
  PATCH_CHANGES_ROUTE,
  PATCH_NOTES_ROUTE,
  parseClientHeader,
  patchIdSchema,
  TIER_LIST_CHAMPION_ROUTE,
  TIER_LIST_ROUTE,
} from '@pick-league/shared';
import { REVALIDATE } from './cache.ts';

/**
 * The public gateway (`/api/v1/<api path>`, used by the desktop app): only the API's public
 * contract routes go through, with their method; the rest is a 404.
 */
export interface GatewayRoute {
  method: 'GET' | 'POST';
  /** API path, query string included for GETs. */
  path: string;
  /** Seconds a CDN may keep a successful GET answer; null = never cached (POST). */
  maxAge: number | null;
}

const GET_ROUTES: Record<string, number> = {
  [API_ROUTES.health]: REVALIDATE.health,
  [API_ROUTES.patches]: REVALIDATE.patches,
  [API_ROUTES.statsStatus]: REVALIDATE.statsStatusPolled,
  [TIER_LIST_ROUTE]: REVALIDATE.tierList,
  [TIER_LIST_CHAMPION_ROUTE]: REVALIDATE.tierListChampion,
  [PATCH_CHANGES_INDEX_ROUTE]: REVALIDATE.patchNotes,
  [PATCH_CHANGES_ROUTE]: REVALIDATE.patchNotes,
  [PATCH_NOTES_ROUTE]: REVALIDATE.patchNotes,
};

const POST_ROUTES: ReadonlySet<string> = new Set([
  API_ROUTES.picks,
  API_ROUTES.build,
  API_ROUTES.draft,
  LOBBY_ROUTE,
  GAME_ENDED_ROUTE,
  HISTORY_REGISTER_ROUTE,
]);

/** `GET /static/:patch` with a patch id or 'latest'. */
function staticRoute(path: string): boolean {
  const prefix = API_ROUTES.static('latest').slice(0, -'latest'.length);
  if (!path.startsWith(prefix)) return false;
  const patch = path.slice(prefix.length);
  return patch === 'latest' || patchIdSchema.safeParse(patch).success;
}

/**
 * `GET /history/:platform/:gameName/:tagLine[/ranks|/champions]`: a Riot ID may hold spaces and any letter,
 * so its parts are checked against the contract and encoded again for the API.
 */
function historyPath(segments: readonly string[]): string | null {
  const [root, platform, gameName, tagLine, part, ...rest] = segments;
  if (`/${root}` !== HISTORY_ROUTE || rest.length > 0) return null;
  const route =
    part === undefined
      ? historyRoute
      : part === 'ranks'
        ? historyRanksRoute
        : part === 'champions'
          ? historyChampionsRoute
          : null;
  if (!route) return null;
  const player = historyPlayerSchema.safeParse({ platform, gameName, tagLine });
  if (!player.success) return null;
  const p = player.data;
  return route(p.platform, p.gameName, p.tagLine);
}

/**
 * The API route a gateway request maps to, or null when it is not allowed. `segments`: the path
 * after `/api/v1/` (decoded); `search`: the request's query string (`?…` or empty), kept for GETs.
 */
export function gatewayRoute(
  method: string,
  segments: readonly string[],
  search: string,
): GatewayRoute | null {
  const history = method === 'GET' || method === 'HEAD' ? historyPath(segments) : null;
  if (history !== null) {
    return {
      method: 'GET',
      path: `${history}${search === '?' ? '' : search}`,
      maxAge: REVALIDATE.history,
    };
  }
  if (
    segments.length === 0 ||
    segments.some((s) => !/^[A-Za-z0-9._-]+$/.test(s) || /^\.+$/.test(s))
  )
    return null;
  const path = `/${segments.join('/')}`;
  if (method === 'GET' || method === 'HEAD') {
    const maxAge = GET_ROUTES[path] ?? (staticRoute(path) ? REVALIDATE.static : undefined);
    if (maxAge === undefined) return null;
    return { method: 'GET', path: `${path}${search === '?' ? '' : search}`, maxAge };
  }
  if (method === 'POST' && POST_ROUTES.has(path)) return { method: 'POST', path, maxAge: null };
  return null;
}

/**
 * Whether a route is subject to the desktop version floor: all but `GET /health`, so that an
 * app too old for the rest still shows the server as reachable.
 */
export function versionFloorApplies(route: GatewayRoute): boolean {
  return !(route.method === 'GET' && route.path.split('?')[0] === API_ROUTES.health);
}

/** Shown as it is by every desktop version, even those that predate the refusal. */
export const VERSION_REFUSAL_MESSAGE =
  'This version of PickLeague is too old. Restart the app to update it, or download the latest version from https://github.com/Kittease/pick-league/releases/latest';

/**
 * Why a caller is refused by the desktop version floor (`MIN_DESKTOP_VERSION`), or null when it
 * may go on: always null without a valid minimum; otherwise the caller's client header
 * (`CLIENT_HEADER`) must name a desktop version at least that high.
 */
export function versionRefusal(
  minVersion: string | undefined,
  header: string | null,
): string | null {
  const min = minVersion?.trim();
  if (!min || !isClientVersion(min)) return null;
  const client = parseClientHeader(header);
  if (client && compareVersions(client.version, min) >= 0) return null;
  return VERSION_REFUSAL_MESSAGE;
}

/** JSON error body in the API's own shape. */
export function errorBody(code: ApiErrorCode, message: string): string {
  const body: ApiErrorResponse = { error: { code, message } };
  return JSON.stringify(body);
}

export type CappedBody = { ok: true; bytes: Uint8Array } | { ok: false };

/** Reads a request body, giving up (`ok: false`) as soon as it exceeds `max` bytes. */
export async function readCapped(
  body: ReadableStream<Uint8Array> | null,
  max: number,
): Promise<CappedBody> {
  if (!body) return { ok: true, bytes: new Uint8Array() };
  const reader = body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel();
      return { ok: false };
    }
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { ok: true, bytes };
}

export interface GatewayAnswer {
  status: number;
  headers: Record<string, string>;
  body: string;
}

/**
 * Whether a ranked history answer says the worker is still fetching (`sync.state` other than
 * done): the next answer will differ, so no CDN keeps it.
 */
function historySyncing(route: GatewayRoute, body: unknown): boolean {
  if (route.method !== 'GET' || !route.path.startsWith(`${HISTORY_ROUTE}/`)) return false;
  const state = (body as { sync?: { state?: unknown } } | null)?.sync?.state;
  return state !== undefined && state !== 'done';
}

/**
 * What the gateway answers for an API response: its status, body and `Retry-After`, with a CDN
 * cache lifetime for successful GETs only (none for a ranked history still syncing). A non-JSON
 * upstream body becomes a 502.
 */
export function gatewayAnswer(
  route: GatewayRoute,
  upstream: { status: number; retryAfter: string | null; text: string },
): GatewayAnswer {
  const headers: Record<string, string> = { 'Content-Type': 'application/json; charset=utf-8' };
  let body: unknown;
  try {
    body = JSON.parse(upstream.text);
  } catch {
    return {
      status: 502,
      headers: { ...headers, 'Cache-Control': 'no-store' },
      body: errorBody('INTERNAL', `The API returned an invalid answer (${upstream.status})`),
    };
  }
  if (upstream.retryAfter) headers['Retry-After'] = upstream.retryAfter;
  headers['Cache-Control'] =
    route.maxAge !== null && upstream.status === 200 && !historySyncing(route, body)
      ? `public, max-age=0, s-maxage=${route.maxAge}, stale-while-revalidate=${route.maxAge}`
      : 'no-store';
  return { status: upstream.status, headers, body: upstream.text };
}

/**
 * Community Dragon client: the game files of a patch folder (`<major.minor>`, or `latest`) and
 * their build. Its own small fetch with timeouts and retries, outside the Riot rate limiter.
 *
 * A patch folder is read past the CDN's cache: its files are served with `cache-control:
 * max-age=31536000` though a hotfix rewrites them in place, so the copy cached at the first read
 * (the build of patch day) is what a plain URL gives for a year. On 16.24 the folder was taken for
 * not ready for three days and its hotfix build never read. Every request to a patch folder has a
 * query string the CDN has not seen, which makes it ask the origin; `latest` is cached one hour
 * and is read as it is.
 */
import type { PatchId } from '@pick-league/shared';

export const CDRAGON_BASE_URL = 'https://raw.communitydragon.org';
/** The folder of the newest build, the only one the CDN does not keep for a year. */
export const LATEST_FOLDER = 'latest';

/** A build of the game files: `16.23.8418428+branch.releases-16-23.content.release`. */
export interface ContentVersion {
  /** As read. */
  version: string;
  patch: PatchId;
  /** '16.23.8418428' (the matches' game_version 16.23.841.8428 without its last dot). */
  build: string;
  buildNumber: number;
}

/** Parses `content-metadata.json`'s version; null when it is not `major.minor.build…`. */
export function parseContentVersion(version: string): ContentVersion | null {
  const m = /^(\d+)\.(\d+)\.(\d+)/.exec(version.trim());
  if (!m) return null;
  const patch = `${Number(m[1])}.${Number(m[2])}`;
  return { version, patch, build: `${patch}.${m[3]}`, buildNumber: Number(m[3]) };
}

export interface CdragonClientOptions {
  /** Defaults to global fetch; inject a fake in tests. */
  fetch?: (url: string, init: { signal: AbortSignal }) => Promise<Response>;
  baseUrl?: string;
  /** Per request (default 60 s; the items file is ~16 MB). */
  timeoutMs?: number;
  /** Tries per request on a network error, a timeout or a 5xx (default 3). */
  tries?: number;
  /** Before the n-th retry: n × this (default 5 s). */
  retryDelayMs?: number;
  /** The query value of a patch folder request, never the same twice (default: a counter). */
  cacheKey?: () => string;
}

export class CdragonHttpError extends Error {
  constructor(
    readonly url: string,
    readonly status: number,
  ) {
    super(`Community Dragon request failed: ${status} ${url}`);
    this.name = 'CdragonHttpError';
  }
}

/** `signal`: stops a read at once (shutdown), without the remaining tries. */
export interface CdragonClient {
  /** The build of a folder (`16.23`, `latest`); null when the folder does not exist (yet). */
  contentVersion(folder: string, signal?: AbortSignal): Promise<ContentVersion | null>;
  /** `<alias>.bin.json` of a champion (alias = Data Dragon id lowercased); null when absent. */
  championFile(folder: string, alias: string, signal?: AbortSignal): Promise<unknown | null>;
  /** `items.cdtb.bin.json`. */
  itemsFile(folder: string, signal?: AbortSignal): Promise<unknown>;
}

export function createCdragonClient(options: CdragonClientOptions = {}): CdragonClient {
  const doFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const base = options.baseUrl ?? CDRAGON_BASE_URL;
  const timeoutMs = options.timeoutMs ?? 60_000;
  const tries = options.tries ?? 3;
  const retryDelayMs = options.retryDelayMs ?? 5_000;
  // Starts at the clock so that a restarted worker does not use the keys of the one before.
  let counter = Date.now();
  const cacheKey = options.cacheKey ?? (() => (counter++).toString(36));

  /** The parsed JSON of a folder's file, or null on 404. */
  async function getJson(
    folder: string,
    file: string,
    signal?: AbortSignal,
  ): Promise<unknown | null> {
    const url =
      folder === LATEST_FOLDER
        ? `${base}/${folder}/${file}`
        : `${base}/${folder}/${file}?v=${cacheKey()}`;
    let lastError: unknown;
    for (let attempt = 1; attempt <= tries; attempt++) {
      if (attempt > 1) await Bun.sleep((attempt - 1) * retryDelayMs);
      signal?.throwIfAborted();
      try {
        const timeout = AbortSignal.timeout(timeoutMs);
        const res = await doFetch(url, {
          signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
        });
        if (res.status === 404) return null;
        if (!res.ok) {
          lastError = new CdragonHttpError(url, res.status);
          if (res.status >= 500 || res.status === 429) continue;
          throw lastError;
        }
        return await res.json();
      } catch (err) {
        // A shutdown is not worth another try.
        if (err instanceof CdragonHttpError || signal?.aborted) throw err;
        lastError = err;
      }
    }
    throw lastError;
  }

  return {
    async contentVersion(folder, signal) {
      const body = await getJson(folder, 'content-metadata.json', signal);
      if (body === null) return null;
      const version = (body as { version?: unknown }).version;
      return typeof version === 'string' ? parseContentVersion(version) : null;
    },
    championFile: (folder, alias, signal) =>
      getJson(folder, `game/data/characters/${alias}/${alias}.bin.json`, signal),
    async itemsFile(folder, signal) {
      const body = await getJson(folder, 'game/items.cdtb.bin.json', signal);
      if (body === null)
        throw new CdragonHttpError(`${base}/${folder}/game/items.cdtb.bin.json`, 404);
      return body;
    },
  };
}

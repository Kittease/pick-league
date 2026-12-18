/** Where and how the server reaches the API (shared by the data layer and the gateway). */

import {
  CLIENT_COUNTRY_HEADER,
  CLIENT_HEADER,
  clientHeaderValue,
  parseClientHeader,
  UNKNOWN_DESKTOP_HEADER_VALUE,
  WEB_CLIENT_HEADER_VALUE,
} from '@pick-league/shared';
import type { HeaderSource } from './client-ip.ts';

/** Upstream request timeout. */
export const UPSTREAM_TIMEOUT_MS = 15_000;

export interface UpstreamConfig {
  /** API base URL, without a trailing slash. */
  url: string;
  token: string | null;
}

/** `API_URL` / `API_TOKEN` from the environment; null when `API_URL` is missing. */
export function upstreamConfig(env: Record<string, string | undefined>): UpstreamConfig | null {
  const url = env.API_URL?.trim().replace(/\/+$/, '');
  if (!url) return null;
  return { url, token: env.API_TOKEN?.trim() || null };
}

/**
 * Which client an API call is made for, for the API's aggregate counts: the desktop app (its
 * version as it sent it) or the web app's own pages, and the visitor's country.
 */
export interface UpstreamClient {
  kind: 'desktop' | 'web';
  /** Desktop only: `major.minor.patch`; absent when the app sent none. */
  version?: string;
  /** Two capital letters. */
  country?: string;
}

/** The visitor's country as Vercel's edge sees it (`x-vercel-ip-country`), when it is one. */
export function countryFrom(headers: HeaderSource): string | undefined {
  const country = headers.get('x-vercel-ip-country')?.trim().toUpperCase();
  return country && /^[A-Z]{2}$/.test(country) ? country : undefined;
}

/** A desktop call through the gateway: the version its client header names, if readable. */
export function gatewayClient(headers: HeaderSource): UpstreamClient {
  const desktop = parseClientHeader(headers.get(CLIENT_HEADER));
  const country = countryFrom(headers);
  return {
    kind: 'desktop',
    ...(desktop ? { version: desktop.version } : {}),
    ...(country ? { country } : {}),
  };
}

/**
 * Headers of an API call: the gateway token, the visitor's IP (the API rate-limits by it), and
 * for whom the call is made (`client`; never on the cached shared reads, whose headers are part
 * of the cache key).
 */
export function upstreamHeaders(
  config: UpstreamConfig,
  clientIp: string | null,
  json: boolean,
  client?: UpstreamClient,
): Record<string, string> {
  const headers: Record<string, string> = { Accept: 'application/json' };
  if (config.token) headers.Authorization = `Bearer ${config.token}`;
  if (clientIp) headers['X-Client-IP'] = clientIp;
  if (json) headers['Content-Type'] = 'application/json';
  if (client) {
    // Re-serialised from the parsed value: what the caller sent is never passed on as it is.
    headers[CLIENT_HEADER] =
      client.kind === 'web'
        ? WEB_CLIENT_HEADER_VALUE
        : client.version && parseClientHeader(clientHeaderValue('desktop', client.version))
          ? clientHeaderValue('desktop', client.version)
          : UNKNOWN_DESKTOP_HEADER_VALUE;
    if (client.country && /^[A-Z]{2}$/.test(client.country)) {
      headers[CLIENT_COUNTRY_HEADER] = client.country;
    }
  }
  return headers;
}

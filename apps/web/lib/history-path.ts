import { type HistoryPlayer, historyPlayerSchema, riotIdSchema } from '@pick-league/shared';

/**
 * The web app's ranked history URLs: `/history` (the search) and
 * `/history/<platform>/<gameName>-<tagLine>` (a player's page). The last `-` separates the Riot
 * ID's parts: a game name may hold one, a tag line never does (Riot allows letters and digits
 * only), which `parseRiotIdInput` enforces so every page built here parses back to its player.
 */

export const HISTORY_HREF = '/history';

/** `/history/euw1/Fake%20Me-TEST`. */
export function historyHref(player: HistoryPlayer): string {
  const riotId = encodeURIComponent(`${player.gameName}-${player.tagLine}`);
  return `${HISTORY_HREF}/${player.platform.toLowerCase()}/${riotId}`;
}

/** Decodes a path segment that may still be URL-encoded; a malformed escape is kept as typed. */
function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** The player of `/history/<platform>/<riotId>`'s segments, or null when they name none. */
export function parseHistoryPath(platform: string, riotId: string): HistoryPlayer | null {
  const id = decode(riotId);
  const dash = id.lastIndexOf('-');
  if (dash < 0) return null;
  const parsed = historyPlayerSchema.safeParse({
    platform: decode(platform).trim().toUpperCase(),
    gameName: id.slice(0, dash),
    tagLine: id.slice(dash + 1),
  });
  return parsed.success ? parsed.data : null;
}

/** What a pathname under `/history` asks for: the search, a player, or a URL naming no one. */
export type HistoryTarget =
  | { kind: 'search' }
  | { kind: 'player'; player: HistoryPlayer }
  | { kind: 'invalid' };

export function historyTargetOf(pathname: string): HistoryTarget {
  const segments = pathname.split('/').filter(Boolean);
  if (segments[0] !== 'history' || segments.length === 1) return { kind: 'search' };
  const [, platform, riotId] = segments;
  const player =
    segments.length === 3 && platform && riotId ? parseHistoryPath(platform, riotId) : null;
  return player ? { kind: 'player', player } : { kind: 'invalid' };
}

/** `Name#TAG` as the League client writes it; `#` may be the full-width `＃` of East Asian keyboards. */
export function parseRiotIdInput(
  text: string,
): { ok: true; gameName: string; tagLine: string } | { ok: false; message: string } {
  const value = text.trim().replaceAll('＃', '#');
  const hash = value.lastIndexOf('#');
  if (hash < 0) return { ok: false, message: 'Add the tag line: Name#TAG.' };
  const gameName = value.slice(0, hash).trim();
  const tagLine = value.slice(hash + 1).trim();
  if (!gameName) return { ok: false, message: 'Add the name before the #.' };
  if (!tagLine) return { ok: false, message: 'Add the tag line after the #.' };
  if (/[-#\s]/.test(tagLine))
    return { ok: false, message: 'A tag line holds letters and digits only.' };
  const parsed = riotIdSchema.safeParse({ gameName, tagLine });
  if (!parsed.success) return { ok: false, message: 'This is not a Riot ID (Name#TAG).' };
  return { ok: true, ...parsed.data };
}

/** The text of a player's Riot ID, as the search field shows it. */
export function riotIdText(player: { gameName: string; tagLine: string }): string {
  return `${player.gameName}#${player.tagLine}`;
}

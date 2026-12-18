import { type HistoryPlayer, historyPlayerSchema, riotIdSchema } from '@pick-league/shared';

/**
 * The web app's ranked history URLs: `/history` (the search) and
 * `/history/<platform>/<gameName>/<tagLine>` (a player's page), the API's own path: each part of
 * the Riot ID is a segment of its own, URL-encoded, so no character of a name or tag line is
 * ambiguous.
 */

export const HISTORY_HREF = '/history';

/** `/history/EUW1/Fake%20Me/TEST`. */
export function historyHref(player: HistoryPlayer): string {
  const { platform, gameName, tagLine } = player;
  return `${HISTORY_HREF}/${platform}/${encodeURIComponent(gameName)}/${encodeURIComponent(tagLine)}`;
}

/** Decodes a path segment that may still be URL-encoded; a malformed escape is kept as typed. */
function decode(segment: string): string {
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

/** The player of `/history/<platform>/<gameName>/<tagLine>`'s segments, or null when they name none. */
export function parseHistoryPath(
  platform: string,
  gameName: string,
  tagLine: string,
): HistoryPlayer | null {
  const parsed = historyPlayerSchema.safeParse({
    platform: decode(platform).trim().toUpperCase(),
    gameName: decode(gameName),
    tagLine: decode(tagLine),
  });
  return parsed.success ? parsed.data : null;
}

/** What a pathname under `/history` asks for: the search, a player, or a URL naming no one. */
export type HistoryTarget =
  | { kind: 'search' }
  | { kind: 'player'; player: HistoryPlayer }
  | { kind: 'invalid' };

/** `pathname` as the address bar has it: its segments are still URL-encoded. */
export function historyTargetOf(pathname: string): HistoryTarget {
  const segments = pathname.split('/').filter(Boolean);
  if (segments[0] !== 'history' || segments.length === 1) return { kind: 'search' };
  const [, platform, gameName, tagLine] = segments;
  const player =
    segments.length === 4 && platform && gameName && tagLine
      ? parseHistoryPath(platform, gameName, tagLine)
      : null;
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
  const parsed = riotIdSchema.safeParse({ gameName, tagLine });
  if (!parsed.success) return { ok: false, message: 'This is not a Riot ID (Name#TAG).' };
  return { ok: true, ...parsed.data };
}

/** The text of a player's Riot ID, as the search field shows it. */
export function riotIdText(player: { gameName: string; tagLine: string }): string {
  return `${player.gameName}#${player.tagLine}`;
}

/**
 * How long the API's GET answers are reused (seconds), by the server's data cache (`fetch`
 * `next.revalidate`) and by the CDN in front of the gateway (`s-maxage`). The API refreshes its
 * stats hourly and caches its own answers ~10 minutes; static data changes with the patch.
 */
export const REVALIDATE = {
  health: 60,
  statsStatus: 60,
  /**
   * The stats status at the gateway (CDN only): the desktop polls it every 2 s while a refresh
   * runs, to fetch again when it ends.
   */
  statsStatusPolled: 5,
  patches: 3600,
  static: 6 * 3600,
  tierList: 600,
  tierListChampion: 600,
  patchNotes: 600,
  /**
   * The ranked history of an app user (CDN only; the API keeps its answers a minute): short, so
   * that an answer cached before the History tab was reopened does not hide the refresh it asks.
   */
  history: 5,
} as const;

/** Cache tags of the API's GET answers (for `revalidateTag`). */
export const TAGS = {
  health: 'api:health',
  statsStatus: 'api:stats-status',
  patches: 'api:patches',
  static: 'api:static',
  tierList: 'api:tierlist',
  patchNotes: 'api:patch-notes',
  history: 'api:history',
} as const;

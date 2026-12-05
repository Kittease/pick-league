/**
 * Deletes a player's personal data on request: the lists Riot sends every developer when a player
 * asks it to delete their data (Riot API Terms, "General Data Protection Regulation"), or a
 * request sent to the operator directly.
 *
 *   DATABASE_URL=postgres://… bun run apps/api/scripts/delete-players.ts [--apply]
 *     [--file <path>|-] [<puuid>|<PLATFORM:GameName#TAG> ...]
 *
 * Dry run unless `--apply`: prints, per player, what would be deleted or anonymised, table by
 * table, and changes nothing. `--apply` does it, one transaction per player. Output never holds a
 * puuid or a Riot ID in full. Running it again on the same list does nothing more.
 *
 * What it does to one player (puuid P):
 *   - their own data is deleted: the app user (with their rank snapshots and history links), the
 *     lobby lookups they asked, the crawler rows that only describe them;
 *   - their presence in games shared with others is anonymised: P is replaced by one pseudonym
 *     (`deleted-<uuid>`, the same for every row of the run) and their Riot ID by NULL, so the
 *     other players' games, ranked histories and the statistics stay whole.
 *
 * Every column that holds a puuid, a game name or a tag line, and what is done to it. A migration
 * that adds one must add it here (and to IDENTITY_COLUMNS below): the integration test fails on a
 * `puuid`, `game_name`, `tag_line` or `riot_id` column this list does not know.
 *
 *   players.puuid, .game_name, .tag_line   row deleted; a pseudonymous row (no Riot ID, no rank)
 *                                          replaces it while their crawled matches are kept
 *   participants.puuid                     → pseudonym (the match keeps its 10 players); the mastery
 *                                          points the stats use are copied into
 *                                          pre_game_mastery_points first
 *   champion_masteries.puuid               deleted (after that copy)
 *   ladder_entries.puuid                   deleted
 *   outside_masters.puuid                  deleted
 *   player_enrichment_queue.puuid          deleted
 *   listing_skip_misses.puuid              deleted
 *   stats_experience_history.puuid         → pseudonym (deleted when they have no crawled match)
 *   app_users.puuid, .game_name, .tag_line deleted
 *   rank_snapshots.puuid                   deleted (cascade from app_users)
 *   app_user_matches.puuid                 deleted (cascade from app_users)
 *   history_participants.puuid, .game_name, .tag_line
 *                                          games in no other user's history: deleted with the game;
 *                                          the others → pseudonym, names NULL
 *   lobby_lookups.requester, .game_name, .tag_line (and .ip_hash)
 *                                          the lookups they asked (requester P, or their Riot ID
 *                                          before the requester was known): deleted, unless the
 *                                          game is in another user's history (its players are that
 *                                          history's ranks): requester and IP hash NULL, Riot ID
 *                                          replaced by the pseudonym
 *   lobby_players.puuid, .game_name, .tag_line
 *                                          → pseudonym, names NULL (ranks at the game kept, the
 *                                          worker never asked for them again)
 *   history_registrations.game_name, .tag_line (and .ip_hash)
 *                                          the registration requests of their Riot IDs: deleted
 *
 * Not stored, so not handled: accountId (Riot's example identifier in its lists) and the
 * summoner id. Converting an accountId would need a Riot request, which only the worker makes:
 * ask Riot for the puuid, or match by Riot ID.
 *
 * The statistics: no incremental table (0030, 0037) and no stats function reads a puuid, and no
 * match is deleted, so nothing is recomputed and no patch becomes dirty. The materialized views
 * that join on puuid (mastery curve, experience curve, tier list rank) get the same rows at their
 * next refresh, except the tier list's lobby rank: the pseudonym has no rank, so a Master+ player's
 * matches of the patches not frozen count them as unranked from then on (the dry run says how
 * many). Frozen copies hold no puuid and do not change.
 */
import { createDb, type Db, type Queryable } from '@pick-league/db';
import { isPlatform, PLATFORMS, type Platform } from '@pick-league/shared';

/** A query or a fragment of one (postgres.js), built by the pool or the transaction it runs in. */
type Fragment = ReturnType<Db['unsafe']>;

/** Every identity column of the schema, with what the script does to it (see the header). */
export const IDENTITY_COLUMNS: Readonly<Record<string, string>> = {
  'players.puuid': 'deleted (pseudonymous row while matches are kept)',
  'players.game_name': 'deleted',
  'players.tag_line': 'deleted',
  'participants.puuid': 'pseudonym',
  'champion_masteries.puuid': 'deleted',
  'ladder_entries.puuid': 'deleted',
  'outside_masters.puuid': 'deleted',
  'player_enrichment_queue.puuid': 'deleted',
  'listing_skip_misses.puuid': 'deleted',
  'stats_experience_history.puuid': 'pseudonym',
  'app_users.puuid': 'deleted',
  'app_users.game_name': 'deleted',
  'app_users.tag_line': 'deleted',
  'rank_snapshots.puuid': 'deleted (cascade)',
  'app_user_matches.puuid': 'deleted (cascade)',
  'history_participants.puuid': 'pseudonym, or deleted with the game',
  'history_participants.game_name': 'NULL',
  'history_participants.tag_line': 'NULL',
  'lobby_lookups.requester': 'deleted, or NULL',
  'lobby_lookups.game_name': 'deleted, or pseudonym',
  'lobby_lookups.tag_line': 'deleted, or pseudonym',
  'lobby_lookups.ip_hash': 'deleted, or NULL',
  'lobby_players.puuid': 'pseudonym, or deleted with the lookup',
  'lobby_players.game_name': 'NULL',
  'lobby_players.tag_line': 'NULL',
  'history_registrations.game_name': 'deleted',
  'history_registrations.tag_line': 'deleted',
  'history_registrations.ip_hash': 'deleted',
};

export interface RiotId {
  platform: Platform;
  gameName: string;
  tagLine: string;
}

export type Identifier = { kind: 'puuid'; puuid: string } | { kind: 'riotId'; riotId: RiotId };

/**
 * One input line: `PLATFORM:GameName#TAG` is a Riot ID (case is ignored when matching), anything
 * else without blanks or `#` a puuid. Null when it is neither.
 */
export function parseIdentifier(raw: string): Identifier | null {
  const text = raw.trim();
  if (text === '') return null;
  const riot = /^([A-Za-z0-9]+):(.+)#([^#]+)$/.exec(text);
  if (riot) {
    const platform = (riot[1] ?? '').toUpperCase();
    const gameName = (riot[2] ?? '').trim();
    const tagLine = (riot[3] ?? '').trim();
    if (!isPlatform(platform) || gameName === '' || tagLine === '') return null;
    return { kind: 'riotId', riotId: { platform, gameName, tagLine } };
  }
  if (/[\s#]/.test(text)) return null;
  return { kind: 'puuid', puuid: text };
}

/** A short form that does not give the puuid away. */
export const redactPuuid = (puuid: string): string => `${puuid.slice(0, 6)}…`;

/** A short form that does not give the Riot ID away. */
export const redactRiotId = (r: RiotId): string =>
  `${r.platform}:${r.gameName.slice(0, 2)}…#${r.tagLine.slice(0, 1)}…`;

export const redactIdentifier = (id: Identifier): string =>
  id.kind === 'puuid' ? redactPuuid(id.puuid) : redactRiotId(id.riotId);

/** One line of a player's report: rows deleted or anonymised in a table. */
export interface Change {
  table: string;
  action: 'delete' | 'anonymise' | 'create' | 'copy';
  rows: number;
}

/** What is done, or would be done, for one player. */
export interface PlayerReport {
  /** The inputs that led to this player (redacted). */
  inputs: string[];
  /** Redacted puuid, or null for a Riot ID known only from lookups not confirmed yet. */
  puuid: string | null;
  changes: Change[];
  /**
   * Their crawled matches of patches not frozen, when their current solo tier is Master or above:
   * the tier list's lobby rank counts them as unranked once their rank is gone.
   */
  tierListRankMatches: number;
}

export interface DeletionResult {
  applied: boolean;
  players: PlayerReport[];
  /** Inputs that match nothing stored (redacted). */
  unknown: string[];
  /** Riot IDs held by several stored puuids (redacted): left alone, give the puuid instead. */
  ambiguous: string[];
  /** Lines that are neither a puuid nor a Riot ID (redacted to their first characters). */
  invalid: string[];
}

interface Subject {
  puuid: string | null;
  riotIds: RiotId[];
  inputs: string[];
}

/** Every stored puuid that has held this Riot ID (players, app users, lobbies, histories). */
async function puuidsOfRiotId(q: Queryable, r: RiotId): Promise<string[]> {
  const rows = await q<{ puuid: string }[]>`
    SELECT puuid FROM players
    WHERE platform = ${r.platform} AND lower(game_name) = lower(${r.gameName})
      AND lower(tag_line) = lower(${r.tagLine})
    UNION
    SELECT puuid FROM app_users
    WHERE platform = ${r.platform} AND lower(game_name) = lower(${r.gameName})
      AND lower(tag_line) = lower(${r.tagLine})
    UNION
    SELECT puuid FROM lobby_players
    WHERE platform = ${r.platform} AND lower(game_name) = lower(${r.gameName})
      AND lower(tag_line) = lower(${r.tagLine})
    UNION
    SELECT hp.puuid FROM history_participants hp
    JOIN history_matches hm ON hm.match_id = hp.match_id
    WHERE hm.platform = ${r.platform} AND lower(hp.game_name) = lower(${r.gameName})
      AND lower(hp.tag_line) = lower(${r.tagLine})`;
  return rows.map((x) => x.puuid);
}

/** Every Riot ID stored for a puuid: their lookups asked before the puuid was known use it. */
async function riotIdsOfPuuid(q: Queryable, puuid: string): Promise<RiotId[]> {
  return await q<RiotId[]>`
    SELECT DISTINCT platform, game_name AS "gameName", tag_line AS "tagLine" FROM (
      SELECT platform, game_name, tag_line FROM players WHERE puuid = ${puuid}
      UNION ALL
      SELECT platform, game_name, tag_line FROM app_users WHERE puuid = ${puuid}
      UNION ALL
      SELECT platform, game_name, tag_line FROM lobby_players WHERE puuid = ${puuid}
      UNION ALL
      SELECT hm.platform, hp.game_name, hp.tag_line FROM history_participants hp
      JOIN history_matches hm ON hm.match_id = hp.match_id WHERE hp.puuid = ${puuid}
    ) ids
    WHERE game_name IS NOT NULL AND tag_line IS NOT NULL`;
}

/**
 * Lookups asked before their requester was known under one of these Riot IDs, or registration
 * requests of one of them (a Riot ID the History tab asked for, not resolved yet).
 */
async function hasUnconfirmedLookups(q: Queryable, riotIds: readonly RiotId[]): Promise<boolean> {
  if (riotIds.length === 0) return false;
  const [row] = await q<{ n: number }[]>`
    SELECT (SELECT count(*) FROM lobby_lookups l WHERE ${unconfirmedOf(q, riotIds)})::int
      + (SELECT count(*) FROM history_registrations r WHERE ${registrationOf(q, riotIds)})::int AS n`;
  return (row?.n ?? 0) > 0;
}

/** The registration request's Riot ID is one of these (case ignored). */
function registrationOf(q: Queryable, riotIds: readonly RiotId[]): Fragment {
  const platforms = riotIds.map((r) => r.platform);
  const names = riotIds.map((r) => r.gameName.toLowerCase());
  const tags = riotIds.map((r) => r.tagLine.toLowerCase());
  return q`((r.platform::text, lower(r.game_name), lower(r.tag_line)) IN (
    SELECT * FROM unnest(${platforms}::text[], ${names}::text[], ${tags}::text[])))`;
}

/** `l.requester IS NULL` and the lookup's Riot ID is one of these (case ignored). */
function unconfirmedOf(q: Queryable, riotIds: readonly RiotId[]): Fragment {
  const platforms = riotIds.map((r) => r.platform);
  const names = riotIds.map((r) => r.gameName.toLowerCase());
  const tags = riotIds.map((r) => r.tagLine.toLowerCase());
  return q`(l.requester IS NULL AND (l.platform::text, lower(l.game_name), lower(l.tag_line)) IN (
    SELECT * FROM unnest(${platforms}::text[], ${names}::text[], ${tags}::text[])))`;
}

/** Turns the inputs into one subject per player; unknown and ambiguous inputs set aside. */
async function resolve(
  q: Queryable,
  inputs: readonly string[],
): Promise<{ subjects: Subject[]; unknown: string[]; ambiguous: string[]; invalid: string[] }> {
  const byPuuid = new Map<string, Subject>();
  const riotOnly = new Map<string, Subject>();
  const unknown: string[] = [];
  const ambiguous: string[] = [];
  const invalid: string[] = [];
  for (const raw of inputs) {
    const id = parseIdentifier(raw);
    if (!id) {
      invalid.push(`${raw.trim().slice(0, 4)}…`);
      continue;
    }
    const label = redactIdentifier(id);
    let puuid: string | null = null;
    let riotId: RiotId | null = null;
    if (id.kind === 'puuid') {
      puuid = id.puuid;
    } else {
      riotId = id.riotId;
      const found = await puuidsOfRiotId(q, riotId);
      if (found.length > 1) {
        ambiguous.push(label);
        continue;
      }
      puuid = found[0] ?? null;
    }
    if (puuid !== null) {
      const subject = byPuuid.get(puuid) ?? { puuid, riotIds: [], inputs: [] };
      subject.inputs.push(label);
      if (riotId) subject.riotIds.push(riotId);
      byPuuid.set(puuid, subject);
    } else if (riotId) {
      const key = `${riotId.platform}:${riotId.gameName}#${riotId.tagLine}`.toLowerCase();
      const subject = riotOnly.get(key) ?? { puuid: null, riotIds: [riotId], inputs: [] };
      subject.inputs.push(label);
      riotOnly.set(key, subject);
    }
  }
  const subjects: Subject[] = [];
  for (const s of byPuuid.values()) {
    const puuid = s.puuid as string;
    s.riotIds.push(...(await riotIdsOfPuuid(q, puuid)));
    if (await isStored(q, puuid, s.riotIds)) subjects.push(s);
    else unknown.push(...s.inputs);
  }
  for (const s of riotOnly.values()) {
    if (await hasUnconfirmedLookups(q, s.riotIds)) subjects.push(s);
    else unknown.push(...s.inputs);
  }
  return { subjects, unknown, ambiguous, invalid };
}

/** Whether anything at all is stored for the puuid (every identity column of the header). */
async function isStored(q: Queryable, puuid: string, riotIds: readonly RiotId[]): Promise<boolean> {
  const [row] = await q<{ found: boolean }[]>`
    SELECT EXISTS (SELECT 1 FROM players WHERE puuid = ${puuid})
        OR EXISTS (SELECT 1 FROM participants WHERE puuid = ${puuid})
        OR EXISTS (SELECT 1 FROM listing_skip_misses WHERE puuid = ${puuid})
        OR EXISTS (SELECT 1 FROM stats_experience_history WHERE puuid = ${puuid})
        OR EXISTS (SELECT 1 FROM app_users WHERE puuid = ${puuid})
        OR EXISTS (SELECT 1 FROM history_participants WHERE puuid = ${puuid})
        OR EXISTS (SELECT 1 FROM lobby_lookups WHERE requester = ${puuid})
        OR EXISTS (SELECT 1 FROM lobby_players WHERE puuid = ${puuid}) AS found`;
  return row?.found === true || (await hasUnconfirmedLookups(q, riotIds));
}

/**
 * The statements for one subject. Each step has a count (dry run) and a change (apply) built
 * from the same conditions; run in this order, the counts of a dry run are the rows the apply
 * changes. Later conditions read the state the earlier steps leave (the history games deleted
 * before the lookups are chosen), and are written so that they hold before those steps too.
 */
interface Step {
  table: string;
  action: Change['action'];
  count: (q: Queryable) => Promise<number>;
  /** Absent: the rows go by cascade with a later step (counted before it runs). */
  apply?: (q: Queryable) => Promise<number>;
}

const countOf = async (query: Fragment): Promise<number> => {
  const [row] = (await query) as unknown as { n: number }[];
  return row?.n ?? 0;
};
const changed = async (query: Fragment): Promise<number> => (await query).count;

function stepsFor(subject: Subject, pseudonym: string): Step[] {
  const P = subject.puuid;
  const steps: Step[] = [];
  if (P !== null) {
    // Their crawled matches stay whole: the pseudonym replaces them, with the data the statistics
    // read through the puuid. The mastery curve reads the points of a mastery row fetched before
    // the game when the participant has none of its own (0038): they are copied first, the way
    // the match insert does, so that the rows can go.
    steps.push({
      table: 'participants.pre_game_mastery_points',
      action: 'copy',
      count: (q) =>
        countOf(q`
          SELECT count(*)::int AS n FROM participants p
          JOIN matches m ON m.id = p.match_id
          JOIN champion_masteries cm ON cm.puuid = p.puuid AND cm.champion_id = p.champion_id
          WHERE p.puuid = ${P} AND p.pre_game_mastery_points IS NULL
            AND cm.last_played_at < m.started_at`),
      apply: (q) =>
        changed(q`
          UPDATE participants p SET pre_game_mastery_points = cm.points
          FROM matches m, champion_masteries cm
          WHERE p.puuid = ${P} AND m.id = p.match_id AND p.pre_game_mastery_points IS NULL
            AND cm.puuid = p.puuid AND cm.champion_id = p.champion_id
            AND cm.last_played_at < m.started_at`),
    });
    // A pseudonymous player for the foreign key of participants: no Riot ID, no rank. The
    // experience curve only counts listed players (matches_synced_until set), so that is kept;
    // nothing in the worker picks a player by it alone (listings follow ladder_entries and
    // outside_masters, which the pseudonym never has).
    steps.push({
      table: 'players (pseudonym)',
      action: 'create',
      count: (q) =>
        countOf(q`
          SELECT count(*)::int AS n FROM players pl
          WHERE pl.puuid = ${P} AND EXISTS (SELECT 1 FROM participants p WHERE p.puuid = ${P})`),
      apply: (q) =>
        changed(q`
          INSERT INTO players (puuid, platform, matches_synced_until, last_seen_in_match_at)
          SELECT ${pseudonym}, pl.platform, pl.matches_synced_until, pl.last_seen_in_match_at
          FROM players pl
          WHERE pl.puuid = ${P} AND EXISTS (SELECT 1 FROM participants p WHERE p.puuid = ${P})`),
    });
    steps.push({
      table: 'participants',
      action: 'anonymise',
      count: (q) => countOf(q`SELECT count(*)::int AS n FROM participants WHERE puuid = ${P}`),
      apply: (q) => changed(q`UPDATE participants SET puuid = ${pseudonym} WHERE puuid = ${P}`),
    });
    // The frozen patch's games in the experience windows of their later games: the same player
    // under the pseudonym. Without a crawled match left they count in no window.
    steps.push({
      table: 'stats_experience_history',
      action: 'anonymise',
      count: (q) =>
        countOf(q`
          SELECT count(*)::int AS n FROM stats_experience_history
          WHERE puuid = ${P} AND EXISTS (SELECT 1 FROM participants p WHERE p.puuid IN (${P}, ${pseudonym}))`),
      apply: (q) =>
        changed(q`
          UPDATE stats_experience_history SET puuid = ${pseudonym}
          WHERE puuid = ${P} AND EXISTS (SELECT 1 FROM participants p WHERE p.puuid = ${pseudonym})`),
    });
    steps.push({
      table: 'stats_experience_history',
      action: 'delete',
      count: (q) =>
        countOf(q`
          SELECT count(*)::int AS n FROM stats_experience_history
          WHERE puuid = ${P} AND NOT EXISTS (SELECT 1 FROM participants p WHERE p.puuid IN (${P}, ${pseudonym}))`),
      apply: (q) => changed(q`DELETE FROM stats_experience_history WHERE puuid = ${P}`),
    });
    for (const table of [
      'ladder_entries',
      'outside_masters',
      'player_enrichment_queue',
      'champion_masteries',
      'listing_skip_misses',
      'players',
    ] as const) {
      steps.push({
        table,
        action: 'delete',
        count: (q) => countOf(q`SELECT count(*)::int AS n FROM ${q(table)} WHERE puuid = ${P}`),
        apply: (q) => changed(q`DELETE FROM ${q(table)} WHERE puuid = ${P}`),
      });
    }

    for (const table of ['rank_snapshots', 'app_user_matches'] as const) {
      steps.push({
        table,
        action: 'delete',
        count: (q) => countOf(q`SELECT count(*)::int AS n FROM ${q(table)} WHERE puuid = ${P}`),
      });
    }
    steps.push({
      table: 'app_users',
      action: 'delete',
      count: (q) => countOf(q`SELECT count(*)::int AS n FROM app_users WHERE puuid = ${P}`),
      apply: (q) => changed(q`DELETE FROM app_users WHERE puuid = ${P}`),
    });
    // Ranked histories. A game in no other user's history was only kept for theirs: it goes.
    const orphanGame = (q: Queryable) => q`
      EXISTS (SELECT 1 FROM history_participants hp WHERE hp.match_id = hm.match_id AND hp.puuid = ${P})
      AND NOT EXISTS (
        SELECT 1 FROM app_user_matches u WHERE u.match_id = hm.match_id AND u.puuid <> ${P})`;
    steps.push({
      table: 'history_participants (with their game)',
      action: 'delete',
      count: (q) =>
        countOf(q`
          SELECT count(*)::int AS n FROM history_participants x
          JOIN history_matches hm ON hm.match_id = x.match_id WHERE ${orphanGame(q)}`),
    });
    steps.push({
      table: 'history_matches',
      action: 'delete',
      count: (q) =>
        countOf(q`SELECT count(*)::int AS n FROM history_matches hm WHERE ${orphanGame(q)}`),
      apply: (q) => changed(q`DELETE FROM history_matches hm WHERE ${orphanGame(q)}`),
    });
    steps.push({
      table: 'history_participants',
      action: 'anonymise',
      count: (q) =>
        countOf(q`
          SELECT count(*)::int AS n FROM history_participants x
          JOIN history_matches hm ON hm.match_id = x.match_id
          WHERE x.puuid = ${P} AND NOT (${orphanGame(q)})`),
      apply: (q) =>
        changed(q`
          UPDATE history_participants SET puuid = ${pseudonym}, game_name = NULL, tag_line = NULL
          WHERE puuid = ${P}`),
    });
  }

  // Lobby lookups they asked. One whose game stays in another user's history is kept, without
  // anything of theirs: its players are the ranks that history shows. (Only a found or done
  // lookup has players; a pending one would be worked on again under the pseudonym.)
  const theirs = (q: Queryable) =>
    subject.riotIds.length > 0
      ? q`(l.requester = ${P} OR ${unconfirmedOf(q, subject.riotIds)})`
      : q`l.requester = ${P}`;
  const keptGame = (q: Queryable) => q`
    l.status IN ('found', 'done') AND EXISTS (
      SELECT 1 FROM history_matches hm
      WHERE hm.platform = l.platform AND hm.game_id = l.game_id
        AND ${
          P === null
            ? q`true`
            : q`NOT (EXISTS (SELECT 1 FROM history_participants hp WHERE hp.match_id = hm.match_id AND hp.puuid = ${P})
          AND NOT EXISTS (SELECT 1 FROM app_user_matches u WHERE u.match_id = hm.match_id AND u.puuid <> ${P}))`
        })`;
  steps.push({
    table: 'lobby_lookups',
    action: 'anonymise',
    count: (q) =>
      countOf(
        q`SELECT count(*)::int AS n FROM lobby_lookups l WHERE ${theirs(q)} AND ${keptGame(q)}`,
      ),
    apply: (q) =>
      changed(q`
        UPDATE lobby_lookups l SET requester = NULL, game_name = ${pseudonym},
          tag_line = 'deleted', ip_hash = NULL, last_error = NULL
        WHERE ${theirs(q)} AND ${keptGame(q)}`),
  });
  steps.push({
    table: 'lobby_players (with their lookup)',
    action: 'delete',
    count: (q) =>
      countOf(q`
        SELECT count(*)::int AS n FROM lobby_players lp
        JOIN lobby_lookups l ON l.platform = lp.platform AND l.game_id = lp.game_id
        WHERE ${theirs(q)} AND NOT (${keptGame(q)})`),
  });
  steps.push({
    table: 'lobby_lookups',
    action: 'delete',
    count: (q) =>
      countOf(
        q`SELECT count(*)::int AS n FROM lobby_lookups l WHERE ${theirs(q)} AND NOT (${keptGame(q)})`,
      ),
    apply: (q) =>
      changed(q`DELETE FROM lobby_lookups l WHERE ${theirs(q)} AND NOT (${keptGame(q)})`),
  });
  if (subject.riotIds.length > 0) {
    steps.push({
      table: 'history_registrations',
      action: 'delete',
      count: (q) =>
        countOf(
          q`SELECT count(*)::int AS n FROM history_registrations r WHERE ${registrationOf(q, subject.riotIds)}`,
        ),
      apply: (q) =>
        changed(q`DELETE FROM history_registrations r WHERE ${registrationOf(q, subject.riotIds)}`),
    });
  }
  if (P !== null) {
    // Their row in the other lobbies: the rank at the game stays, the worker must not ask Riot for
    // the pseudonym's (an unread rank is marked refused, a game-end check is dropped).
    steps.push({
      table: 'lobby_players',
      action: 'anonymise',
      count: (q) =>
        countOf(q`
          SELECT count(*)::int AS n FROM lobby_players lp
          JOIN lobby_lookups l ON l.platform = lp.platform AND l.game_id = lp.game_id
          WHERE lp.puuid = ${P} AND NOT (${theirs(q)} AND NOT (${keptGame(q)}))`),
      apply: (q) =>
        changed(q`
          UPDATE lobby_players SET puuid = ${pseudonym}, game_name = NULL, tag_line = NULL,
            rank_failed = rank_failed OR fetched_at IS NULL, fetched_at = COALESCE(fetched_at, now()),
            end_requested_at = NULL, next_end_check_at = NULL
          WHERE puuid = ${P}`),
    });
  }
  return steps;
}

/** Master+ players: their crawled matches of patches not frozen (see PlayerReport). */
async function tierListRankMatches(q: Queryable, puuid: string | null): Promise<number> {
  if (puuid === null) return 0;
  return countOf(q`
    SELECT count(*)::int AS n FROM participants p
    JOIN players pl ON pl.puuid = p.puuid
    JOIN matches m ON m.id = p.match_id
    JOIN patches pa ON pa.id = m.patch
    WHERE p.puuid = ${puuid} AND pl.solo_tier >= 'MASTER' AND pa.frozen_at IS NULL`);
}

/**
 * Deletes (with `apply`) or counts (without) the data of the players the inputs name. Each
 * player is one transaction; the dry run only reads.
 */
export async function deletePlayers(
  db: Db,
  inputs: readonly string[],
  options: { apply: boolean },
): Promise<DeletionResult> {
  const { subjects, unknown, ambiguous, invalid } = await resolve(db, inputs);
  const players: PlayerReport[] = [];
  for (const subject of subjects) {
    const pseudonym = `deleted-${crypto.randomUUID()}`;
    const run = async (q: Queryable): Promise<PlayerReport> => {
      const tierList = await tierListRankMatches(q, subject.puuid);
      const changes: Change[] = [];
      for (const step of stepsFor(subject, pseudonym)) {
        const rows = options.apply && step.apply ? await step.apply(q) : await step.count(q);
        if (rows > 0) changes.push({ table: step.table, action: step.action, rows });
      }
      return {
        inputs: subject.inputs,
        puuid: subject.puuid === null ? null : redactPuuid(subject.puuid),
        changes,
        tierListRankMatches: tierList,
      };
    };
    if (options.apply) {
      players.push(
        await db.begin(async (tx) => {
          // Fail rather than hold up the worker's match inserts behind a long wait.
          await tx`SET LOCAL lock_timeout = '30s'`;
          // A match insert of this player waits until the end (it locks players rows the same way).
          if (subject.puuid !== null) {
            await tx`SELECT 1 FROM players WHERE puuid = ${subject.puuid} FOR UPDATE`;
          }
          return run(tx);
        }),
      );
    } else {
      players.push(await run(db));
    }
  }
  return { applied: options.apply, players, unknown, ambiguous, invalid };
}

/** The report, as printed: never a full puuid or Riot ID. */
export function formatResult(result: DeletionResult): string {
  const lines: string[] = [];
  for (const p of result.players) {
    lines.push(
      `${p.inputs.join(', ')}  (puuid ${p.puuid ?? 'not known: unconfirmed lookups only'})`,
    );
    for (const c of p.changes) {
      lines.push(`  ${c.table.padEnd(42)} ${c.action.padEnd(9)} ${String(c.rows).padStart(7)}`);
    }
    if (p.tierListRankMatches > 0) {
      lines.push(
        `  note: Master+ now; ${p.tierListRankMatches} crawled matches of patches not frozen will count them as unranked in the tier list's lobby rank`,
      );
    }
  }
  for (const u of result.unknown) lines.push(`not found: ${u}`);
  for (const a of result.ambiguous) {
    lines.push(`ambiguous: ${a} is held by several stored puuids; left alone, give the puuid`);
  }
  for (const i of result.invalid) lines.push(`invalid input: ${i}`);
  lines.push(
    `${result.players.length} player(s), ${result.unknown.length} not found, ${result.ambiguous.length} ambiguous, ${result.invalid.length} invalid.`,
  );
  lines.push(
    result.applied
      ? 'Applied.'
      : 'Dry run: nothing changed. Run again with --apply to delete and anonymise.',
  );
  return lines.join('\n');
}

const USAGE = `usage: delete-players.ts [--apply] [--file <path>|-] [<puuid>|<PLATFORM:GameName#TAG> ...]

Deletes the personal data of players (a deletion request: Riot's list, or one sent to the
operator). Dry run unless --apply; one transaction per player with --apply.

  <puuid>                 a Riot API puuid, as Riot's deletion lists give them
  PLATFORM:GameName#TAG   a Riot ID (${PLATFORMS.join(', ')}), case ignored, matched against the
                          stored Riot IDs (crawled players, app users, lobbies, ranked histories)
  --file <path>           one identifier per line (blank lines and lines starting with # skipped);
                          - reads standard input
  --apply                 delete and anonymise (default: print what would change)

accountId and summoner ids are not stored anywhere, so they cannot be matched: converting them
needs a Riot request, which only the worker makes. Ask for the puuid or the Riot ID instead.
Output never holds a puuid or a Riot ID in full.`;

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  let apply = false;
  const inputs: string[] = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] as string;
    if (arg === '--help' || arg === '-h') {
      console.log(USAGE);
      return;
    }
    if (arg === '--apply') {
      apply = true;
    } else if (arg === '--file') {
      const path = args[++i];
      if (!path) {
        console.error(USAGE);
        process.exit(1);
      }
      const text = path === '-' ? await Bun.stdin.text() : await Bun.file(path).text();
      for (const line of text.split('\n')) {
        if (line.trim() !== '' && !line.trim().startsWith('#')) inputs.push(line);
      }
    } else if (arg.startsWith('--')) {
      console.error(USAGE);
      process.exit(1);
    } else {
      inputs.push(arg);
    }
  }
  if (inputs.length === 0) {
    console.error(USAGE);
    process.exit(1);
  }
  const url = process.env.DATABASE_URL;
  if (!url) {
    console.error('DATABASE_URL is not set');
    process.exit(1);
  }
  const db = createDb(url, { max: 1 });
  try {
    console.log(formatResult(await deletePlayers(db, inputs, { apply })));
  } finally {
    await db.end();
  }
}

if (import.meta.main) await main();

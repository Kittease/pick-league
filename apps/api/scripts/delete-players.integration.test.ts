/**
 * The player data deletion script against a real Postgres: one player present everywhere (crawled
 * matches, ladder, masteries, app user with snapshots, lobby lookups, a ranked-history game shared
 * with another app user) is deleted and anonymised, and nothing else changes: the other players'
 * rows, the matches' ten players, the statistics, the other user's history.
 * Needs DATABASE_URL_TEST; uses its own database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDb, type Db, listHistoryParticipants, upsertPatchStaticData } from '@pick-league/db';
import {
  refreshStats,
  STATS_AGGREGATE_TABLES,
  STATS_FROZEN_VIEWS,
  STATS_INCREMENTAL_TABLES,
} from '../src/stats/refresh.ts';
import { resetApiTestDb, seedSyntheticPatch, withDatabase } from '../src/testing/seed.ts';
import { syntheticStaticData } from '../src/testing/synthetic.ts';
import { type DeletionResult, deletePlayers, IDENTITY_COLUMNS } from './delete-players.ts';

const BASE = process.env.DATABASE_URL_TEST;
const URL_ = BASE ? withDatabase(BASE, 'pickleague_api_delete_players_test') : undefined;

const PREV = '15.21';
const CUR = '15.22';
const NAME = 'Fake Deleted';
const TAG = 'GONE1';
const OTHER = 'fake-other-app-user';
const SHARED_GAME = 9_000_001; // in both users' histories
const OWN_GAME = 9_000_002; // in the deleted user's history only
const UNCONFIRMED_GAME = 9_000_003;
const OTHERS_LOBBY = 9_000_004; // asked by the other user, the deleted player in it

/** Every served statistic, the aggregate tables and the incremental tables. */
const STATS = [
  ...STATS_FROZEN_VIEWS,
  ...STATS_AGGREGATE_TABLES,
  'stats_choices',
  'stats_champion_lane_phase',
  ...STATS_INCREMENTAL_TABLES,
];

async function checksum(q: Db, relation: string): Promise<string> {
  const [row] = await q.unsafe<{ rows: number; sum: string }[]>(
    `SELECT count(*)::int AS rows, COALESCE(sum(hashtextextended(t::text, 0)), 0)::text AS sum
     FROM "${relation}" t`,
  );
  return `${row?.rows}:${row?.sum}`;
}

async function checksums(q: Db, relations: readonly string[]): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const r of relations) out[r] = await checksum(q, r);
  return out;
}

/** Every table and materialized view of the schema. */
async function allRelations(q: Db): Promise<string[]> {
  const rows = await q<{ relname: string }[]>`
    SELECT c.relname FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relkind IN ('r', 'm', 'p') ORDER BY 1`;
  return rows.map((r) => r.relname);
}

describe.skipIf(!URL_)('delete-players (Postgres)', () => {
  let db: Db;
  let target: string;
  let targetMatches: string[];
  let otherParticipantsBefore: string;
  let statsBefore: Record<string, string>;
  let dryRun: DeletionResult;
  const inputs = () => [
    target,
    `EUW1:${NAME.toUpperCase()}#${TAG.toLowerCase()}`, // the same player, by Riot ID
    'test-puuid-unknown',
    'EUW1:Nobody Here#NONE',
    'EUW1:Synthetic 3#SYN', // held by many synthetic players
  ];

  beforeAll(async () => {
    await resetApiTestDb(URL_);
    db = createDb(URL_ as string, { max: 4 });
    await upsertPatchStaticData(db, syntheticStaticData(PREV));
    await seedSyntheticPatch(db, { patch: CUR, count: 80, seed: 11, idPrefix: 'SYN_DEL' });

    // The deleted player: a MIDDLE player of an EUW1 match, who plays their champion in three
    // more matches (their experience windows count the earlier ones).
    const [first] = await db<{ puuid: string; champion_id: number }[]>`
      SELECT p.puuid, p.champion_id FROM participants p JOIN matches m ON m.id = p.match_id
      WHERE m.platform = 'EUW1' AND NOT m.is_remake AND p.position = 'MIDDLE'
      ORDER BY m.started_at LIMIT 1`;
    if (!first) throw new Error('no EUW1 match');
    target = first.puuid;
    const more = await db<{ match_id: string; participant_id: number }[]>`
      SELECT DISTINCT ON (p.match_id) p.match_id, p.participant_id
      FROM participants p JOIN matches m ON m.id = p.match_id
      WHERE NOT m.is_remake AND p.position = 'MIDDLE' AND p.puuid <> ${target}
        AND NOT EXISTS (SELECT 1 FROM participants o
                        WHERE o.match_id = p.match_id AND o.champion_id = ${first.champion_id})
      ORDER BY p.match_id LIMIT 3`;
    expect(more).toHaveLength(3);
    for (const m of more) {
      await db`
        UPDATE participants SET puuid = ${target}, champion_id = ${first.champion_id}
        WHERE match_id = ${m.match_id} AND participant_id = ${m.participant_id}`;
    }
    targetMatches = (
      await db<{ match_id: string }[]>`SELECT match_id FROM participants WHERE puuid = ${target}`
    ).map((r) => r.match_id);
    expect(targetMatches).toHaveLength(4);

    await db`
      UPDATE players SET game_name = ${NAME}, tag_line = ${TAG}, solo_tier = 'DIAMOND',
        solo_division = 1, solo_lp = 50, matches_synced_until = now(), rank_refreshed_at = now()
      WHERE puuid = ${target}`;
    // Masteries fetched before the games, for everyone: the mastery curve reads them.
    await db`
      INSERT INTO champion_masteries (puuid, champion_id, level, points, last_played_at)
      SELECT DISTINCT ON (p.puuid, p.champion_id) p.puuid, p.champion_id, 5,
             abs(hashtext('points' || p.puuid)) % 700000, timestamptz '2020-01-01'
      FROM participants p`;
    await db`
      INSERT INTO champion_masteries (puuid, champion_id, level, points, last_played_at)
      VALUES (${target}, 999, 7, 1000000, timestamptz '2020-01-01')`;
    await db`
      INSERT INTO ladder_entries (puuid, platform, tier, division, league_points, wins, losses, updated_at)
      VALUES (${target}, 'EUW1', 'DIAMOND', 1, 50, 100, 90, now())`;
    await db`INSERT INTO outside_masters (puuid, platform) VALUES (${target}, 'EUW1')`;
    await db`INSERT INTO player_enrichment_queue (puuid, platform) VALUES (${target}, 'EUW1')`;
    await db`
      INSERT INTO listing_skip_misses (puuid, platform, checked_at, listed_snapshot_at,
        snapshot_at, expected, stored, new_match_ids)
      VALUES (${target}, 'EUW1', now(), now(), now(), 1, 0, ${targetMatches}::text[])`;
    // Games of a frozen patch in the windows of their crawled games.
    await db`
      INSERT INTO stats_experience_history (patch, puuid, champion_id, started_at)
      VALUES (${PREV}, ${target}, ${first.champion_id}, timestamptz '2026-10-28'),
             (${PREV}, ${target}, ${first.champion_id}, timestamptz '2026-10-29')`;

    // App users: the deleted player and another one, with rank snapshots.
    for (const [puuid, name, tag] of [
      [target, NAME, TAG],
      [OTHER, 'Fake Other', 'OTHR'],
    ] as const) {
      await db`
        INSERT INTO app_users (puuid, platform, game_name, tag_line)
        VALUES (${puuid}, 'EUW1', ${name}, ${tag})`;
      await db`
        INSERT INTO rank_snapshots (puuid, queue, taken_at, tier, division, lp, wins, losses, source)
        VALUES (${puuid}, 420, now() - interval '1 day', 'DIAMOND', 2, 10, 50, 40, 'poll'),
               (${puuid}, 420, now(), 'DIAMOND', 1, 5, 51, 40, 'game_end')`;
    }

    // Ranked histories: a game both played, a game only the deleted player's.
    const historyGame = async (gameId: number, users: readonly string[]) => {
      const matchId = `EUW1_${gameId}`;
      await db`
        INSERT INTO history_matches (match_id, platform, game_id, queue_id, started_at, duration_s,
          game_version, remake)
        VALUES (${matchId}, 'EUW1', ${gameId}, 420, now() - interval '2 hours', 1800, '15.22.1', false)`;
      const puuids = [
        target,
        `fake-hist-${gameId}-2`,
        `fake-hist-${gameId}-3`,
        `fake-hist-${gameId}-4`,
        `fake-hist-${gameId}-5`,
        users.includes(OTHER) ? OTHER : `fake-hist-${gameId}-6`,
        `fake-hist-${gameId}-7`,
        `fake-hist-${gameId}-8`,
        `fake-hist-${gameId}-9`,
        `fake-hist-${gameId}-10`,
      ];
      for (const [i, puuid] of puuids.entries()) {
        const id = i + 1;
        const name = puuid === target ? NAME : puuid === OTHER ? 'Fake Other' : `Fake Hist ${id}`;
        const tag = puuid === target ? TAG : 'HIST';
        await db`
          INSERT INTO history_participants (match_id, participant_id, puuid, game_name, tag_line,
            team_id, win, champion_id, champ_level, spell1_id, spell2_id, items, kills, deaths,
            assists, damage_to_champions, gold_earned, cs, vision_score, wards_placed, wards_killed,
            control_wards_placed)
          VALUES (${matchId}, ${id}, ${puuid}, ${name}, ${tag}, ${id <= 5 ? 100 : 200}, ${id <= 5},
            ${id}, 15, 4, 14, ${[3006, 0, 0, 0, 0, 0, 3340]}::smallint[], 3, 2, 5, 15000, 11000,
            180, 20, 8, 3, 2)`;
      }
      for (const user of users) {
        await db`INSERT INTO app_user_matches (puuid, match_id) VALUES (${user}, ${matchId})`;
      }
      return puuids;
    };
    const lookup = async (
      gameId: number,
      requester: string | null,
      name: string,
      tag: string,
      status: string,
    ) => {
      await db`
        INSERT INTO lobby_lookups (platform, game_id, game_name, tag_line, requester, ip_hash,
          queue_id, status)
        VALUES ('EUW1', ${gameId}, ${name}, ${tag}, ${requester}, 'fake-ip-hash', 420, ${status})`;
    };
    const lobbyPlayers = async (gameId: number, puuids: readonly string[], read: boolean) => {
      for (const [i, puuid] of puuids.entries()) {
        await db`
          INSERT INTO lobby_players (platform, game_id, puuid, team_id, champion_id, game_name,
            tag_line, solo_tier, solo_division, solo_lp, solo_wins, solo_losses, fetched_at)
          VALUES ('EUW1', ${gameId}, ${puuid}, ${i < 5 ? 100 : 200}, ${i + 1},
            ${puuid === target ? NAME : 'Fake Lobby'}, ${puuid === target ? TAG : 'LOBY'},
            'DIAMOND', 2, 30, 60, 50, ${read ? new Date() : null})`;
      }
    };
    const shared = await historyGame(SHARED_GAME, [target, OTHER]);
    const own = await historyGame(OWN_GAME, [target]);
    await lookup(SHARED_GAME, target, NAME, TAG, 'done');
    await lobbyPlayers(SHARED_GAME, shared, true);
    await lookup(OWN_GAME, target, NAME, TAG, 'done');
    await lobbyPlayers(OWN_GAME, own, true);
    // Asked under their Riot ID before the requester was known, another spelling.
    await lookup(UNCONFIRMED_GAME, null, NAME.toLowerCase(), TAG.toLowerCase(), 'failed');
    await lookup(OTHERS_LOBBY, OTHER, 'Fake Other', 'OTHR', 'found');
    // Registered from the History tab too (another spelling), and the other user.
    await db`
      INSERT INTO history_registrations (platform, game_name, tag_line, ip_hash, status)
      VALUES ('EUW1', ${NAME.toUpperCase()}, ${TAG}, 'fake-ip-hash', 'registered'),
             ('EUW1', 'Fake Other', 'OTHR', 'fake-ip-hash', 'registered')`;
    await lobbyPlayers(
      OTHERS_LOBBY,
      [OTHER, target, ...Array.from({ length: 8 }, (_, i) => `fake-lobby-${i}`)],
      false,
    );

    await refreshStats(db, { force: true, freezeAfterHours: null });
    statsBefore = await checksums(db, STATS);
    // Only the other players' rows: the deleted player's change (puuid, mastery points).
    const [others] = await db<{ sum: string }[]>`
      SELECT count(*)::text || ':' || sum(hashtextextended(p::text, 0))::text AS sum
      FROM participants p WHERE puuid <> ${target}`;
    otherParticipantsBefore = others?.sum ?? '';
  }, 180_000);

  afterAll(async () => {
    await db?.end();
  });

  test('the script knows every identity column of the schema', async () => {
    const rows = await db<{ col: string }[]>`
      SELECT c.relname || '.' || a.attname AS col
      FROM pg_attribute a
      JOIN pg_class c ON c.oid = a.attrelid
      JOIN pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relkind IN ('r', 'm', 'p') AND a.attnum > 0
        AND NOT a.attisdropped
        AND (a.attname IN ('puuid', 'game_name', 'tag_line', 'riot_id') OR a.attname LIKE '%puuid%')
      ORDER BY 1`;
    const found = rows.map((r) => r.col);
    const unknown = found.filter((col) => !(col in IDENTITY_COLUMNS));
    expect(unknown).toEqual([]);
    // And no stale entry: each listed column exists.
    const [stale] = await db<{ missing: string[] }[]>`
      SELECT coalesce(array_agg(col), '{}') AS missing FROM unnest(${Object.keys(IDENTITY_COLUMNS)}::text[]) col
      WHERE NOT EXISTS (
        SELECT 1 FROM information_schema.columns ic
        WHERE ic.table_schema = 'public' AND ic.table_name || '.' || ic.column_name = col)`;
    expect(stale?.missing).toEqual([]);
  });

  test('the fixture reaches the statistics that join on the puuid', async () => {
    const [row] = await db<{ experience: number; mastery: number }[]>`
      SELECT
        (SELECT count(*)::int FROM stats_champion_experience WHERE patch = ${CUR} AND bucket > 0) AS experience,
        (SELECT count(*)::int FROM participants WHERE puuid = ${target} AND pre_game_mastery_points IS NULL) AS mastery`;
    expect(row?.experience).toBeGreaterThan(0);
    expect(row?.mastery).toBe(4); // counted through the current mastery row only
  });

  test('a dry run reports and changes nothing', async () => {
    const relations = await allRelations(db);
    const before = await checksums(db, relations);
    dryRun = await deletePlayers(db, inputs(), { apply: false });
    expect(await checksums(db, relations)).toEqual(before);

    expect(dryRun.players).toHaveLength(1);
    const [player] = dryRun.players;
    expect(player?.inputs).toHaveLength(2);
    const rows = Object.fromEntries(
      (player?.changes ?? []).map((c) => [`${c.action} ${c.table}`, c.rows]),
    );
    expect(rows).toEqual({
      'copy participants.pre_game_mastery_points': 4,
      'create players (pseudonym)': 1,
      'anonymise participants': 4,
      'anonymise stats_experience_history': 2,
      'delete ladder_entries': 1,
      'delete outside_masters': 1,
      'delete player_enrichment_queue': 1,
      'delete champion_masteries': 2,
      'delete listing_skip_misses': 1,
      'delete players': 1,
      'delete app_user_matches': 2,
      'delete rank_snapshots': 2,
      'delete app_users': 1,
      'delete history_participants (with their game)': 10,
      'delete history_matches': 1,
      'anonymise history_participants': 1,
      'anonymise lobby_lookups': 1,
      'delete lobby_players (with their lookup)': 10,
      'delete lobby_lookups': 2,
      'delete history_registrations': 1,
      'anonymise lobby_players': 2,
    });
    expect(dryRun.unknown).toHaveLength(2);
    expect(dryRun.ambiguous).toHaveLength(1);
  });

  test('the command line prints only counts and redacted identifiers', async () => {
    const proc = Bun.spawn(
      [process.execPath, 'run', `${import.meta.dir}/delete-players.ts`, ...inputs()],
      { env: { ...process.env, DATABASE_URL: URL_ }, stdout: 'pipe', stderr: 'pipe' },
    );
    const out = await new Response(proc.stdout).text();
    expect(await proc.exited).toBe(0);
    expect(out).toContain('Dry run: nothing changed');
    expect(out).toContain('not found:');
    expect(out).toContain('ambiguous:');
    for (const secret of [
      target,
      NAME,
      NAME.toUpperCase(),
      TAG,
      'test-puuid-unknown',
      'Nobody Here',
      'Synthetic 3',
    ]) {
      expect(out).not.toContain(secret);
    }
  });

  test('--apply deletes and anonymises what the dry run said', async () => {
    const applied = await deletePlayers(db, inputs(), { apply: true });
    expect(applied.players.map((p) => p.changes)).toEqual(dryRun.players.map((p) => p.changes));
    expect(applied.unknown).toEqual(dryRun.unknown);
  }, 60_000);

  test('no row anywhere holds the puuid or the Riot ID', async () => {
    const left: string[] = [];
    for (const relation of await allRelations(db)) {
      const [row] = await db.unsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM "${relation}" t
         WHERE strpos(t::text, $1) > 0 OR strpos(lower(t::text), lower($2)) > 0`,
        [target, NAME],
      );
      if ((row?.n ?? 0) > 0) left.push(relation);
    }
    expect(left).toEqual([]);
  });

  test('the matches keep their ten players and the other players their rows', async () => {
    const counts = await db<{ match_id: string; n: number; anonymous: number }[]>`
      SELECT match_id, count(*)::int AS n, count(*) FILTER (WHERE puuid LIKE 'deleted-%')::int AS anonymous
      FROM participants WHERE match_id = ANY(${targetMatches}::text[]) GROUP BY match_id`;
    expect(counts).toHaveLength(4);
    for (const c of counts) expect([c.n, c.anonymous]).toEqual([10, 1]);
    const [others] = await db<{ sum: string }[]>`
      SELECT count(*)::text || ':' || sum(hashtextextended(p::text, 0))::text AS sum
      FROM participants p WHERE puuid NOT LIKE 'deleted-%'`;
    expect(others?.sum).toBe(otherParticipantsBefore);
    const [pseudonym] = await db<Record<string, unknown>[]>`
      SELECT game_name, tag_line, solo_tier, rank_refreshed_at, matches_synced_until IS NOT NULL AS listed
      FROM players WHERE puuid LIKE 'deleted-%'`;
    expect(pseudonym).toEqual({
      game_name: null,
      tag_line: null,
      solo_tier: null,
      rank_refreshed_at: null,
      listed: true,
    });
  });

  test('the statistics are the same after a refresh, and nothing is recomputed', async () => {
    const result = await refreshStats(db, { force: true, freezeAfterHours: null });
    expect(result.matchesComputed).toBe(0);
    expect(result.patchesReaggregated).toEqual([]);
    expect(await checksums(db, STATS)).toEqual(statsBefore);
  }, 120_000);

  test("the other user's history still shows ten players, one of them anonymous", async () => {
    const players = await listHistoryParticipants(db, [`EUW1_${SHARED_GAME}`]);
    expect(players).toHaveLength(10);
    const anonymous = players.filter((p) => p.puuid.startsWith('deleted-'));
    expect(anonymous).toHaveLength(1);
    expect(anonymous[0]?.gameName).toBeNull();
    expect(anonymous[0]?.tagLine).toBeNull();
    // The rank at the game is kept, the lookup with it, without the requester.
    expect(anonymous[0]?.ranksAtGame?.solo?.tier).toBe('DIAMOND');
    const lookups = await db<
      { game_id: string; requester: string | null; ip_hash: string | null }[]
    >`
      SELECT game_id::text, requester, ip_hash FROM lobby_lookups ORDER BY game_id`;
    expect([...lookups]).toEqual([
      { game_id: String(SHARED_GAME), requester: null, ip_hash: null },
      { game_id: String(OTHERS_LOBBY), requester: OTHER, ip_hash: 'fake-ip-hash' },
    ]);
    const [own] = await db<{ n: number }[]>`
      SELECT count(*)::int AS n FROM history_matches WHERE game_id = ${OWN_GAME}`;
    expect(own?.n).toBe(0);
    const [links] = await db<{ n: number }[]>`
      SELECT count(*)::int AS n FROM app_user_matches WHERE puuid = ${OTHER}`;
    expect(links?.n).toBe(1);
    // Their row in the other user's lobby: never asked for (the pseudonym is no Riot puuid).
    const [row] = await db<{ fetched: boolean; rank_failed: boolean }[]>`
      SELECT fetched_at IS NOT NULL AS fetched, rank_failed FROM lobby_players
      WHERE game_id = ${OTHERS_LOBBY} AND puuid LIKE 'deleted-%'`;
    expect(row).toEqual({ fetched: true, rank_failed: true });
  });

  test('a second run finds nothing and changes nothing', async () => {
    const relations = await allRelations(db);
    const before = await checksums(db, relations);
    const again = await deletePlayers(db, inputs(), { apply: true });
    expect(again.players).toEqual([]);
    expect(again.unknown).toHaveLength(4);
    expect(again.ambiguous).toHaveLength(1);
    expect(await checksums(db, relations)).toEqual(before);
  });
});

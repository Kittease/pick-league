/**
 * The item win-probability-added sums (0048_item_wpa_sums.sql) against a TypeScript replay of the
 * same method from the same stored item events and frames: after every refresh,
 * stats_item_wpa_sums must hold what a full recomputation over the counted matches gives (each
 * purchase's residual rounded to millionths), whatever the batches, with a dirty patch filled
 * again and a frozen one left alone; matches trimmed by the disk guard stay counted
 * (0047_trimmed_matches_stay_counted.sql). Scripted participants (`ITEM_WPA_SCRIPTS`) check the
 * purchase rules one by one. Needs DATABASE_URL_TEST; uses its own database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDb, type Db, deleteOldestMatchesOfPatch } from '@pick-league/db';
import {
  resetApiTestDb,
  seedParsedMatches,
  seedSyntheticPatch,
  withDatabase,
} from '../testing/seed.ts';
import { ITEM_WPA_SCRIPTS, itemWpaCaseMatches } from '../testing/synthetic.ts';
import { refreshStats, type StatsRefreshStep } from './refresh.ts';
import { loadItemWpa } from './repository.ts';

const BASE = process.env.DATABASE_URL_TEST;
const URL_ = BASE ? withDatabase(BASE, 'pickleague_api_item_wpa_test') : undefined;

const PREV = '15.21';
const CUR = '15.22';
const STEPS: readonly StatsRefreshStep[] = [{ incremental: true }, { itemWpa: true }];
/** A model with every term and a different row per minute, so that the row used is checked. */
const modelRow = (minute: number) => ({
  intercept: 0.01 + minute / 1000,
  gold: minute === 0 ? 0 : 0.5 - minute / 200,
  xp: minute === 0 ? 0 : 0.2,
  gold3: minute === 0 ? 0 : 0.05,
  xp3: minute === 0 ? 0 : -0.03,
});
/** Champion ids given to the scripted participants: 900 + 20 × case + participant id. */
const CASES = ['normal', 'long', 'short'] as const;
const scriptedChampion = (caseIndex: number, participantId: number) =>
  900 + 20 * caseIndex + participantId;

interface Row {
  patch: string;
  position: string;
  champion_id: number;
  kind: string;
  stage: number;
  item_id: number;
  purchases: number;
  res_sum: string;
}

const keyOf = (r: Pick<Row, 'patch' | 'position' | 'champion_id' | 'kind' | 'stage' | 'item_id'>) =>
  `${r.patch}|${r.position}|${r.champion_id}|${r.kind}|${r.stage}|${r.item_id}`;

interface Purchase {
  kind: 'item' | 'boots';
  stage: number;
  itemId: number;
  atMs: number;
}

/**
 * The counted purchases of one participant, replayed from its events: an undo of an item takes
 * back the latest purchase of that item before it not taken back yet; an item counts at its first
 * purchase left. Completed items that are neither boots nor consumables / trinkets: stage = the
 * distinct ones before (0..4 kept); boots: the first completed boots, stage = items before, max 4.
 */
function replayPurchases(
  types: string[],
  ids: number[],
  at: number[],
  itemKind: (id: number) => 'item' | 'boots' | null,
): Purchase[] {
  const undone = new Set<number>();
  for (let j = 0; j < types.length; j++) {
    if (types[j] !== 'U' || !((ids[j] ?? 0) > 0)) continue;
    for (let i = j - 1; i >= 0; i--) {
      if (types[i] === 'P' && ids[i] === ids[j] && !undone.has(i)) {
        undone.add(i);
        break;
      }
    }
  }
  const out: Purchase[] = [];
  const items = new Set<number>();
  let boots = false;
  for (let i = 0; i < types.length; i++) {
    if (types[i] !== 'P' || undone.has(i)) continue;
    const id = ids[i] as number;
    const kind = itemKind(id);
    if (kind === 'item' && !items.has(id)) {
      if (items.size <= 4) out.push({ kind, stage: items.size, itemId: id, atMs: at[i] as number });
      items.add(id);
    } else if (kind === 'boots' && !boots) {
      boots = true;
      out.push({ kind, stage: Math.min(items.size, 4), itemId: id, atMs: at[i] as number });
    }
  }
  return out;
}

interface Part {
  match_id: string;
  patch: string;
  is_remake: boolean;
  participant_id: number;
  team_id: number;
  position: string | null;
  champion_id: number;
  win: boolean;
  gold: number[];
  xp: number[];
  types: string[] | null;
  ids: number[] | null;
  at: number[] | null;
}

/** The blue side's win probability at frame f of a match (its ten participants). */
function blueWp(list: Part[], f: number): number {
  let g = 0;
  let x = 0;
  for (const p of list) {
    const sign = p.team_id === 100 ? 1 : -1;
    g += sign * (p.gold[f] ?? 0);
    x += sign * (p.xp[f] ?? 0);
  }
  g /= 1000;
  x /= 1000;
  const w = modelRow(Math.min(f, 35));
  const z =
    w.intercept +
    w.gold * g +
    w.xp * x +
    w.gold3 * ((g * g * g) / 100) +
    w.xp3 * ((x * x * x) / 100);
  return 1 / (1 + Math.exp(-z));
}

/** A counted match's participants, by match id, with the kind of each item of its patch. */
async function loadParts(
  db: Db,
  where: { patches: string[]; like?: string } | { matchId: string },
): Promise<{
  byMatch: Map<string, Part[]>;
  itemKind: (patch: string, id: number) => 'item' | 'boots' | null;
}> {
  const parts = await db<Part[]>`
    SELECT m.id AS match_id, m.patch, m.is_remake, p.participant_id, p.team_id,
           p.position::text AS position, p.champion_id::int AS champion_id, p.win,
           p.gold_by_minute AS gold, p.xp_by_minute AS xp,
           e.item_types::text[] AS types, e.item_ids AS ids, e.item_at_ms AS at
    FROM matches m
    JOIN stats_item_wpa_matches s ON s.match_id = m.id
    JOIN participants p ON p.match_id = m.id
    LEFT JOIN participant_events e
      ON e.match_id = p.match_id AND e.participant_id = p.participant_id
    WHERE ${
      'patches' in where
        ? db`m.patch IN ${db(where.patches)} AND m.id LIKE ${where.like ?? '%'}`
        : db`m.id = ${where.matchId}`
    }
    ORDER BY m.id, p.participant_id`;
  const items = await db<
    { patch: string; id: number; completed: boolean; boots: boolean; other: boolean }[]
  >`
    SELECT patch, id, is_completed AS completed, is_boots AS boots,
           (is_consumable OR 'Trinket' = ANY (tags)) AS other
    FROM items`;
  const kinds = new Map(
    items.map((i) => [
      `${i.patch}|${i.id}`,
      !i.completed || i.other ? null : i.boots ? ('boots' as const) : ('item' as const),
    ]),
  );
  const byMatch = new Map<string, Part[]>();
  for (const p of parts) {
    const list = byMatch.get(p.match_id) ?? [];
    list.push(p);
    byMatch.set(p.match_id, list);
  }
  return { byMatch, itemKind: (patch, id) => kinds.get(`${patch}|${id}`) ?? null };
}

/** The frames of a match and whether it counts (not a remake, ten distinct team + role slots). */
function counted(list: Part[]): number | null {
  const first = list[0];
  if (!first || first.is_remake || list.length !== 10) return null;
  if (list.some((p) => p.position === null || (p.team_id !== 100 && p.team_id !== 200)))
    return null;
  if (new Set(list.map((p) => `${p.team_id}|${p.position}`)).size !== 10) return null;
  return Math.max(...list.map((p) => p.gold.length));
}

/**
 * The sums a full recomputation gives over the matches of `patches` that the table counted (those
 * whose id is `LIKE like`).
 */
async function expectedRows(db: Db, patches: string[], like?: string): Promise<Map<string, Row>> {
  const { byMatch, itemKind } = await loadParts(db, { patches, like });
  const out = new Map<string, Row>();
  for (const list of byMatch.values()) {
    const frames = counted(list);
    if (frames === null) continue;
    for (const p of list) {
      const buys = replayPurchases(p.types ?? [], p.ids ?? [], p.at ?? [], (id) =>
        itemKind(p.patch, id),
      );
      for (const b of buys) {
        const f = Math.max(0, Math.min(Math.floor(b.atMs / 60_000), frames - 2));
        const pBlue = blueWp(list, f);
        const r = (p.win ? 1 : 0) - (p.team_id === 100 ? pBlue : 1 - pBlue);
        const base = {
          patch: p.patch,
          position: p.position as string,
          champion_id: p.champion_id,
          kind: b.kind,
          stage: b.stage,
          item_id: b.itemId,
        };
        const k = keyOf(base);
        const row = out.get(k) ?? { ...base, purchases: 0, res_sum: '0' };
        row.purchases++;
        row.res_sum = String(Number(row.res_sum) + Math.round(r * 1e6));
        out.set(k, row);
      }
    }
  }
  return out;
}

async function storedRows(db: Db, patches: string[]): Promise<Map<string, Row>> {
  const rows = await db<Row[]>`
    SELECT patch, position, champion_id, kind, stage, item_id, purchases, res_sum::text AS res_sum
    FROM stats_item_wpa_sums WHERE patch IN ${db(patches)}`;
  return new Map(rows.map((r) => [keyOf(r), { ...r }]));
}

/** Every row equal, but res_sum within the rounding of one millionth per purchase. */
async function expectFullRecomputation(db: Db, patches: string[]): Promise<number> {
  const [expected, stored] = await Promise.all([
    expectedRows(db, patches),
    storedRows(db, patches),
  ]);
  expect([...stored.keys()].sort()).toEqual([...expected.keys()].sort());
  let off = 0;
  for (const [k, e] of expected) {
    const s = stored.get(k) as Row;
    expect(`${k} ${s.purchases}`).toBe(`${k} ${e.purchases}`);
    const diff = Math.abs(Number(s.res_sum) - Number(e.res_sum));
    if (diff > 0) off++;
    expect(diff).toBeLessThanOrEqual(e.purchases);
  }
  return off;
}

describe.skipIf(!URL_)('item WPA sums (Postgres)', () => {
  let db: Db;
  const caseIds: string[] = [];

  beforeAll(async () => {
    await resetApiTestDb(URL_);
    db = createDb(URL_ as string, { max: 4 });
    await seedSyntheticPatch(db, { patch: PREV, count: 40, seed: 61, idPrefix: 'SYN_WPA_A' });
    await seedSyntheticPatch(db, { patch: CUR, count: 60, seed: 62, idPrefix: 'SYN_WPA_B' });
    // The scripted cases, after every other match of the patch (the disk guard trims the oldest).
    const cases = itemWpaCaseMatches({
      patch: CUR,
      count: 12,
      seed: 63,
      idPrefix: 'SYN_WPA_CASE',
      startedAt: new Date('2026-11-20T00:00:00Z'),
    });
    await seedParsedMatches(db, cases);
    for (const [i, m] of cases.entries()) {
      caseIds.push(m.match.id);
      for (const id of Object.keys(ITEM_WPA_SCRIPTS[CASES[i] as (typeof CASES)[number]])) {
        await db`
          UPDATE participants SET champion_id = ${scriptedChampion(i, Number(id))}
          WHERE match_id = ${m.match.id} AND participant_id = ${Number(id)}`;
      }
    }
    for (let minute = 0; minute <= 35; minute++) {
      const w = modelRow(minute);
      await db`
        UPDATE stats_wp_model SET intercept = ${w.intercept}::float8, gold = ${w.gold}::float8,
          xp = ${w.xp}::float8, gold3 = ${w.gold3}::float8, xp3 = ${w.xp3}::float8
        WHERE minute = ${minute}`;
    }
  }, 180_000);

  afterAll(async () => {
    await db?.end();
  });

  test('the first refresh counts every match, equal to a full recomputation', async () => {
    const result = await refreshStats(db, { force: true, views: STEPS });
    expect(result.matchesItemWpa).toBe(103);
    // Neither patch had been counted: the first call empties the first dirty one (nothing yet)
    // and adds new matches of both, which leaves the other one counted, not dirty.
    expect(result.patchesItemWpaRefilled).toEqual([PREV]);
    expect(result.views).toHaveProperty('stats_item_wpa_sums');
    expect(result.views).toHaveProperty('stats_item_wpa_matches');
    expect(await expectFullRecomputation(db, [PREV, CUR])).toBe(0);
    // The same purchases as the build replay of stats_participants: five items and one boots at
    // most per participant, both kinds present at every stage.
    const [c] = await db<{ items: number; boots: number; stages: number; max: number }[]>`
      SELECT sum(purchases) FILTER (WHERE kind = 'item')::int AS items,
             sum(purchases) FILTER (WHERE kind = 'boots')::int AS boots,
             count(DISTINCT stage)::int AS stages, max(stage)::int AS max
      FROM stats_item_wpa_sums WHERE patch = ${CUR}`;
    const [sp] = await db<{ items: number; boots: number }[]>`
      SELECT sum(least(cardinality(core), 5))::int AS items, count(boots)::int AS boots
      FROM stats_participants WHERE patch = ${CUR}`;
    expect({ ...c }).toEqual({ items: sp?.items, boots: sp?.boots, stages: 5, max: 4 });
  }, 120_000);

  test('scripted purchases: undos, repurchases, stages, boots, late and clamped frames', async () => {
    // [kind, stage, item, frame judged at] per scripted participant (see ITEM_WPA_SCRIPTS).
    const expected: Record<string, [Purchase['kind'], number, number, number][]> = {
      'normal|1': [
        ['item', 0, 3031, 15],
        ['item', 1, 6672, 20],
        ['boots', 2, 3006, 21],
      ],
      'normal|2': [
        ['boots', 0, 3047, 5],
        ['item', 0, 3036, 11],
        ['item', 1, 3033, 16],
      ],
      'normal|3': [
        ['item', 0, 3036, 5],
        ['item', 1, 3033, 7],
        ['item', 2, 3071, 9],
        ['item', 3, 3078, 11],
        ['item', 4, 6333, 13],
        ['boots', 4, 3020, 17],
      ],
      'normal|6': [
        ['item', 0, 3065, 5],
        ['boots', 1, 3158, 9],
      ],
      'long|4': [
        ['item', 0, 3036, 36],
        ['item', 1, 3033, 37],
        ['boots', 2, 3047, 37],
      ],
      'long|9': [
        ['boots', 0, 3158, 2],
        ['item', 0, 3071, 35],
      ],
      'short|5': [
        ['item', 0, 3089, 12],
        ['item', 1, 3135, 12],
        ['boots', 2, 3020, 12],
      ],
    };
    let checked = 0;
    for (const [i, name] of CASES.entries()) {
      const matchId = caseIds[i] as string;
      const { byMatch, itemKind } = await loadParts(db, { matchId });
      const list = byMatch.get(matchId) as Part[];
      expect(counted(list)).toBe(
        name === 'long' ? 39 : name === 'short' ? 14 : (list[0]?.gold.length ?? 0),
      );
      for (const id of Object.keys(ITEM_WPA_SCRIPTS[name])) {
        const p = list.find((x) => x.participant_id === Number(id)) as Part;
        const want = expected[`${name}|${id}`] ?? [];
        // The TS replay agrees with the script's intent…
        const replayed = replayPurchases(p.types ?? [], p.ids ?? [], p.at ?? [], (item) =>
          itemKind(CUR, item),
        );
        expect(replayed.map((b) => [b.kind, b.stage, b.itemId])).toEqual(
          want.map(([kind, stage, item]) => [kind, stage, item]),
        );
        // …and the stored rows of this participant's own champion are exactly these purchases,
        // each with the residual of its frame.
        const rows = await db<Row[]>`
          SELECT patch, position, champion_id, kind, stage, item_id, purchases,
                 res_sum::text AS res_sum
          FROM stats_item_wpa_sums
          WHERE patch = ${CUR} AND champion_id = ${scriptedChampion(i, Number(id))}
          ORDER BY kind DESC, stage, item_id`;
        const pWin = (f: number) => {
          const b = blueWp(list, f);
          return p.team_id === 100 ? b : 1 - b;
        };
        const sorted = [...want].sort((a, b) =>
          a[0] !== b[0] ? (a[0] === 'item' ? -1 : 1) : a[1] - b[1] || a[2] - b[2],
        );
        expect(
          rows.map((r) => [r.kind, r.stage, r.item_id, r.purchases, Number(r.res_sum)]),
        ).toEqual(
          sorted.map(([kind, stage, item, f]) => [
            kind,
            stage,
            item,
            1,
            Math.round(((p.win ? 1 : 0) - pWin(f)) * 1e6),
          ]),
        );
        checked++;
      }
    }
    expect(checked).toBe(7);
  }, 120_000);

  test('the read function returns one champion + role, every kind and stage', async () => {
    const champion = scriptedChampion(0, 3);
    const rows = await loadItemWpa(db, [PREV, CUR], 'MIDDLE', champion);
    expect(
      rows.map((r) => `${r.patch} ${r.kind} ${r.stage} ${r.itemId} ${r.purchases}`).sort(),
    ).toEqual([
      `${CUR} boots 4 3020 1`,
      `${CUR} item 0 3036 1`,
      `${CUR} item 1 3033 1`,
      `${CUR} item 2 3071 1`,
      `${CUR} item 3 3078 1`,
      `${CUR} item 4 6333 1`,
    ]);
    expect(rows.every((r) => typeof r.resSum === 'number' && r.resSum !== 0)).toBe(true);
    expect(await loadItemWpa(db, [CUR], 'TOP', champion)).toEqual([]);
    // A real champion of the role: its rows on both patches.
    const [top] = await db<{ champion_id: number; n: number }[]>`
      SELECT champion_id, count(*)::int AS n FROM stats_item_wpa_sums
      WHERE position = 'TOP' AND champion_id < 900 GROUP BY champion_id ORDER BY n DESC LIMIT 1`;
    const many = await loadItemWpa(db, [PREV, CUR], 'TOP', top?.champion_id ?? 0);
    expect(many).toHaveLength(top?.n ?? -1);
    expect(new Set(many.map((r) => r.patch))).toEqual(new Set([PREV, CUR]));
  });

  test('a refresh without new matches changes nothing', async () => {
    const before = await storedRows(db, [PREV, CUR]);
    const result = await refreshStats(db, { force: true, views: STEPS });
    expect(result.matchesItemWpa).toBe(0);
    expect(result.patchesItemWpaRefilled).toEqual([]);
    expect(await storedRows(db, [PREV, CUR])).toEqual(before);
  }, 120_000);

  test('new matches are added in batches, equal to a full recomputation', async () => {
    await seedSyntheticPatch(db, { patch: CUR, count: 23, seed: 64, idPrefix: 'SYN_WPA_C' });
    const result = await refreshStats(db, { force: true, views: STEPS, itemWpaBatchMatches: 7 });
    expect(result.matchesItemWpa).toBe(23);
    expect(result.patchesItemWpaRefilled).toEqual([]);
    await expectFullRecomputation(db, [PREV, CUR]);
  }, 120_000);

  test('a deleted match makes its patch dirty: emptied and filled again', async () => {
    await db`
      DELETE FROM matches WHERE id IN (
        SELECT id FROM matches WHERE patch = ${PREV} AND NOT is_remake ORDER BY id LIMIT 3)`;
    const result = await refreshStats(db, { force: true, views: STEPS, itemWpaBatchMatches: 10 });
    expect(result.patchesItemWpaRefilled).toEqual([PREV]);
    expect(result.matchesItemWpa).toBe(37);
    await expectFullRecomputation(db, [PREV, CUR]);
  }, 120_000);

  test('matches trimmed by the disk guard stay in the sums: their patch is not emptied', async () => {
    const before = await storedRows(db, [CUR]);
    expect(await deleteOldestMatchesOfPatch(db, CUR, 4)).toBe(4);
    const [counts] = await db<{ counted: number; rows: number }[]>`
      SELECT s.matches::int AS counted,
             (SELECT count(*)::int FROM stats_item_wpa_matches a WHERE a.patch = s.patch) AS rows
      FROM stats_item_wpa_patches s WHERE s.patch = ${CUR}`;
    expect(counts?.rows).toBe(60 + 3 + 23 - 4);
    expect(counts?.counted).toBe(counts?.rows ?? -1);
    let result = await refreshStats(db, { force: true, views: STEPS, itemWpaBatchMatches: 10 });
    expect(result.patchesItemWpaRefilled).toEqual([]);
    expect(result.matchesItemWpa).toBe(0);
    expect(await storedRows(db, [CUR])).toEqual(before);
    // New matches are added to what the trimmed ones left: before + their own purchases.
    await seedSyntheticPatch(db, { patch: CUR, count: 3, seed: 65, idPrefix: 'SYN_WPA_D' });
    result = await refreshStats(db, { force: true, views: STEPS, itemWpaBatchMatches: 10 });
    expect(result.patchesItemWpaRefilled).toEqual([]);
    expect(result.matchesItemWpa).toBe(3);
    const added = await expectedRows(db, [CUR], 'SYN_WPA_D%');
    expect(added.size).toBeGreaterThan(0);
    const after = await storedRows(db, [CUR]);
    const keys = new Set([...before.keys(), ...added.keys()]);
    expect([...after.keys()].sort()).toEqual([...keys].sort());
    for (const k of keys) {
      const a = after.get(k) as Row;
      const b = before.get(k);
      const n = added.get(k);
      expect(a.purchases).toBe((b?.purchases ?? 0) + (n?.purchases ?? 0));
      const diff = Number(a.res_sum) - Number(b?.res_sum ?? 0) - Number(n?.res_sum ?? 0);
      expect(Math.abs(diff)).toBeLessThanOrEqual(n?.purchases ?? 0);
    }
  }, 120_000);

  test('a frozen patch is never recomputed, even once its matches are deleted', async () => {
    const before = await storedRows(db, [PREV]);
    await db`UPDATE patches SET frozen_at = now() WHERE id = ${PREV}`;
    await db`DELETE FROM matches WHERE patch = ${PREV}`;
    await seedSyntheticPatch(db, { patch: CUR, count: 5, seed: 66, idPrefix: 'SYN_WPA_E' });
    const result = await refreshStats(db, { force: true, views: STEPS });
    expect(result.patchesItemWpaRefilled).toEqual([]);
    expect(result.matchesItemWpa).toBe(5);
    expect(await storedRows(db, [PREV])).toEqual(before);
  }, 120_000);

  test('a patch that loses counted matches while it is filled ends the step', async () => {
    // Every call of pl_stats_item_wpa loses a counted match of the patch: dirty at each call,
    // emptied each time. The refresh must end anyway.
    await db.unsafe(`
      CREATE FUNCTION test_lose_a_counted_match() RETURNS trigger LANGUAGE plpgsql AS $$
      BEGIN
        DELETE FROM stats_item_wpa_matches WHERE match_id = (
          SELECT max(match_id) FROM stats_item_wpa_matches WHERE patch = '${CUR}');
        RETURN NULL;
      END $$;
      CREATE TRIGGER test_lose_a_counted_match AFTER INSERT ON stats_item_wpa_matches
        FOR EACH STATEMENT EXECUTE FUNCTION test_lose_a_counted_match();
      DELETE FROM stats_item_wpa_matches WHERE match_id = (
        SELECT min(match_id) FROM stats_item_wpa_matches WHERE patch = '${CUR}')`);
    const logged: string[] = [];
    try {
      const result = await refreshStats(db, {
        force: true,
        views: STEPS,
        itemWpaBatchMatches: 10,
        log: (msg) => logged.push(msg),
      });
      expect(result.patchesItemWpaRefilled).toEqual([CUR]);
      expect(logged.some((m) => m.includes('emptied twice'))).toBe(true);
    } finally {
      await db.unsafe(`
        DROP TRIGGER test_lose_a_counted_match ON stats_item_wpa_matches;
        DROP FUNCTION test_lose_a_counted_match()`);
    }
    // Left dirty: the next refresh fills it, equal to a full recomputation over what is stored.
    const result = await refreshStats(db, { force: true, views: STEPS, itemWpaBatchMatches: 10 });
    expect(result.patchesItemWpaRefilled).toEqual([CUR]);
    expect(await expectFullRecomputation(db, [CUR])).toBe(0);
  }, 120_000);
});

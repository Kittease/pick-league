/**
 * `loadChoicePriorSums` (the cross-champion priors of the rune and spell scores) against the same
 * sums computed in JS from the `rune_page` and `spells` rows of `stats_choices`.
 * Needs DATABASE_URL_TEST; uses its own database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDb, type Db } from '@pick-league/db';
import { parseRunePage } from '../engine/build.ts';
import type { PriorSum } from '../engine/priors.ts';
import { resetApiTestDb, seedSyntheticPatch, withDatabase } from '../testing/seed.ts';
import { refreshStats } from './refresh.ts';
import { loadChoicePriorSums } from './repository.ts';

const BASE = process.env.DATABASE_URL_TEST;
const URL_ = BASE ? withDatabase(BASE, 'pickleague_api_priors_test') : undefined;
const PATCH = '15.22';

/** Σ games × (option win rate − group win rate) and Σ games, per slot and option. */
function expected(
  rows: {
    champion_id: number;
    position: string;
    kind: string;
    choice: string;
    games: number;
    wins: number;
  }[],
): Map<string, { deltaSum: number; games: number }> {
  const cells = new Map<string, { games: number; wins: number }>();
  const groups = new Map<string, { games: number; wins: number }>();
  const add = (m: typeof cells, key: string, g: number, w: number) => {
    const seen = m.get(key) ?? { games: 0, wins: 0 };
    m.set(key, { games: seen.games + g, wins: seen.wins + w });
  };
  const put = (slot: string, cr: string, grp: string, options: string[], g: number, w: number) => {
    add(groups, `${slot}#${cr}#${grp}`, g, w);
    for (const o of options) add(cells, `${slot}#${cr}#${grp}#${o}`, g, w);
  };
  for (const r of rows) {
    const cr = `${r.champion_id}|${r.position}`;
    if (r.kind === 'spells') {
      put('spells', cr, '', [r.choice], r.games, r.wins);
      continue;
    }
    const p = parseRunePage(r.choice);
    if (p?.runeIds.length !== 6 || p.statShardIds.length !== 3) continue;
    const [k, m1, m2, m3, s1, s2] = p.runeIds.map(String);
    const ks = `${p.primaryTreeId}|${k}`;
    const sec = String(p.secondaryTreeId);
    put('keystone', cr, '', [k as string], r.games, r.wins);
    put(
      'shard',
      cr,
      '',
      p.statShardIds.map((id, i) => `${i}:${id}`),
      r.games,
      r.wins,
    );
    put('minor', cr, ks, [m1, m2, m3] as string[], r.games, r.wins);
    put('secondaryTree', cr, ks, [sec], r.games, r.wins);
    put('secondaryPage', cr, ks, [`${sec}|${s1},${s2}`], r.games, r.wins);
    put('secondaryRune', cr, `${ks}|${sec}`, [s1, s2] as string[], r.games, r.wins);
  }
  const out = new Map<string, { deltaSum: number; games: number }>();
  for (const [key, c] of cells) {
    const [slot, cr, grp, option] = key.split('#');
    const g = groups.get(`${slot}#${cr}#${grp}`);
    if (!g || g.games === 0) continue;
    const k2 = `${slot}#${option}`;
    const seen = out.get(k2) ?? { deltaSum: 0, games: 0 };
    out.set(k2, {
      deltaSum: seen.deltaSum + c.wins - (c.games * g.wins) / g.games,
      games: seen.games + c.games,
    });
  }
  return out;
}

describe.skipIf(!URL_)('cross-champion priors (Postgres)', () => {
  let db: Db;

  beforeAll(async () => {
    await resetApiTestDb(URL_);
    db = createDb(URL_ as string, { max: 4 });
    await seedSyntheticPatch(db, { patch: PATCH, count: 150, seed: 7, idPrefix: 'SYN_PRIORS' });
    await refreshStats(db, { force: true });
  }, 120_000);

  afterAll(async () => {
    await db?.end();
  });

  test('the SQL sums are the per-champion deltas summed over every champion + role', async () => {
    const rows = await db<
      {
        champion_id: number;
        position: string;
        kind: string;
        choice: string;
        games: number;
        wins: number;
      }[]
    >`SELECT champion_id, position, kind, choice, games, wins FROM stats_choices
      WHERE patch = ${PATCH} AND kind IN ('rune_page', 'spells') AND games > 0`;
    const want = expected(rows);
    const got: PriorSum[] = await loadChoicePriorSums(db, PATCH);
    expect(got.length).toBe(want.size);
    expect(new Set(got.map((s) => s.slot)).size).toBe(7);
    for (const s of got) {
      const w = want.get(`${s.slot}#${s.option}`);
      expect(w).toBeDefined();
      expect(s.games).toBeCloseTo(w?.games ?? -1, 6);
      expect(s.deltaSum).toBeCloseTo(w?.deltaSum ?? Number.NaN, 6);
    }
  });
});

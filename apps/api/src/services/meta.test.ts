import { describe, expect, test } from 'bun:test';
import type { Queryable } from '@pick-league/db';
import { HealthCounts, health } from './meta.ts';

/** A database with one kept patch: counts its match count queries, or is down. */
const fakeDb = () => {
  const state = { down: false, counts: 0, matches: 5 };
  const q = ((strings: TemplateStringsArray) => {
    if (state.down) return Promise.reject(new Error('database down'));
    const sql = strings.join('?');
    if (sql.includes('FROM patches'))
      return Promise.resolve([
        { id: '16.24', ddragon_version: '16.24.1', detected_at: new Date('2026-12-01T00:00:00Z') },
      ]);
    if (sql.includes('FROM stats_patch_matches')) return Promise.resolve([{ patch: '16.24' }]);
    if (sql.includes('FROM matches')) {
      state.counts++;
      return Promise.resolve([{ n: state.matches, onPatch: state.matches - 1 }]);
    }
    return Promise.reject(new Error(`unexpected query: ${sql}`));
  }) as unknown as Queryable;
  return { q, state };
};

describe('health', () => {
  test('the match counts are read once a minute', async () => {
    const { q, state } = fakeDb();
    let now = 0;
    const counts = new HealthCounts(60_000, () => now);
    const expected = {
      ok: true,
      db: true,
      latestPatch: '16.24',
      matchCount: 5,
      patchMatchCount: 4,
    };
    expect(await health(q, counts)).toEqual(expected);
    state.matches = 9;
    now = 30_000;
    expect(await health(q, counts)).toEqual(expected);
    expect(state.counts).toBe(1);
    now = 61_000;
    expect(await health(q, counts)).toMatchObject({ matchCount: 9, patchMatchCount: 8 });
    expect(state.counts).toBe(2);
  });

  test('concurrent calls share one count', async () => {
    const { q, state } = fakeDb();
    const counts = new HealthCounts();
    await Promise.all([health(q, counts), health(q, counts), health(q, counts)]);
    expect(state.counts).toBe(1);
  });

  test('a database that is down gives ok: false at once, whatever the memo holds', async () => {
    const { q, state } = fakeDb();
    const counts = new HealthCounts();
    expect((await health(q, counts)).ok).toBe(true);
    state.down = true;
    expect(await health(q, counts)).toEqual({
      ok: false,
      db: false,
      latestPatch: null,
      matchCount: 0,
      patchMatchCount: 0,
    });
  });

  test('a failed count is not kept', async () => {
    const { q, state } = fakeDb();
    const counts = new HealthCounts();
    state.down = true;
    await expect(counts.get(q, '16.24')).rejects.toThrow('database down');
    state.down = false;
    expect(await counts.get(q, '16.24')).toEqual({ n: 5, onPatch: 4 });
  });

  test('without a memo every call counts', async () => {
    const { q, state } = fakeDb();
    await health(q);
    await health(q);
    expect(state.counts).toBe(2);
  });
});

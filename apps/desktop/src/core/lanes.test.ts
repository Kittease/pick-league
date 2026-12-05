import { describe, expect, test } from 'bun:test';
import { draftRequestSchema } from '@pick-league/shared';
import { buildDraftRequest, deriveChampSelect } from './champ-select.ts';
import { ALLY_PICKS, champSelectSession, ENEMY_PICKS, LOCKED_CHAMPION } from './fixtures.ts';
import { laneRows, swapLanes } from './lanes.ts';

// Fixture: the user is the support (cell 4); allies 0..3 are top, jungle, mid, bot.
const view = deriveChampSelect(champSelectSession(), 'MIDDLE');
const [e0, e1, e2, e3, e4] = ENEMY_PICKS as [number, number, number, number, number];
const [a0, a1, a2, a3] = ALLY_PICKS as [number, number, number, number];
/** The evaluation's guess: enemies in reverse order (support first). */
const guessed = {
  allies: [],
  enemies: [
    { championId: e0, role: 'UTILITY' as const, known: false },
    { championId: e1, role: 'BOTTOM' as const, known: false },
    { championId: e2, role: 'MIDDLE' as const, known: false },
    { championId: e3, role: 'JUNGLE' as const, known: false },
    { championId: e4, role: 'TOP' as const, known: false },
  ],
};

const champs = (rows: ReturnType<typeof laneRows>, team: 'ally' | 'enemy') =>
  rows.map((r) => r[team]?.championId ?? null);

describe('laneRows', () => {
  test('our team top to support by its champion select roles, the enemy on its guessed row', () => {
    const rows = laneRows(view, guessed, {});
    expect(rows.map((r) => r.role)).toEqual(['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY']);
    expect(champs(rows, 'ally')).toEqual([...ALLY_PICKS, LOCKED_CHAMPION]);
    expect(champs(rows, 'enemy')).toEqual([e4, e3, e2, e1, e0]);
  });

  test('without a guess yet, the enemies fill the rows in their order', () => {
    expect(champs(laneRows(view, null, {}), 'enemy')).toEqual(ENEMY_PICKS);
  });

  test("the user's overrides win over the guess", () => {
    const rows = laneRows(view, guessed, {});
    const swapped = swapLanes(rows, 'enemy', 0, 4, {});
    expect(champs(laneRows(view, guessed, swapped), 'enemy')).toEqual([e0, e3, e2, e1, e4]);
    // The allies did not move.
    expect(champs(laneRows(view, guessed, swapped), 'ally')).toEqual([
      ...ALLY_PICKS,
      LOCKED_CHAMPION,
    ]);
  });
});

describe('swapLanes', () => {
  test('sets the whole team, so every role is known; the other team keeps its overrides', () => {
    const rows = laneRows(view, guessed, {});
    const allies = swapLanes(rows, 'ally', 3, 4, {});
    expect(allies).toEqual({ 0: 'TOP', 1: 'JUNGLE', 2: 'MIDDLE', 3: 'UTILITY', 4: 'BOTTOM' });
    const both = swapLanes(laneRows(view, guessed, allies), 'enemy', 1, 2, allies);
    expect(both).toMatchObject(allies);
    expect(both).toMatchObject({ 5: 'UTILITY', 6: 'BOTTOM', 7: 'JUNGLE', 8: 'MIDDLE', 9: 'TOP' });
  });

  test('the same row, or a row out of range, changes nothing', () => {
    const rows = laneRows(view, guessed, {});
    const same = {};
    expect(swapLanes(rows, 'enemy', 2, 2, same)).toBe(same);
    expect(swapLanes(rows, 'enemy', 2, 7, same)).toBe(same);
  });
});

describe('the evaluation after a swap', () => {
  test('sends the swapped roles as known, for the enemies and for the user', () => {
    const rows = laneRows(view, guessed, {});
    const enemies = swapLanes(rows, 'enemy', 0, 4, {});
    const roles = swapLanes(laneRows(view, guessed, enemies), 'ally', 3, 4, enemies);
    const request = draftRequestSchema.parse(buildDraftRequest(view, roles));
    expect(request.allies).toEqual([
      { championId: LOCKED_CHAMPION, role: 'BOTTOM' },
      { championId: a0, role: 'TOP' },
      { championId: a1, role: 'JUNGLE' },
      { championId: a2, role: 'MIDDLE' },
      { championId: a3, role: 'UTILITY' },
    ]);
    expect(request.enemies).toEqual([
      { championId: e0, role: 'TOP' },
      { championId: e1, role: 'BOTTOM' },
      { championId: e2, role: 'MIDDLE' },
      { championId: e3, role: 'JUNGLE' },
      { championId: e4, role: 'UTILITY' },
    ]);
  });

  test('before any swap, the enemy roles stay unknown (the server guesses them)', () => {
    const request = draftRequestSchema.parse(buildDraftRequest(view));
    expect(request.enemies.every((e) => e.role === null)).toBe(true);
  });
});

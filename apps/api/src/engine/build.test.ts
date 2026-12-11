import { describe, expect, test } from 'bun:test';
import { buildRequestSchema } from '@pick-league/shared';
import { type BuildData, kOf, recommendBuild, shardK } from './build.ts';
import { items, lane, names, role, thresholds, traitsOf, vs, withAlly } from './fixtures.ts';
import type {
  ChoiceDuoRow,
  ChoiceKind,
  ChoiceMatchupRow,
  ChoiceRow,
  ChoiceTraitRow,
  ItemWpaRow,
} from './types.ts';

const CUR = '15.22';
const PAGE_AFTERSHOCK = '8400|8300|8439,8401,8473,8242,8345,8347|5007,5010,5011';
const PAGE_GLACIAL = '8300|8400|8351,8306,8345,8347,8473,8242|5007,5010,5011';

const c = (
  kind: ChoiceKind,
  choice: string,
  games: number,
  wins: number,
  avgPos: number | null = null,
): ChoiceRow => ({
  kind,
  choice,
  games,
  wins,
  avgPos,
});

/** Leona support: 1,000 games, 50 % win rate. */
function data(overrides: Partial<BuildData> = {}): BuildData {
  return {
    currentPatch: CUR,
    previousPatch: null,
    patch: { patches: [CUR], previousWeight: 0, previousShare: 0, currentGames: 1000 },
    baseline: { games: 1000, wins: 500 },
    roleStats: [
      role(CUR, 89, 'UTILITY', 1000, 500),
      role(CUR, 412, 'UTILITY', 1000, 500),
      role(CUR, 222, 'BOTTOM', 1000, 500),
      role(CUR, 16, 'UTILITY', 1000, 500),
      role(CUR, 19, 'JUNGLE', 1000, 500),
    ],
    choices: [
      c('rune_page', PAGE_AFTERSHOCK, 700, 350),
      c('rune_page', PAGE_GLACIAL, 300, 150),
      c('keystone', '8439', 700, 350),
      c('keystone', '8351', 300, 150),
      c('spells', '4,14', 700, 360),
      c('spells', '3,4', 300, 140),
      c('starter', '2003,2003,3865', 1000, 500),
      c('boots', '3047', 600, 300, 1.2),
      c('boots', '3111', 400, 200, 1),
      c('core3', '3190,3050,3109', 400, 220),
      c('core3', '3050,3190,3109', 300, 150),
      c('item', '3190', 1000, 500, 1.4),
      c('item', '3050', 1000, 500, 1.6),
      c('item', '3109', 800, 400, 3),
      c('item', '3075', 600, 300, 3.8),
      c('item', '3065', 300, 150, 4.2),
      c('item', '3011', 60, 30, 4),
      c('early_item', '1001', 900, 450, 1),
      c('early_item', '3067', 500, 250, 2),
      c('skill_first3', '3,1,2', 700, 350),
      c('skill_max', '3,2,1', 900, 450),
      c('skill_seq', '3,1,2,3,3,4,3,3,2,2,4,2,2,1,1,4,1,1', 50, 25),
    ],
    choiceMatchups: [],
    choiceTraits: [],
    choiceDuos: [],
    choiceAllyTraits: [],
    compTraits: [],
    vs: [],
    with: [],
    championTraits: [traitsOf(CUR, 89, { physicalShare: 0.3, magicShare: 0.65 })],
    thresholds: [thresholds(CUR)],
    items,
    itemWpa: [],
    names,
    ...overrides,
  };
}

const req = (body: unknown) => buildRequestSchema.parse(body);
const LEONA = { championId: 89, role: 'UTILITY' };

describe('recommendBuild', () => {
  test('base build: runes, spells, skills, items in buy order with boots at their slot', () => {
    const b = recommendBuild(req(LEONA), data());
    expect(b).not.toBeNull();
    if (!b) return;
    expect(b.patchesUsed).toEqual([CUR]);
    expect(b.runes.runeIds[0]).toBe(8439);
    expect(b.runes.selectedPerkIds).toHaveLength(9);
    expect(b.summonerSpells.spellIds).toEqual([4, 14]);
    expect(b.skillOrder).toMatchObject({ firstLevels: [3, 1, 2], maxOrder: [3, 2, 1] });
    expect(b.skillOrder.sequence).toHaveLength(18);
    expect(b.items.starting.map((i) => i.itemId)).toEqual([2003, 2003, 3865]);
    expect(b.items.early.map((i) => i.itemId)).toEqual([1001, 3067]);
    expect(b.items.core.map((i) => i.itemId)).toEqual([3190, 3047, 3050, 3109, 3075]);
    for (const piece of [b.runes, b.summonerSpells, b.skillOrder, ...b.items.core]) {
      expect(piece.reasons.length).toBeGreaterThan(0);
    }
    expect(b.items.situational).toEqual([]);
  });

  test('the lane opponent never changes the keystone, the spells, their scores or reasons', () => {
    const m = (
      choice: string,
      games: number,
      wins: number,
      kind: ChoiceKind = 'keystone',
    ): ChoiceMatchupRow => ({
      opponentId: 412,
      opponentPosition: 'UTILITY',
      kind,
      choice,
      games,
      wins,
    });
    const plain = recommendBuild(req(LEONA), data());
    const b = recommendBuild(
      req({ ...LEONA, enemies: [{ championId: 412, role: 'UTILITY' }] }),
      data({
        vs: [vs(CUR, 89, 412, 'UTILITY', 300, 150)],
        // Glacial Augment far better vs Thresh: it used to replace Aftershock.
        choiceMatchups: [
          m('8439', 200, 80),
          m('8351', 100, 70),
          m('4,14', 200, 60, 'spells'),
          m('3,4', 100, 80, 'spells'),
        ],
      }),
    );
    expect(b?.runes.runeIds[0]).toBe(8439);
    expect(b?.runes.primaryTreeId).toBe(8400);
    expect(b?.runes.reasons.map((r) => r.kind)).toEqual(['base', 'popularity']);
    expect(b?.runes.options).toEqual(plain?.runes.options);
    expect(b?.summonerSpells.spellIds).toEqual([4, 14]);
    expect(b?.summonerSpells.reasons).toEqual(plain?.summonerSpells.reasons ?? []);
    expect(b?.summonerSpells.options).toEqual(plain?.summonerSpells.options);
  });

  test('prior strengths of the rune and spell scores', () => {
    expect(kOf('keystone')).toBe(700);
    expect(kOf('runeSecondary')).toBe(1000);
    expect(kOf('runeMinor')).toBe(1000);
    expect(kOf('spells')).toBe(1000);
    expect([0, 1, 2].map(shardK)).toEqual([1000, 3000, 10000]);
  });

  test('rune page built slot by slot: a rare lucky variant does not win', () => {
    // Same page with another first shard: 20 wins in 25 games.
    const lucky = '8400|8300|8439,8401,8473,8242,8345,8347|5008,5010,5011';
    const b = recommendBuild(
      req(LEONA),
      data({
        choices: [
          ...data().choices.filter((r) => r.kind !== 'rune_page'),
          c('rune_page', PAGE_AFTERSHOCK, 700, 350),
          c('rune_page', lucky, 25, 20),
          c('rune_page', PAGE_GLACIAL, 300, 150),
        ],
      }),
    );
    expect(b?.runes).toMatchObject({
      primaryTreeId: 8400,
      secondaryTreeId: 8300,
      runeIds: [8439, 8401, 8473, 8242, 8345, 8347],
      statShardIds: [5007, 5010, 5011],
      // Stats of the keystone (every Aftershock page).
      games: 725,
    });
    expect(b?.runes.reasons.map((r) => r.kind)).toEqual(['base', 'popularity']);
  });

  test('core build 1 is the best ranked 3-item path, never one with too few matches', () => {
    const b = recommendBuild(
      req(LEONA),
      data({
        choices: [
          ...data().choices.filter((r) => r.kind !== 'core3'),
          c('core3', '3190,3050,3065', 13, 12), // 92 % on 13 matches: below altCores.minGames
          c('core3', '3190,3050,3109', 300, 165),
          c('core3', '3075,3050,3065', 400, 216),
        ],
      }),
    );
    const first = b?.items.coreBuilds[0];
    expect(first?.games).toBeGreaterThanOrEqual(300);
    const nonBoots = b?.items.core.map((i) => i.itemId).filter((id) => id !== 3047);
    expect(nonBoots?.slice(0, 3)).not.toEqual([3190, 3050, 3065]);
    expect(b?.items.core.map((i) => i.itemId)).toEqual(first?.items.map((i) => i.itemId) ?? []);
  });

  test('without a path with enough matches, the first three items are picked one at a time', () => {
    const b = recommendBuild(
      req(LEONA),
      data({
        choices: [
          ...data().choices.filter((r) => r.kind !== 'core3'),
          c('core3', '3190,3050,3065', 3, 2),
          c('core3', '3190,3050,3109', 15, 9),
          c('core3', '3075,3050,3065', 10, 5),
        ],
      }),
    );
    expect(b?.items.coreBuilds).toHaveLength(1);
    const nonBoots = b?.items.core.map((i) => i.itemId).filter((id) => id !== 3047);
    expect(nonBoots?.slice(0, 3)).toEqual([3190, 3050, 3109]);
  });

  describe('core builds', () => {
    const withPaths = (...paths: ChoiceRow[]) =>
      data({ choices: [...data().choices.filter((r) => r.kind !== 'core3'), ...paths] });
    const paths = [
      c('core3', '3190,3050,3109', 400, 220),
      c('core3', '3050,3190,3109', 300, 150), // permutation of build 1
      c('core3', '3190,3050,3075', 100, 55), // same first item, one item differs
      c('core3', '3075,3050,3065', 200, 112),
      c('core3', '3050,3109,3065', 150, 84),
      c('core3', '3109,3190,3050', 60, 33), // permutation of build 1
      c('core3', '3065,3075,3011', 15, 8), // too few matches
    ];
    const firstThree = (items: { itemId: number }[]) =>
      items
        .map((i) => i.itemId)
        .filter((id) => id !== 3047)
        .slice(0, 3);

    test('alternatives: other item sets with enough matches, best first, each filled with boots', () => {
      const b = recommendBuild(req(LEONA), withPaths(...paths));
      const builds = b?.items.coreBuilds ?? [];
      expect(builds.map((x) => firstThree(x.items))).toEqual([
        [3190, 3050, 3109],
        [3075, 3050, 3065],
        [3050, 3109, 3065],
      ]);
      expect(b?.items.core.map((i) => i.itemId)).toEqual(
        builds[0]?.items.map((i) => i.itemId) ?? [],
      );
      // Build 1's record: on the build, and on the first core item for one-build clients.
      expect(builds[0]?.items[0]?.reasons.some((r) => r.kind === 'base')).toBe(false);
      expect(b?.items.core[0]?.reasons[0]?.label).toMatch(/^Most successful first three items: /);
      for (const build of builds) {
        expect(build.items).toHaveLength(5);
        expect(build.items.map((i) => i.itemId)).toContain(3047);
        expect(build.reasons.length).toBeGreaterThan(0);
      }
      expect(builds[1]?.items.map((i) => i.itemId)).toEqual([3075, 3047, 3050, 3065, 3109]);
      expect(builds[1]).toMatchObject({ games: 200, winRate: 0.56 });
      expect(builds[1]?.share).toBeCloseTo(200 / 1225, 4);
      expect(builds[0]?.reasons[0]?.label).toMatch(
        /^Most successful first three items: 55\.0% win rate, taken in 32\.7% of matches with three completed items \(400 matches\)$/,
      );
      expect(builds[1]?.reasons[0]).toMatchObject({ kind: 'base', games: 200 });
      expect(builds[1]?.reasons[0]?.label).toMatch(
        /^Starts with Thornmail instead of Locket of the Iron Solari: 56\.0% win rate/,
      );
      expect(builds[1]?.reasons[1]).toMatchObject({ kind: 'popularity', games: 200 });
      expect(builds[1]?.reasons[1]?.label).toBe(
        'vs core build 1: 56.0% vs 55.0% win rate, 2.0× less popular (200 matches vs 400 matches)',
      );
    });

    test('the same first item counts as different with at least two other items', () => {
      const b = recommendBuild(
        req(LEONA),
        withPaths(paths[0] as ChoiceRow, c('core3', '3190,3075,3065', 200, 112)),
      );
      const second = b?.items.coreBuilds[1];
      expect(second && firstThree(second.items)).toEqual([3190, 3075, 3065]);
      expect(second?.reasons[0]?.label).toMatch(
        /^Thornmail \+ Spirit Visage instead of Zeke's Convergence \+ Knight's Vow: /,
      );
    });

    test('no alternative when the data does not support one', () => {
      // Only a permutation of build 1.
      expect(recommendBuild(req(LEONA), data())?.items.coreBuilds).toHaveLength(1);
      // A path doing clearly worse than the other 3-item paths.
      const worse = recommendBuild(
        req(LEONA),
        withPaths(paths[0] as ChoiceRow, c('core3', '3075,3050,3065', 300, 120)),
      );
      expect(worse?.items.coreBuilds).toHaveLength(1);
    });

    test('a build whose items do notably better vs the lane opponent says so', () => {
      const b = recommendBuild(req({ ...LEONA, enemies: [{ championId: 412, role: 'UTILITY' }] }), {
        ...withPaths(...paths),
        vs: [vs(CUR, 89, 412, 'UTILITY', 300, 150)],
        // Thornmail: 75 % vs Thresh when built.
        choiceMatchups: [
          {
            opponentId: 412,
            opponentPosition: 'UTILITY',
            kind: 'item',
            choice: '3075',
            games: 60,
            wins: 45,
          },
        ],
      });
      const [first, second] = b?.items.coreBuilds ?? [];
      expect(first?.reasons.some((r) => r.kind === 'matchup')).toBe(false);
      expect(second?.reasons[0]).toMatchObject({
        kind: 'matchup',
        itemId: 3075,
        championIds: [412],
        games: 60,
      });
      expect(second?.reasons[0]?.label).toMatch(
        /^\+\d+\.\d% vs Thresh when Thornmail is built \(60 matches\)$/,
      );
    });
  });

  describe('items compared with players at the same point of their build', () => {
    const done = (choice: string, games: number, wins: number) =>
      c('items_done', choice, games, wins);
    // Leona: players with 4+ items win 65 %; Chemtech Putrifier is a 4th item (50 % overall).
    const choices = [
      ...data().choices.filter((r) => r.kind !== 'item' || r.choice !== '3011'),
      c('item', '3011', 60, 30, 4),
      done('1', 200, 70),
      done('2', 300, 140),
      done('3', 300, 160),
      done('4', 150, 95),
      done('5', 50, 35),
    ];
    const t = (kind: ChoiceKind, choice: string, games: number, wins: number): ChoiceTraitRow => ({
      trait: 'HIGH_HEALING',
      kind,
      choice,
      games,
      wins,
    });
    const healing = (ctxDone: ChoiceTraitRow[]) =>
      recommendBuild(
        req({
          ...LEONA,
          enemies: [
            { championId: 16, role: 'UTILITY' },
            { championId: 19, role: 'JUNGLE' },
          ],
        }),
        data({
          choices,
          championTraits: [
            traitsOf(CUR, 89),
            traitsOf(CUR, 16, { healingPerMin: 120 }),
            traitsOf(CUR, 19, { healingPerMin: 60 }),
          ],
          compTraits: [
            {
              patch: CUR,
              position: 'UTILITY',
              championId: 89,
              side: 'enemy',
              trait: 'HIGH_HEALING',
              games: 300,
              wins: 150,
            },
          ],
          // 75 % when built vs heal-heavy teams.
          choiceTraits: [t('item', '3011', 60, 45), ...ctxDone],
        }),
      );

    test('no swap when the item only wins as much as players that far into their build', () => {
      // Vs heal-heavy teams, players with 4+ items win 77.5 %.
      const b = healing([t('items_done', '1', 220, 88), t('items_done', '4', 80, 62)]);
      expect(b?.items.situational.map((s) => s.itemId)).not.toContain(3011);
    });

    test('a swap when it beats them', () => {
      // Vs heal-heavy teams, players with 4+ items win 62.5 %.
      const b = healing([t('items_done', '1', 140, 50), t('items_done', '4', 160, 100)]);
      const swap = b?.items.situational.find((s) => s.itemId === 3011);
      expect(swap?.reasons[0]).toMatchObject({ kind: 'item_swap', games: 60 });
    });

    test('item reasons say how the item does vs that stage', () => {
      const b = recommendBuild(req(LEONA), data({ choices }));
      const item = b?.items.core.find((i) => i.itemId === 3109);
      expect(item?.reasons.at(-1)?.label).toMatch(
        /^Built in 80\.0% of games, [+−]?\d+\.\d% vs players at the same point of their build \(800 games\)$/,
      );
    });
  });

  describe('item lists', () => {
    const wpa = (
      itemId: number,
      stage: number,
      purchases: number,
      res: number,
      kind: 'item' | 'boots' = 'item',
      patch = CUR,
    ): ItemWpaRow => ({ patch, kind, stage, itemId, purchases, resSum: Math.round(res * 1e6) });

    test('without purchase data: the usual build from the mean slots, no flag, no number', () => {
      const b = recommendBuild(req(LEONA), data());
      expect(b?.items.starters.map((s) => s.itemIds)).toEqual([[2003, 2003, 3865]]);
      // Mean slot 1.4 → item 1, 1.6 → item 2, 3 → item 3, then 3.8 / 4.2 / 4 → item 4 by games.
      expect(b?.items.legendary.map((x) => [x.itemId, x.usualStage])).toEqual([
        [3190, 0],
        [3050, 1],
        [3109, 2],
        [3075, 3],
        [3065, 3],
        [3011, 3],
      ]);
      // Boots: completed items before them, rounded; the most bought first.
      expect(b?.items.boots.map((x) => [x.itemId, x.usualStage])).toEqual([
        [3047, 1],
        [3111, 1],
      ]);
      for (const option of [...(b?.items.legendary ?? []), ...(b?.items.boots ?? [])]) {
        expect(option).toMatchObject({ impact: 0, delta: 0 });
        expect(option.flag).toBeUndefined();
        expect(option.stageShare).toBeUndefined();
        expect(option.adaptations).toBeUndefined();
        expect(option.reasons).toHaveLength(1);
        expect(option.reasons[0]?.kind).toBe('popularity');
        expect(option.confidence).toBeGreaterThan(0);
      }
      expect(b?.items.legendary[1]?.reasons[0]?.label).toBe('Usually item 2, in 100.0% of games');
      expect(b?.items.boots[0]?.reasons[0]?.label).toBe('Usually after item 1, in 60.0% of games');
    });

    test('starters: the plain shrunk delta (k 1,000), no lane-opponent shift', () => {
      const b = recommendBuild(
        req({ ...LEONA, enemies: [{ championId: 412, role: 'UTILITY' }] }),
        data({
          choices: [
            ...data().choices.filter((r) => r.kind !== 'starter'),
            c('starter', '2003,2003,3865', 800, 410),
            c('starter', '1054,2003,3865', 200, 90),
          ],
          vs: [vs(CUR, 89, 412, 'UTILITY', 300, 150)],
          // The rare start wins far more vs Thresh: it no longer moves its number.
          choiceMatchups: [
            {
              opponentId: 412,
              opponentPosition: 'UTILITY',
              kind: 'starter',
              choice: '1054,2003,3865',
              games: 100,
              wins: 80,
            },
          ],
        }),
      );
      const starters = b?.items.starters ?? [];
      expect(starters.map((s) => s.itemIds[0])).toEqual([2003, 1054]);
      // 51.25 % vs 50 % over 800 games, 45 % over 200.
      expect(starters[0]?.delta).toBeCloseTo((0.0125 * 800) / 1800, 4);
      expect(starters[1]?.delta).toBeCloseTo((-0.05 * 200) / 1200, 4);
      for (const s of starters) {
        expect(s.impact).toBe(s.delta);
        expect(s.reasons.map((r) => r.kind)).toEqual(['base']);
      }
    });

    test('flags where the win probability added is clear, slot by slot', () => {
      const b = recommendBuild(
        req(LEONA),
        data({
          itemWpa: [
            // Stage 0: Locket clearly above the other first items, Knight's Vow clearly below.
            wpa(3190, 0, 6000, 150),
            wpa(3109, 0, 4000, -150),
            // Zeke's: no measurable difference.
            wpa(3050, 1, 900, 2),
            wpa(3075, 1, 100, -2),
          ],
        }),
      );
      const legendary = b?.items.legendary ?? [];
      // Slot 1 by purchases there, then Zeke's and Thornmail (slot 2). The items without a
      // purchase row are in no slot.
      expect(legendary.map((x) => [x.itemId, x.stage])).toEqual([
        [3190, 0],
        [3109, 0],
        [3050, 1],
        [3075, 1],
      ]);
      const [locket, vow, zekes] = legendary;
      // Locket: U = 150, N = 6,000 → A = 150 / 6,500, T = (150 + 3,000 A) / 9,000.
      const t = (150 + (3000 * 150) / 6500) / 9000;
      expect(locket?.flag).toEqual({
        kind: 'underrated',
        points: Math.round(t * 1000) / 10,
        uncertainty: expect.any(Number),
        purchases: 6000,
      });
      expect(locket).toMatchObject({
        stage: 0,
        usualStage: 0,
        stageShare: 0.6,
        stagePurchases: 6000,
      });
      expect(locket?.impact).toBeCloseTo(t, 4);
      expect(locket?.reasons[0]).toMatchObject({ kind: 'base', games: 6000 });
      expect(locket?.reasons[0]?.label).toMatch(
        /^Underrated as item 1: players who bought it then won 2\.4 points more often than their gold and experience at that moment predicted \(± 0\.\d points, 6,000 purchases\)$/,
      );
      expect(vow?.flag?.kind).toBe('avoid');
      expect(vow?.flag?.points).toBeLessThan(-1);
      expect(vow?.reasons[0]?.label).toMatch(/^Avoid as item 1: .* won 3\.6 points less often/);
      // No flag: no number in the old fields either, only the shrunk value in `delta`.
      expect(zekes?.flag).toBeUndefined();
      expect(zekes?.impact).toBe(0);
      expect(zekes?.delta).not.toBe(0);
      expect(zekes?.reasons.map((r) => r.kind)).toEqual(['popularity']);
      expect(zekes?.reasons[0]?.label).toBe(
        'Chosen as item 2 by 90.0% of the players who complete one (900 purchases); bought at some point in 100.0% of games',
      );
      // Desktop ≤ 0.11.0 sorts by impact: the underrated item first, the avoid one last.
      const old = [...legendary].sort((a, b) => b.impact - a.impact).map((x) => x.itemId);
      expect(old[0]).toBe(3190);
      expect(old.at(-1)).toBe(3109);
    });

    test('legendary items: one row per slot where the item is a regular choice', () => {
      const b = recommendBuild(
        req(LEONA),
        data({
          itemWpa: [
            wpa(3190, 0, 900, 0),
            wpa(3109, 0, 100, 0),
            // Slot 2: Knight's Vow again, Zeke's; Thornmail under 5% of the slot.
            wpa(3109, 1, 500, 0),
            wpa(3050, 1, 460, 0),
            wpa(3075, 1, 40, 0),
            // Slot 4: few games get there. Thornmail (30 of 49) is listed, Spirit Visage is not
            // (19 purchases, under the 20 needed).
            wpa(3075, 3, 30, 0),
            wpa(3065, 3, 19, 0),
            // Slot 5: nothing with 20 purchases, no row.
            wpa(3011, 4, 12, 0),
          ],
        }),
      );
      const legendary = b?.items.legendary ?? [];
      expect(legendary.map((x) => [x.itemId, x.stage, x.stageShare])).toEqual([
        [3190, 0, 0.9],
        [3109, 0, 0.1],
        [3109, 1, 0.5],
        [3050, 1, 0.46],
        [3075, 3, 0.612],
      ]);
      // The share of games is the item's, whatever the slot.
      expect(legendary.filter((x) => x.itemId === 3109).map((x) => x.share)).toEqual([0.8, 0.8]);
      // The shares of a slot never pass 100%.
      for (const stage of [0, 1, 3]) {
        const total = legendary
          .filter((x) => x.stage === stage)
          .reduce((t, x) => t + (x.stageShare ?? 0), 0);
        expect(total).toBeLessThanOrEqual(1);
      }
    });

    test('legendary items: at most six per slot, the most bought', () => {
      const ids = [3190, 3109, 3050, 3075, 3065, 3011, 3222];
      const b = recommendBuild(
        req(LEONA),
        data({
          choices: [...data().choices, c('item', '3222', 300, 150, 2)],
          items: new Map([
            ...items,
            [
              3222,
              {
                id: 3222,
                name: "Mikael's Blessing",
                tags: ['SpellBlock'],
                isBoots: false,
                isCompleted: true,
              },
            ],
          ]),
          itemWpa: ids.map((id, i) => wpa(id, 2, 200 - i * 10, 0)),
        }),
      );
      expect(b?.items.legendary.map((x) => x.itemId)).toEqual(ids.slice(0, 6));
    });

    test('boots flags use their own table', () => {
      const b = recommendBuild(
        req(LEONA),
        data({
          itemWpa: [
            wpa(3047, 1, 8000, -200, 'boots'),
            wpa(3111, 1, 2000, 200, 'boots'),
            // Legendary rows never count for boots.
            wpa(3047, 1, 8000, 500),
          ],
        }),
      );
      const boots = b?.items.boots ?? [];
      expect(boots.map((x) => x.itemId)).toEqual([3047, 3111]);
      expect(boots[0]?.flag?.kind).toBe('avoid');
      expect(boots[1]?.flag?.kind).toBe('underrated');
      expect(boots[0]?.reasons[0]?.label).toMatch(/^Avoid after item 1: /);
    });

    test('the previous patch counts with the build weight', () => {
      const prev = '15.21';
      const rows = [wpa(3190, 0, 6000, 150, 'item', prev), wpa(3109, 0, 4000, -150, 'item', prev)];
      const at = (previousWeight: number) =>
        recommendBuild(
          req(LEONA),
          data({
            previousPatch: prev,
            patch: { patches: [CUR, prev], previousWeight, previousShare: 0.5, currentGames: 1000 },
            itemWpa: rows,
          }),
        )?.items.legendary.find((x) => x.itemId === 3190);
      expect(at(1)?.flag?.purchases).toBe(6000);
      expect(at(0.5)?.stageShare).toBe(0.6);
      expect(at(0)?.flag).toBeUndefined();
      expect(at(0)?.stageShare).toBeUndefined();
    });

    describe('purchase adaptations', () => {
      // 10,000 games; the enemy team is AD-heavy (Darius + Lee Sin), Thresh is the lane opponent.
      const body = req({
        ...LEONA,
        enemies: [
          { championId: 122, role: 'TOP' },
          { championId: 64, role: 'JUNGLE' },
          { championId: 412, role: 'UTILITY' },
        ],
      });
      const t = (kind: ChoiceKind, choice: string, games: number): ChoiceTraitRow => ({
        trait: 'AD_HEAVY',
        kind,
        choice,
        games,
        wins: games / 2,
      });
      const m = (kind: ChoiceKind, choice: string, games: number): ChoiceMatchupRow => ({
        opponentId: 412,
        opponentPosition: 'UTILITY',
        kind,
        choice,
        games,
        wins: games / 2,
      });
      const base = {
        baseline: { games: 10_000, wins: 5000 },
        roleStats: [
          ...data().roleStats,
          role(CUR, 122, 'TOP', 1000, 500),
          role(CUR, 64, 'JUNGLE', 1000, 500),
        ],
        choices: [
          ...data().choices.filter((r) => r.kind !== 'boots' && r.kind !== 'item'),
          c('boots', '3047', 3000, 1500, 1),
          c('boots', '3111', 2000, 1000, 1),
          c('item', '3190', 9000, 4500, 1.2),
          c('item', '3075', 2000, 1000, 3),
        ],
        championTraits: [
          traitsOf(CUR, 89),
          traitsOf(CUR, 122, { physicalShare: 0.95, magicShare: 0.05 }),
          traitsOf(CUR, 64, { physicalShare: 0.95, magicShare: 0.05 }),
          traitsOf(CUR, 412, { physicalShare: 0.3, magicShare: 0.65 }),
        ],
        compTraits: [
          {
            patch: CUR,
            position: 'UTILITY' as const,
            championId: 89,
            side: 'enemy' as const,
            trait: 'AD_HEAVY' as const,
            games: 2000,
            wins: 1000,
          },
        ],
        vs: [vs(CUR, 89, 412, 'UTILITY', 400, 200)],
        itemWpa: [wpa(3190, 0, 9000, 0), wpa(3075, 2, 2000, 0)],
      };

      test('said as what players do, against the trait and the lane opponent', () => {
        const b = recommendBuild(
          body,
          data({
            ...base,
            choiceTraits: [
              t('boots', '3047', 1140),
              t('boots', '3111', 200),
              t('item', '3190', 1800),
              t('item', '3075', 900),
            ],
            choiceMatchups: [
              m('boots', '3047', 300),
              m('boots', '3111', 80),
              m('item', '3190', 360),
              m('item', '3075', 100),
            ],
          }),
        );
        const steelcaps = b?.items.boots.find((x) => x.itemId === 3047);
        expect(steelcaps?.adaptations?.map((x) => x.label)).toEqual([
          // (3,000 − 300) / 9,600 = 28 %; (3,000 − 1,140) / 8,000 = 23 %.
          'Bought in 75% of games against Thresh (28% otherwise)',
          'Bought in 57% of games against AD-heavy teams (23% otherwise)',
        ]);
        expect(steelcaps?.adaptations?.[1]).toMatchObject({
          kind: 'vs_comp',
          trait: 'AD_HEAVY',
          games: 2000,
          share: 0.57,
          otherShare: 0.233,
        });
        expect(steelcaps?.adaptations?.[0]).toMatchObject({ kind: 'matchup', championId: 412 });
        expect(steelcaps?.reasons.map((r) => [r.kind, r.delta])).toEqual([
          ['matchup', 0],
          ['vs_comp', 0],
          ['popularity', 0],
        ]);
        // Mercury's less often vs AD-heavy teams: 10 % vs 22.5 %.
        expect(b?.items.boots.find((x) => x.itemId === 3111)?.adaptations?.[0]?.label).toBe(
          'Bought in 10% of games against AD-heavy teams (23% otherwise)',
        );
        // Thornmail: 45 % vs 13.75 % vs AD-heavy teams; vs Thresh 25 % of 400 games but
        // (2,000 − 100) / 9,600 = 19.8 % otherwise: too close.
        const thornmail = b?.items.legendary.find((x) => x.itemId === 3075);
        expect(thornmail?.adaptations?.map((x) => x.kind)).toEqual(['vs_comp']);
        // Locket: 90 % either way.
        expect(b?.items.legendary.find((x) => x.itemId === 3190)?.adaptations).toBeUndefined();
        // Descriptive only: same order and numbers as without any context.
        const plain = recommendBuild(req(LEONA), data(base));
        for (const key of ['boots', 'legendary'] as const) {
          expect(b?.items[key].map((x) => [x.itemId, x.impact, x.delta])).toEqual(
            plain?.items[key].map((x) => [x.itemId, x.impact, x.delta]) ?? [],
          );
        }
      });

      test('not with too few games on either side', () => {
        // Vs AD-heavy teams in 250 games only, no lane opponent.
        const b = recommendBuild(
          req({ ...LEONA, enemies: body.enemies.slice(0, 2) }),
          data({
            ...base,
            compTraits: [
              { ...base.compTraits[0], games: 250, wins: 125 },
            ] as typeof base.compTraits,
            choiceTraits: [t('boots', '3047', 200)],
          }),
        );
        expect(b?.items.boots.find((x) => x.itemId === 3047)?.adaptations).toBeUndefined();
      });
    });
  });

  describe('what players take in this game', () => {
    // Leona support, 10,000 games; Thresh is the lane opponent in 400 of them.
    const m = (
      kind: ChoiceKind,
      choice: string,
      games: number,
      opponentId = 412,
      opponentPosition: 'UTILITY' | 'BOTTOM' = 'UTILITY',
    ): ChoiceMatchupRow => ({ opponentId, opponentPosition, kind, choice, games, wins: games / 2 });
    const choices = [
      ...data().choices.filter(
        (r) => !['rune_page', 'keystone', 'spells', 'starter'].includes(r.kind),
      ),
      c('rune_page', PAGE_AFTERSHOCK, 7000, 3500),
      c('rune_page', PAGE_GLACIAL, 3000, 1500),
      c('keystone', '8439', 7000, 3500),
      c('keystone', '8351', 3000, 1500),
      c('spells', '4,14', 6960, 3480),
      c('spells', '3,4', 3000, 1500),
      c('spells', '1,4', 40, 20),
      c('starter', '2003,2003,3865', 8000, 4000),
      c('starter', '2003,3865', 2000, 1000),
    ];
    const base = {
      baseline: { games: 10_000, wins: 5000 },
      choices,
      vs: [vs(CUR, 89, 412, 'UTILITY', 400, 200)],
    };
    const vsThresh = req({ ...LEONA, enemies: [{ championId: 412, role: 'UTILITY' }] });
    const spell = (b: ReturnType<typeof recommendBuild>, key: string) =>
      b?.summonerSpells.options?.find(
        (o) => [...o.spellIds].sort((x, y) => x - y).join(',') === key,
      );

    test('spells, keystones and starts say how often they are taken against the lane opponent', () => {
      const b = recommendBuild(
        vsThresh,
        data({
          ...base,
          choiceMatchups: [
            m('spells', '3,4', 240),
            m('spells', '4,14', 160),
            m('keystone', '8351', 200),
            m('keystone', '8439', 200),
            m('starter', '2003,3865', 200),
            m('starter', '2003,2003,3865', 200),
          ],
        }),
      );
      // Exhaust: 240 / 400 against Thresh, (3,000 − 240) / 9,600 otherwise.
      expect(spell(b, '3,4')?.adaptations).toEqual([
        {
          kind: 'matchup',
          label: 'Taken in 60% of games against Thresh (29% otherwise)',
          share: 0.6,
          otherShare: 0.288,
          games: 400,
          championId: 412,
        },
      ]);
      expect(spell(b, '4,14')?.adaptations?.[0]?.label).toBe(
        'Taken in 40% of games against Thresh (71% otherwise)',
      );
      // Also among the reasons, without a delta: clients that only list reasons show them.
      expect(spell(b, '3,4')?.reasons.map((r) => [r.kind, r.delta, r.championIds])).toEqual([
        ['base', expect.any(Number), undefined],
        ['matchup', 0, [412]],
      ]);
      const keystone = (id: number) => b?.runes.options?.keystones.find((k) => k.id === id);
      expect(keystone(8351)?.adaptations?.map((x) => x.label)).toEqual([
        'Taken in 50% of games against Thresh (29% otherwise)',
      ]);
      expect(keystone(8439)?.adaptations?.map((x) => x.label)).toEqual([
        'Taken in 50% of games against Thresh (71% otherwise)',
      ]);
      expect(keystone(8351)?.reasons.map((r) => r.kind)).toEqual(['base', 'matchup']);
      const start = (key: string) => b?.items.starters.find((x) => x.itemIds.join(',') === key);
      expect(start('2003,3865')?.adaptations?.map((x) => x.label)).toEqual([
        'Started in 50% of games against Thresh (19% otherwise)',
      ]);
      expect(start('2003,3865')?.reasons.map((r) => r.kind)).toEqual(['base', 'matchup']);

      // Descriptive only: the recommended page and pair, and every figure, as without a lobby.
      const plain = recommendBuild(req(LEONA), data(base));
      expect(b?.runes.selectedPerkIds).toEqual(plain?.runes.selectedPerkIds ?? []);
      expect(b?.summonerSpells.spellIds).toEqual(plain?.summonerSpells.spellIds ?? [0, 0]);
      expect(
        b?.summonerSpells.options?.map((o) => [o.spellIds, o.delta, o.impact, o.share]),
      ).toEqual(
        plain?.summonerSpells.options?.map((o) => [o.spellIds, o.delta, o.impact, o.share]) ?? [],
      );
      expect(b?.runes.options?.keystones.map((k) => [k.id, k.delta, k.share])).toEqual(
        plain?.runes.options?.keystones.map((k) => [k.id, k.delta, k.share]) ?? [],
      );
      expect(b?.items.starters.map((x) => [x.itemIds, x.delta])).toEqual(
        plain?.items.starters.map((x) => [x.itemIds, x.delta]) ?? [],
      );
      for (const o of plain?.summonerSpells.options ?? []) expect(o.adaptations).toBeUndefined();
    });

    test('bot lane: each of the two enemy bot laners is a context of its own', () => {
      // Jinx against Caitlyn (500 games) and Leona (400): Cleanse is the answer to both.
      const b = recommendBuild(
        req({
          championId: 222,
          role: 'BOTTOM',
          enemies: [
            { championId: 51, role: 'BOTTOM' },
            { championId: 89, role: 'UTILITY' },
          ],
        }),
        data({
          baseline: { games: 10_000, wins: 5000 },
          choices: [
            ...choices.filter((r) => r.kind !== 'spells'),
            c('spells', '4,7', 9000, 4500),
            c('spells', '1,4', 1000, 500),
          ],
          vs: [
            vs(CUR, 222, 51, 'BOTTOM', 500, 250, 'BOTTOM'),
            vs(CUR, 222, 89, 'UTILITY', 400, 200, 'BOTTOM'),
          ],
          choiceMatchups: [
            m('spells', '1,4', 200, 51, 'BOTTOM'),
            m('spells', '4,7', 300, 51, 'BOTTOM'),
            m('spells', '1,4', 240, 89, 'UTILITY'),
            m('spells', '4,7', 160, 89, 'UTILITY'),
          ],
        }),
      );
      // The clearest difference first: (1,000 − 240) / 9,600 and (1,000 − 200) / 9,500 otherwise.
      expect(spell(b, '1,4')?.adaptations?.map((x) => [x.label, x.championId])).toEqual([
        ['Taken in 60% of games against Leona (8% otherwise)', 89],
        ['Taken in 40% of games against Caitlyn (8% otherwise)', 51],
      ]);
      expect(spell(b, '4,7')?.adaptations?.map((x) => x.championId)).toEqual([89, 51]);
    });

    test('a pair too rare for the list is listed when players clearly take it more in this game', () => {
      // Cleanse: 40 games of 10,000 (under 0.5 %), 36 of them among the 300 against Thresh.
      const lobby = data({
        ...base,
        vs: [vs(CUR, 89, 412, 'UTILITY', 300, 150)],
        choiceMatchups: [m('spells', '1,4', 36), m('spells', '4,14', 264)],
      });
      const b = recommendBuild(vsThresh, lobby);
      expect(spell(b, '1,4')?.adaptations?.[0]?.label).toBe(
        'Taken in 12% of games against Thresh (0% otherwise)',
      );
      expect(spell(recommendBuild(req(LEONA), lobby), '1,4')).toBeUndefined();
    });

    test('nothing said under 10 points of difference, or with under 300 games on a side', () => {
      // Exhaust in 38 % of the games against Thresh, 29.7 % otherwise.
      const close = recommendBuild(
        vsThresh,
        data({ ...base, choiceMatchups: [m('spells', '3,4', 152), m('spells', '4,14', 248)] }),
      );
      expect(spell(close, '3,4')?.adaptations).toBeUndefined();
      expect(spell(close, '3,4')?.reasons.map((r) => r.kind)).toEqual(['base']);
      // 60 % against Thresh, but in 250 games only.
      const few = recommendBuild(
        vsThresh,
        data({
          ...base,
          vs: [vs(CUR, 89, 412, 'UTILITY', 250, 125)],
          choiceMatchups: [m('spells', '3,4', 150), m('spells', '4,14', 100)],
        }),
      );
      expect(spell(few, '3,4')?.adaptations).toBeUndefined();
    });

    test('against an enemy team profile too: heal-heavy, tanky, high-CC…', () => {
      // Soraka + Warwick: a heal-heavy team, met in 2,000 of the 10,000 games.
      const t = (kind: ChoiceKind, choice: string, games: number): ChoiceTraitRow => ({
        trait: 'HIGH_HEALING',
        kind,
        choice,
        games,
        wins: games / 2,
      });
      const b = recommendBuild(
        req({
          ...LEONA,
          enemies: [
            { championId: 16, role: 'UTILITY' },
            { championId: 19, role: 'JUNGLE' },
          ],
        }),
        data({
          ...base,
          choices: [...choices.filter((r) => r.kind !== 'item'), c('item', '3075', 2000, 1000, 3)],
          itemWpa: [],
          vs: [vs(CUR, 89, 16, 'UTILITY', 100, 50)],
          championTraits: [
            traitsOf(CUR, 89),
            traitsOf(CUR, 16, { healingPerMin: 120 }),
            traitsOf(CUR, 19, { healingPerMin: 60 }),
          ],
          compTraits: [
            {
              patch: CUR,
              position: 'UTILITY',
              championId: 89,
              side: 'enemy',
              trait: 'HIGH_HEALING',
              games: 2000,
              wins: 1000,
            },
          ],
          choiceTraits: [
            t('keystone', '8351', 1000),
            t('keystone', '8439', 1000),
            t('spells', '4,14', 1800),
            t('spells', '3,4', 200),
            t('item', '3075', 900),
          ],
        }),
      );
      expect(
        b?.runes.options?.keystones.find((k) => k.id === 8351)?.adaptations?.[0],
      ).toMatchObject({
        kind: 'vs_comp',
        trait: 'HIGH_HEALING',
        label: 'Taken in 50% of games against heal-heavy teams (25% otherwise)',
        games: 2000,
      });
      // Ignite: 1,800 / 2,000 against them, (6,960 − 1,800) / 8,000 otherwise.
      expect(spell(b, '4,14')?.adaptations?.[0]?.label).toBe(
        'Taken in 90% of games against heal-heavy teams (65% otherwise)',
      );
      // Items too (only AD-heavy and AP-heavy teams before): 900 / 2,000 against 1,100 / 8,000.
      expect(b?.items.legendary.find((x) => x.itemId === 3075)?.adaptations?.[0]?.label).toBe(
        'Bought in 45% of games against heal-heavy teams (14% otherwise)',
      );
    });
  });

  describe('rune page heatmap and ranked spells', () => {
    const healers = {
      championTraits: [
        traitsOf(CUR, 89),
        traitsOf(CUR, 16, { healingPerMin: 120 }),
        traitsOf(CUR, 19, { healingPerMin: 60 }),
      ],
      compTraits: [
        {
          patch: CUR,
          position: 'UTILITY' as const,
          championId: 89,
          side: 'enemy' as const,
          trait: 'HIGH_HEALING' as const,
          games: 3000,
          wins: 1500,
        },
      ],
    };
    const vsHealers = req({
      ...LEONA,
      enemies: [
        { championId: 16, role: 'UTILITY' },
        { championId: 19, role: 'JUNGLE' },
      ],
    });
    const shardTrait = (choice: string, games: number, wins: number): ChoiceTraitRow => ({
      trait: 'HIGH_HEALING',
      kind: 'shard',
      choice,
      games,
      wins,
    });
    const withTenacity = (base: BuildData) => ({
      choices: [
        ...base.choices,
        c('rune_page', '8400|8300|8439,8401,8473,8242,8345,8347|5007,5010,5013', 100, 50),
      ],
    });

    test('every keystone with what is taken under it, the shards of each row and the spell pairs', () => {
      const b = recommendBuild(req(LEONA), data());
      const o = b?.runes.options;
      expect(o?.keystones.map((k) => k.id)).toEqual([8439, 8351]);
      const aftershock = o?.keystones[0];
      expect(aftershock).toMatchObject({ primaryTreeId: 8400, games: 700, share: 0.7 });
      expect(aftershock?.minors.map((r) => r.id).sort()).toEqual([8401, 8473, 8242].sort());
      expect(aftershock?.secondaryTrees.map((t) => t.id)).toEqual([8300]);
      expect(aftershock?.secondaryTrees[0]?.runes.map((r) => r.id).sort()).toEqual([8345, 8347]);
      expect(aftershock?.page).toEqual({
        secondaryTreeId: 8300,
        runeIds: [8401, 8473, 8242, 8345, 8347],
      });
      expect(o?.keystones[1]?.page.secondaryTreeId).toBe(8400);
      expect(o?.shards.map((row) => row.map((cell) => cell.id))).toEqual([[5007], [5010], [5011]]);
      expect(b?.summonerSpells.options?.map((x) => x.spellIds)).toEqual([
        [4, 14],
        [4, 3],
      ]);
      expect(b?.summonerSpells.options?.[0]?.reasons.at(-1)?.label).toContain(
        'Taken in 70.0% of games',
      );
    });

    test('the enemy team never replaces a shard nor moves a shard, keystone or spell score', () => {
      const plain = recommendBuild(vsHealers, data({ ...healers, ...withTenacity(data()) }));
      expect(plain?.runes.statShardIds).toEqual([5007, 5010, 5011]);
      const b = recommendBuild(
        vsHealers,
        data({
          ...healers,
          ...withTenacity(data()),
          // Tenacity far better vs healers (it used to replace the default defense shard), and
          // so are Glacial Augment and Ignite.
          choiceTraits: [
            shardTrait('2:5013', 600, 400),
            shardTrait('2:5011', 2400, 1100),
            { trait: 'HIGH_HEALING', kind: 'keystone', choice: '8351', games: 400, wins: 300 },
            { trait: 'HIGH_HEALING', kind: 'keystone', choice: '8439', games: 400, wins: 150 },
            { trait: 'HIGH_HEALING', kind: 'spells', choice: '3,4', games: 400, wins: 300 },
            { trait: 'HIGH_HEALING', kind: 'spells', choice: '4,14', games: 400, wins: 150 },
          ],
        }),
      );
      expect(b?.runes.statShardIds).toEqual([5007, 5010, 5011]);
      expect(b?.runes.selectedPerkIds.slice(6)).toEqual([5007, 5010, 5011]);
      expect(b?.runes.reasons.map((r) => r.kind)).toEqual(['base', 'popularity']);
      expect(b?.runes.options).toEqual(plain?.runes.options);
      expect(b?.summonerSpells.spellIds).toEqual([4, 14]);
      expect(b?.summonerSpells.reasons.map((r) => r.kind)).toEqual(['base']);
      expect(b?.summonerSpells.options).toEqual(plain?.summonerSpells.options);
    });

    test('every cell and spell pair: impact = delta, its base record as only reason', () => {
      const b = recommendBuild(vsHealers, data({ ...healers, ...withTenacity(data()) }));
      const o = b?.runes.options;
      const cells = [
        ...(o?.keystones ?? []),
        ...(o?.keystones ?? []).flatMap((k) => [
          ...k.minors,
          ...k.secondaryTrees,
          ...k.secondaryTrees.flatMap((t) => t.runes),
        ]),
        ...(o?.shards ?? []).flat(),
        ...(b?.summonerSpells.options ?? []),
      ];
      expect(cells.length).toBeGreaterThan(10);
      for (const cell of cells) {
        // Fields older desktops read are all still there.
        expect(Object.keys(cell)).toEqual(
          expect.arrayContaining([
            'games',
            'share',
            'winRate',
            'delta',
            'impact',
            'confidence',
            'reasons',
          ]),
        );
        expect(cell.impact).toBe(cell.delta);
        expect(cell.reasons.map((r) => r.kind)).toEqual(['base']);
      }
    });

    test('scores shrink toward the choice record over every champion (cross-champion prior)', () => {
      const mu: Record<string, number> = {
        'keystone|8351': 0.01,
        'minor|8401': 0.01,
        'shard|0:5007': 0.02,
        'spells|3,4': 0.02,
      };
      const b = recommendBuild(
        req(LEONA),
        data({ priors: (slot, option) => mu[`${slot}|${option}`] ?? 0 }),
      );
      const o = b?.runes.options;
      // Glacial Augment: raw delta 0 in 300 games, k 700 → (300 × 0 + 700 × 0.01) / 1000.
      expect(o?.keystones.find((k) => k.id === 8351)?.delta).toBe(0.007);
      expect(o?.keystones.find((k) => k.id === 8439)?.delta).toBe(0);
      // Every Aftershock page takes Font of Life: raw 0 in 700 games, k 1,000 → 10 / 1700.
      expect(
        o?.keystones.find((k) => k.id === 8439)?.minors.find((r) => r.id === 8401)?.delta,
      ).toBe(0.0059);
      // Every page takes the offense shard 5007: raw 0 in 1,000 games, k 1,000 → 20 / 2000.
      expect(o?.shards[0]?.[0]).toMatchObject({ id: 5007, delta: 0.01, impact: 0.01 });
      // Flash + Exhaust: 46.7 % in 300 games vs 50 %, k 1,000 → (300 × −1/30 + 1000 × 0.02) / 1300.
      const exhaust = b?.summonerSpells.options?.find((x) => x.spellIds[1] === 3);
      expect(exhaust?.delta).toBe(0.0077);
      // The default pair stays Flash + Ignite (its popularity bonus).
      expect(b?.summonerSpells.spellIds).toEqual([4, 14]);
    });

    test('a strong prior can change a default choice, like the choice own record would', () => {
      const b = recommendBuild(
        req(LEONA),
        data({ priors: (slot, option) => (slot === 'spells' && option === '3,4' ? 0.1 : 0) }),
      );
      expect(b?.summonerSpells.spellIds).toEqual([4, 3]);
    });

    test('a shard that is only better overall does not replace the default one', () => {
      const b = recommendBuild(
        vsHealers,
        data({
          ...healers,
          choices: [
            ...data().choices,
            c('rune_page', '8400|8300|8439,8401,8473,8242,8345,8347|5007,5010,5013', 100, 80),
          ],
        }),
      );
      expect(b?.runes.options?.shards[2]?.[0]?.id).toBe(5013);
      expect(b?.runes.statShardIds[2]).toBe(5011);
    });
  });

  test('data-backed item swap vs an enemy trait', () => {
    const t = (choice: string, games: number, wins: number): ChoiceTraitRow => ({
      trait: 'HIGH_HEALING',
      kind: 'item',
      choice,
      games,
      wins,
    });
    const b = recommendBuild(
      req({
        ...LEONA,
        enemies: [
          { championId: 16, role: 'UTILITY' },
          { championId: 19, role: 'JUNGLE' },
        ],
      }),
      data({
        championTraits: [
          traitsOf(CUR, 89),
          traitsOf(CUR, 16, { healingPerMin: 120 }),
          traitsOf(CUR, 19, { healingPerMin: 60 }),
        ],
        compTraits: [
          {
            patch: CUR,
            position: 'UTILITY',
            championId: 89,
            side: 'enemy',
            trait: 'HIGH_HEALING',
            games: 300,
            wins: 150,
          },
        ],
        choiceTraits: [t('3011', 60, 45), t('3109', 240, 110), t('3075', 200, 100)],
      }),
    );
    const swap = b?.items.situational[0];
    expect(swap?.itemId).toBe(3011);
    expect(swap?.replacesItemId).toBe(3109);
    expect(swap?.reasons[0]).toMatchObject({
      kind: 'item_swap',
      trait: 'HIGH_HEALING',
      games: 60,
      itemId: 3011,
    });
    expect(swap?.reasons[0]?.label).toContain('vs heal-heavy teams when built instead of');
  });

  describe('situational items', () => {
    /** Enemies that are AD-heavy, high CC, heal-heavy, tanky and ranged at once. */
    const enemies = [
      { championId: 16, role: 'UTILITY' },
      { championId: 19, role: 'JUNGLE' },
    ];
    const enemy = {
      physicalShare: 0.7,
      magicShare: 0.25,
      ccPerMin: 1,
      healingPerMin: 100,
      tankinessPerMin: 2000,
      isRanged: true,
    };
    const TRAITS = ['AD_HEAVY', 'HIGH_CC', 'HIGH_HEALING', 'TANKY', 'POKE_RANGED'] as const;
    const traitData = (rows: ChoiceTraitRow[]): Partial<BuildData> => ({
      championTraits: [traitsOf(CUR, 89), traitsOf(CUR, 16, enemy), traitsOf(CUR, 19, enemy)],
      compTraits: TRAITS.map((trait) => ({
        patch: CUR,
        position: 'UTILITY' as const,
        championId: 89,
        side: 'enemy' as const,
        trait,
        games: 300,
        wins: 150,
      })),
      choiceTraits: rows,
    });
    const t = (trait: ChoiceTraitRow['trait'], item: number, wins: number): ChoiceTraitRow => ({
      trait,
      kind: 'item',
      choice: String(item),
      games: 100,
      wins,
    });

    test('ranked by data-backed delta before the cap, whatever the trait order', () => {
      const b = recommendBuild(
        req({ ...LEONA, enemies: [...enemies, { championId: 412, role: 'UTILITY' }] }),
        data({
          ...traitData([
            t('AD_HEAVY', 9002, 60),
            t('HIGH_CC', 9003, 62),
            t('HIGH_HEALING', 9001, 75), // the strongest answer, late in the trait order
            t('TANKY', 9004, 64),
            t('POKE_RANGED', 9005, 66),
          ]),
          vs: [vs(CUR, 89, 412, 'UTILITY', 300, 150)],
          choiceMatchups: [
            {
              opponentId: 412,
              opponentPosition: 'UTILITY',
              kind: 'item',
              choice: '9006',
              games: 100,
              wins: 58,
            },
          ],
        }),
      );
      const situational = b?.items.situational ?? [];
      // Six data-backed answers, four kept: the largest deltas, best first.
      expect(situational.map((s) => s.itemId)).toEqual([9001, 9005, 9004, 9003]);
      expect(situational[0]?.reasons[0]).toMatchObject({
        kind: 'item_swap',
        trait: 'HIGH_HEALING',
      });
      const deltas = situational.map((s) => s.reasons[0]?.delta ?? 0);
      expect(deltas).toEqual([...deltas].sort((x, y) => y - x));
    });

    test('an item answering several traits is listed once, for the trait it helps most', () => {
      // 9002 is the best answer to AD_HEAVY (small delta) and to TANKY (large delta): TANKY ranks
      // before AD_HEAVY, so it gets 9002 (in trait order AD_HEAVY took it first), and AD_HEAVY,
      // ranked last, is past the cap.
      const b = recommendBuild(
        req({ ...LEONA, enemies }),
        data(
          traitData([
            t('AD_HEAVY', 9002, 58),
            t('HIGH_CC', 9003, 62),
            t('HIGH_HEALING', 9001, 75),
            t('TANKY', 9002, 70),
            t('POKE_RANGED', 9005, 66),
          ]),
        ),
      );
      const ids = b?.items.situational.map((s) => s.itemId);
      expect(ids).toEqual([9001, 9002, 9005, 9003]);
      expect(new Set(ids).size).toBe(ids?.length ?? 0);
      const tanky = b?.items.situational.find((s) => s.itemId === 9002);
      expect(tanky?.reasons[0]).toMatchObject({ trait: 'TANKY' });
    });

    test('ties go to the lowest item id, whatever the row order', () => {
      const rows = [t('HIGH_HEALING', 9020, 70), t('HIGH_HEALING', 9010, 70)];
      for (const order of [rows, [...rows].reverse()]) {
        const b = recommendBuild(req({ ...LEONA, enemies }), data(traitData(order)));
        expect(b?.items.situational.map((s) => s.itemId)).toEqual([9010]);
      }
    });
  });

  describe('situational items from the own team', () => {
    /** Jinx (bot duo partner) + Lee Sin: an AP-heavy pair (and neither ranged- nor melee-heavy). */
    const allies = [
      { championId: 222, role: 'BOTTOM' },
      { championId: 64, role: 'JUNGLE' },
    ];
    const apAlly = { physicalShare: 0.3, magicShare: 0.7 };
    /** Soraka + Warwick: a heal-heavy enemy pair. */
    const enemies = [
      { championId: 16, role: 'UTILITY' },
      { championId: 19, role: 'JUNGLE' },
    ];
    const championTraits = [
      traitsOf(CUR, 89),
      traitsOf(CUR, 222, apAlly),
      traitsOf(CUR, 64, { ...apAlly, isRanged: false }),
      traitsOf(CUR, 16, { healingPerMin: 120 }),
      traitsOf(CUR, 19, { healingPerMin: 60, isRanged: false }),
    ];
    const compTrait = (side: 'enemy' | 'ally', trait: ChoiceTraitRow['trait']) => ({
      patch: CUR,
      position: 'UTILITY' as const,
      championId: 89,
      side,
      trait,
      games: 300,
      wins: 150,
    });
    /** Leona with Jinx: 300 games, 50 %. */
    const withJinx = [withAlly(CUR, 89, 222, 'BOTTOM', 300, 150)];
    const duo = (item: number, games: number, wins: number): ChoiceDuoRow => ({
      partnerId: 222,
      partnerPosition: 'BOTTOM',
      kind: 'item',
      choice: String(item),
      games,
      wins,
    });
    const trait = (
      t: ChoiceTraitRow['trait'],
      item: number,
      games: number,
      wins: number,
    ): ChoiceTraitRow => ({ trait: t, kind: 'item', choice: String(item), games, wins });

    test('an item that works with the duo partner, with a duo reason', () => {
      const b = recommendBuild(
        req({ ...LEONA, allies }),
        data({ championTraits, with: withJinx, choiceDuos: [duo(9007, 100, 70)] }),
      );
      expect(b?.items.situational.map((s) => s.itemId)).toEqual([9007]);
      const reason = b?.items.situational[0]?.reasons[0];
      expect(reason).toMatchObject({ kind: 'duo', championIds: [222], games: 100, itemId: 9007 });
      expect(reason?.delta).toBeGreaterThan(0);
      expect(reason?.label).toMatch(/^\+\d+\.\d% with Jinx when built \(100 games\)$/);
    });

    test('a guessed duo partner (role unknown) counts too', () => {
      const b = recommendBuild(
        req({ ...LEONA, allies: [{ championId: 222, role: null }] }),
        data({ with: withJinx, choiceDuos: [duo(9007, 100, 70)] }),
      );
      expect(b?.items.situational[0]?.reasons[0]).toMatchObject({
        kind: 'duo',
        championIds: [222],
      });
    });

    test('an item that works with an ally composition trait, with a with_comp reason', () => {
      const b = recommendBuild(
        req({ ...LEONA, allies }),
        data({
          championTraits,
          compTraits: [compTrait('ally', 'AP_HEAVY')],
          choiceAllyTraits: [trait('AP_HEAVY', 9008, 100, 70), trait('MELEE_HEAVY', 9009, 100, 90)],
        }),
      );
      // MELEE_HEAVY is not a trait of these allies: its rows are ignored.
      expect(b?.items.situational.map((s) => s.itemId)).toEqual([9008]);
      const swap = b?.items.situational[0];
      expect(swap?.replacesItemId).not.toBeNull();
      expect(swap?.reasons[0]).toMatchObject({ kind: 'with_comp', trait: 'AP_HEAVY', games: 100 });
      expect(swap?.reasons[0]?.label).toMatch(
        /^\+\d+\.\d% with AP-heavy allies when built instead of .+ \(100 games\)$/,
      );
    });

    test('ally and enemy contexts are ranked together by delta', () => {
      const run = (duoWins: number, enemyWins: number) =>
        recommendBuild(
          req({ ...LEONA, allies, enemies }),
          data({
            championTraits,
            compTraits: [compTrait('enemy', 'HIGH_HEALING')],
            choiceTraits: [trait('HIGH_HEALING', 9001, 100, enemyWins)],
            with: withJinx,
            choiceDuos: [duo(9007, 100, duoWins)],
          }),
        )?.items.situational.map((s) => [s.itemId, s.reasons[0]?.kind]);
      expect(run(75, 65)).toEqual([
        [9007, 'duo'],
        [9001, 'item_swap'],
      ]);
      expect(run(65, 75)).toEqual([
        [9001, 'item_swap'],
        [9007, 'duo'],
      ]);
    });

    test('an item answering an enemy and an ally context goes to the one it helps most', () => {
      const b = recommendBuild(
        req({ ...LEONA, allies, enemies }),
        data({
          championTraits,
          compTraits: [compTrait('enemy', 'HIGH_HEALING')],
          choiceTraits: [trait('HIGH_HEALING', 9001, 100, 65)],
          with: withJinx,
          choiceDuos: [duo(9001, 100, 75)],
        }),
      );
      const listed = b?.items.situational.filter((s) => s.itemId === 9001) ?? [];
      expect(listed).toHaveLength(1);
      expect(listed[0]?.reasons[0]).toMatchObject({ kind: 'duo', championIds: [222] });
    });

    test('no ally swap without enough games or gain, and no tag rule for allies', () => {
      const run = (rows: ChoiceDuoRow[], extra: Partial<BuildData> = {}) =>
        recommendBuild(
          req({ ...LEONA, allies }),
          data({
            championTraits,
            compTraits: [compTrait('ally', 'AP_HEAVY')],
            with: withJinx,
            choiceDuos: rows,
            ...extra,
          }),
        )?.items.situational;
      // Under minContextGames (15), however good.
      expect(run([duo(9007, 14, 14)])).toEqual([]);
      // Gain under swapMinGain (0.01): 51 % with Jinx vs 49.5 % without, shrunk.
      expect(run([duo(9007, 100, 51)])).toEqual([]);
      // Good with Jinx, but no better than overall (+13 points either way).
      const strong = [...data().choices, c('item', '9008', 200, 130, 4.5)];
      expect(run([duo(9008, 100, 66)], { choices: strong })).toEqual([]);
    });

    test('a core item that does notably better with the duo partner says so', () => {
      // Knight's Vow (core) with Jinx: 67 % vs 33 % without her.
      const b = recommendBuild(
        req({ ...LEONA, allies }),
        data({ championTraits, with: withJinx, choiceDuos: [duo(3109, 150, 100)] }),
      );
      expect(b?.items.situational).toEqual([]);
      const knightsVow = b?.items.core.find((i) => i.itemId === 3109);
      expect(knightsVow?.reasons[0]).toMatchObject({
        kind: 'duo',
        championIds: [222],
        games: 150,
        itemId: 3109,
      });
      expect(knightsVow?.reasons[0]?.label).toMatch(/^\+\d+\.\d% with Jinx when built/);
    });
  });

  test('base choices: equal records go to the lowest key, whatever the row order', () => {
    const tied = [c('spells', '4,14', 500, 250), c('spells', '3,4', 500, 250)];
    const rest = data().choices.filter((ch) => ch.kind !== 'spells');
    for (const order of [tied, [...tied].reverse()]) {
      const b = recommendBuild(req(LEONA), data({ choices: [...rest, ...order] }));
      expect(b?.summonerSpells.spellIds).toEqual([4, 3]);
    }
  });

  test('tag rule fallback when the trait has no data', () => {
    const healers = {
      ...LEONA,
      enemies: [
        { championId: 16, role: 'UTILITY' },
        { championId: 19, role: 'JUNGLE' },
      ],
    };
    const championTraits = [
      traitsOf(CUR, 16, { healingPerMin: 120 }),
      traitsOf(CUR, 19, { healingPerMin: 60 }),
    ];
    // Thornmail (anti-heal) is in the core: it gets the reason, nothing is added.
    const withThornmail = recommendBuild(req(healers), data({ championTraits }));
    const thornmail = withThornmail?.items.core.find((i) => i.itemId === 3075);
    expect(thornmail?.reasons[0]).toMatchObject({ kind: 'tag_rule', trait: 'HIGH_HEALING' });
    expect(withThornmail?.items.situational).toEqual([]);

    // Without it, the anti-heal item this champion builds is suggested.
    const choices = data().choices.filter((ch) => ch.choice !== '3075');
    const b = recommendBuild(req(healers), data({ championTraits, choices }));
    const rule = b?.items.situational.find((s) => s.reasons[0]?.kind === 'tag_rule');
    expect(rule?.itemId).toBe(3011);
    expect(rule?.reasons[0]).toMatchObject({
      kind: 'tag_rule',
      delta: 0,
      games: 0,
      trait: 'HIGH_HEALING',
    });
  });

  test('says when the previous patch weighs most', () => {
    const b = recommendBuild(
      req(LEONA),
      data({
        previousPatch: '15.21',
        patch: {
          patches: [CUR, '15.21'],
          previousWeight: 1,
          previousShare: 0.96,
          currentGames: 40,
        },
      }),
    );
    expect(b?.patchesUsed).toEqual([CUR, '15.21']);
    expect(b?.runes.reasons[0]).toMatchObject({
      kind: 'patch_fallback',
      label: 'Mostly 15.21 data: 40 games on 15.22 so far',
      games: 1000,
    });
  });

  test('no patch reason while the current patch weighs most, both patches still listed', () => {
    const b = recommendBuild(
      req(LEONA),
      data({
        previousPatch: '15.21',
        patch: {
          patches: [CUR, '15.21'],
          previousWeight: 1,
          previousShare: 0.3,
          currentGames: 700,
        },
      }),
    );
    expect(b?.patchesUsed).toEqual([CUR, '15.21']);
    expect(b?.runes.reasons.some((r) => r.kind === 'patch_fallback')).toBe(false);
  });

  test('no games on the current patch yet: says so, unless the whole role has none', () => {
    const previousOnly = {
      previousPatch: '15.21',
      patch: { patches: [CUR, '15.21'], previousWeight: 0.6, previousShare: 1, currentGames: 0 },
    };
    // Other supports have games on 15.22 (Leona's own row is the fixture's, kept for the roles).
    const b = recommendBuild(req(LEONA), data(previousOnly));
    expect(b?.runes.reasons[0]).toMatchObject({
      kind: 'patch_fallback',
      label: '15.21 data: no games on 15.22 yet',
      games: 1000,
    });
    // No support row on 15.22 at all: every build would say it, so none does.
    const noRole = recommendBuild(
      req(LEONA),
      data({
        ...previousOnly,
        roleStats: data().roleStats.filter((r) => r.position !== 'UTILITY'),
      }),
    );
    expect(noRole?.runes.reasons.some((r) => r.kind === 'patch_fallback')).toBe(false);
  });

  test('support quest upgrade: the most played one (no measurable difference), with its reasons', () => {
    // The less played upgrade wins more, but upgrades show no real difference: popularity decides.
    const quest = [c('quest_item', '3869', 600, 300), c('quest_item', '3876', 350, 200)];
    const b = recommendBuild(req(LEONA), data({ choices: [...data().choices, ...quest] }));
    expect(b?.items.questUpgrade?.itemId).toBe(3869);
    expect(b?.items.questUpgrade?.reasons).toEqual([
      {
        kind: 'base',
        label:
          'Most played quest upgrade (Celestial Opposition): 50.0% win rate, picked in 63.2% of games (600 games)',
        delta: 0,
        games: 600,
      },
    ]);
    // Not in the other item lists.
    const listed = [...(b?.items.starting ?? []), ...(b?.items.core ?? [])].map((i) => i.itemId);
    expect(listed).not.toContain(3869);
  });

  test('support quest upgrade does not switch with the lane opponent', () => {
    const m = (choice: string, games: number, wins: number): ChoiceMatchupRow => ({
      opponentId: 412,
      opponentPosition: 'UTILITY',
      kind: 'quest_item',
      choice,
      games,
      wins,
    });
    const quest = [c('quest_item', '3869', 600, 330), c('quest_item', '3876', 350, 160)];
    const b = recommendBuild(
      req({ ...LEONA, enemies: [{ championId: 412, role: 'UTILITY' }] }),
      data({
        choices: [...data().choices, ...quest],
        vs: [vs(CUR, 89, 412, 'UTILITY', 300, 150)],
        choiceMatchups: [m('3869', 200, 80), m('3876', 100, 70)],
      }),
    );
    expect(b?.items.questUpgrade?.itemId).toBe(3869);
    expect(b?.items.questUpgrade?.reasons.map((r) => r.kind)).toEqual(['base']);
  });

  test("no quest upgrade when few of the role's games had one", () => {
    expect(recommendBuild(req(LEONA), data())?.items.questUpgrade).toBeUndefined();
    const stray = [c('quest_item', '3869', 20, 15)];
    const b = recommendBuild(req(LEONA), data({ choices: [...data().choices, ...stray] }));
    expect(b?.items.questUpgrade).toBeUndefined();
  });

  test('returns null without data', () => {
    expect(
      recommendBuild(req(LEONA), data({ baseline: { games: 0, wins: 0 }, choices: [] })),
    ).toBeNull();
  });

  test('lane phase vs the lane opponent at 10 and 15 min', () => {
    const lanePhase = [
      lane(
        CUR,
        89,
        412,
        'UTILITY',
        380,
        { gold: 400, xp: 200, cs: 2 },
        {
          games: 380,
          gold: 800,
          xp: 400,
          cs: 4,
        },
      ),
      lane(CUR, 89, 222, 'BOTTOM', 380, { gold: -900, xp: 0, cs: 0 }), // not the primary opponent
    ];
    const b = recommendBuild(
      req({
        ...LEONA,
        enemies: [
          { championId: 222, role: 'BOTTOM' },
          { championId: 412, role: 'UTILITY' },
        ],
      }),
      data({ lanePhase }),
    );
    expect(b?.lanePhase).toEqual([
      {
        kind: 'lane_phase',
        label: 'Lane at 10 min vs Thresh: +380 gold, +1.9 CS, +190 XP (bot lane 2v2, 380 matchups)',
        delta: 0,
        games: 380,
        championIds: [412],
        lane: { minute: 10, gold: 380, xp: 190, cs: 1.9, duo: true, games: 380 },
      },
      {
        kind: 'lane_phase',
        label: 'Lane at 15 min vs Thresh: +760 gold, +3.8 CS, +380 XP (bot lane 2v2, 380 matchups)',
        delta: 0,
        games: 380,
        championIds: [412],
        lane: { minute: 15, gold: 760, xp: 380, cs: 3.8, duo: true, games: 380 },
      },
    ]);
    // Guessed role: said so. No lane opponent, or no rows: no field.
    const guessed = recommendBuild(
      req({ ...LEONA, enemies: [{ championId: 412, role: null }] }),
      data({ lanePhase }),
    );
    expect(guessed?.lanePhase?.[0]?.label).toContain(
      '(bot lane 2v2, likely support, 380 matchups)',
    );
    expect(recommendBuild(req(LEONA), data({ lanePhase }))).not.toHaveProperty('lanePhase');
    expect(
      recommendBuild(req({ ...LEONA, enemies: [{ championId: 412, role: 'UTILITY' }] }), data()),
    ).not.toHaveProperty('lanePhase');
  });

  test('late items: the most built after the core among the players who get that far', () => {
    // Without items built that late (or without the players' item counts): none.
    expect(recommendBuild(req(LEONA), data())?.items.late).toEqual([]);
    // 300 players complete 5 items or more, 600 complete 4 or more. Spirit Visage is a fifth item
    // for 120 of them (40 %); Chemtech Putrifier comes around the same point for 30 (under 10 %).
    const choices = [
      ...data().choices.filter((r) => r.kind !== 'item' || !['3065', '3011'].includes(r.choice)),
      c('item', '3065', 120, 72, 5),
      c('item', '3011', 30, 15, 4.8),
      c('items_done', '4', 300, 160),
      c('items_done', '5', 200, 120),
      c('items_done', '6', 100, 70),
    ];
    const b = recommendBuild(req(LEONA), data({ choices }));
    expect(b?.items.late.map((item) => item.itemId)).toEqual([3065]);
    const reason = b?.items.late[0]?.reasons[0];
    expect(reason).toMatchObject({ kind: 'popularity', games: 120, itemId: 3065 });
    expect(reason?.label).toMatch(
      /^Built by 40\.0% of the players who get that far into their build, [+−]\d+\.\d% vs the others \(120 games\)$/,
    );
    // It is not one of the core builds' items, and the core does not change.
    const core = b?.items.coreBuilds.flatMap((x) => x.items.map((item) => item.itemId)) ?? [];
    expect(core).not.toContain(3065);
    expect(b?.items.core.map((item) => item.itemId)).toEqual(
      recommendBuild(req(LEONA), data())?.items.core.map((item) => item.itemId),
    );

    // A swap that sells a late item can be listed; without the late item it cannot.
    const itemSwaps = [
      { patch: CUR, soldItemId: 3065, boughtItemId: 3011, games: 12, minuteSum: 12 * 36 },
    ];
    expect(recommendBuild(req(LEONA), data({ choices, itemSwaps }))?.items.lateSwaps).toEqual([
      { sellItemId: 3065, buyItemId: 3011, games: 12, minute: 36 },
    ]);
    expect(recommendBuild(req(LEONA), data({ itemSwaps }))?.items.lateSwaps).toEqual([]);
  });

  test('late-game swaps: both patches summed whatever the build weighting, empty without rows', () => {
    expect(recommendBuild(req(LEONA), data())?.items.lateSwaps).toEqual([]);
    const itemSwaps = [
      { patch: CUR, soldItemId: 3047, boughtItemId: 3111, games: 6, minuteSum: 6 * 30 },
      { patch: '15.21', soldItemId: 3047, boughtItemId: 3111, games: 6, minuteSum: 6 * 33 },
      { patch: CUR, soldItemId: 3190, boughtItemId: 3065, games: 9, minuteSum: 9 * 35 },
    ];
    // The build itself only uses the current patch here (`previousWeight` 0).
    const b = recommendBuild(req(LEONA), data({ itemSwaps }));
    expect(b?.items.lateSwaps).toEqual([
      { sellItemId: 3047, buyItemId: 3111, games: 12, minute: 31.5 },
    ]);
    // Nothing else of the build moves.
    const { lateSwaps: _, ...rest } = b?.items ?? { lateSwaps: [] };
    const { lateSwaps: __, ...plain } = recommendBuild(req(LEONA), data())?.items ?? {
      lateSwaps: [],
    };
    expect(rest).toEqual(plain);
  });
});

import { describe, expect, test } from 'bun:test';
import { ENGINE_CONFIG } from './config.ts';
import { role } from './fixtures.ts';
import { shrink } from './math.ts';
import { assignTiers, buildTierList, type TierListData } from './tierlist.ts';

const CUR = '15.22';
const PREV = '15.21';
const K_BASE = ENGINE_CONFIG.picks.shrinkK.base;
const CAP = ENGINE_CONFIG.previousPatchPrior.strength;

function data(overrides: Partial<TierListData> = {}): TierListData {
  return {
    currentPatch: CUR,
    previousPatch: PREV,
    roleStats: [
      role(CUR, 111, 'UTILITY', 2000, 1100), // Nautilus 55 %
      role(CUR, 117, 'UTILITY', 2000, 1000), // Lulu 50 %
      role(CUR, 412, 'UTILITY', 2000, 900), // Thresh 45 %
      role(CUR, 89, 'UTILITY', 10, 9), // Leona: too few games everywhere
      role(CUR, 40, 'UTILITY', 50, 30), // Janna: few games on current…
      role(PREV, 40, 'UTILITY', 600, 330), // …so both patches combined (360 / 650)
      role(PREV, 111, 'UTILITY', 600, 300),
      role(CUR, 222, 'BOTTOM', 3000, 1500),
    ],
    bans: [
      { patch: CUR, championId: 111, bans: 300 },
      { patch: PREV, championId: 40, bans: 60 },
    ],
    patchMatches: [
      { patch: CUR, matches: 3000 },
      { patch: PREV, matches: 600 },
    ],
    ...overrides,
  };
}

describe('buildTierList', () => {
  test('ranks by shrunk delta vs role average, with rates and the previous patch as a prior', () => {
    const t = buildTierList('UTILITY', data());
    expect(t.role).toBe('UTILITY');
    expect(t.patch).toBe(CUR);
    expect(t.roleGames).toBe(2000 * 3 + 10 + 50);
    const ids = t.entries.map((e) => e.championId);
    expect(ids).not.toContain(89); // below minCandidateGames
    expect(ids).not.toContain(222); // other role
    expect(ids[0]).toBe(111);
    expect(ids.at(-1)).toBe(412);

    // Role averages per patch: 3,039 / 6,060 on 15.22, 630 / 1,200 on 15.21.
    const roleCur = 3039 / 6060;
    const rolePrev = 630 / 1200;
    const naut = t.entries[0];
    // 600 previous games (under the cap) count fully: 23 % of 2,600 effective games.
    expect(naut?.patchesUsed).toEqual([CUR, PREV]);
    expect(naut?.games).toBe(2600);
    expect(naut?.winRate).toBeCloseTo(1400 / 2600, 4);
    // Strength measured inside each patch, then blended: +4.85 points on 15.22, −2.5 on 15.21.
    const nautDelta = (2000 * (0.55 - roleCur) + 600 * (0.5 - rolePrev)) / 2600;
    expect(naut?.score).toBeCloseTo(shrink(nautDelta, 2600, K_BASE), 5);
    expect(naut?.score).toBeCloseTo(0.02877, 4);
    expect(naut?.pickRate).toBeCloseTo((2 * 2600) / 7260, 4);
    // Banned 300 times, all on 15.22; both patches' matches count.
    expect(naut?.banRate).toBeCloseTo(300 / 3600, 4);

    const janna = t.entries.find((e) => e.championId === 40);
    expect(janna?.patchesUsed).toEqual([CUR, PREV]);
    expect(janna?.games).toBe(650);
    expect(janna?.winRate).toBeCloseTo(360 / 650, 4);
    // 650 of the 3,630 matches' worth of support games on both patches (7,260 role games);
    // banned in 60 of 3,600 matches.
    expect(janna?.pickRate).toBeCloseTo((2 * 650) / 7260, 4);
    expect(janna?.banRate).toBeCloseTo(60 / 3600, 4);
    const jannaDelta = (50 * (0.6 - roleCur) + 600 * (0.55 - rolePrev)) / 650;
    expect(janna?.score).toBeCloseTo(shrink(jannaDelta, 650, K_BASE), 5);
    expect(janna?.score).toBeLessThan(naut?.score ?? 0);
    expect(janna?.confidence).toBeLessThan(naut?.confidence ?? 1);
  });

  test('pick rate is a share of matches: a champion in every match of the role is at 100 %', () => {
    // 1,000 matches, two support slots each: Nautilus on one team and Lulu on the other every time.
    const t = buildTierList(
      'UTILITY',
      data({
        previousPatch: null,
        roleStats: [role(CUR, 111, 'UTILITY', 1000, 550), role(CUR, 117, 'UTILITY', 1000, 450)],
        bans: [],
        patchMatches: [{ patch: CUR, matches: 1000 }],
      }),
    );
    expect(t.roleGames).toBe(2000);
    expect(t.entries.map((e) => e.pickRate)).toEqual([1, 1]);
  });

  test('a big current sample leaves the previous patch unlisted (under 10 %)', () => {
    const t = buildTierList(
      'UTILITY',
      data({
        roleStats: [
          role(CUR, 111, 'UTILITY', 60_000, 31_200),
          role(PREV, 111, 'UTILITY', 6500, 3250),
          role(CUR, 117, 'UTILITY', 60_000, 28_800),
          role(PREV, 117, 'UTILITY', 6500, 3250),
        ],
      }),
    );
    const naut = t.entries.find((e) => e.championId === 111);
    // 6,500 previous games count for 5,000: share 5,000 / 65,000 = 7.7 %, so only the current
    // patch's games are shown.
    expect(CAP).toBe(5000);
    expect(naut?.games).toBe(60_000);
    expect(naut?.patchesUsed).toEqual([CUR]);
    const w = CAP / 6500;
    expect(naut?.winRate).toBeCloseTo((31_200 + w * 3250) / 65_000, 4);
    // Role at 50 % on both patches: +2 points on 15.22, 0 on 15.21.
    expect(naut?.score).toBeCloseTo(shrink((60_000 * 0.02) / 65_000, 65_000, K_BASE), 5);
  });

  test('previous patch only: the old summed record, capped at 5,000 games', () => {
    const t = buildTierList(
      'UTILITY',
      data({
        roleStats: [
          role(PREV, 111, 'UTILITY', 20_000, 11_000), // 55 %, nothing on 15.22 yet
          role(PREV, 117, 'UTILITY', 20_000, 9_000),
          role(CUR, 117, 'UTILITY', 1000, 500),
          role(CUR, 412, 'UTILITY', 1000, 500),
        ],
      }),
    );
    const naut = t.entries.find((e) => e.championId === 111);
    // Shown: its real 20,000 games; they count for 5,000.
    expect(naut?.games).toBe(20_000);
    expect(naut?.patchesUsed).toEqual([CUR, PREV]);
    expect(naut?.winRate).toBeCloseTo(0.55, 4);
    // Against the previous patch's role average (50 %), on 5,000 games.
    const prevDelta = 0.55 - 0.5;
    expect(naut?.score).toBeCloseTo(shrink(prevDelta, 5000, K_BASE), 5);
    expect(naut?.score).toBeCloseTo((0.05 * 5000) / (5000 + K_BASE), 5);
  });

  test('a champion changed on the current patch: the previous patch counts for 1,000 games', () => {
    const changed = ENGINE_CONFIG.previousPatchPrior.changedStrength;
    expect(changed).toBe(1000);
    const t = buildTierList(
      'UTILITY',
      data({
        roleStats: [
          role(PREV, 111, 'UTILITY', 20_000, 11_000), // 55 %, nothing on 15.22 yet
          role(PREV, 117, 'UTILITY', 20_000, 11_000), // the same, not changed
          role(PREV, 412, 'UTILITY', 40_000, 18_000),
          role(CUR, 412, 'UTILITY', 1000, 500),
        ],
        changedChampions: new Set([111]),
      }),
    );
    const score = (id: number) => t.entries.find((e) => e.championId === id)?.score;
    // Previous role average 40,000 / 80,000; both at 55 %: the same delta, fewer effective games.
    const prevDelta = 0.55 - 40_000 / 80_000;
    expect(score(111)).toBeCloseTo(shrink(prevDelta, changed, K_BASE), 5);
    expect(t.entries.find((e) => e.championId === 111)?.games).toBe(20_000);
    expect(score(117)).toBeCloseTo(shrink(prevDelta, CAP, K_BASE), 5);
  });

  test('without a previous patch its rows are ignored', () => {
    const withoutPrevRows = data({
      previousPatch: null,
      roleStats: data().roleStats.filter((r) => r.patch === CUR),
      bans: data().bans.filter((b) => b.patch === CUR),
      patchMatches: data().patchMatches.filter((m) => m.patch === CUR),
    });
    expect(buildTierList('UTILITY', data({ previousPatch: null }))).toEqual(
      buildTierList('UTILITY', withoutPrevRows),
    );
    const naut = buildTierList('UTILITY', data({ previousPatch: null })).entries[0];
    expect(naut).toMatchObject({ championId: 111, games: 2000, patchesUsed: [CUR], banRate: 0.1 });
  });

  test('empty role', () => {
    const t = buildTierList('TOP', data());
    expect(t.entries).toEqual([]);
    expect(t.roleGames).toBe(0);
  });
});

describe('assignTiers', () => {
  test('spreads a role over S..D by percentile', () => {
    const scores = Array.from({ length: 20 }, (_, i) => 0.05 - i * 0.005);
    const tiers = assignTiers(scores);
    const count = (t: string) => tiers.filter((x) => x === t).length;
    expect(tiers[0]).toBe('S');
    expect(tiers.at(-1)).toBe('D');
    expect([count('S'), count('A'), count('B'), count('C'), count('D')]).toEqual([2, 4, 7, 4, 3]);
  });

  test('non-positive scores are capped at B; ties share a tier', () => {
    expect(assignTiers([0, -0.01, -0.02])).toEqual(['B', 'B', 'C']);
    expect(assignTiers([0.02, 0.02, 0.02, 0.02])).toEqual(['A', 'A', 'A', 'A']);
    expect(assignTiers([0.01])).toEqual(['B']);
  });
});

describe('buildTierList shown games', () => {
  // Nautilus: 100 games on 15.22 and 20,000 on 15.21 (counting for 5,000: listed), or 60,000
  // and 6,500 (7.7 % of the effective games: not listed). Lulu is the rest of the role.
  const listed = [
    role(CUR, 111, 'UTILITY', 100, 55),
    role(PREV, 111, 'UTILITY', 20_000, 11_000),
    role(CUR, 117, 'UTILITY', 2000, 1000),
    role(PREV, 117, 'UTILITY', 20_000, 10_000),
  ];
  const unlisted = [
    role(CUR, 111, 'UTILITY', 60_000, 31_200),
    role(PREV, 111, 'UTILITY', 6500, 3250),
    role(CUR, 117, 'UTILITY', 60_000, 28_800),
    role(PREV, 117, 'UTILITY', 6500, 3250),
  ];
  const naut = (roleStats: TierListData['roleStats']) =>
    buildTierList('UTILITY', data({ roleStats, bans: [], patchMatches: [] })).entries.find(
      (e) => e.championId === 111,
    );

  test('the real games of the patches listed; score and confidence on the effective games', () => {
    // Both patches listed: 100 + 20,000 shown, scored on 100 + 5,000.
    expect(naut(listed)).toMatchObject({ patchesUsed: [CUR, PREV], games: 20_100 });
    expect(naut(listed)?.score).toBeCloseTo(0.02425, 5);
    expect(naut(listed)?.confidence).toBe(0.962);
    // Previous patch not listed: the current patch's 60,000 shown, scored on 65,000.
    expect(naut(unlisted)).toMatchObject({ patchesUsed: [CUR], games: 60_000 });
    expect(naut(unlisted)?.score).toBeCloseTo(0.01839, 5);
    expect(naut(unlisted)?.confidence).toBe(0.997);
  });
});

describe('buildTierList under filters', () => {
  const SEG_K = ENGINE_CONFIG.tierList.segmentShrinkK;
  // A server/rank filter keeps 300 games of each support on 15.22 (role average 480 / 900).
  const filteredRows = [
    role(CUR, 111, 'UTILITY', 300, 150), // Nautilus 50 %
    role(CUR, 117, 'UTILITY', 300, 180), // Lulu 60 %
    role(CUR, 412, 'UTILITY', 300, 150), // Thresh 50 %
  ];
  const filtered = data({ roleStats: filteredRows, unfilteredRoleStats: data().roleStats });

  test('the score is the unfiltered score moved toward the filtered delta', () => {
    // Lulu unfiltered: 1,000 / 2,000 on 15.22 (no 15.21 row) vs a 3,039 / 6,060 role average.
    const prior = shrink(0.5 - 3039 / 6060, 2000, K_BASE);
    const unfilteredLulu = buildTierList('UTILITY', data()).entries.find(
      (e) => e.championId === 117,
    );
    expect(unfilteredLulu?.score).toBeCloseTo(prior, 5);

    const lulu = buildTierList('UTILITY', filtered).entries.find((e) => e.championId === 117);
    const filteredDelta = 0.6 - 480 / 900;
    expect(lulu?.score).toBeCloseTo(prior + shrink(filteredDelta - prior, 300, SEG_K), 5);
    // The old way, the filtered delta shrunk toward 0 alone, gives another score.
    const alone = buildTierList('UTILITY', { ...filtered, unfilteredRoleStats: undefined });
    const luluAlone = alone.entries.find((e) => e.championId === 117);
    expect(luluAlone?.score).toBeCloseTo(shrink(filteredDelta, 300, K_BASE), 5);
    expect(lulu?.score).not.toBeCloseTo(luluAlone?.score ?? 0, 5);
  });

  test('win rate, games, pick and ban rates stay those of the filtered games', () => {
    const t = buildTierList('UTILITY', filtered);
    const alone = buildTierList('UTILITY', { ...filtered, unfilteredRoleStats: undefined });
    expect(t.roleGames).toBe(alone.roleGames);
    expect(t.entries.length).toBe(alone.entries.length);
    for (const e of alone.entries) {
      expect(t.entries.find((x) => x.championId === e.championId)).toMatchObject({
        winRate: e.winRate,
        games: e.games,
        pickRate: e.pickRate,
        banRate: e.banRate,
        confidence: e.confidence,
        patchesUsed: e.patchesUsed,
      });
    }
  });

  test('a champion missing from the unfiltered rows has a zero prior', () => {
    const extra = data({
      roleStats: [...filteredRows, role(CUR, 999, 'UTILITY', 300, 200)],
      unfilteredRoleStats: data().roleStats,
    });
    const e = buildTierList('UTILITY', extra).entries.find((x) => x.championId === 999);
    const delta = 200 / 300 - 680 / 1200;
    expect(e?.score).toBeCloseTo(shrink(delta - 0, 300, SEG_K), 5);
  });
});

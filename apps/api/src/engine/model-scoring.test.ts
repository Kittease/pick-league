/**
 * The draft pair model as the scorer of picks and drafts, on a hand-built tiny decomposition: a
 * candidate's score is the change of the draft logit × 0.25, the reasons are its terms, unknown
 * roles use the engine's guess, a champion the model does not know falls back to the statistics'
 * strength, and without a model the answers are the statistics' as before.
 */
import { describe, expect, test } from 'bun:test';
import {
  type DraftRequestInput,
  draftRequestSchema,
  type PicksRequestInput,
  picksRequestSchema,
} from '@pick-league/shared';
import { ENGINE_CONFIG } from './config.ts';
import { type DraftData, evaluateDraft, scoreDraft } from './draft.ts';
import { names, role, thresholds } from './fixtures.ts';
import { shrink } from './math.ts';
import {
  candidateModelTerms,
  type DraftModel,
  draftModelTerms,
  LOGIT_TO_PROBABILITY,
  modelScoring,
} from './model-scoring.ts';
import { draftLogit, type PairModelDecomposition } from './pair-model/index.ts';
import { type PicksData, recommendPicks } from './picks.ts';
import type { RoleGuess } from './roles.ts';

const CUR = '15.22';
const PREV = '15.21';
/** Champions the tiny model knows (999 is new on the patch: no key). */
const KNOWN = [16, 19, 40, 51, 64, 89, 103, 111, 117, 122, 222, 412];
const NEW = 999;

/** A decomposition with random terms (deterministic). */
function tinyModel(seed = 7): PairModelDecomposition {
  let a = seed >>> 0;
  const rnd = () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return (((t ^ (t >>> 14)) >>> 0) / 4294967296) * 2 - 1;
  };
  const C = KNOWN.length;
  const fill = (n: number, scale: number) => Float64Array.from({ length: n }, () => rnd() * scale);
  return {
    championIds: Int32Array.from(KNOWN),
    index: new Map(KNOWN.map((id, i) => [id, i])),
    side: Float64Array.from([0.03, -0.02, 0.05, 0.01]),
    constant: -0.04,
    ownBlue: fill(5 * C, 0.3),
    ownRed: fill(5 * C, 0.3),
    allies: fill(10 * C * C, 0.2),
    enemies: fill(25 * C * C, 0.2),
  };
}

const MODEL: DraftModel = {
  model: tinyModel(),
  patch: CUR,
  kind: 'scratch',
  games: 1_234_567,
  fittedAt: new Date('2026-12-09T04:00:00Z'),
  previousPatch: false,
};

/** Supports (candidates), the new champion among them, and one main role for everyone else. */
const roleStats = [
  role(CUR, 111, 'UTILITY', 2000, 1000),
  role(CUR, 117, 'UTILITY', 2000, 1040),
  role(CUR, 412, 'UTILITY', 2000, 980),
  role(CUR, 89, 'UTILITY', 2000, 1010),
  role(CUR, NEW, 'UTILITY', 2000, 1100),
  role(CUR, 40, 'UTILITY', 2000, 1000),
  role(CUR, 16, 'UTILITY', 1000, 500),
  role(CUR, 222, 'BOTTOM', 2000, 1000),
  role(CUR, 51, 'BOTTOM', 2000, 1000),
  role(CUR, 64, 'JUNGLE', 2000, 1000),
  role(CUR, 19, 'JUNGLE', 2000, 1000),
  role(CUR, 122, 'TOP', 2000, 1000),
  role(CUR, 103, 'MIDDLE', 2000, 1000),
];

function picksData(overrides: Partial<PicksData> = {}): PicksData {
  return {
    currentPatch: CUR,
    previousPatch: PREV,
    roleStats,
    vs: [],
    with: [],
    compTraits: [],
    championTraits: [],
    thresholds: [thresholds(CUR)],
    names,
    ...overrides,
  };
}

function draftData(overrides: Partial<DraftData> = {}): DraftData {
  return {
    currentPatch: CUR,
    previousPatch: PREV,
    roleStats,
    vs: [],
    with: [],
    championTraits: [],
    sides: [],
    names,
    ...overrides,
  };
}

const picksReq = (body: PicksRequestInput) => picksRequestSchema.parse(body);
const draftReq = (body: DraftRequestInput) => draftRequestSchema.parse(body);
const known = (championId: number, r: RoleGuess['role']): RoleGuess => ({
  championId,
  role: r,
  known: true,
  probability: 1,
});

const ALLIES = [
  { championId: 222, role: 'BOTTOM' as const },
  { championId: 64, role: 'JUNGLE' as const },
];
/** Enemy roles unknown, as in champion select: guessed UTILITY, BOTTOM, MIDDLE. */
const ENEMIES = [40, 51, 103];

describe('draft evaluation with the model', () => {
  const A = [known(111, 'UTILITY'), known(222, 'BOTTOM'), known(64, 'JUNGLE')];
  const E = [known(40, 'UTILITY'), known(51, 'BOTTOM'), known(122, 'TOP')];
  const blue = (team: RoleGuess[]) => {
    const out: (number | null)[] = [null, null, null, null, null];
    const at = { TOP: 0, JUNGLE: 1, MIDDLE: 2, BOTTOM: 3, UTILITY: 4 } as const;
    for (const g of team) out[at[g.role]] = g.championId;
    return out;
  };
  const sum = (terms: { value: number }[]) => terms.reduce((s, t) => s + t.value, 0);

  test("the allies' logit is the model's draft logit, from their side", () => {
    const m = MODEL.model;
    const asBlue = draftLogit(m, { blue: blue(A), red: blue(E), platform: 1 });
    expect(sum(draftModelTerms(m, A, E, 'blue', 'EUW1'))).toBeCloseTo(asBlue, 12);
    const asRed = -draftLogit(m, { blue: blue(E), red: blue(A), platform: 0 });
    expect(sum(draftModelTerms(m, A, E, 'red', 'KR'))).toBeCloseTo(asRed, 12);
    // Side known, platform not: the mean of the platforms' side values.
    const meanSide = (0.03 - 0.02 + 0.05 + 0.01) / 4;
    const noPlatform = draftLogit(m, { blue: blue(A), red: blue(E), platform: null }) + meanSide;
    expect(sum(draftModelTerms(m, A, E, 'blue', null))).toBeCloseTo(noPlatform, 12);
    // Side unknown: the mean of both views, no side term and no constant.
    const terms = draftModelTerms(m, A, E, null, 'EUW1');
    expect(terms.some((t) => t.kind === 'side')).toBe(false);
    const both =
      (draftLogit(m, { blue: blue(A), red: blue(E) }) -
        draftLogit(m, { blue: blue(E), red: blue(A) })) /
      2;
    expect(sum(terms)).toBeCloseTo(both, 12);
  });

  test('win probability = σ(logit), the reasons its terms × 0.25, the statistics replaced', () => {
    const req = draftReq({
      allies: [
        { championId: 111, role: 'UTILITY' },
        { championId: 222, role: 'BOTTOM' },
      ],
      enemies: [{ championId: 40, role: null }],
      side: 'blue',
      platform: 'NA1',
    });
    const { response, logit } = scoreDraft(req, draftData({ model: MODEL }));
    const roles = [known(111, 'UTILITY'), known(222, 'BOTTOM')];
    const enemy: RoleGuess = { championId: 40, role: 'UTILITY', known: false, probability: 1 };
    const terms = draftModelTerms(MODEL.model, roles, [enemy], 'blue', 'NA1');
    expect(logit).toBeCloseTo(sum(terms), 12);
    expect(response.winProbability).toBe(Math.round(1e4 / (1 + Math.exp(-sum(terms)))) / 1e4);
    // Side, 3 own strengths, 1 ally pair, 2 ally-enemy pairs: all shown (few enough).
    expect(response.reasons).toHaveLength(terms.length);
    for (const t of terms) {
      const kind =
        t.kind === 'side'
          ? 'side'
          : t.kind === 'own'
            ? 'base'
            : t.kind === 'versus'
              ? 'matchup'
              : 'duo';
      expect(
        response.reasons.some(
          (r) =>
            r.kind === kind &&
            Math.abs(r.delta - Math.round(t.value * LOGIT_TO_PROBABILITY * 1e4) / 1e4) < 1e-12,
        ),
      ).toBe(true);
    }
    expect(response.reasons.find((r) => r.kind === 'side')?.label).toMatch(
      /Blue side \(draft model of 15\.22, NA1 matches\)$/,
    );
    expect(response.scoring).toEqual(modelScoring(MODEL));
    expect(response.scoring).toEqual({
      kind: 'model',
      patch: CUR,
      games: 1_234_567,
      fittedAt: '2026-12-09T04:00:00.000Z',
      previousPatch: false,
    });
  });

  test('a champion the model does not know keeps the statistics strength, no pair', () => {
    const req = draftReq({ allies: [{ championId: NEW, role: 'UTILITY' }], side: null });
    const { response, logit } = scoreDraft(req, draftData({ model: MODEL }));
    const stats = evaluateDraft(req, draftData());
    const base = stats.reasons.find((r) => r.kind === 'base');
    // 55 % vs the supports' 51 %, shrunk, the draft's base weight.
    const strength =
      ENGINE_CONFIG.draft.baseWeight * shrink(0.04, 2000, ENGINE_CONFIG.picks.shrinkK.base);
    expect(base?.delta).toBe(Math.round(strength * 1e4) / 1e4);
    expect(logit).toBeCloseTo(strength / LOGIT_TO_PROBABILITY, 9);
    expect(response.reasons).toEqual([
      {
        ...(base as NonNullable<typeof base>),
        label: `${base?.label.slice(0, -1)}, not in the draft model)`,
      },
    ]);
  });
});

describe('picks with the model', () => {
  const draftLogitOf = (allies: DraftRequestInput['allies']) =>
    scoreDraft(
      draftReq({ allies, enemies: ENEMIES.map((championId) => ({ championId, role: null })) }),
      draftData({ model: MODEL }),
    ).logit as number;

  test("a candidate's score is the change of the draft logit × 0.25", () => {
    const res = recommendPicks(
      picksReq({ role: 'UTILITY', allies: ALLIES, enemies: ENEMIES }),
      picksData({ model: MODEL }),
    );
    const without = draftLogitOf(ALLIES);
    const known = res.candidates.filter((c) => c.championId !== NEW);
    expect(known.map((c) => c.championId).sort()).toEqual([111, 117, 16, 412, 89].sort());
    for (const c of known) {
      const withIt = draftLogitOf([...ALLIES, { championId: c.championId, role: 'UTILITY' }]);
      expect(c.score).toBeCloseTo((withIt - without) * LOGIT_TO_PROBABILITY, 5);
    }
    // Sorted by that score, tiers and limit applied after it.
    const scores = res.candidates.map((c) => c.score);
    expect(scores).toEqual([...scores].sort((x, y) => y - x));
    expect(res.candidates.every((c) => c.tier !== undefined)).toBe(true);
    expect(res.scoring).toEqual(modelScoring(MODEL));
  });

  test('one reason per term, same kinds as the statistics, summing to the score', () => {
    const res = recommendPicks(
      picksReq({
        role: 'UTILITY',
        allies: [...ALLIES, { championId: 122, role: 'TOP' }],
        enemies: ENEMIES,
        masteries: [{ championId: 117, points: 300_000 }],
      }),
      picksData({
        model: MODEL,
        mastery: [
          { patch: CUR, championId: 117, position: 'UTILITY', bucket: 5, games: 4000, wins: 2200 },
          { patch: CUR, championId: 117, position: 'UTILITY', bucket: 0, games: 4000, wins: 1900 },
        ],
      }),
    );
    for (const c of res.candidates) {
      const kinds = c.reasons.map((r) => r.kind);
      // Base, 3 enemies, the duo (Jinx), 2 other allies, mastery; no composition trait.
      expect(kinds.filter((k) => k === 'base')).toHaveLength(1);
      expect(kinds.filter((k) => k === 'matchup')).toHaveLength(3);
      expect(kinds.filter((k) => k === 'duo')).toHaveLength(1);
      expect(kinds.filter((k) => k === 'with_comp')).toHaveLength(2);
      expect(kinds.filter((k) => k === 'vs_comp')).toHaveLength(0);
      expect(c.reasons.every((r) => r.trait === undefined)).toBe(true);
      const total = c.reasons.reduce((s, r) => s + r.delta, 0);
      expect(Math.abs(total - c.score)).toBeLessThan(1e-4 * c.reasons.length);
    }
    const lulu = res.candidates.find((c) => c.championId === 117);
    const terms = candidateModelTerms(
      MODEL.model,
      'UTILITY',
      117,
      [known(222, 'BOTTOM'), known(64, 'JUNGLE'), known(122, 'TOP')],
      [
        { championId: 40, role: 'UTILITY', known: false, probability: 1 },
        { championId: 51, role: 'BOTTOM', known: false, probability: 1 },
        { championId: 103, role: 'MIDDLE', known: false, probability: 1 },
      ],
    );
    const lane = lulu?.reasons.find((r) => r.kind === 'matchup' && r.championIds?.[0] === 40);
    expect(lane?.delta).toBe(Math.round((terms?.enemies[0] ?? 0) * 0.25 * 1e4) / 1e4);
    expect(lane?.label).toMatch(
      /vs Janna compared with other supports \(likely lane, support, no games together yet\)$/,
    );
    expect(lulu?.reasons.find((r) => r.kind === 'base')?.label).toBe(
      '52.0% win rate as support (2,000 games)',
    );
    expect(lulu?.reasons.some((r) => r.kind === 'mastery')).toBe(true);
  });

  test('unknown enemy roles: the engine guess; an enemy without a usable role counts 0', () => {
    const terms = (enemies: RoleGuess[]) =>
      candidateModelTerms(MODEL.model, 'UTILITY', 111, [], enemies);
    // Caitlyn (51) only plays BOTTOM: guessed there, the same terms as when the role is given.
    const guessed = recommendPicks(
      picksReq({ role: 'UTILITY', enemies: [51] }),
      picksData({ model: MODEL }),
    ).candidates.find((c) => c.championId === 111);
    const given = terms([known(51, 'BOTTOM')]);
    expect(guessed?.score).toBeCloseTo((given?.total ?? 0) * LOGIT_TO_PROBABILITY, 5);
    expect(guessed?.reasons.find((r) => r.kind === 'matchup')?.label).toMatch(/likely lane, ADC/);
    // Champion 777 has no games in any role: its guessed role has a play rate of 0.
    const res = recommendPicks(
      picksReq({ role: 'UTILITY', enemies: [51, 777] }),
      picksData({ model: MODEL }),
    ).candidates.find((c) => c.championId === 111);
    expect(res?.score).toBe(guessed?.score as number);
    expect(res?.reasons.find((r) => r.championIds?.[0] === 777)?.delta).toBe(0);
    expect(
      terms([known(51, 'BOTTOM'), { championId: 777, role: 'TOP', known: false, probability: 0 }])
        ?.enemies[1],
    ).toBe(0);
  });

  test('a candidate the model does not know: the statistics strength, its pairs 0', () => {
    const body = picksReq({ role: 'UTILITY', allies: ALLIES, enemies: ENEMIES });
    const model = recommendPicks(body, picksData({ model: MODEL }));
    const stats = recommendPicks(body, picksData());
    const fresh = model.candidates.find((c) => c.championId === NEW);
    const statsBase = stats.candidates
      .find((c) => c.championId === NEW)
      ?.reasons.find((r) => r.kind === 'base');
    expect(fresh?.reasons.find((r) => r.kind === 'base')).toEqual(statsBase);
    expect(fresh?.score).toBeCloseTo(statsBase?.delta as number, 4);
    for (const r of fresh?.reasons ?? []) if (r.kind !== 'base') expect(r.delta).toBe(0);
  });

  test('a previous patch model is used as is and says so', () => {
    const previous: DraftModel = { ...MODEL, patch: PREV, previousPatch: true };
    const body = picksReq({ role: 'UTILITY', allies: ALLIES, enemies: ENEMIES });
    const a = recommendPicks(body, picksData({ model: MODEL }));
    const b = recommendPicks(body, picksData({ model: previous }));
    expect(b.candidates.map((c) => c.score)).toEqual(a.candidates.map((c) => c.score));
    expect(b.scoring).toMatchObject({ kind: 'model', patch: PREV, previousPatch: true });
  });
});

describe('without a model', () => {
  test('null or absent: the statistics, byte for byte, no scoring field', () => {
    const body = picksReq({
      role: 'UTILITY',
      allies: ALLIES,
      enemies: ENEMIES,
      bans: [16],
      pinnedChampionId: 89,
      limit: 2,
    });
    const absent = recommendPicks(body, picksData());
    expect(JSON.stringify(recommendPicks(body, picksData({ model: null })))).toBe(
      JSON.stringify(absent),
    );
    expect(absent.scoring).toBeUndefined();
    const draft = draftReq({
      allies: [{ championId: 111, role: 'UTILITY' }],
      enemies: [{ championId: 40, role: null }],
      side: 'red',
    });
    const d = evaluateDraft(draft, draftData());
    expect(JSON.stringify(evaluateDraft(draft, draftData({ model: null })))).toBe(
      JSON.stringify(d),
    );
    expect(d.scoring).toBeUndefined();
    expect(scoreDraft(draft, draftData()).logit).toBeNull();
  });
});

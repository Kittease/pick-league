/**
 * Picks and draft evaluation scored by a stored draft pair model (services/pair-model.ts →
 * http/app.ts `draftModel`), on a synthetic patch with a tiny fit: the `scoring` field, scores
 * and win probability from the model, the previous patch's model used as is, and the statistics
 * when there is no model or the switch is off. Needs DATABASE_URL_TEST; uses its own database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { createDb, type Db, saveDraftModelSet } from '@pick-league/db';
import type { DraftEvaluationResponse, PicksResponse } from '@pick-league/shared';
import {
  candidateModelTerms,
  draftModelTerms,
  LOGIT_TO_PROBABILITY,
} from '../engine/model-scoring.ts';
import { championsOf, fit, serializeParams, toTrainingSet } from '../engine/pair-model/index.ts';
import type { RoleGuess } from '../engine/roles.ts';
import { silentLogger } from '../logger.ts';
import { PairModelStore } from '../services/pair-model.ts';
import { loadPatchGames } from '../stats/draft-model-job.ts';
import { refreshStats } from '../stats/refresh.ts';
import { resetApiTestDb, seedSyntheticPatch, withDatabase } from '../testing/seed.ts';
import { PLANTED } from '../testing/synthetic.ts';
import { createApp } from './app.ts';
import { TtlCache } from './cache.ts';

const BASE = process.env.DATABASE_URL_TEST;
const URL_ = BASE ? withDatabase(BASE, 'pickleague_api_model_scoring_test') : undefined;
const CUR = '15.22';
const PREV = '15.21';
const FITTED_AT = new Date('2026-12-09T04:00:00Z');

const known = (championId: number, role: RoleGuess['role']): RoleGuess => ({
  championId,
  role,
  known: true,
  probability: 1,
});

describe.skipIf(!URL_)('draft model scoring over HTTP', () => {
  let db: Db;
  let store: PairModelStore;

  beforeAll(async () => {
    await resetApiTestDb(URL_);
    db = createDb(URL_ as string, { max: 4 });
    await seedSyntheticPatch(db, { patch: CUR, count: 1500, seed: 31 });
    await refreshStats(db, { force: true });
    const games = await loadPatchGames(db, CUR);
    const ids = championsOf(games);
    const params = fit(toTrainingSet(games, ids), { seed: 1, epochs: 2, batchSize: 256 });
    const set = (patch: string) => ({
      patch,
      kind: 'scratch' as const,
      basePatch: null,
      games: games.n,
      fittedAt: FITTED_AT,
      metrics: {},
      models: [{ seed: 1, championIds: [...ids], params: serializeParams(params) }],
    });
    await saveDraftModelSet(db, set(CUR));
    store = new PairModelStore(db);
    await store.reload();
  }, 180_000);

  afterAll(async () => {
    await db?.end();
  });

  const appWith = (
    draftModel?: (patch: string) => ReturnType<PairModelStore['currentPairModel']>,
  ) =>
    createApp({
      db,
      cache: new TtlCache(60_000),
      limiter: null,
      log: silentLogger,
      ...(draftModel ? { draftModel } : {}),
    });
  const post = async <T>(app: ReturnType<typeof createApp>, path: string, body: unknown) => {
    const res = await app.request(path, {
      method: 'POST',
      body: JSON.stringify(body),
      headers: { 'content-type': 'application/json' },
    });
    expect(res.status).toBe(200);
    return (await res.json()) as T;
  };

  test('picks: the model scores the candidates and says so', async () => {
    const current = store.currentPairModel(CUR);
    expect(current?.previousPatch).toBe(false);
    const app = appWith((p) => store.currentPairModel(p));
    const body = await post<PicksResponse>(app, '/recommendations/picks', {
      role: 'UTILITY',
      allies: [{ championId: PLANTED.duo.allyId, role: 'BOTTOM' }],
      limit: 50,
    });
    expect(body.scoring).toEqual({
      kind: 'model',
      patch: CUR,
      games: current?.games as number,
      fittedAt: FITTED_AT.toISOString(),
      previousPatch: false,
    });
    expect(body.candidates.length).toBeGreaterThan(3);
    for (const c of body.candidates) {
      const terms = candidateModelTerms(
        current?.model as NonNullable<typeof current>['model'],
        'UTILITY',
        c.championId,
        [known(PLANTED.duo.allyId, 'BOTTOM')],
        [],
      );
      expect(terms).not.toBeNull();
      expect(c.score).toBeCloseTo((terms?.total ?? 0) * LOGIT_TO_PROBABILITY, 5);
      expect(c.reasons.some((r) => r.kind === 'vs_comp' || r.trait !== undefined)).toBe(false);
      const duo = c.reasons.find((r) => r.kind === 'duo');
      expect(duo?.games).toBeGreaterThanOrEqual(0);
      expect(c.tier).toBeDefined();
    }
  });

  test('draft: σ of the model logit, its terms as reasons', async () => {
    const current = store.currentPairModel(CUR);
    const app = appWith((p) => store.currentPairModel(p));
    const allies = [
      { championId: PLANTED.matchup.championId, role: 'UTILITY' as const },
      { championId: 222, role: 'BOTTOM' as const },
    ];
    const enemies = [{ championId: PLANTED.matchup.opponentId, role: 'UTILITY' as const }];
    const body = await post<DraftEvaluationResponse>(app, '/recommendations/draft', {
      allies,
      enemies,
      side: 'red',
      platform: 'EUW1',
    });
    const terms = draftModelTerms(
      current?.model as NonNullable<typeof current>['model'],
      allies.map((a) => known(a.championId, a.role)),
      enemies.map((e) => known(e.championId, e.role)),
      'red',
      'EUW1',
    );
    const logit = terms.reduce((s, t) => s + t.value, 0);
    expect(body.winProbability).toBeCloseTo(1 / (1 + Math.exp(-logit)), 4);
    expect(body.scoring?.kind).toBe('model');
    expect(body.reasons.find((r) => r.kind === 'side')?.label).toMatch(/EUW1 matches/);
    // Everything else of the answer is still there.
    expect(body.damage.allies.champions).toHaveLength(2);
    expect(body.roles?.enemies).toEqual([
      { championId: PLANTED.matchup.opponentId, role: 'UTILITY', known: true },
    ]);
  });

  test("the previous patch's model is used as is", async () => {
    const previous = store.currentPairModel(CUR);
    const app = appWith(() =>
      previous ? { ...previous, patch: PREV, previousPatch: true } : null,
    );
    const body = await post<PicksResponse>(app, '/recommendations/picks', { role: 'MIDDLE' });
    expect(body.scoring).toMatchObject({ kind: 'model', patch: PREV, previousPatch: true });
  });

  test('no model, or the switch off: the statistics', async () => {
    for (const app of [appWith(() => null), appWith()]) {
      const picks = await post<PicksResponse>(app, '/recommendations/picks', { role: 'UTILITY' });
      expect(picks.scoring).toEqual({ kind: 'statistics', patch: CUR });
      const draft = await post<DraftEvaluationResponse>(app, '/recommendations/draft', {
        allies: [{ championId: 222, role: 'BOTTOM' }],
      });
      expect(draft.scoring).toEqual({ kind: 'statistics', patch: CUR });
    }
  });
});

/**
 * Draft pair model storage and training job (0049_draft_model.sql, scripts/fit-draft-model.ts,
 * stats/draft-model-refit.ts, services/pair-model.ts) on small synthetic patches, with a tiny
 * recipe: the set round trip and what is kept, the "nothing stored" path, a fit from scratch from
 * a games file, fine-tunes from the previous patch's set (from a games file and from the
 * database), the in-memory holder, and the scheduled child process with its lock.
 * Needs DATABASE_URL_TEST; uses its own database.
 */
import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  createDb,
  type Db,
  type DraftModelSet,
  listDraftModelSets,
  loadDraftModelSet,
  saveDraftModelSet,
} from '@pick-league/db';
import {
  type DraftGames,
  deserializeParams,
  draftLogit,
  emptyGames,
  initParams,
  serializeParams,
  writeGamesFile,
} from '../engine/pair-model/index.ts';
import { createLogger } from '../logger.ts';
import { PairModelStore } from '../services/pair-model.ts';
import { resetApiTestDb, seedSyntheticPatch, withDatabase } from '../testing/seed.ts';
import { DRAFT_MODEL_FIT_LOCK_KEY } from './draft-model-job.ts';
import { DraftModelRefitter, FIT_DRAFT_MODEL_SCRIPT } from './draft-model-refit.ts';

const BASE = process.env.DATABASE_URL_TEST;
const URL_ = BASE ? withDatabase(BASE, 'pickleague_api_draft_model_test') : undefined;

/** Tiny recipe: 2 seeds, 2 epochs, batches of 256, 20 fine-tune steps, scratch from 4,000 games. */
const TINY = ['--seeds', '1,2', '--epochs', '2', '--batch-size', '256', '--steps', '20'];
const SCRATCH_FROM = ['--min-scratch-games', '4000'];

/** Synthetic games: 30 champions, 6 per role, one strong champion, a lane counter; 3 days. */
function synthGames(n: number, seed: number): DraftGames {
  let k = 0;
  const rnd = () => {
    const a = (seed + Math.imul(++k, 0x6d2b79f5)) >>> 0;
    let t = Math.imul(a ^ (a >>> 15), a | 1) >>> 0;
    t = ((t + Math.imul(t ^ (t >>> 7), t | 61)) >>> 0) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const g = emptyGames(n);
  for (let i = 0; i < n; i++) {
    const ids: number[] = [];
    for (let s = 0; s < 10; s++) {
      const role = s % 5;
      let c: number;
      do c = 1 + role * 6 + Math.floor(rnd() * 6);
      while (ids.includes(c));
      ids.push(c);
    }
    let z = 0;
    if (ids.slice(0, 5).includes(1)) z += 0.8;
    if (ids.slice(5).includes(1)) z -= 0.8;
    if (ids[3] === 19 && ids[8] === 20) z += 0.7;
    if (ids[8] === 19 && ids[3] === 20) z -= 0.7;
    g.champions.set(ids, i * 10);
    g.platform[i] = i % 4;
    g.blueWin[i] = rnd() < 1 / (1 + Math.exp(-z)) ? 1 : 0;
    g.start[i] = 1_765_000_000 + (i / n) * 3 * 86_400;
  }
  g.n = n;
  return g;
}

interface Run {
  code: number;
  out: string;
  result: Record<string, unknown>;
}

async function runScript(args: string[]): Promise<Run> {
  const proc = Bun.spawn([process.execPath, 'run', FIT_DRAFT_MODEL_SCRIPT, ...args], {
    env: { ...process.env, DATABASE_URL: URL_ },
    stdout: 'pipe',
    stderr: 'pipe',
  });
  const [out, err, code] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const line = out.split('\n').find((l) => l.startsWith('result ')) ?? 'result {}';
  if (code !== 0 && code !== 3) console.error(out, err);
  return { code, out, result: JSON.parse(line.slice(7)) as Record<string, unknown> };
}

describe.skipIf(!URL_)('draft pair model storage and job', () => {
  let db: Db;
  let dir: string;

  beforeAll(async () => {
    await resetApiTestDb(URL_);
    db = createDb(URL_ as string, { max: 3 });
    dir = await mkdtemp(join(tmpdir(), 'draft-model-'));
  });

  afterAll(async () => {
    await db?.end();
    if (dir) await rm(dir, { recursive: true, force: true });
  });

  const fakeSet = (patch: string, fittedAt: Date): DraftModelSet => {
    const p = initParams([1, 2, 3, 7], 1, 2);
    p.w[3] = 0.5;
    p.keyCounts.fill(2);
    return {
      patch,
      kind: 'scratch',
      basePatch: null,
      games: 10,
      fittedAt,
      metrics: { holdout: null },
      models: [1, 2, 3].map((seed) => ({
        seed,
        championIds: [1, 2, 3, 7],
        params: serializeParams(p),
      })),
    };
  };

  test('a set round-trips; each patch keeps its latest set, the two newest patches only', async () => {
    const t = new Date('2026-12-01T00:00:00Z');
    await saveDraftModelSet(db, fakeSet('15.9', t));
    await saveDraftModelSet(db, fakeSet('15.10', t));
    const back = await loadDraftModelSet(db, '15.10');
    const want = fakeSet('15.10', t);
    expect(back?.models.map((m) => m.seed)).toEqual([1, 2, 3]);
    expect(back?.models[0]?.championIds).toEqual([1, 2, 3, 7]);
    expect(back?.models[1]?.params).toEqual(want.models[1]?.params as Uint8Array);
    expect(deserializeParams(back?.models[2]?.params as Uint8Array).w[3]).toBe(0.5);
    expect(back?.fittedAt.toISOString()).toBe(t.toISOString());
    expect(back?.metrics).toEqual({ holdout: null });
    const later = new Date('2026-12-02T00:00:00Z');
    await saveDraftModelSet(db, { ...fakeSet('15.10', later), models: want.models.slice(0, 2) });
    await saveDraftModelSet(db, fakeSet('15.8', t));
    const sets = await listDraftModelSets(db);
    // 15.8 is older than the two kept: saving it dropped it again.
    expect(sets.map((s) => [s.patch, s.seeds])).toEqual([
      ['15.10', [1, 2]],
      ['15.9', [1, 2, 3]],
    ]);
    expect(sets[0]?.fittedAt.toISOString()).toBe(later.toISOString());
    await saveDraftModelSet(db, fakeSet('15.11', t));
    expect((await listDraftModelSets(db)).map((s) => s.patch)).toEqual(['15.11', '15.10']);
    await db`DELETE FROM draft_models`;
  });

  test('no earlier set and too few games: nothing stored', async () => {
    const file = join(dir, 'g1622.bin');
    await writeGamesFile(file, synthGames(3000, 1));
    const r = await runScript([
      '--apply',
      '--patch',
      '16.22',
      '--games-file',
      file,
      ...TINY,
      ...SCRATCH_FROM,
    ]);
    expect(r.code).toBe(0);
    expect(r.result.outcome).toBe('nothing');
    expect(String(r.result.reason)).toContain('engine');
    expect(await listDraftModelSets(db)).toEqual([]);
  });

  test('enough games: from scratch from a games file; dry run by default', async () => {
    const file = join(dir, 'g1623.bin');
    await writeGamesFile(file, synthGames(6000, 2));
    const dry = await runScript([
      '--patch',
      '16.23',
      '--games-file',
      file,
      ...TINY,
      ...SCRATCH_FROM,
    ]);
    expect(dry.result.outcome).toBe('dry-run');
    expect(await listDraftModelSets(db)).toEqual([]);
    const r = await runScript([
      '--apply',
      '--patch',
      '16.23',
      '--games-file',
      file,
      ...TINY,
      ...SCRATCH_FROM,
    ]);
    expect(r.code).toBe(0);
    expect(r.result).toMatchObject({
      outcome: 'stored',
      patch: '16.23',
      games: 6000,
      recipe: 'scratch',
    });
    const h = r.result.holdout as {
      games: number;
      constant: number;
      scratch: number;
      previous: null;
    };
    expect(h.games).toBe(2000);
    expect(h.previous).toBeNull();
    // The planted effects are learnt: better than a constant on the held-out day.
    expect(h.scratch).toBeLessThan(h.constant);
    const set = await loadDraftModelSet(db, '16.23');
    expect(set?.kind).toBe('scratch');
    expect(set?.basePatch).toBeNull();
    expect(set?.models.map((m) => m.seed)).toEqual([1, 2]);
    expect(set?.metrics).toMatchObject({ chosen: 'scratch', candidates: ['scratch'] });
  });

  test('a later patch fine-tunes from it (games file), a new champion included', async () => {
    const g = synthGames(2000, 3);
    // Champion 99 is new on this patch (TOP of game 0).
    g.champions[0] = 99;
    const file = join(dir, 'g1624.bin');
    await writeGamesFile(file, g);
    const r = await runScript([
      '--apply',
      '--patch',
      '16.24',
      '--games-file',
      file,
      ...TINY,
      ...SCRATCH_FROM,
    ]);
    expect(r.result).toMatchObject({ outcome: 'stored', recipe: 'finetune', basePatch: '16.23' });
    const h = r.result.holdout as { previous: number; finetune: number; scratch: null };
    expect(h.previous).toBeGreaterThan(0);
    expect(h.finetune).toBeGreaterThan(0);
    expect(h.scratch).toBeNull();
    const set = await loadDraftModelSet(db, '16.24');
    expect(set?.models[0]?.championIds).toContain(99);
    expect(set?.models[0]?.championIds.length).toBe(31);
    // The previous patch's set is still there.
    expect((await listDraftModelSets(db)).map((s) => s.patch)).toEqual(['16.24', '16.23']);
  });

  test('the holder serves a patch its own set, else the newest earlier one as is', async () => {
    const store = new PairModelStore(db);
    await store.reload();
    const own = store.currentPairModel('16.24');
    expect(own).toMatchObject({ patch: '16.24', kind: 'finetune', previousPatch: false });
    expect(store.currentPairModel('16.25')).toMatchObject({ patch: '16.24', previousPatch: true });
    expect(store.currentPairModel('16.23')).toMatchObject({ patch: '16.23', previousPatch: false });
    expect(store.currentPairModel('16.22')).toBeNull();
    const model = own?.model;
    if (!model) throw new Error('no model');
    const strong = draftLogit(model, {
      blue: [1, null, null, null, null],
      red: [2, null, null, null, null],
    });
    expect(strong).toBeGreaterThan(model.constant);
    // Unchanged sets are not loaded again.
    await store.reload();
    expect(store.currentPairModel('16.24')?.model).toBe(model);
  });

  test('from the database: the newest patch with matches, fine-tuned from the newest earlier set', async () => {
    await seedSyntheticPatch(db, { patch: '16.25', count: 300, seed: 5 });
    const r = await runScript(['--apply', ...TINY]);
    expect(r.code).toBe(0);
    expect(r.result).toMatchObject({
      outcome: 'stored',
      patch: '16.25',
      recipe: 'finetune',
      basePatch: '16.24',
    });
    // Remakes and matches without ten distinct (team, position) slots are left out.
    const [full] = await db<{ n: number }[]>`
      SELECT count(*)::int n FROM matches m
      WHERE m.patch = '16.25' AND m.queue_id = 420 AND NOT m.is_remake
        AND (SELECT count(DISTINCT (p.team_id, p.position)) FROM participants p
             WHERE p.match_id = m.id AND p.position IS NOT NULL) = 10`;
    expect(full?.n).toBeGreaterThan(250);
    expect(r.result.games).toBe(full?.n as number);
    expect(r.out).not.toContain('puuid');
    expect((await listDraftModelSets(db)).map((s) => s.patch)).toEqual(['16.25', '16.24']);
  });

  test('the scheduled refit runs the script in a child, logs it, and waits for its interval', async () => {
    const lines: Record<string, unknown>[] = [];
    const log = createLogger('debug', (l) => lines.push(JSON.parse(l) as Record<string, unknown>));
    let stored = 0;
    const command = [process.execPath, 'run', FIT_DRAFT_MODEL_SCRIPT, '--apply', ...TINY];
    const refitter = new DraftModelRefitter({
      intervalHours: 24,
      log,
      lastFittedAt: async () => null,
      onStored: () => stored++,
      command,
      env: { DATABASE_URL: URL_ },
    });
    const outcome = await refitter.maybeRefit();
    expect(outcome?.exitCode).toBe(0);
    expect(stored).toBe(1);
    expect(lines.map((l) => l.msg)).toEqual([
      'draft model refit started',
      'draft model refit done',
    ]);
    expect(lines[1]).toMatchObject({ outcome: 'stored', patch: '16.25', recipe: 'finetune' });
    // Not due again before 24 h.
    expect(await refitter.maybeRefit()).toBeNull();
    await refitter.stop();

    // Another fit holds the lock: skipped, logged as a warning.
    const lock = await db.reserve();
    try {
      await lock`SELECT pg_advisory_lock(${DRAFT_MODEL_FIT_LOCK_KEY})`;
      const lines2: Record<string, unknown>[] = [];
      const r2 = new DraftModelRefitter({
        intervalHours: 1,
        log: createLogger('debug', (l) => lines2.push(JSON.parse(l) as Record<string, unknown>)),
        lastFittedAt: async () => new Date(Date.now() - 2 * 3_600_000),
        command,
        env: { DATABASE_URL: URL_ },
      });
      expect((await r2.maybeRefit())?.exitCode).toBe(3);
      expect(lines2.at(-1)).toMatchObject({ level: 'warn', outcome: 'locked' });
      // Disabled: never runs.
      const off = new DraftModelRefitter({ intervalHours: 0, log, lastFittedAt: async () => null });
      expect(off.maybeRefit()).toBeNull();
    } finally {
      await lock`SELECT pg_advisory_unlock(${DRAFT_MODEL_FIT_LOCK_KEY})`;
      lock.release();
    }
  });
});

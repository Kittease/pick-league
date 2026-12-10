import { describe, expect, test } from 'bun:test';
import type { PriorSum } from '../engine/priors.ts';
import { BuildPriors, type PriorSource } from './build-priors.ts';

const sums = (deltaSum: number): PriorSum[] => [
  { slot: 'keystone', option: '8439', deltaSum, games: 1000 },
];

/** A loader whose loads are resolved or rejected by the test, one by one. */
function fakeSource(patches: string[], frozen: string[] = []) {
  const calls: { patch: string; resolve: (v: PriorSum[]) => void; reject: (e: Error) => void }[] =
    [];
  let active = 0;
  let maxActive = 0;
  const source: PriorSource = {
    patches: async () => ({ patches, frozen: new Set(frozen) }),
    load: (patch) =>
      new Promise<PriorSum[]>((resolve, reject) => {
        active++;
        maxActive = Math.max(maxActive, active);
        const done = () => active--;
        calls.push({
          patch,
          resolve: (v) => {
            done();
            resolve(v);
          },
          reject: (e) => {
            done();
            reject(e);
          },
        });
      }),
  };
  /** Waits until the `n`-th load has started. */
  const started = async (n: number) => {
    for (let i = 0; i < 100 && calls.length < n; i++) await Bun.sleep(1);
    const call = calls[n - 1];
    if (!call) throw new Error(`load ${n} never started`);
    return call;
  };
  return { source, calls, started, maxActive: () => maxActive };
}

describe('BuildPriors', () => {
  test('nothing before the first load, the loaded sums after', async () => {
    const f = fakeSource(['16.24']);
    const priors = new BuildPriors(f.source);
    expect(priors.get('16.24')).toBeUndefined();
    const reload = priors.reload();
    // While the load runs, a request still gets nothing (and never waits).
    expect(priors.get('16.24')).toBeUndefined();
    (await f.started(1)).resolve(sums(5));
    await reload;
    expect(priors.get('16.24')).toEqual(sums(5));
  });

  test('keeps the previous sums while reloading and after a failed reload', async () => {
    const f = fakeSource(['16.24']);
    const errors: unknown[] = [];
    const priors = new BuildPriors(f.source, (err) => errors.push(err));
    const first = priors.reload();
    (await f.started(1)).resolve(sums(5));
    await first;
    const second = priors.reload();
    const call = await f.started(2);
    expect(priors.get('16.24')).toEqual(sums(5));
    call.reject(new Error('statement timeout'));
    await second;
    expect(priors.get('16.24')).toEqual(sums(5));
    expect(errors).toHaveLength(1);
    // A later reload still works.
    const third = priors.reload();
    (await f.started(3)).resolve(sums(7));
    await third;
    expect(priors.get('16.24')).toEqual(sums(7));
  });

  test('a frozen patch is loaded once, the current one at every reload', async () => {
    const f = fakeSource(['16.24', '16.23'], ['16.23']);
    const priors = new BuildPriors(f.source);
    for (let round = 0; round < 3; round++) {
      let finished = false;
      const reload = priors.reload().then(() => {
        finished = true;
      });
      while (!finished) {
        await Bun.sleep(1);
        for (const c of f.calls.filter((x) => !('settled' in x))) {
          Object.assign(c, { settled: true });
          c.resolve(sums(c.patch === '16.23' ? 1 : round));
        }
      }
      await reload;
    }
    expect(f.calls.map((c) => c.patch)).toEqual(['16.24', '16.23', '16.24', '16.24']);
    expect(priors.get('16.23')).toEqual(sums(1));
    expect(priors.get('16.24')).toEqual(sums(2));
  });

  test('never two loads at once: a reload asked during one runs once after it', async () => {
    const f = fakeSource(['16.24']);
    const priors = new BuildPriors(f.source);
    const first = priors.reload();
    const call1 = await f.started(1);
    // Two refreshes end while the first load runs: one more load, after it.
    const second = priors.reload();
    const third = priors.reload();
    await Bun.sleep(5);
    expect(f.calls).toHaveLength(1);
    call1.resolve(sums(1));
    (await f.started(2)).resolve(sums(2));
    await Promise.all([first, second, third]);
    expect(f.calls).toHaveLength(2);
    expect(f.maxActive()).toBe(1);
    expect(priors.get('16.24')).toEqual(sums(2));
  });

  test('a patch no longer used is let go', async () => {
    const patches = ['16.24', '16.23'];
    const f = fakeSource(patches);
    const priors = new BuildPriors(f.source);
    const first = priors.reload();
    (await f.started(1)).resolve(sums(1));
    (await f.started(2)).resolve(sums(1));
    await first;
    patches.splice(1, 1);
    const second = priors.reload();
    (await f.started(3)).resolve(sums(2));
    await second;
    expect(priors.get('16.23')).toBeUndefined();
    expect(priors.get('16.24')).toEqual(sums(2));
  });
});

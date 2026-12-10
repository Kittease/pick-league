/**
 * The TypeScript port of the draft pair model against the numpy reference (pickleague-ml,
 * src/x3_ref.py): the training check (fixtures/x3_reference_train.json: 3,000 games, rank 4,
 * batches of 512, 3 epochs, seed 7), gradients against finite differences, the decomposition, the
 * binary form and fine-tuning. The forward check on the 200 reference games needs the 20 MB
 * reference parameters (not committed): set PAIR_MODEL_REFERENCE_PARAMS to
 * x3_reference_params.json, else it is skipped.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readFileSync } from 'node:fs';
import {
  averageDecompositions,
  candidateScore,
  decompose,
  draftLogit,
  draftTerms,
  gamesLogits,
  type PairModelDecomposition,
} from './decompose.ts';
import inferRef from './fixtures/x3_reference.json';
import trainRef from './fixtures/x3_reference_train.json';
import { type DraftGames, decodeGames, emptyGames, encodeGames, toTrainingSet } from './games.ts';
import { epochOrder, mulberry32, mulberry32At } from './order.ts';
import {
  cloneParams,
  emptyParams,
  initParams,
  type PairModelParams,
  remapParams,
} from './params.ts';
import { deserializeParams, serializeParams } from './serialize.ts';
import {
  batchObjective,
  fineTune,
  fit,
  keyCounts,
  type Penalty,
  predictLogits,
  sigmoid,
  TRAINED,
  type TrainingSet,
} from './train.ts';

interface RefGame {
  champions: number[];
  platform: number;
  blue_win?: number;
}

function gamesOf(list: RefGame[]): DraftGames {
  const g = emptyGames(list.length);
  list.forEach((x, i) => {
    g.champions.set(x.champions, i * 10);
    g.platform[i] = x.platform;
    g.blueWin[i] = x.blue_win ?? 0;
    g.start[i] = i;
  });
  g.n = list.length;
  return g;
}

/** Deterministic uniform [0, 1) stream for the synthetic cases. */
function stream(seed: number): () => number {
  let k = 0;
  return () => mulberry32At(seed, k++) / 4294967296;
}

/** A small random model and games (C champions, rank r), every parameter non-trivial. */
function tinyCase(C = 7, r = 3, n = 40, seed = 11): { prm: PairModelParams; set: TrainingSet } {
  const rnd = stream(seed);
  const ids = Array.from({ length: C }, (_, i) => 10 + 3 * i);
  const prm = emptyParams(ids, r);
  for (const name of ['side', 'b', 'U', 'P', 'Q', 'S', 'K', 'w'] as const) {
    const a = prm[name];
    for (let i = 0; i < a.length; i++) {
      a[i] = (name === 'S' || name === 'K' ? 1 : 0) + (rnd() - 0.5) * (name === 'w' ? 0.4 : 0.8);
    }
  }
  const games = emptyGames(n);
  for (let g = 0; g < n; g++) {
    // A champion at most twice per game (the algebra does not need distinct champions).
    const pick: number[] = [];
    while (pick.length < 10) {
      const c = ids[Math.floor(rnd() * C)] as number;
      if (pick.filter((x) => x === c).length < 2) pick.push(c);
    }
    games.champions.set(pick, g * 10);
    games.platform[g] = Math.floor(rnd() * 4);
    games.blueWin[g] = rnd() < 0.5 ? 1 : 0;
  }
  games.n = n;
  const set = toTrainingSet(games, prm.championIds);
  prm.keyCounts = keyCounts(set);
  // Some keys never seen and uneven shares.
  for (let k = 0; k < prm.keyCounts.length; k++) prm.keyCounts[k] = Math.floor(rnd() * 5);
  return { prm, set };
}

describe('batch order and initialisation', () => {
  test('mulberry32 outputs, first epoch order and the initial U row match the reference', () => {
    expect(Array.from(mulberry32(7, 0, 5))).toEqual(trainRef.mulberry32_seed7_first5);
    expect(Array.from(epochOrder(7, 0, trainRef.recipe.N).subarray(0, 20))).toEqual(
      trainRef.first_epoch_order_first20,
    );
    const prm = initParams(trainRef.champion_ids_dense_order, 7, 4);
    expect(Array.from(prm.U.subarray(0, 4))).toEqual(trainRef.init_U_first_key);
  });

  test('epochOrder is a permutation, stable on ties, the same with and without packing', () => {
    const o = epochOrder(3, 2, 1000);
    expect([...o].sort((a, b) => a - b)).toEqual(Array.from({ length: 1000 }, (_, i) => i));
    const keys = Array.from({ length: 1000 }, (_, i) => mulberry32At(3, 2000 + i));
    for (let i = 1; i < 1000; i++) {
      const a = o[i - 1] as number;
      const b = o[i] as number;
      expect(
        (keys[a] as number) < (keys[b] as number) ||
          ((keys[a] as number) === (keys[b] as number) && a < b),
      ).toBe(true);
    }
  });
});

describe('training check (numpy reference, float64)', () => {
  const ids = Int32Array.from(trainRef.champion_ids_dense_order);
  const games = gamesOf(trainRef.games);
  const set = toTrainingSet(games, ids);
  const first200 = toTrainingSet(gamesOf(trainRef.games.slice(0, 200)), ids);

  test('initial predictions', () => {
    const prm = initParams(ids, 7, 4);
    const p = Array.from(predictLogits(prm, first200), sigmoid);
    p.forEach((x, i) => {
      expect(Math.abs(x - (trainRef.p_init_first200[i] as number))).toBeLessThan(1e-12);
    });
  });

  test('3 epochs reproduce the final predictions and parameters', () => {
    const rc = trainRef.recipe;
    const prm = fit(set, {
      seed: rc.seed,
      rank: rc.rank,
      epochs: rc.epochs,
      batchSize: rc.bs,
      lr: rc.lr,
      warmFrac: rc.warm_frac,
      lambdaB: rc.lam_b,
      lambdaE: rc.lam_e,
      lambdaS: rc.lam_s,
      lambdaW: rc.lam_w,
      initScale: rc.init_scale,
    });
    const p = Array.from(predictLogits(prm, first200), sigmoid);
    let worst = 0;
    p.forEach((x, i) => {
      worst = Math.max(worst, Math.abs(x - (trainRef.p_final_first200[i] as number)));
    });
    expect(worst).toBeLessThan(1e-9);
    const close = (got: ArrayLike<number>, want: number[]) =>
      want.forEach((w, i) => {
        expect(Math.abs((got[i] as number) - w)).toBeLessThan(1e-9);
      });
    close(prm.b, trainRef.final_b_first10);
    close(prm.U, trainRef.final_U_key0);
    close(prm.S.subarray(1 * 4, 2 * 4), trainRef.final_S_01);
    close(prm.K, trainRef.final_K_00);
    close(prm.side, trainRef.final_side);
  });
});

describe('gradients', () => {
  test('match finite differences on a tiny case (penalties and anchor included)', () => {
    const { prm, set } = tinyCase();
    const C = prm.championIds.length;
    const anchor = cloneParams(prm);
    const rnd = stream(99);
    for (const name of TRAINED) {
      const a = anchor[name];
      for (let i = 0; i < a.length; i++) a[i] = (a[i] as number) + (rnd() - 0.5) * 0.2;
    }
    const w = new Float64Array(35);
    for (let f = 0; f < 35; f++) w[f] = 1 + f;
    const penalty: Penalty = { side: 0.5, b: 3, embeddings: 2, scales: 4, w, anchor };
    const order = Uint32Array.from({ length: set.n }, (_, i) => i);
    const { grad } = batchObjective(prm, set, order, penalty);
    const h = 1e-6;
    let checked = 0;
    for (const name of TRAINED) {
      const x = prm[name];
      const step = name === 'w' ? Math.max(1, Math.floor(x.length / 300)) : 1;
      for (let i = 0; i < x.length; i += step) {
        if (name === 'S') {
          const ij = Math.floor(i / prm.rank);
          if (Math.floor(ij / 5) >= ij % 5) continue;
        }
        const x0 = x[i] as number;
        x[i] = x0 + h;
        const up = batchObjective(prm, set, order, penalty).value;
        x[i] = x0 - h;
        const down = batchObjective(prm, set, order, penalty).value;
        x[i] = x0;
        const fd = (up - down) / (2 * h);
        expect(Math.abs(fd - (grad[name][i] as number))).toBeLessThan(
          1e-7 * Math.max(1, Math.abs(fd)),
        );
        checked++;
      }
    }
    expect(checked).toBeGreaterThan(500);
    expect(C).toBe(7);
  });
});

/** Every full draft's logit by the raw forward and by the decomposition. */
function compareFull(
  prm: PairModelParams,
  set: TrainingSet,
  games: DraftGames,
  d: PairModelDecomposition,
) {
  const raw = predictLogits(prm, set);
  const dec = gamesLogits(d, games);
  let worst = 0;
  for (let g = 0; g < set.n; g++)
    worst = Math.max(worst, Math.abs((raw[g] as number) - (dec[g] as number)));
  return worst;
}

describe('decomposition', () => {
  const { prm, set } = tinyCase(8, 3, 60, 5);
  const games: DraftGames = {
    n: set.n,
    champions: Int16Array.from(set.slots, (c) => prm.championIds[c] as number),
    platform: set.platform,
    blueWin: set.blueWin,
    start: new Float64Array(set.n),
  };
  const d = decompose(prm);

  test('sums to the raw logit on full drafts, term by term', () => {
    expect(compareFull(prm, set, games, d)).toBeLessThan(1e-12);
    for (let g = 0; g < 5; g++) {
      const ids = Array.from(games.champions.subarray(g * 10, g * 10 + 10));
      const draft = {
        blue: ids.slice(0, 5),
        red: ids.slice(5),
        platform: games.platform[g] as number,
      };
      const terms = draftTerms(d, draft);
      expect(terms.length).toBe(2 + 10 + 20 + 25);
      const sum = terms.reduce((s, t) => s + t.value, 0);
      expect(Math.abs(sum - (predictLogits(prm, { ...set, n: g + 1 })[g] as number))).toBeLessThan(
        1e-12,
      );
    }
  });

  test('an unknown champion contributes 0: the expected logit over its role picks', () => {
    const C = prm.championIds.length;
    const ids = Array.from(games.champions.subarray(0, 10));
    for (const slot of [0, 3, 7, 9]) {
      const role = slot % 5;
      let total = 0;
      let expected = 0;
      for (let c = 0; c < C; c++) total += prm.keyCounts[role * C + c] as number;
      for (let c = 0; c < C; c++) {
        const share = (prm.keyCounts[role * C + c] as number) / total;
        if (share === 0) continue;
        const full = ids.slice();
        full[slot] = prm.championIds[c] as number;
        expected +=
          share * draftLogit(d, { blue: full.slice(0, 5), red: full.slice(5), platform: 1 });
      }
      const partial: (number | null)[] = ids.slice();
      partial[slot] = null;
      const z = draftLogit(d, { blue: partial.slice(0, 5), red: partial.slice(5), platform: 1 });
      expect(Math.abs(z - expected)).toBeLessThan(1e-12);
      // A champion the model does not know reads as not picked.
      const foreign: (number | null)[] = ids.slice();
      foreign[slot] = 9999;
      expect(draftLogit(d, { blue: foreign.slice(0, 5), red: foreign.slice(5), platform: 1 })).toBe(
        z,
      );
    }
    const empty = draftLogit(d, {
      blue: [null, null, null, null, null],
      red: [null, null, null, null, null],
    });
    expect(empty).toBe(d.constant);
  });

  test('a candidate score is its change of its team logit', () => {
    const ids = Array.from(games.champions.subarray(10, 20));
    const without: (number | null)[] = ids.slice();
    without[2] = null; // blue MIDDLE
    without[6] = null; // red JUNGLE
    without[9] = null;
    const known = (team: (number | null)[]) =>
      team.flatMap((id, role) => (id === null ? [] : [{ role, championId: id }]));
    const blue = without.slice(0, 5);
    const red = without.slice(5);
    const base = draftLogit(d, { blue, red });
    const cand = ids[2] as number;
    const s = candidateScore(d, 'blue', 2, cand, known(blue), known(red));
    const withBlue = blue.slice();
    withBlue[2] = cand;
    expect(
      Math.abs((s?.total ?? Number.NaN) - (draftLogit(d, { blue: withBlue, red }) - base)),
    ).toBeLessThan(1e-12);
    const candR = ids[6] as number;
    const sr = candidateScore(d, 'red', 1, candR, known(red), known(blue));
    const withRed = red.slice();
    withRed[1] = candR;
    expect(
      Math.abs((sr?.total ?? Number.NaN) + (draftLogit(d, { blue, red: withRed }) - base)),
    ).toBeLessThan(1e-12);
    expect(candidateScore(d, 'blue', 2, 9999, [], [])).toBeNull();
  });

  test('the average of decompositions is the decomposition of the average logit', () => {
    const other = tinyCase(8, 3, 60, 6).prm;
    other.keyCounts = prm.keyCounts;
    const d2 = decompose(other);
    const avg = averageDecompositions([d, d2]);
    const a = gamesLogits(avg, games);
    const x = gamesLogits(d, games);
    const y = gamesLogits(d2, games);
    for (let g = 0; g < games.n; g++) {
      expect(Math.abs((a[g] as number) - ((x[g] as number) + (y[g] as number)) / 2)).toBeLessThan(
        1e-12,
      );
    }
  });
});

describe('storage form', () => {
  test('parameters round-trip as float32, sparse tables as non-zero entries', () => {
    const { prm } = tinyCase();
    prm.w.fill(0);
    prm.w[5] = 0.25;
    prm.w[prm.w.length - 1] = -1e-3;
    const bytes = serializeParams(prm);
    const back = deserializeParams(bytes);
    for (const name of TRAINED) {
      const a = prm[name];
      const b = back[name];
      expect(b.length).toBe(a.length);
      for (let i = 0; i < a.length; i++) expect(b[i]).toBe(Math.fround(a[i] as number));
    }
    expect(Array.from(back.championIds)).toEqual(Array.from(prm.championIds));
    expect(Array.from(back.keyCounts)).toEqual(Array.from(prm.keyCounts));
    expect(serializeParams(back)).toEqual(bytes);
    expect(() => deserializeParams(bytes.subarray(0, bytes.length - 4))).toThrow();
  });

  test('games file round trip', () => {
    const g = gamesOf(trainRef.games.slice(0, 50));
    const back = decodeGames(encodeGames(g));
    expect(back.n).toBe(50);
    expect(Array.from(back.champions)).toEqual(Array.from(g.champions));
    expect(Array.from(back.blueWin)).toEqual(Array.from(g.blueWin));
    expect(Array.from(back.start)).toEqual(Array.from(g.start));
  });
});

describe('fine-tuning', () => {
  const ids = Int32Array.from(trainRef.champion_ids_dense_order);
  const set = toTrainingSet(gamesOf(trainRef.games), ids);
  const base = fit(set, { seed: 7, rank: 4, epochs: 1, batchSize: 512 });
  const stored = deserializeParams(serializeParams(base));
  const maxDiff = (a: PairModelParams, b: PairModelParams) => {
    let m = 0;
    for (const name of TRAINED) {
      if (name === 'side') continue;
      for (let i = 0; i < a[name].length; i++) {
        m = Math.max(m, Math.abs((a[name][i] as number) - (b[name][i] as number)));
      }
    }
    return m;
  };

  test('a huge anchor leaves the parameters where they were', () => {
    const free = fineTune(stored, set, { seed: 7, anchor: 0, steps: 30, batchSize: 512 });
    const held = fineTune(stored, set, { seed: 7, anchor: 1e12, steps: 30, batchSize: 512 });
    expect(maxDiff(free, stored)).toBeGreaterThan(2e-2);
    // Adam's first step moves every parameter by about the learning rate whatever the anchor;
    // the anchor then pulls it back: what is left is a small fraction of the learning rate (0.005).
    expect(maxDiff(held, stored)).toBeLessThan(1e-3);
    expect(Array.from(held.side)).not.toEqual(Array.from(stored.side));
  });

  test('a champion the stored model lacks starts from the hash, anchored to 0', () => {
    const lacking = Int32Array.from(ids.filter((id) => id !== 1));
    const sub = fit(
      toTrainingSet(gamesOf(trainRef.games.filter((g) => !g.champions.includes(1))), lacking),
      { seed: 7, rank: 4, epochs: 1, batchSize: 512 },
    );
    const { params, anchor } = remapParams(sub, ids, 7);
    const init = initParams(ids, 7, 4);
    // Champion 1 is dense 0 in the full list, absent from `sub`.
    const C = ids.length;
    for (let role = 0; role < 5; role++) {
      for (let d = 0; d < 4; d++) {
        const k = role * C * 4 + d;
        expect(params.U[k]).toBe(init.U[k] as number);
        expect(params.Q[k]).toBe(init.Q[k] as number);
        expect(anchor.U[k]).toBe(0);
      }
      // A kept champion (dense 1 here, 0 in `sub`) keeps its values.
      expect(params.b[role * C + 1]).toBe(sub.b[role * (C - 1)] as number);
    }
    expect(params.w[1 * C + 2]).toBe(sub.w[0 * (C - 1) + 1] as number);
    // Pulled towards 0 (Adam moves a parameter by about the learning rate per step, so it ends
    // oscillating within a fraction of it).
    const tuned = fineTune(sub, set, {
      seed: 7,
      anchor: 1e12,
      steps: 60,
      lr: 0.02,
      batchSize: 512,
    });
    let before = 0;
    let after = 0;
    for (let role = 0; role < 5; role++) {
      for (let d = 0; d < 4; d++) {
        before += Math.abs(init.U[role * C * 4 + d] as number);
        after += Math.abs(tuned.U[role * C * 4 + d] as number);
      }
    }
    expect(after).toBeLessThan(before / 3);
    expect(Array.from(tuned.championIds)).toEqual(Array.from(ids));
  });
});

const REF_PARAMS = process.env.PAIR_MODEL_REFERENCE_PARAMS;
const haveRef = !!REF_PARAMS && existsSync(REF_PARAMS);

describe.skipIf(!haveRef)('reference model (x3_main_s1, 16.23)', () => {
  test('forward on the 200 reference games within 1e-6, stored form and decomposition too', () => {
    const raw = JSON.parse(readFileSync(REF_PARAMS as string, 'utf8')) as {
      champion_ids_dense_order: number[];
      rank: number;
      side: number[];
      b: number[];
      U: number[][];
      P: number[][];
      Q: number[][];
      S: number[][][];
      K: number[][][];
      sparse: [number, number, number, number][];
    };
    const prm = emptyParams(raw.champion_ids_dense_order, raw.rank);
    const C = prm.championIds.length;
    prm.side.set(raw.side);
    prm.b.set(raw.b);
    prm.U.set(raw.U.flat());
    prm.P.set(raw.P.flat());
    prm.Q.set(raw.Q.flat());
    prm.S.set(raw.S.flat(2));
    prm.K.set(raw.K.flat(2));
    for (const [f, a, c, v] of raw.sparse) prm.w[f * C * C + a * C + c] = v;
    const games = gamesOf(inferRef.games);
    const set = toTrainingSet(games, prm.championIds);
    const z = predictLogits(prm, set);
    let worst = 0;
    inferRef.games.forEach((g, i) => {
      worst = Math.max(worst, Math.abs(sigmoid(z[i] as number) - g.p_blue));
      expect(Math.abs((z[i] as number) - g.logit)).toBeLessThan(1e-6);
    });
    expect(worst).toBeLessThan(1e-6);
    // The reference parameters are float32 values: the stored form is exact.
    const back = deserializeParams(serializeParams(prm));
    expect(Array.from(predictLogits(back, set))).toEqual(Array.from(z));
    // Pick shares: any positive counts give an exact decomposition of full drafts.
    back.keyCounts = keyCounts(set);
    for (let k = 0; k < back.keyCounts.length; k++)
      back.keyCounts[k] = (back.keyCounts[k] as number) + 1;
    expect(compareFull(back, set, games, decompose(back))).toBeLessThan(1e-12);
  });
});

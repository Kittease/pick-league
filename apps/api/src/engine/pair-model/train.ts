/**
 * Training of the draft pair model: forward, mean binary cross-entropy plus an L2 penalty over N
 * (the number of training games), hand-written gradients, Adam (β1 0.9, β2 0.999, ε 1e-8,
 * torch-style bias correction) on every parameter at every step, a linear warm-up then cosine
 * learning rate, and the deterministic batch order of `order.ts`. Float64 throughout, as the numpy
 * reference (x3_ref.py); the hot loops allocate nothing.
 *
 * - `fit`: from scratch (λ_b = λ_e = 50, sparse tables by kind, S, K and side free), 15 epochs of
 *   batches of 8,192 games, learning rate 0.03.
 * - `fineTune`: from stored parameters, every parameter but side pulled towards them
 *   (1,000 · |θ − θ_prev|² / N, no other penalty), ≥ 300 steps (whole epochs), learning rate 0.005.
 */
import { epochOrder } from './order.ts';
import {
  ALLY_PAIRS,
  DEFAULT_RANK,
  FEATURES,
  featureKind,
  initParams,
  type PairKind,
  type PairModelParams,
  ROLES,
  remapParams,
} from './params.ts';

/** Games ready for training: dense champion indexes of one model's champion list. */
export interface TrainingSet {
  /** The model's champions (Riot ids, dense order). */
  championIds: Int32Array;
  n: number;
  /** Dense champion index per slot [n · 10] (slots 0–4 blue, 5–9 red, role = slot % 5). */
  slots: Uint16Array;
  /** Platform index per game (0 KR, 1 EUW1, 2 NA1, 3 VN2). */
  platform: Uint8Array;
  /** 1 when blue won. */
  blueWin: Uint8Array;
}

export const DEFAULT_LAMBDA_W: Readonly<Record<PairKind, number>> = {
  lane: 300,
  lane2: 600,
  oenemy: 1200,
  duo: 900,
  oally: 2400,
};

/** Penalty λ (θ − anchor)² summed, divided by N. No anchor: 0, and 1 for S and K. */
export interface Penalty {
  side: number;
  b: number;
  /** U, P and Q. */
  embeddings: number;
  /** S and K. */
  scales: number;
  /** Per sparse feature (35). */
  w: Float64Array;
  anchor: PairModelParams | null;
}

export interface ScheduleOptions {
  seed: number;
  batchSize: number;
  lr: number;
  warmFrac: number;
  epochs: number;
}

export interface FitOptions {
  seed: number;
  rank?: number;
  epochs?: number;
  batchSize?: number;
  lr?: number;
  warmFrac?: number;
  lambdaB?: number;
  lambdaE?: number;
  lambdaS?: number;
  lambdaW?: Readonly<Record<PairKind, number>>;
  initScale?: number;
  /** Called after each epoch with the steps done so far. */
  onEpoch?: (epoch: number, steps: number) => void;
}

export interface FineTuneOptions {
  seed: number;
  /** λ of the anchor on every parameter but side (default 1,000). */
  anchor?: number;
  /** Minimum number of steps, rounded up to whole epochs (default 300). */
  steps?: number;
  batchSize?: number;
  lr?: number;
  warmFrac?: number;
  initScale?: number;
  onEpoch?: (epoch: number, steps: number) => void;
}

export function sigmoid(z: number): number {
  return 1 / (1 + Math.exp(-z));
}

/** Binary cross-entropy of a logit, stable for any z. */
export function bce(z: number, y: number): number {
  return Math.max(z, 0) - z * y + Math.log1p(Math.exp(-Math.abs(z)));
}

/** Learning rate of step t of T: linear warm-up over W = ⌊warmFrac · T⌋ steps, then cosine to 0. */
export function learningRate(t: number, T: number, lr: number, warmFrac: number): number {
  const W = Math.floor(warmFrac * T);
  if (t < W) return (lr * (t + 1)) / W;
  return lr * 0.5 * (1 + Math.cos((Math.PI * (t - W)) / Math.max(1, T - W)));
}

/** Games per key of `set` (both teams): the pick shares of the decomposition. */
export function keyCounts(set: TrainingSet): Float64Array {
  const C = set.championIds.length;
  const out = new Float64Array(ROLES * C);
  for (let g = 0; g < set.n; g++) {
    for (let s = 0; s < 10; s++) {
      const k = (s % 5) * C + (set.slots[g * 10 + s] as number);
      out[k] = (out[k] as number) + 1;
    }
  }
  return out;
}

/** Sparse indexes (blue view, red view) of the 35 features of a game, into `ib` / `ir`. */
function sparseIndex(C: number, ch: Int32Array, ib: Int32Array, ir: Int32Array): void {
  const CC = C * C;
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < 5; j++) {
      const f = i * 5 + j;
      ib[f] = f * CC + (ch[i] as number) * C + (ch[5 + j] as number);
      ir[f] = f * CC + (ch[5 + i] as number) * C + (ch[j] as number);
    }
  }
  for (let q = 0; q < 10; q++) {
    const [i, j] = ALLY_PAIRS[q] as readonly [number, number];
    const f = 25 + q;
    ib[f] = f * CC + (ch[i] as number) * C + (ch[j] as number);
    ir[f] = f * CC + (ch[5 + i] as number) * C + (ch[5 + j] as number);
  }
}

/** Scratch buffers of one forward / backward pass (reused, so the loops allocate nothing). */
class Scratch {
  readonly ch = new Int32Array(10);
  readonly key = new Int32Array(10);
  readonly ib = new Int32Array(FEATURES);
  readonly ir = new Int32Array(FEATURES);
  readonly u: Float64Array;
  readonly p: Float64Array;
  readonly q: Float64Array;
  constructor(rank: number) {
    this.u = new Float64Array(10 * rank);
    this.p = new Float64Array(10 * rank);
    this.q = new Float64Array(10 * rank);
  }
}

/**
 * Logit of game g of `set` under `prm`; leaves the game's keys, rows and sparse indexes in `sc`.
 * Every champion of the game must be one of the model's.
 */
function forwardGame(
  prm: PairModelParams,
  slots: Uint16Array,
  platform: number,
  g: number,
  sc: Scratch,
): number {
  const r = prm.rank;
  const C = prm.championIds.length;
  const { ch, key, u, p, q } = sc;
  const { U, P, Q, S, K, b, w } = prm;
  for (let s = 0; s < 10; s++) {
    const c = slots[g * 10 + s] as number;
    ch[s] = c;
    const k = (s % 5) * C + c;
    key[s] = k;
    for (let d = 0; d < r; d++) {
      u[s * r + d] = U[k * r + d] as number;
      p[s * r + d] = P[k * r + d] as number;
      q[s * r + d] = Q[k * r + d] as number;
    }
  }
  let z = prm.side[platform] as number;
  for (let i = 0; i < 5; i++)
    z += (b[key[i] as number] as number) - (b[key[5 + i] as number] as number);
  for (let i = 0; i < 5; i++) {
    for (let j = i + 1; j < 5; j++) {
      const o = (i * 5 + j) * r;
      for (let d = 0; d < r; d++) {
        z +=
          (S[o + d] as number) *
          ((u[i * r + d] as number) * (u[j * r + d] as number) -
            (u[(5 + i) * r + d] as number) * (u[(5 + j) * r + d] as number));
      }
    }
  }
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < 5; j++) {
      const o = (i * 5 + j) * r;
      for (let d = 0; d < r; d++) {
        z +=
          (K[o + d] as number) *
          ((p[i * r + d] as number) * (q[(5 + j) * r + d] as number) -
            (q[i * r + d] as number) * (p[(5 + j) * r + d] as number));
      }
    }
  }
  sparseIndex(C, ch, sc.ib, sc.ir);
  for (let f = 0; f < FEATURES; f++) {
    z += (w[sc.ib[f] as number] as number) - (w[sc.ir[f] as number] as number);
  }
  return z;
}

/** Raw logit of each game of `set` (all its champions known to the model). */
export function predictLogits(prm: PairModelParams, set: TrainingSet): Float64Array {
  if (set.championIds.length !== prm.championIds.length) {
    throw new Error('predictLogits: the set is not on the model champion list');
  }
  const sc = new Scratch(prm.rank);
  const out = new Float64Array(set.n);
  for (let g = 0; g < set.n; g++) {
    out[g] = forwardGame(prm, set.slots, set.platform[g] as number, g, sc);
  }
  return out;
}

/** Mean log-loss of logits against the outcomes. */
export function logLoss(logits: Float64Array, blueWin: Uint8Array): number {
  let s = 0;
  for (let g = 0; g < logits.length; g++) s += bce(logits[g] as number, blueWin[g] as number);
  return s / logits.length;
}

/** Gradient buffers, one per parameter array. */
interface Grads {
  side: Float64Array;
  b: Float64Array;
  U: Float64Array;
  P: Float64Array;
  Q: Float64Array;
  S: Float64Array;
  K: Float64Array;
  w: Float64Array;
}

function zerosLike(p: PairModelParams): Grads {
  return {
    side: new Float64Array(p.side.length),
    b: new Float64Array(p.b.length),
    U: new Float64Array(p.U.length),
    P: new Float64Array(p.P.length),
    Q: new Float64Array(p.Q.length),
    S: new Float64Array(p.S.length),
    K: new Float64Array(p.K.length),
    w: new Float64Array(p.w.length),
  };
}

/**
 * Adds the gradient of the batch's mean cross-entropy (games `order[from … from + bs)`) to `gr`;
 * returns that mean cross-entropy. The penalty's gradient is added by the optimiser step.
 */
function batchGradient(
  prm: PairModelParams,
  set: TrainingSet,
  order: Uint32Array,
  from: number,
  bs: number,
  gr: Grads,
  sc: Scratch,
  ssym: Float64Array,
): number {
  const r = prm.rank;
  const { S, K } = prm;
  // Symmetric S (only i < j is a parameter), the diagonal 0.
  ssym.fill(0);
  for (let i = 0; i < 5; i++) {
    for (let j = i + 1; j < 5; j++) {
      for (let d = 0; d < r; d++) {
        const v = S[(i * 5 + j) * r + d] as number;
        ssym[(i * 5 + j) * r + d] = v;
        ssym[(j * 5 + i) * r + d] = v;
      }
    }
  }
  const { key, u, p, q, ib, ir } = sc;
  let loss = 0;
  for (let a = 0; a < bs; a++) {
    const g = order[from + a] as number;
    const pl = set.platform[g] as number;
    const y = set.blueWin[g] as number;
    const z = forwardGame(prm, set.slots, pl, g, sc);
    loss += bce(z, y);
    const gz = (sigmoid(z) - y) / bs;
    gr.side[pl] = (gr.side[pl] as number) + gz;
    for (let i = 0; i < 5; i++) {
      const kb = key[i] as number;
      const kr = key[5 + i] as number;
      gr.b[kb] = (gr.b[kb] as number) + gz;
      gr.b[kr] = (gr.b[kr] as number) - gz;
    }
    // U: each team's own pairs.
    for (let i = 0; i < 5; i++) {
      const kb = (key[i] as number) * r;
      const kr = (key[5 + i] as number) * r;
      for (let d = 0; d < r; d++) {
        let ab = 0;
        let ar = 0;
        for (let j = 0; j < 5; j++) {
          const sv = ssym[(i * 5 + j) * r + d] as number;
          ab += sv * (u[j * r + d] as number);
          ar += sv * (u[(5 + j) * r + d] as number);
        }
        gr.U[kb + d] = (gr.U[kb + d] as number) + gz * ab;
        gr.U[kr + d] = (gr.U[kr + d] as number) - gz * ar;
      }
    }
    for (let i = 0; i < 5; i++) {
      for (let j = i + 1; j < 5; j++) {
        const o = (i * 5 + j) * r;
        for (let d = 0; d < r; d++) {
          gr.S[o + d] =
            (gr.S[o + d] as number) +
            gz *
              ((u[i * r + d] as number) * (u[j * r + d] as number) -
                (u[(5 + i) * r + d] as number) * (u[(5 + j) * r + d] as number));
        }
      }
    }
    // P, Q: blue role i against red role j.
    for (let i = 0; i < 5; i++) {
      const kb = (key[i] as number) * r;
      const kr = (key[5 + i] as number) * r;
      for (let d = 0; d < r; d++) {
        let pb = 0; // Σj K[i,j] Q[Rj]  → P[Bi]
        let qb = 0; // Σj K[i,j] P[Rj]  → −Q[Bi]
        let qr = 0; // Σj K[j,i] P[Bj]  → Q[Ri]
        let pr = 0; // Σj K[j,i] Q[Bj]  → −P[Ri]
        for (let j = 0; j < 5; j++) {
          const kij = K[(i * 5 + j) * r + d] as number;
          const kji = K[(j * 5 + i) * r + d] as number;
          pb += kij * (q[(5 + j) * r + d] as number);
          qb += kij * (p[(5 + j) * r + d] as number);
          qr += kji * (p[j * r + d] as number);
          pr += kji * (q[j * r + d] as number);
        }
        gr.P[kb + d] = (gr.P[kb + d] as number) + gz * pb;
        gr.Q[kb + d] = (gr.Q[kb + d] as number) - gz * qb;
        gr.Q[kr + d] = (gr.Q[kr + d] as number) + gz * qr;
        gr.P[kr + d] = (gr.P[kr + d] as number) - gz * pr;
      }
    }
    for (let i = 0; i < 5; i++) {
      for (let j = 0; j < 5; j++) {
        const o = (i * 5 + j) * r;
        for (let d = 0; d < r; d++) {
          gr.K[o + d] =
            (gr.K[o + d] as number) +
            gz *
              ((p[i * r + d] as number) * (q[(5 + j) * r + d] as number) -
                (q[i * r + d] as number) * (p[(5 + j) * r + d] as number));
        }
      }
    }
    for (let f = 0; f < FEATURES; f++) {
      const xb = ib[f] as number;
      const xr = ir[f] as number;
      gr.w[xb] = (gr.w[xb] as number) + gz;
      gr.w[xr] = (gr.w[xr] as number) - gz;
    }
  }
  return loss / bs;
}

/** Parameter arrays that have a gradient. */
export const TRAINED = ['side', 'b', 'U', 'P', 'Q', 'S', 'K', 'w'] as const;
export type TrainedName = (typeof TRAINED)[number];

/**
 * The objective on the games `order` (all of them: mean cross-entropy + penalty / n) and its
 * gradient, computed as by a training step. For checks (finite differences); training does not
 * call it.
 */
export function batchObjective(
  prm: PairModelParams,
  set: TrainingSet,
  order: Uint32Array,
  penalty: Penalty,
  N: number = set.n,
): { value: number; grad: Record<TrainedName, Float64Array> } {
  const gr = zerosLike(prm);
  const sc = new Scratch(prm.rank);
  let value = batchGradient(
    prm,
    set,
    order,
    0,
    order.length,
    gr,
    sc,
    new Float64Array(25 * prm.rank),
  );
  const C = prm.championIds.length;
  const A = penalty.anchor;
  const add = (name: TrainedName, lam: (i: number) => number, base: number) => {
    const x = prm[name];
    const g = gr[name];
    const a = A ? A[name] : null;
    for (let i = 0; i < x.length; i++) {
      // S: only i < j is a parameter.
      if (name === 'S') {
        const ij = Math.floor(i / prm.rank);
        if (Math.floor(ij / 5) >= ij % 5) continue;
      }
      const diff = (x[i] as number) - (a ? (a[i] as number) : base);
      value += (lam(i) * diff * diff) / N;
      g[i] = (g[i] as number) + (2 * lam(i) * diff) / N;
    }
  };
  add('side', () => penalty.side, 0);
  add('b', () => penalty.b, 0);
  for (const n of ['U', 'P', 'Q'] as const) add(n, () => penalty.embeddings, 0);
  for (const n of ['S', 'K'] as const) add(n, () => penalty.scales, 1);
  add('w', (i) => penalty.w[Math.floor(i / (C * C))] as number, 0);
  return { value, grad: gr };
}

/** Adam moments of one parameter array. */
interface Moments {
  m: Float64Array;
  v: Float64Array;
}

/**
 * One Adam step on `x` with gradient `grad` (zeroed on the way) plus the penalty's gradient
 * 2 λ (x − anchor) / N, λ per block of `block` elements (lam[i / block]).
 */
function adamStep(
  x: Float64Array,
  grad: Float64Array,
  mo: Moments,
  lam: Float64Array,
  block: number,
  anchor: Float64Array | null,
  anchorConst: number,
  invN: number,
  lr: number,
  bc1: number,
  bc2: number,
): void {
  const { m, v } = mo;
  const n = x.length;
  for (let blk = 0; blk * block < n; blk++) {
    const l2 = 2 * (lam[blk] as number) * invN;
    const end = Math.min(n, (blk + 1) * block);
    for (let i = blk * block; i < end; i++) {
      const xi = x[i] as number;
      let gi = grad[i] as number;
      grad[i] = 0;
      if (l2 !== 0) gi += l2 * (xi - (anchor ? (anchor[i] as number) : anchorConst));
      let mi = m[i] as number;
      let vi = v[i] as number;
      // Never touched (no gradient so far): Adam's update would be exactly 0.
      if (gi === 0 && mi === 0 && vi === 0) continue;
      mi = 0.9 * mi + 0.1 * gi;
      vi = 0.999 * vi + 0.001 * gi * gi;
      m[i] = mi;
      v[i] = vi;
      x[i] = xi - (lr * (mi / bc1)) / (Math.sqrt(vi / bc2) + 1e-8);
    }
  }
}

/**
 * Adam on every parameter of `prm` (in place) over `set`: `epochs` epochs of the batch order of
 * `seed`, the last partial batch dropped, T = epochs · ⌊n / bs⌋ steps.
 */
export function train(
  prm: PairModelParams,
  set: TrainingSet,
  schedule: ScheduleOptions,
  penalty: Penalty,
  onEpoch?: (epoch: number, steps: number) => void,
): void {
  const n = set.n;
  if (n === 0) return;
  const bs = Math.min(schedule.batchSize, n);
  const nb = Math.floor(n / bs);
  const T = schedule.epochs * nb;
  const invN = 1 / n;
  const gr = zerosLike(prm);
  const mom = (a: Float64Array): Moments => ({
    m: new Float64Array(a.length),
    v: new Float64Array(a.length),
  });
  const mo = {
    side: mom(prm.side),
    b: mom(prm.b),
    U: mom(prm.U),
    P: mom(prm.P),
    Q: mom(prm.Q),
    S: mom(prm.S),
    K: mom(prm.K),
    w: mom(prm.w),
  };
  const one = (x: number) => Float64Array.of(x);
  const C = prm.championIds.length;
  const sc = new Scratch(prm.rank);
  const ssym = new Float64Array(25 * prm.rank);
  const order = new Uint32Array(n);
  const A = penalty.anchor;
  let t = 0;
  for (let e = 0; e < schedule.epochs; e++) {
    epochOrder(schedule.seed, e, n, order);
    for (let a = 0; a < nb; a++) {
      batchGradient(prm, set, order, a * bs, bs, gr, sc, ssym);
      const lr = learningRate(t, T, schedule.lr, schedule.warmFrac);
      t++;
      const bc1 = 1 - 0.9 ** t;
      const bc2 = 1 - 0.999 ** t;
      const big = Number.MAX_SAFE_INTEGER;
      adamStep(
        prm.side,
        gr.side,
        mo.side,
        one(penalty.side),
        big,
        A?.side ?? null,
        0,
        invN,
        lr,
        bc1,
        bc2,
      );
      adamStep(prm.b, gr.b, mo.b, one(penalty.b), big, A?.b ?? null, 0, invN, lr, bc1, bc2);
      for (const name of ['U', 'P', 'Q'] as const) {
        adamStep(
          prm[name],
          gr[name],
          mo[name],
          one(penalty.embeddings),
          big,
          A?.[name] ?? null,
          0,
          invN,
          lr,
          bc1,
          bc2,
        );
      }
      for (const name of ['S', 'K'] as const) {
        adamStep(
          prm[name],
          gr[name],
          mo[name],
          one(penalty.scales),
          big,
          A?.[name] ?? null,
          1,
          invN,
          lr,
          bc1,
          bc2,
        );
      }
      adamStep(prm.w, gr.w, mo.w, penalty.w, C * C, A?.w ?? null, 0, invN, lr, bc1, bc2);
    }
    onEpoch?.(e, t);
  }
}

/** Fit from scratch (spec defaults: rank 8, 15 epochs, batches of 8,192, lr 0.03, 10 % warm-up). */
export function fit(set: TrainingSet, options: FitOptions): PairModelParams {
  const prm = initParams(
    set.championIds,
    options.seed,
    options.rank ?? DEFAULT_RANK,
    options.initScale ?? 0.1,
  );
  const lw = options.lambdaW ?? DEFAULT_LAMBDA_W;
  const w = new Float64Array(FEATURES);
  for (let f = 0; f < FEATURES; f++) w[f] = lw[featureKind(f)];
  train(
    prm,
    set,
    {
      seed: options.seed,
      batchSize: options.batchSize ?? 8192,
      lr: options.lr ?? 0.03,
      warmFrac: options.warmFrac ?? 0.1,
      epochs: options.epochs ?? 15,
    },
    {
      side: 0,
      b: options.lambdaB ?? 50,
      embeddings: options.lambdaE ?? 50,
      scales: options.lambdaS ?? 0,
      w,
      anchor: null,
    },
    options.onEpoch,
  );
  prm.keyCounts = keyCounts(set);
  return prm;
}

/**
 * Fine-tunes `previous` (another patch's stored parameters, never a fine-tune of this patch) on
 * `set`: remapped to the set's champions (a new champion starts from the hash initialisation and
 * is pulled towards 0), then Adam with the anchor penalty only.
 */
export function fineTune(
  previous: PairModelParams,
  set: TrainingSet,
  options: FineTuneOptions,
): PairModelParams {
  const { params, anchor } = remapParams(
    previous,
    set.championIds,
    options.seed,
    options.initScale ?? 0.1,
  );
  const bs = Math.min(options.batchSize ?? 8192, Math.max(1, set.n));
  const nb = Math.max(1, Math.floor(set.n / bs));
  const lam = options.anchor ?? 1000;
  train(
    params,
    set,
    {
      seed: options.seed,
      batchSize: bs,
      lr: options.lr ?? 0.005,
      warmFrac: options.warmFrac ?? 0.1,
      epochs: Math.ceil((options.steps ?? 300) / nb),
    },
    {
      side: 0,
      b: lam,
      embeddings: lam,
      scales: lam,
      w: new Float64Array(FEATURES).fill(lam),
      anchor,
    },
    options.onEpoch,
  );
  params.keyCounts = keyCounts(set);
  return params;
}

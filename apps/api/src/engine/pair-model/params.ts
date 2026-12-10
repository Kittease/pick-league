/**
 * Parameters of the draft pair model (X3 specification, docs/architecture.md, Draft pair model):
 * a low-rank pair model of P(blue wins) from the ten champions of a draft.
 *
 * Keys: k = dense champion index + C · role (roles 0–4 = TOP, JUNGLE, MIDDLE, BOTTOM, UTILITY),
 * C = the number of champions of the model. Draft slots 0–4 are blue, 5–9 red, same role order.
 *
 *   z = side[plat] + Σi b[Bi] − Σi b[Ri]
 *     + Σ_{i<j} Σd S[i,j,d] (U[Bi,d] U[Bj,d] − U[Ri,d] U[Rj,d])
 *     + Σ_{i,j} Σd K[i,j,d] (P[Bi,d] Q[Rj,d] − Q[Bi,d] P[Rj,d])
 *     + Σf (w[f, blue view] − w[f, red view])
 *
 * Sparse pair tables w[f, a, c] (flat at f·C² + a·C + c): f = 0..24 enemy pair (blue role f / 5
 * against red role f % 5; blue view w[f, Bi, Rj], red view w[f, Ri, Bj]), f = 25..34 ally pairs in
 * the order of `ALLY_PAIRS` (blue view w[f, Bi, Bj], red view w[f, Ri, Rj]).
 */

/** Roles per team. */
export const ROLES = 5;
/** Default rank of U, P, Q. */
export const DEFAULT_RANK = 8;
/** Platforms of `side`: 0 KR, 1 EUW1, 2 NA1, 3 VN2. */
export const PLATFORMS = ['KR', 'EUW1', 'NA1', 'VN2'] as const;
export type PairModelPlatform = (typeof PLATFORMS)[number];
/** Number of sparse pair features: 25 enemy role pairs, then 10 ally role pairs. */
export const FEATURES = 35;
/** Ally role pairs (i < j) of features 25..34, in order. */
export const ALLY_PAIRS: readonly (readonly [number, number])[] = [
  [0, 1],
  [0, 2],
  [0, 3],
  [0, 4],
  [1, 2],
  [1, 3],
  [1, 4],
  [2, 3],
  [2, 4],
  [3, 4],
];

export type PairKind = 'lane' | 'lane2' | 'oenemy' | 'duo' | 'oally';

/** Kind of feature f: lane (i = j), other bot laner, other enemies, duo, other allies. */
export function featureKind(f: number): PairKind {
  if (f < 25) {
    const i = Math.floor(f / 5);
    const j = f % 5;
    if (i === j) return 'lane';
    return (i === 3 && j === 4) || (i === 4 && j === 3) ? 'lane2' : 'oenemy';
  }
  const [i, j] = ALLY_PAIRS[f - 25] as readonly [number, number];
  return (i === 0 && j === 1) || (i === 1 && j === 2) || (i === 3 && j === 4) ? 'duo' : 'oally';
}

/** The model's parameters, float64 in memory (stored as float32, see `serialize.ts`). */
export interface PairModelParams {
  /** Riot champion id of each dense index (C entries, increasing). */
  championIds: Int32Array;
  rank: number;
  /** [4] per platform. */
  side: Float64Array;
  /** [5C] */
  b: Float64Array;
  /** [5C · rank], row k at k · rank. */
  U: Float64Array;
  P: Float64Array;
  Q: Float64Array;
  /** [5 · 5 · rank], (i, j, d) at (i · 5 + j) · rank + d; only i < j is used. */
  S: Float64Array;
  K: Float64Array;
  /** [35 · C · C] */
  w: Float64Array;
  /**
   * Games per key (champion + role, both teams) of the data the model was fitted on: the pick
   * shares that centre the additive decomposition (`decompose.ts`).
   */
  keyCounts: Float64Array;
}

export function championCount(p: Pick<PairModelParams, 'championIds'>): number {
  return p.championIds.length;
}

/** All-zero parameters (S and K at 1) for `championIds`. */
export function emptyParams(championIds: ArrayLike<number>, rank = DEFAULT_RANK): PairModelParams {
  const C = championIds.length;
  const nk = ROLES * C;
  return {
    championIds: Int32Array.from(championIds),
    rank,
    side: new Float64Array(PLATFORMS.length),
    b: new Float64Array(nk),
    U: new Float64Array(nk * rank),
    P: new Float64Array(nk * rank),
    Q: new Float64Array(nk * rank),
    S: new Float64Array(25 * rank).fill(1),
    K: new Float64Array(25 * rank).fill(1),
    w: new Float64Array(FEATURES * C * C),
    keyCounts: new Float64Array(nk),
  };
}

/** murmur3's 32-bit finaliser. */
export function fmix32(x: number): number {
  let h = x >>> 0;
  h ^= h >>> 16;
  h = Math.imul(h, 0x85ebca6b);
  h ^= h >>> 13;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 16;
  return h >>> 0;
}

/**
 * Deterministic initial value of U (mat 0), P (1) or Q (2) for a Riot champion id, role and
 * dimension: scale · (2 · h / 2³² − 1), h = fmix32(fmix32(fmix32(seed) ^ id) ^ (role·256 +
 * mat·64 + d)), rounded to float32.
 */
export function initValue(
  seed: number,
  championId: number,
  role: number,
  mat: number,
  d: number,
  scale = 0.1,
): number {
  const h = fmix32(fmix32(fmix32(seed) ^ championId) ^ (role * 256 + mat * 64 + d));
  return Math.fround(((h / 4294967296) * 2 - 1) * scale);
}

/** Writes the hash initialisation of key (dense `c`, `role`) into U, P and Q. */
export function initKey(
  p: PairModelParams,
  c: number,
  role: number,
  seed: number,
  scale = 0.1,
): void {
  const r = p.rank;
  const k = role * p.championIds.length + c;
  const id = p.championIds[c] as number;
  const mats = [p.U, p.P, p.Q];
  for (let mat = 0; mat < 3; mat++) {
    const M = mats[mat] as Float64Array;
    for (let d = 0; d < r; d++) M[k * r + d] = initValue(seed, id, role, mat, d, scale);
  }
}

/** Initial parameters of a fit from scratch: hash-initialised U, P, Q; b, side, w = 0; S, K = 1. */
export function initParams(
  championIds: ArrayLike<number>,
  seed: number,
  rank = DEFAULT_RANK,
  scale = 0.1,
): PairModelParams {
  const p = emptyParams(championIds, rank);
  const C = p.championIds.length;
  for (let role = 0; role < ROLES; role++) {
    for (let c = 0; c < C; c++) initKey(p, c, role, seed, scale);
  }
  return p;
}

export function cloneParams(p: PairModelParams): PairModelParams {
  return {
    championIds: Int32Array.from(p.championIds),
    rank: p.rank,
    side: Float64Array.from(p.side),
    b: Float64Array.from(p.b),
    U: Float64Array.from(p.U),
    P: Float64Array.from(p.P),
    Q: Float64Array.from(p.Q),
    S: Float64Array.from(p.S),
    K: Float64Array.from(p.K),
    w: Float64Array.from(p.w),
    keyCounts: Float64Array.from(p.keyCounts),
  };
}

/** Dense index of each Riot champion id. */
export function championIndex(championIds: ArrayLike<number>): Map<number, number> {
  const m = new Map<number, number>();
  for (let i = 0; i < championIds.length; i++) m.set(championIds[i] as number, i);
  return m;
}

/**
 * The parameters of `p` on another champion list (e.g. the previous patch's model on the new
 * patch's champions): kept champions keep their values, a champion `p` does not know gets the
 * hash initialisation of `seed` (U, P, Q) and 0 elsewhere (b, w), a champion `ids` does not hold
 * is dropped. `anchor` (returned too) is the same mapping with 0 for the new champions: the
 * values fine-tuning pulls the parameters towards. keyCounts are zero.
 */
export function remapParams(
  p: PairModelParams,
  ids: ArrayLike<number>,
  seed: number,
  scale = 0.1,
): { params: PairModelParams; anchor: PairModelParams } {
  const r = p.rank;
  const Cold = p.championIds.length;
  const old = championIndex(p.championIds);
  const params = emptyParams(ids, r);
  const C = params.championIds.length;
  const from = new Int32Array(C);
  for (let c = 0; c < C; c++) from[c] = old.get(params.championIds[c] as number) ?? -1;
  params.side.set(p.side);
  params.S.set(p.S);
  params.K.set(p.K);
  for (let role = 0; role < ROLES; role++) {
    for (let c = 0; c < C; c++) {
      const o = from[c] as number;
      const k = role * C + c;
      if (o < 0) continue;
      const ko = role * Cold + o;
      params.b[k] = p.b[ko] as number;
      for (let d = 0; d < r; d++) {
        params.U[k * r + d] = p.U[ko * r + d] as number;
        params.P[k * r + d] = p.P[ko * r + d] as number;
        params.Q[k * r + d] = p.Q[ko * r + d] as number;
      }
    }
  }
  for (let f = 0; f < FEATURES; f++) {
    for (let a = 0; a < C; a++) {
      const oa = from[a] as number;
      if (oa < 0) continue;
      for (let c = 0; c < C; c++) {
        const oc = from[c] as number;
        if (oc < 0) continue;
        params.w[f * C * C + a * C + c] = p.w[f * Cold * Cold + oa * Cold + oc] as number;
      }
    }
  }
  const anchor = cloneParams(params);
  for (let role = 0; role < ROLES; role++) {
    for (let c = 0; c < C; c++) if ((from[c] as number) < 0) initKey(params, c, role, seed, scale);
  }
  return { params, anchor };
}

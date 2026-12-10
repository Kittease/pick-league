/**
 * Deterministic mini-batch order of the draft pair model: epoch e visits the games in the stable
 * argsort of mulberry32 outputs number e·N … e·N + N − 1 (output k uses the state
 * seed + (k + 1) · 0x6D2B79F5 mod 2³²), as the numpy reference (x3_ref.epoch_perm).
 */

/** Output number `k` of mulberry32(`seed`), as a uint32 (divide by 2³² for [0, 1)). */
export function mulberry32At(seed: number, k: number): number {
  const a = (seed + Math.imul((k + 1) >>> 0, 0x6d2b79f5)) >>> 0;
  let t = Math.imul(a ^ (a >>> 15), a | 1) >>> 0;
  t = ((t + Math.imul(t ^ (t >>> 7), t | 61)) >>> 0) ^ t;
  return (t ^ (t >>> 14)) >>> 0;
}

/** Outputs k0 … k0 + n − 1 of mulberry32(`seed`) in [0, 1). */
export function mulberry32(seed: number, k0: number, n: number): Float64Array {
  const out = new Float64Array(n);
  for (let i = 0; i < n; i++) out[i] = mulberry32At(seed, k0 + i) / 4294967296;
  return out;
}

/** Packing key · 2²¹ + index stays exact in a float64 up to this many games. */
const PACK_LIMIT = 2 ** 21;

/** The order of the games in epoch `epoch` (a permutation of 0 … n − 1). */
export function epochOrder(seed: number, epoch: number, n: number, out?: Uint32Array): Uint32Array {
  const order = out ?? new Uint32Array(n);
  const k0 = epoch * n;
  if (n <= PACK_LIMIT) {
    // Ties (equal outputs) keep the index order: the sort is on (output, index).
    const packed = new Float64Array(n);
    for (let i = 0; i < n; i++) packed[i] = mulberry32At(seed, k0 + i) * PACK_LIMIT + i;
    packed.sort();
    for (let i = 0; i < n; i++) order[i] = (packed[i] as number) % PACK_LIMIT;
    return order;
  }
  const keys = new Uint32Array(n);
  for (let i = 0; i < n; i++) keys[i] = mulberry32At(seed, k0 + i);
  const idx = Array.from({ length: n }, (_, i) => i);
  idx.sort((a, b) => (keys[a] as number) - (keys[b] as number) || a - b);
  order.set(idx);
  return order;
}

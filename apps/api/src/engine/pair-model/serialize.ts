/**
 * Compact binary form of the draft pair model's parameters (`draft_models.params`, 0049): float32,
 * little-endian, the sparse tables as their non-zero entries only (~0.5 M of 35 · C², about 4 MB
 * a model for C = 173).
 *
 *   'PLPM'  u32 version (1)  u32 C  u32 rank  u32 nnz
 *   i32[C]       championIds (dense order)
 *   u32[5C]      keyCounts
 *   f32[4]       side        f32[5C] b
 *   f32[5C·rank] U, P, Q     f32[25·rank] S, K
 *   u32[nnz]     index into w (f · C² + a · C + c)    f32[nnz] value
 */
import { emptyParams, FEATURES, type PairModelParams, ROLES } from './params.ts';

const MAGIC = 0x4d504c50; // 'PLPM' little-endian
const VERSION = 1;

export function serializeParams(p: PairModelParams): Uint8Array {
  const C = p.championIds.length;
  const r = p.rank;
  const nk = ROLES * C;
  let nnz = 0;
  for (let i = 0; i < p.w.length; i++) if (Math.fround(p.w[i] as number) !== 0) nnz++;
  const words = 5 + C + nk + 4 + nk + 3 * nk * r + 2 * 25 * r + 2 * nnz;
  const buf = new ArrayBuffer(words * 4);
  const dv = new DataView(buf);
  let o = 0;
  const u32 = (x: number) => {
    dv.setUint32(o, x, true);
    o += 4;
  };
  const f32 = (a: ArrayLike<number>) => {
    for (let i = 0; i < a.length; i++) {
      dv.setFloat32(o, a[i] as number, true);
      o += 4;
    }
  };
  u32(MAGIC);
  u32(VERSION);
  u32(C);
  u32(r);
  u32(nnz);
  for (let i = 0; i < C; i++) {
    dv.setInt32(o, p.championIds[i] as number, true);
    o += 4;
  }
  for (let i = 0; i < nk; i++) u32(Math.round(p.keyCounts[i] as number));
  f32(p.side);
  f32(p.b);
  f32(p.U);
  f32(p.P);
  f32(p.Q);
  f32(p.S);
  f32(p.K);
  const idxAt = o;
  const valAt = o + nnz * 4;
  let k = 0;
  for (let i = 0; i < p.w.length; i++) {
    const v = Math.fround(p.w[i] as number);
    if (v === 0) continue;
    dv.setUint32(idxAt + k * 4, i, true);
    dv.setFloat32(valAt + k * 4, v, true);
    k++;
  }
  return new Uint8Array(buf);
}

export function deserializeParams(bytes: Uint8Array): PairModelParams {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let o = 0;
  const u32 = () => {
    const x = dv.getUint32(o, true);
    o += 4;
    return x;
  };
  if (bytes.byteLength < 20 || u32() !== MAGIC) throw new Error('not a draft pair model');
  const version = u32();
  if (version !== VERSION) throw new Error(`unknown draft pair model version ${version}`);
  const C = u32();
  const r = u32();
  const nnz = u32();
  const ids = new Int32Array(C);
  for (let i = 0; i < C; i++) {
    ids[i] = dv.getInt32(o, true);
    o += 4;
  }
  const p = emptyParams(ids, r);
  const nk = ROLES * C;
  for (let i = 0; i < nk; i++) p.keyCounts[i] = u32();
  const f32 = (a: Float64Array) => {
    for (let i = 0; i < a.length; i++) {
      a[i] = dv.getFloat32(o, true);
      o += 4;
    }
  };
  f32(p.side);
  f32(p.b);
  f32(p.U);
  f32(p.P);
  f32(p.Q);
  f32(p.S);
  f32(p.K);
  const size = FEATURES * C * C;
  const valAt = o + nnz * 4;
  if (valAt + nnz * 4 !== bytes.byteLength) throw new Error('draft pair model: bad length');
  for (let k = 0; k < nnz; k++) {
    const i = dv.getUint32(o + k * 4, true);
    if (i >= size) throw new Error('draft pair model: sparse index out of range');
    p.w[i] = dv.getFloat32(valAt + k * 4, true);
  }
  return p;
}

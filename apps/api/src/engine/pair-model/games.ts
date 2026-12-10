/**
 * Games the draft pair model is fitted on and scored with: ranked games of one patch with all ten
 * (team, role) slots, in time order. Champions, platform, outcome and start time only.
 *
 * Games file (`--games-file` of apps/api/scripts/fit-draft-model.ts), little-endian, columnar:
 *   'PLDG'  u32 version (1)  u32 n
 *   i16[n · 10]  Riot champion id per slot (0–4 blue, 5–9 red; TOP, JUNGLE, MIDDLE, BOTTOM, UTILITY)
 *   u8[n]        platform (0 KR, 1 EUW1, 2 NA1, 3 VN2)
 *   u8[n]        1 when blue won
 *   f64[n]       start time, epoch seconds (non-decreasing)
 */
import type { TrainingSet } from './train.ts';

export interface DraftGames {
  n: number;
  /** Riot champion id per slot [n · 10]. */
  champions: Int16Array;
  platform: Uint8Array;
  blueWin: Uint8Array;
  /** Epoch seconds. */
  start: Float64Array;
}

const MAGIC = 0x47444c50; // 'PLDG' little-endian
const VERSION = 1;

export function emptyGames(capacity: number): DraftGames {
  return {
    n: 0,
    champions: new Int16Array(capacity * 10),
    platform: new Uint8Array(capacity),
    blueWin: new Uint8Array(capacity),
    start: new Float64Array(capacity),
  };
}

/** `games` with room for at least `capacity` games (a copy when it has to grow). */
export function reserveGames(games: DraftGames, capacity: number): DraftGames {
  if (games.platform.length >= capacity) return games;
  const out = emptyGames(Math.max(capacity, Math.ceil(games.platform.length * 1.5)));
  out.n = games.n;
  out.champions.set(games.champions.subarray(0, games.n * 10));
  out.platform.set(games.platform.subarray(0, games.n));
  out.blueWin.set(games.blueWin.subarray(0, games.n));
  out.start.set(games.start.subarray(0, games.n));
  return out;
}

/** Games [from, to) (views, no copy). */
export function sliceGames(games: DraftGames, from: number, to: number): DraftGames {
  return {
    n: to - from,
    champions: games.champions.subarray(from * 10, to * 10),
    platform: games.platform.subarray(from, to),
    blueWin: games.blueWin.subarray(from, to),
    start: games.start.subarray(from, to),
  };
}

export function encodeGames(games: DraftGames): Uint8Array {
  const n = games.n;
  const out = new Uint8Array(12 + 20 * n + 2 * n + 8 * n);
  const dv = new DataView(out.buffer);
  dv.setUint32(0, MAGIC, true);
  dv.setUint32(4, VERSION, true);
  dv.setUint32(8, n, true);
  let o = 12;
  for (let i = 0; i < n * 10; i++, o += 2) dv.setInt16(o, games.champions[i] as number, true);
  out.set(games.platform.subarray(0, n), o);
  o += n;
  out.set(games.blueWin.subarray(0, n), o);
  o += n;
  for (let i = 0; i < n; i++, o += 8) dv.setFloat64(o, games.start[i] as number, true);
  return out;
}

export function decodeGames(bytes: Uint8Array): DraftGames {
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.byteLength < 12 || dv.getUint32(0, true) !== MAGIC) throw new Error('not a games file');
  const version = dv.getUint32(4, true);
  if (version !== VERSION) throw new Error(`unknown games file version ${version}`);
  const n = dv.getUint32(8, true);
  if (bytes.byteLength !== 12 + 30 * n) throw new Error('games file: bad length');
  const g = emptyGames(n);
  g.n = n;
  let o = 12;
  for (let i = 0; i < n * 10; i++, o += 2) g.champions[i] = dv.getInt16(o, true);
  g.platform.set(bytes.subarray(o, o + n));
  o += n;
  g.blueWin.set(bytes.subarray(o, o + n));
  o += n;
  for (let i = 0; i < n; i++, o += 8) g.start[i] = dv.getFloat64(o, true);
  return g;
}

export async function readGamesFile(path: string): Promise<DraftGames> {
  return decodeGames(new Uint8Array(await Bun.file(path).arrayBuffer()));
}

export async function writeGamesFile(path: string, games: DraftGames): Promise<void> {
  await Bun.write(path, encodeGames(games));
}

/** The Riot champion ids of the games, increasing. */
export function championsOf(games: DraftGames): Int32Array {
  const seen = new Set<number>();
  for (let i = 0; i < games.n * 10; i++) seen.add(games.champions[i] as number);
  return Int32Array.from([...seen].sort((a, b) => a - b));
}

/** The games as a training set on `championIds` (every champion of the games must be in it). */
export function toTrainingSet(games: DraftGames, championIds: Int32Array): TrainingSet {
  const index = new Map<number, number>();
  for (let i = 0; i < championIds.length; i++) index.set(championIds[i] as number, i);
  const slots = new Uint16Array(games.n * 10);
  for (let i = 0; i < games.n * 10; i++) {
    const c = index.get(games.champions[i] as number);
    if (c === undefined) throw new Error(`champion ${games.champions[i]} is not in the model`);
    slots[i] = c;
  }
  return {
    championIds,
    n: games.n,
    slots,
    platform: games.platform.subarray(0, games.n),
    blueWin: games.blueWin.subarray(0, games.n),
  };
}

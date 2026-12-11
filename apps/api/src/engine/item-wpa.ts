/**
 * Item lists without a score: the usual build, with a few honest flags.
 *
 * Win probability added (WPA): per completed-item purchase, residual = (buyer won) − (the
 * buyer's team win probability at purchase time, from the champion-blind gold / XP model). Per
 * kind (legendary items, first boots), champion + role and patch, the residuals are centred per
 * build stage (U = S − n·m_stage: an item is compared with the other purchases at the same point
 * of the build), the previous patch is added with the build weight, then shrunk twice: per item
 * toward 0 (A = ΣU / (N + λA)), then each stage toward its item (T = (U + λB·A) / (n + λB)).
 * Validated on 1.2M games: for most items there is no measurable difference, so a value is only
 * shown when it is clearly non-zero (`flagOf`). What players adapt to the game (`adaptation`) is
 * described, never scored.
 */
import type { PatchId } from '@pick-league/shared';
import { ENGINE_CONFIG } from './config.ts';
import type { ItemWpaRow } from './types.ts';

const W = ENGINE_CONFIG.build.itemLists.wpa;
const AD = ENGINE_CONFIG.build.itemLists.adaptation;

export type WpaKind = ItemWpaRow['kind'];

/** One item at one stage, both patches combined. */
export interface WpaCell {
  stage: number;
  /** Effective purchases: current + weight × previous. */
  n: number;
  /** Centred residual sum (same weighting). */
  u: number;
  /** Shrunk win probability added (0.019 = 1.9 points). */
  t: number;
  /** Its uncertainty (same unit). */
  sd: number;
  /** Share of the stage's purchases (every item of the kind at that stage), 0..1. */
  stageShare: number;
}

export interface WpaItem {
  itemId: number;
  /** Effective purchases at every stage. */
  n: number;
  /** The item's own shrunk value, every stage pooled. */
  a: number;
  /** Most frequent stage (by purchases; the lowest on a tie). */
  usualStage: number;
  cells: ReadonlyMap<number, WpaCell>;
}

export interface WpaPatches {
  current: PatchId;
  previous: PatchId | null;
  /** Weight of the previous patch's rows: the builds' (`previousPatchPrior.build`). */
  previousWeight: number;
}

/** The WPA table of one kind: every item with a purchase on the patches used. */
export function wpaTable(
  rows: readonly ItemWpaRow[],
  kind: WpaKind,
  patches: WpaPatches,
): Map<number, WpaItem> {
  const { lambdaA, lambdaB } = W[kind];
  const weights: [PatchId, number][] = [[patches.current, 1]];
  if (patches.previous !== null && patches.previousWeight > 0)
    weights.push([patches.previous, patches.previousWeight]);

  /** Combined n and U per item, then per stage. */
  const cells = new Map<number, Map<number, { n: number; u: number }>>();
  const stageN = new Map<number, number>();
  for (const [patch, w] of weights) {
    const mine = rows.filter((r) => r.patch === patch && r.kind === kind && r.purchases > 0);
    // Per stage mean residual of this patch: every item of the kind at that stage.
    const sums = new Map<number, { n: number; s: number }>();
    for (const r of mine) {
      const t = sums.get(r.stage) ?? { n: 0, s: 0 };
      t.n += r.purchases;
      t.s += r.resSum / 1e6;
      sums.set(r.stage, t);
    }
    for (const r of mine) {
      const st = sums.get(r.stage);
      const mean = st && st.n > 0 ? st.s / st.n : 0;
      const u = r.resSum / 1e6 - r.purchases * mean;
      const byStage = cells.get(r.itemId) ?? new Map<number, { n: number; u: number }>();
      const cell = byStage.get(r.stage) ?? { n: 0, u: 0 };
      cell.n += w * r.purchases;
      cell.u += w * u;
      byStage.set(r.stage, cell);
      cells.set(r.itemId, byStage);
      stageN.set(r.stage, (stageN.get(r.stage) ?? 0) + w * r.purchases);
    }
  }

  const table = new Map<number, WpaItem>();
  for (const [itemId, byStage] of cells) {
    let n = 0;
    let u = 0;
    for (const c of byStage.values()) {
      n += c.n;
      u += c.u;
    }
    const a = u / (n + lambdaA);
    const out = new Map<number, WpaCell>();
    let usualStage = -1;
    for (const [stage, c] of [...byStage].sort((x, y) => x[0] - y[0])) {
      const t = (c.u + lambdaB * a) / (c.n + lambdaB);
      const sd =
        W.residualSd *
        Math.sqrt(
          c.n / (c.n + lambdaB) ** 2 + (lambdaB / (c.n + lambdaB)) ** 2 * (n / (n + lambdaA) ** 2),
        );
      const total = stageN.get(stage) ?? 0;
      out.set(stage, { stage, n: c.n, u: c.u, t, sd, stageShare: total > 0 ? c.n / total : 0 });
      if (usualStage < 0 || c.n > (out.get(usualStage)?.n ?? 0)) usualStage = stage;
    }
    table.set(itemId, { itemId, n, a, usualStage, cells: out });
  }
  return table;
}

export type WpaFlagKind = 'avoid' | 'underrated';

/**
 * Flag of an item at the stage where it is listed: "avoid" when clearly negative, "underrated"
 * when clearly positive and bought often enough at that stage; null otherwise (most items).
 */
export function flagOf(itemId: number, cell: WpaCell | undefined): WpaFlagKind | null {
  if (!cell || cell.n < W.minPurchases || cell.sd <= 0) return null;
  const z = cell.t / cell.sd;
  const scaled = W.flagScale * cell.t;
  if (z <= -W.minZ && scaled <= -W.minScaled) return 'avoid';
  if (
    z >= W.minZ &&
    scaled >= W.minScaled &&
    cell.stageShare >= W.underratedMinStageShare &&
    !W.neverUnderrated.includes(itemId)
  )
    return 'underrated';
  return null;
}

export interface Adaptation {
  /** Share of the games in the context in which the item was completed, 0..1. */
  share: number;
  /** Share in the champion + role's other games, 0..1. */
  otherShare: number;
}

/** When a difference between a context and the other games is clear enough to be said. */
export interface AdaptationRule {
  /** Overall share of the choice, 0..1. */
  minShare: number;
  /** Games in the context, and in the other games. */
  minGames: number;
  /** Difference between the two shares, 0..1. */
  minDiff: number;
  /** Larger share / smaller share (1: not asked). */
  minRatio: number;
  /** Pooled two-proportion |z|. */
  minZ: number;
}

/**
 * How much more (or less) often an item is bought (or a keystone, a spell pair, a start taken) in
 * one context than in the champion + role's other games, when that difference is clear: what
 * players do, never a win effect. `inContext` = games in the context where it was bought / games
 * in the context; `overall` = the same over every game of the champion + role. `rule`: the items'
 * by default.
 */
export function adaptation(
  inContext: { bought: number; games: number },
  overall: { bought: number; games: number },
  rule: AdaptationRule = AD,
): Adaptation | null {
  const n1 = inContext.games;
  const n2 = overall.games - inContext.games;
  const x1 = inContext.bought;
  const x2 = overall.bought - inContext.bought;
  if (overall.games <= 0 || n1 < rule.minGames || n2 < rule.minGames || x1 < 0 || x2 < 0)
    return null;
  if (overall.bought / overall.games < rule.minShare) return null;
  const p1 = Math.min(1, x1 / n1);
  const p2 = Math.min(1, x2 / n2);
  if (Math.abs(p1 - p2) < rule.minDiff) return null;
  const [hi, lo] = p1 >= p2 ? [p1, p2] : [p2, p1];
  if (hi < rule.minRatio * lo) return null;
  const p = (x1 + x2) / (n1 + n2);
  const se = Math.sqrt(p * (1 - p) * (1 / n1 + 1 / n2));
  if (se <= 0 || Math.abs(p1 - p2) / se < rule.minZ) return null;
  return { share: p1, otherShare: p2 };
}

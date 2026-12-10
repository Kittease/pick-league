/**
 * Additive reading of the draft pair model (x3_decomp.centre): the logit as a sum of one term per
 * known champion (its own strength, per role and side) and one per known pair (allies, enemies),
 * plus a constant and the platform's side term.
 *
 * Pair matrices per role pair (C × C, dense champion indexes), from blue's point of view:
 *   A_ij[a, c] = Σd S[i,j,d] U[a@i,d] U[c@j,d] + w_ally(i,j)[a, c]          (i < j, teammates)
 *   M_ij[a, e] = Σd K[i,j,d] (P[a@i,d] Q[e@j,d] − Q[a@i,d] P[e@j,d]) + w_en(i,j)[a, e] − w_en(j,i)[e, a]
 * Each is centred (functional ANOVA weighted by each role's pick shares on the fit data): row and
 * column means go to the champions' own strengths (own_b for blue, own_r for red, each from its
 * team's view), grand means and the role means of the own strengths to the constant. A pair term
 * then reads "better or worse than this role usually does with / against that champion", and an
 * unknown champion (not picked yet, or not in the model) contributes exactly 0: the expected
 * logit over that role's picks. Over a full draft the terms sum to the raw logit.
 */
import type { DraftGames } from './games.ts';
import { ALLY_PAIRS, championIndex, type PairModelParams, ROLES } from './params.ts';

export interface PairModelDecomposition {
  /** Riot champion id of each dense index. */
  championIds: Int32Array;
  /** Riot id → dense index. */
  index: Map<number, number>;
  /** [4] per platform (0 KR, 1 EUW1, 2 NA1, 3 VN2). */
  side: Float64Array;
  constant: number;
  /** [5C] own strength of champion c in role r (r · C + c), blue's view when blue picks it. */
  ownBlue: Float64Array;
  /** [5C] same, red's view when red picks it (subtracted from blue's logit). */
  ownRed: Float64Array;
  /** [10 · C · C] centred ally matrices At, pair q of `ALLY_PAIRS` at q · C² + a · C + c. */
  allies: Float64Array;
  /** [25 · C · C] centred enemy matrices Mt, blue role i vs red role j at (i · 5 + j) · C² + a · C + e. */
  enemies: Float64Array;
}

/** Pick shares per role [5 · C] of the model's fit data. */
function pickShares(p: PairModelParams): Float64Array {
  const C = p.championIds.length;
  const pi = new Float64Array(ROLES * C);
  for (let r = 0; r < ROLES; r++) {
    let total = 0;
    for (let c = 0; c < C; c++) total += p.keyCounts[r * C + c] as number;
    if (total <= 0) continue;
    for (let c = 0; c < C; c++) pi[r * C + c] = (p.keyCounts[r * C + c] as number) / total;
  }
  return pi;
}

/**
 * Centres X (C × C at `off` of `out`) for row role i and column role j; adds the row effects to
 * `rowOwn` (role i) and the column effects to `colOwn` (role j, with `colSign`); returns the grand
 * mean.
 */
function centreMatrix(
  out: Float64Array,
  off: number,
  C: number,
  pi: Float64Array,
  i: number,
  j: number,
  row: Float64Array,
  col: Float64Array,
): number {
  row.fill(0);
  col.fill(0);
  for (let a = 0; a < C; a++) {
    let s = 0;
    for (let c = 0; c < C; c++) s += (out[off + a * C + c] as number) * (pi[j * C + c] as number);
    row[a] = s;
  }
  for (let a = 0; a < C; a++) {
    const wa = pi[i * C + a] as number;
    if (wa === 0) continue;
    for (let c = 0; c < C; c++) col[c] = (col[c] as number) + wa * (out[off + a * C + c] as number);
  }
  let g = 0;
  for (let a = 0; a < C; a++) g += (pi[i * C + a] as number) * (row[a] as number);
  for (let a = 0; a < C; a++) {
    for (let c = 0; c < C; c++) {
      out[off + a * C + c] =
        (out[off + a * C + c] as number) - (row[a] as number) - (col[c] as number) + g;
    }
  }
  return g;
}

/** The centred additive decomposition of one fitted model. */
export function decompose(p: PairModelParams): PairModelDecomposition {
  const C = p.championIds.length;
  const r = p.rank;
  const CC = C * C;
  const pi = pickShares(p);
  const { U, P, Q, S, K, w } = p;
  const allies = new Float64Array(10 * CC);
  const enemies = new Float64Array(25 * CC);
  const ownBlue = Float64Array.from(p.b);
  const ownRed = Float64Array.from(p.b);
  let constant = 0;
  const row = new Float64Array(C);
  const col = new Float64Array(C);
  for (let q = 0; q < 10; q++) {
    const [i, j] = ALLY_PAIRS[q] as readonly [number, number];
    const off = q * CC;
    const so = (i * 5 + j) * r;
    const wo = (25 + q) * CC;
    for (let a = 0; a < C; a++) {
      const ka = (i * C + a) * r;
      for (let c = 0; c < C; c++) {
        const kc = (j * C + c) * r;
        let s = w[wo + a * C + c] as number;
        for (let d = 0; d < r; d++)
          s += (S[so + d] as number) * (U[ka + d] as number) * (U[kc + d] as number);
        allies[off + a * C + c] = s;
      }
    }
    const g = centreMatrix(allies, off, C, pi, i, j, row, col);
    // Teammates: the same main effects on both teams (the grand means cancel between them).
    for (let a = 0; a < C; a++) {
      const v = (row[a] as number) - g;
      ownBlue[i * C + a] = (ownBlue[i * C + a] as number) + v;
      ownRed[i * C + a] = (ownRed[i * C + a] as number) + v;
      const v2 = (col[a] as number) - g;
      ownBlue[j * C + a] = (ownBlue[j * C + a] as number) + v2;
      ownRed[j * C + a] = (ownRed[j * C + a] as number) + v2;
    }
  }
  for (let i = 0; i < 5; i++) {
    for (let j = 0; j < 5; j++) {
      const off = (i * 5 + j) * CC;
      const ko = (i * 5 + j) * r;
      const wij = (i * 5 + j) * CC;
      const wji = (j * 5 + i) * CC;
      for (let a = 0; a < C; a++) {
        const ka = (i * C + a) * r;
        for (let e = 0; e < C; e++) {
          const ke = (j * C + e) * r;
          let s = (w[wij + a * C + e] as number) - (w[wji + e * C + a] as number);
          for (let d = 0; d < r; d++) {
            s +=
              (K[ko + d] as number) *
              ((P[ka + d] as number) * (Q[ke + d] as number) -
                (Q[ka + d] as number) * (P[ke + d] as number));
          }
          enemies[off + a * C + e] = s;
        }
      }
      const g = centreMatrix(enemies, off, C, pi, i, j, row, col);
      for (let a = 0; a < C; a++) {
        ownBlue[i * C + a] = (ownBlue[i * C + a] as number) + (row[a] as number) - g;
        ownRed[j * C + a] = (ownRed[j * C + a] as number) - ((col[a] as number) - g);
      }
      constant += g;
    }
  }
  // Own strengths centred per role: blue's role mean counts +, red's −.
  for (let role = 0; role < ROLES; role++) {
    let mb = 0;
    let mr = 0;
    for (let c = 0; c < C; c++) {
      mb += (pi[role * C + c] as number) * (ownBlue[role * C + c] as number);
      mr += (pi[role * C + c] as number) * (ownRed[role * C + c] as number);
    }
    for (let c = 0; c < C; c++) {
      ownBlue[role * C + c] = (ownBlue[role * C + c] as number) - mb;
      ownRed[role * C + c] = (ownRed[role * C + c] as number) - mr;
    }
    constant += mb - mr;
  }
  return {
    championIds: Int32Array.from(p.championIds),
    index: championIndex(p.championIds),
    side: Float64Array.from(p.side),
    constant,
    ownBlue,
    ownRed,
    allies,
    enemies,
  };
}

/**
 * The decomposition of the average of the models' logits (the seeds of one set: same champions,
 * same fit data): the element-wise mean of their decompositions, which are linear in the logit.
 */
export function averageDecompositions(
  list: readonly PairModelDecomposition[],
): PairModelDecomposition {
  const first = list[0];
  if (!first) throw new Error('averageDecompositions: no model');
  for (const d of list) {
    if (
      d.championIds.length !== first.championIds.length ||
      d.championIds.some((id, i) => id !== first.championIds[i])
    ) {
      throw new Error('averageDecompositions: the models have different champions');
    }
  }
  const n = list.length;
  const mean = (pick: (d: PairModelDecomposition) => Float64Array): Float64Array => {
    const out = new Float64Array(pick(first).length);
    for (const d of list) {
      const x = pick(d);
      for (let i = 0; i < out.length; i++) out[i] = (out[i] as number) + (x[i] as number);
    }
    for (let i = 0; i < out.length; i++) out[i] = (out[i] as number) / n;
    return out;
  };
  return {
    championIds: Int32Array.from(first.championIds),
    index: new Map(first.index),
    side: mean((d) => d.side),
    constant: list.reduce((s, d) => s + d.constant, 0) / n,
    ownBlue: mean((d) => d.ownBlue),
    ownRed: mean((d) => d.ownRed),
    allies: mean((d) => d.allies),
    enemies: mean((d) => d.enemies),
  };
}

/**
 * A full or partial draft: Riot champion ids by role (TOP, JUNGLE, MIDDLE, BOTTOM, UTILITY), null
 * when not picked yet. `platform`: index into PLATFORMS, or null (then no side term).
 */
export interface PairDraft {
  blue: readonly (number | null)[];
  red: readonly (number | null)[];
  platform?: number | null;
}

export type PairTerm =
  | { kind: 'side'; value: number }
  | { kind: 'constant'; value: number }
  | { kind: 'own'; team: 'blue' | 'red'; role: number; championId: number; value: number }
  | {
      kind: 'ally';
      team: 'blue' | 'red';
      roles: [number, number];
      championIds: [number, number];
      value: number;
    }
  | {
      kind: 'enemy';
      /** Blue's role, red's role. */
      roles: [number, number];
      /** Blue's champion, red's champion. */
      championIds: [number, number];
      value: number;
    };

/** Dense index of each role's champion, −1 when unknown. */
function denseTeam(
  d: PairModelDecomposition,
  team: readonly (number | null)[],
  out: Int32Array,
): void {
  for (let r = 0; r < 5; r++) {
    const id = team[r];
    out[r] = id === null || id === undefined ? -1 : (d.index.get(id) ?? -1);
  }
}

/**
 * The terms of a draft's logit (blue's view: positive favours blue), every one of them known:
 * side (when the platform is given), constant, each known champion's own strength, each pair of
 * known teammates and each known blue–red pair. They sum to `draftLogit`.
 */
export function draftTerms(d: PairModelDecomposition, draft: PairDraft): PairTerm[] {
  const C = d.championIds.length;
  const CC = C * C;
  const B = new Int32Array(5);
  const R = new Int32Array(5);
  denseTeam(d, draft.blue, B);
  denseTeam(d, draft.red, R);
  const terms: PairTerm[] = [];
  const plat = draft.platform;
  if (plat !== null && plat !== undefined && plat >= 0 && plat < d.side.length) {
    terms.push({ kind: 'side', value: d.side[plat] as number });
  }
  terms.push({ kind: 'constant', value: d.constant });
  const id = (c: number) => d.championIds[c] as number;
  for (let r = 0; r < 5; r++) {
    const b = B[r] as number;
    if (b >= 0)
      terms.push({
        kind: 'own',
        team: 'blue',
        role: r,
        championId: id(b),
        value: d.ownBlue[r * C + b] as number,
      });
  }
  for (let r = 0; r < 5; r++) {
    const c = R[r] as number;
    if (c >= 0)
      terms.push({
        kind: 'own',
        team: 'red',
        role: r,
        championId: id(c),
        value: -(d.ownRed[r * C + c] as number),
      });
  }
  for (let q = 0; q < 10; q++) {
    const [i, j] = ALLY_PAIRS[q] as readonly [number, number];
    for (const [team, T, sign] of [
      ['blue', B, 1],
      ['red', R, -1],
    ] as const) {
      const a = T[i] as number;
      const c = T[j] as number;
      if (a < 0 || c < 0) continue;
      terms.push({
        kind: 'ally',
        team,
        roles: [i, j],
        championIds: [id(a), id(c)],
        value: sign * (d.allies[q * CC + a * C + c] as number),
      });
    }
  }
  for (let i = 0; i < 5; i++) {
    const a = B[i] as number;
    if (a < 0) continue;
    for (let j = 0; j < 5; j++) {
      const e = R[j] as number;
      if (e < 0) continue;
      terms.push({
        kind: 'enemy',
        roles: [i, j],
        championIds: [id(a), id(e)],
        value: d.enemies[(i * 5 + j) * CC + a * C + e] as number,
      });
    }
  }
  return terms;
}

/** Logit of P(blue wins) for a full or partial draft (unknown champions contribute 0). */
export function draftLogit(d: PairModelDecomposition, draft: PairDraft): number {
  let z = 0;
  for (const t of draftTerms(d, draft)) z += t.value;
  return z;
}

/** A candidate's contribution to its team's logit (team view: positive favours that team). */
export interface CandidateScore {
  own: number;
  allies: number;
  enemies: number;
  total: number;
}

/**
 * The contribution of `championId` picked in `role` by `team`, given the known allies and enemies
 * (role → Riot id; unknown or absent ones contribute 0): its own strength plus its pairs. Null when
 * the model does not know the champion.
 */
export function candidateScore(
  d: PairModelDecomposition,
  team: 'blue' | 'red',
  role: number,
  championId: number,
  allies: readonly { role: number; championId: number }[],
  enemies: readonly { role: number; championId: number }[],
): CandidateScore | null {
  const C = d.championIds.length;
  const CC = C * C;
  const x = d.index.get(championId);
  if (x === undefined) return null;
  const own = ((team === 'blue' ? d.ownBlue : d.ownRed)[role * C + x] as number) ?? 0;
  let al = 0;
  for (const a of allies) {
    const c = d.index.get(a.championId);
    if (c === undefined || a.role === role) continue;
    const i = Math.min(role, a.role);
    const j = Math.max(role, a.role);
    const q = ALLY_PAIRS.findIndex(([pi, pj]) => pi === i && pj === j);
    const [ra, rc] = role < a.role ? [x, c] : [c, x];
    al += d.allies[q * CC + ra * C + rc] as number;
  }
  let en = 0;
  for (const e of enemies) {
    const c = d.index.get(e.championId);
    if (c === undefined) continue;
    en +=
      team === 'blue'
        ? (d.enemies[(role * 5 + e.role) * CC + x * C + c] as number)
        : -(d.enemies[(e.role * 5 + role) * CC + c * C + x] as number);
  }
  return { own, allies: al, enemies: en, total: own + al + en };
}

/**
 * Logit of each game (full drafts, Riot ids, `platform` per game) from the decomposition: the raw
 * logit when the model knows every champion, a champion it does not know contributing 0.
 */
export function gamesLogits(d: PairModelDecomposition, games: DraftGames): Float64Array {
  const C = d.championIds.length;
  const CC = C * C;
  const out = new Float64Array(games.n);
  const ch = new Int32Array(10);
  for (let g = 0; g < games.n; g++) {
    for (let s = 0; s < 10; s++) ch[s] = d.index.get(games.champions[g * 10 + s] as number) ?? -1;
    const plat = games.platform[g] as number;
    let z = d.constant + (plat < d.side.length ? (d.side[plat] as number) : 0);
    for (let r = 0; r < 5; r++) {
      const b = ch[r] as number;
      const e = ch[5 + r] as number;
      if (b >= 0) z += d.ownBlue[r * C + b] as number;
      if (e >= 0) z -= d.ownRed[r * C + e] as number;
    }
    for (let q = 0; q < 10; q++) {
      const [i, j] = ALLY_PAIRS[q] as readonly [number, number];
      const a = ch[i] as number;
      const c = ch[j] as number;
      if (a >= 0 && c >= 0) z += d.allies[q * CC + a * C + c] as number;
      const ra = ch[5 + i] as number;
      const rc = ch[5 + j] as number;
      if (ra >= 0 && rc >= 0) z -= d.allies[q * CC + ra * C + rc] as number;
    }
    for (let i = 0; i < 5; i++) {
      const a = ch[i] as number;
      if (a < 0) continue;
      for (let j = 0; j < 5; j++) {
        const e = ch[5 + j] as number;
        if (e >= 0) z += d.enemies[(i * 5 + j) * CC + a * C + e] as number;
      }
    }
    out[g] = z;
  }
  return out;
}

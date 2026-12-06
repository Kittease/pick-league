import {
  POWER_BAND_MINUTES,
  type Position,
  type PowerBands,
  type PowerCurve,
} from '@pick-league/shared';
import { deltaPoints } from './format';

export type PowerAxis = 'level' | 'minute';

/** Level ticks: level 1 and the ultimate levels 6 / 11 / 16 are where power spikes. */
export const levelTicks = [1, 3, 6, 9, 11, 13, 16, 18] as const;
/** Minute ticks; 14 and 24 are where the mid and late bands start. */
export const minuteTicks = [0, 5, 10, 14, 20, 24, 30, 35] as const;

/** Centred [1, 2, 1] / 4 average; the weights are renormalised at the ends and around nulls. */
export function smooth(points: readonly (number | null)[]): (number | null)[] {
  return points.map((v, i) => {
    if (v === null) return null;
    let sum = 2 * v;
    let weight = 2;
    for (const j of [i - 1, i + 1]) {
      const n = points[j];
      if (n === undefined || n === null) continue;
      sum += n;
      weight += 1;
    }
    return sum / weight;
  });
}

/** Win probability per minute → win-rate points per minute. */
export function toPtsPerMin(v: number): number {
  return v * 100;
}

/** The axis a curve can show: levels only when it has them. */
export function availableAxis(curve: PowerCurve, axis: PowerAxis): PowerAxis {
  return axis === 'level' && curve.byLevel ? 'level' : 'minute';
}

/** The raw points of the axis (index 0 = minute 0, or level 1). */
export function axisPoints(curve: PowerCurve, axis: PowerAxis): (number | null)[] {
  return availableAxis(curve, axis) === 'level' ? (curve.byLevel ?? []) : curve.byMinute;
}

/** The axis value of a point index: the minute itself, or the level (index 0 = level 1). */
export function axisValue(index: number, axis: PowerAxis): number {
  return axis === 'level' ? index + 1 : index;
}

/** "level 11" / "20 min". */
export function axisLabel(index: number, axis: PowerAxis): string {
  return axis === 'level' ? `level ${index + 1}` : `${index} min`;
}

/** "+0.6 pts/min" from a win probability per minute. */
export function ptsPerMinText(v: number): string {
  return `${deltaPoints(v)} pts/min`;
}

/** Points under this (in pts/min) count as "close to the role". */
const CLOSE_PTS = 0.1;

/**
 * A plain sentence for the chart, from its smoothed points: where the curve crosses the role's
 * average for good (two points in a row on the other side), or how it sits all game.
 */
export function powerSummary(curve: PowerCurve, axis: PowerAxis): string {
  const shown = availableAxis(curve, axis);
  const pts = smooth(axisPoints(curve, shown));
  const known = pts.flatMap((v, i) => (v === null ? [] : [{ v, i }]));
  if (known.length === 0) return 'Too few games for a power curve';
  if (known.every(({ v }) => Math.abs(toPtsPerMin(v)) < CLOSE_PTS)) {
    return 'Close to its role all game';
  }
  const first = known.find(({ v }) => v !== 0);
  const start = first && first.v > 0 ? 1 : -1;
  const signOf = (v: number | null | undefined) =>
    v === null || v === undefined || v === 0 ? 0 : v > 0 ? 1 : -1;
  let cross = -1;
  for (let i = 0; i + 1 < pts.length; i++) {
    if (signOf(pts[i]) === -start && signOf(pts[i + 1]) === -start) {
      cross = i;
      break;
    }
  }
  if (cross < 0) return start > 0 ? 'Above its role all game' : 'Below its role all game';
  let lastBefore = cross - 1;
  while (lastBefore > 0 && signOf(pts[lastBefore]) !== start) lastBefore--;
  const before = known.filter(({ i }) => i < cross);
  const after = known.filter(({ i }) => i >= cross);
  const peak = (list: { v: number; i: number }[], dir: 1 | -1) =>
    list.reduce((best, p) => (p.v * dir > best.v * dir ? p : best));
  if (start < 0) {
    const best = peak(after, 1);
    return (
      `Weaker until ${axisLabel(Math.max(lastBefore, 0), shown)}, stronger from ` +
      `${axisLabel(cross, shown)} (best ${ptsPerMinText(best.v)} at ${axisLabel(best.i, shown)})`
    );
  }
  const best = peak(before.length > 0 ? before : after, 1);
  return (
    `Stronger early (best ${ptsPerMinText(best.v)} at ${axisLabel(best.i, shown)}), ` +
    `fades after ${axisLabel(Math.max(lastBefore, 0), shown)}`
  );
}

/** "Early +1.2 · Mid −0.3 · Late −0.9" (win-rate points summed over each band). */
export function bandsText(bands: PowerBands): string {
  return `Early ${deltaPoints(bands.early)} · Mid ${deltaPoints(bands.mid)} · Late ${deltaPoints(bands.late)}`;
}

const { early, mid, late } = POWER_BAND_MINUTES;

/** Tooltip of the band text: what each band sums. */
export function bandsTitle(): string {
  return (
    `Win-rate points the champion's team gains over its role's average, summed minute by minute: ` +
    `early ${early[0]}–${early[1]} min, mid ${mid[0]}–${mid[1]} min, late ${late[0]}+ min.`
  );
}

/** The bot lane duo: the user's role and the partner's role that make one. */
const DUO_OF: Partial<Record<Position, Position>> = { UTILITY: 'BOTTOM', BOTTOM: 'UTILITY' };

export type DuoWants = 'early' | 'safe';

/**
 * What the bot-lane partner's curve suggests for the user's pick. A style hint: matching profiles
 * did not win more on 16.23, so it explains and never changes the picks.
 */
export function duoHint(
  partner: { name: string; role: Position; power: PowerCurve },
  role: Position,
): { text: string; wants: DuoWants } | null {
  if (DUO_OF[role] !== partner.role) return null;
  if (partner.power.bands.style === 'early') {
    return {
      wants: 'early',
      text: `${partner.name} is strongest early: a partner who can fight from level 1 fits that plan`,
    };
  }
  if (partner.power.bands.style === 'late') {
    return {
      wants: 'safe',
      text: `${partner.name} scales: a partner who keeps the early lane safe fits that plan`,
    };
  }
  return null;
}

/**
 * Whether a candidate's curve fits what the partner wants. "Safe" only means not weaker than the
 * role early: disengage and peel are not measured.
 */
export function candidateFits(candidate: PowerCurve, wants: DuoWants): boolean {
  return wants === 'early' ? candidate.bands.style === 'early' : candidate.bands.early >= 0;
}

/** The roles that make the bot lane duo. */
export function isBotLane(role: Position): boolean {
  return DUO_OF[role] !== undefined;
}

/**
 * How the bot lane duo should play the lane, from both curves' styles (`bands.style`, the role's
 * thirds). A plan to prepare for, never a score: matching styles did not win more on 16.23.
 */
export function duoPlan(
  me: { name: string; power: PowerCurve },
  partner: { name: string; power: PowerCurve },
): string {
  const a = me.power.bands.style;
  const b = partner.power.bands.style;
  if (a === 'early' && b === 'early') {
    return 'You are both strongest early: fight from level 1 and 2, take plates and push your lead before 14 min';
  }
  if (a === 'late' && b === 'late') {
    return 'You both scale: give up what you must early, farm safely and avoid early all-ins, your fights come after 24 min';
  }
  if (a !== b && a !== 'even' && b !== 'even') {
    const early = a === 'early' ? me : partner;
    const late = a === 'late' ? me : partner;
    return `${early.name} is strongest early and ${late.name} scales: look for kills while ${early.name} is ahead, then play safe and let ${late.name} take over`;
  }
  if (a === 'early' || b === 'early') {
    const early = a === 'early' ? me : partner;
    return `${early.name} is strongest early: look for early fights around ${early.name}'s power`;
  }
  if (a === 'late' || b === 'late') {
    const late = a === 'late' ? me : partner;
    return `${late.name} scales: keep the early lane safe and let ${late.name} take over later`;
  }
  return 'No timing edge for your duo: play the matchup, not the clock';
}

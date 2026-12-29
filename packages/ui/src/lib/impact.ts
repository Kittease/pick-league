import { IMPACT_AXES, type ImpactAxis } from '@pick-league/shared';

/** Pure view logic of the impact score: its words, tones, averages and the radar's geometry. */

export type ImpactAxes = Record<ImpactAxis, number>;

export const IMPACT_AXIS_LABEL: Record<ImpactAxis, string> = {
  fighting: 'Fighting',
  farming: 'Farming',
  early: 'Early game',
  vision: 'Vision',
  objectives: 'Objectives',
};

/** What each axis reads. */
export const IMPACT_AXIS_HINT: Record<ImpactAxis, string> = {
  fighting: "Kills, deaths and assists for the game's length, damage, kill participation.",
  farming: 'Gold and CS per minute, and the first ten minutes of farm.',
  early:
    'Your lead at 15 minutes over your lane opponent, compared with what this matchup usually gives.',
  vision: "Vision score per minute, and against your opponent's.",
  objectives:
    'Dragons, barons, heralds and grubs you took, set up with a takedown just before, or held lane priority for; turrets and steals.',
};

export type ImpactTone = 'great' | 'good' | 'plain' | 'low';

/** How a score or an axis reads. No red: a loss already colours the game's card. */
export function impactTone(score: number): ImpactTone {
  return score >= 70 ? 'great' : score >= 55 ? 'good' : score >= 40 ? 'plain' : 'low';
}

export const IMPACT_TONE_CLASS: Record<ImpactTone, string> = {
  great: 'text-gold',
  good: 'text-up',
  plain: 'text-foreground',
  low: 'text-muted-foreground',
};

/** The colour of a score as it is shown: two equal whole numbers never differ in colour. */
export function impactToneClass(score: number): string {
  return IMPACT_TONE_CLASS[impactTone(Math.round(score))];
}

/** `1st`, `2nd`, `3rd`, `4th`. */
export function ordinal(n: number): string {
  const teen = n % 100 >= 11 && n % 100 <= 13;
  const suffix = teen ? 'th' : (['th', 'st', 'nd', 'rd'][n % 10] ?? 'th');
  return `${n}${suffix}`;
}

/** `+12`, `−8`, `0`. */
export function signedPoints(points: number): string {
  return points > 0 ? `+${points}` : points < 0 ? `−${-points}` : '0';
}

const everyAxis = (of: (axis: ImpactAxis) => number): ImpactAxes => ({
  fighting: of('fighting'),
  farming: of('farming'),
  early: of('early'),
  vision: of('vision'),
  objectives: of('objectives'),
});

/** The average of each axis; null without any. */
export function averageAxes(list: readonly ImpactAxes[]): ImpactAxes | null {
  if (list.length === 0) return null;
  return everyAxis((axis) => list.reduce((sum, axes) => sum + axes[axis], 0) / list.length);
}

/** A difference this small says nothing. */
export const EVEN_POINTS = 3;

/** Main minus reference on each axis, between the whole numbers shown, so that a row adds up. */
export function axisDifferences(main: ImpactAxes, reference: ImpactAxes): ImpactAxes {
  return everyAxis((axis) => Math.round(main[axis]) - Math.round(reference[axis]));
}

/** The axes with the highest and the lowest figure, the first one in order on a tie. */
function extremes(axes: ImpactAxes): { highest: ImpactAxis; lowest: ImpactAxis } {
  let highest: ImpactAxis = IMPACT_AXES[0];
  let lowest: ImpactAxis = IMPACT_AXES[0];
  for (const axis of IMPACT_AXES) {
    if (axes[axis] > axes[highest]) highest = axis;
    if (axes[axis] < axes[lowest]) lowest = axis;
  }
  return { highest, lowest };
}

/**
 * `Strongest: Farming (+11). To work on: Vision (−9).` from the differences with the reference,
 * each part only beyond a few points; without a reference, the highest and the lowest axis. Null
 * when there is nothing to say.
 */
export function profileSentence(main: ImpactAxes, reference: ImpactAxes | null): string | null {
  if (!reference) {
    const { highest, lowest } = extremes(main);
    const part = (word: string, axis: ImpactAxis) =>
      `${word}: ${IMPACT_AXIS_LABEL[axis]} (${Math.round(main[axis])}).`;
    return `${part('Highest', highest)} ${part('Lowest', lowest)}`;
  }
  const differences = axisDifferences(main, reference);
  const { highest, lowest } = extremes(differences);
  const part = (word: string, axis: ImpactAxis) =>
    `${word}: ${IMPACT_AXIS_LABEL[axis]} (${signedPoints(differences[axis])}).`;
  const parts = [
    ...(differences[highest] > EVEN_POINTS ? [part('Strongest', highest)] : []),
    ...(differences[lowest] < -EVEN_POINTS ? [part('To work on', lowest)] : []),
  ];
  return parts.length > 0 ? parts.join(' ') : null;
}

/** `Impact by axis: Fighting 78, Farming 52, …`: the radar said in words. */
export function axesText(axes: ImpactAxes): string {
  const parts = IMPACT_AXES.map((axis) => `${IMPACT_AXIS_LABEL[axis]} ${Math.round(axes[axis])}`);
  return `Impact by axis: ${parts.join(', ')}`;
}

/**
 * A point of the radar from its centre (y grows downwards): the first axis straight up, the
 * others clockwise, `value` (0..100) of the way to `radius`.
 */
export function radarPoint(
  axisIndex: number,
  value: number,
  radius: number,
): { x: number; y: number } {
  const angle = (axisIndex / IMPACT_AXES.length) * 2 * Math.PI;
  const length = (Math.min(Math.max(value, 0), 100) / 100) * radius;
  return { x: length * Math.sin(angle), y: -length * Math.cos(angle) };
}

const tenth = (n: number) => Math.round(n * 10) / 10 || 0;

/** The `points` of the polygon through each axis's value, around the centre. */
export function radarPolygon(axes: ImpactAxes, radius: number): string {
  return IMPACT_AXES.map((axis, i) => {
    const { x, y } = radarPoint(i, axes[axis], radius);
    return `${tenth(x)},${tenth(y)}`;
  }).join(' ');
}

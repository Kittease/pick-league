'use client';

import { POWER_BAND_MINUTES, type PowerCurve } from '@pick-league/shared';
import { GameIcon } from '@pick-league/ui/components/game-icon';
import {
  SegmentedControl,
  SegmentedControlItem,
} from '@pick-league/ui/components/segmented-control';
import {
  availableAxis,
  axisLabel,
  axisPoints,
  axisValue,
  bandsText,
  bandsTitle,
  levelTicks,
  minuteTicks,
  type PowerAxis,
  powerSummary,
  ptsPerMinText,
  smooth,
  toPtsPerMin,
} from '@pick-league/ui/lib/power';
import { cn } from '@pick-league/ui/lib/utils';
import { type KeyboardEvent, type PointerEvent, useId, useState } from 'react';

/** Fixed pts/min domain, so curves compare at a glance; values beyond it are drawn on the edge. */
export const POWER_DOMAIN = 1.5;

const MARGIN = { left: 34, right: 10, top: 8, bottom: 28 } as const;

function geometry(width: number, axis: PowerAxis) {
  const height = Math.round(width * 0.42 + 24);
  const plotW = width - MARGIN.left - MARGIN.right;
  const plotH = height - MARGIN.top - MARGIN.bottom;
  const [lo, hi] = axis === 'level' ? [1, 18] : [0, 35];
  const x = (value: number) => MARGIN.left + ((value - lo) / (hi - lo)) * plotW;
  const y = (pts: number) => {
    const v = Math.min(Math.max(pts, -POWER_DOMAIN), POWER_DOMAIN);
    return MARGIN.top + ((POWER_DOMAIN - v) / (2 * POWER_DOMAIN)) * plotH;
  };
  return { width, height, plotW, plotH, x, y, bottom: MARGIN.top + plotH };
}

type Point = { x: number; y: number };

/** Runs of consecutive known points: a null breaks the line. */
function runs(points: readonly (number | null)[], at: (i: number, v: number) => Point): Point[][] {
  const out: Point[][] = [];
  let run: Point[] = [];
  points.forEach((v, i) => {
    if (v === null) {
      if (run.length > 0) out.push(run);
      run = [];
    } else run.push(at(i, v));
  });
  if (run.length > 0) out.push(run);
  return out;
}

const r = (n: number) => Math.round(n * 10) / 10;

/**
 * A smooth line through the points (Catmull-Rom as cubic Béziers). Control points are kept inside
 * the plot so the curve never bulges past the clamped domain.
 */
function linePath(run: Point[], top: number, bottom: number): string {
  const clampY = (v: number) => Math.min(Math.max(v, top), bottom);
  const first = run[0] as Point;
  let d = `M${r(first.x)},${r(first.y)}`;
  for (let i = 0; i + 1 < run.length; i++) {
    const p0 = run[i - 1] ?? (run[i] as Point);
    const p1 = run[i] as Point;
    const p2 = run[i + 1] as Point;
    const p3 = run[i + 2] ?? p2;
    const c1 = { x: p1.x + (p2.x - p0.x) / 6, y: clampY(p1.y + (p2.y - p0.y) / 6) };
    const c2 = { x: p2.x - (p3.x - p1.x) / 6, y: clampY(p2.y - (p3.y - p1.y) / 6) };
    d += ` C${r(c1.x)},${r(c1.y)} ${r(c2.x)},${r(c2.y)} ${r(p2.x)},${r(p2.y)}`;
  }
  return d;
}

function areaPath(run: Point[], zero: number, top: number, bottom: number): string {
  const first = run[0] as Point;
  const last = run.at(-1) as Point;
  return `${linePath(run, top, bottom)} L${r(last.x)},${r(zero)} L${r(first.x)},${r(zero)} Z`;
}

const sentence = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);

/**
 * A champion's power curve: how its team's win probability moves compared with its role, minute
 * by minute (or level by level when served), green above the role and red below. Hover or the
 * arrow keys read a point. Explains, never scores.
 */
export function PowerCurveChart({
  curve,
  axis,
  title,
  name,
  overlay,
  width = 300,
  toggle = true,
  footnote = true,
  caption = true,
  className,
}: {
  curve: PowerCurve;
  /** 'level' needs `curve.byLevel`; minutes without it. */
  axis: PowerAxis;
  title?: { name: string; iconUrl?: string };
  /** Whose curve it is, for its label when there is no title. */
  name?: string;
  /** A partner's curve, dashed and without fill. */
  overlay?: { curve: PowerCurve; name: string };
  /** Width of the drawing; it shrinks with a narrower container, never grows. */
  width?: number;
  /** A Level / Minute switch in the header when the curve has levels. */
  toggle?: boolean;
  /** The muted line saying where the curve comes from. */
  footnote?: boolean;
  /** The summary and band lines under the chart (the summary stays its accessible name). */
  caption?: boolean;
  className?: string;
}) {
  const [chosen, setChosen] = useState<PowerAxis>(axis);
  const shown = availableAxis(curve, chosen);
  const g = geometry(width, shown);
  const points = smooth(axisPoints(curve, shown));
  const overlayAxis = overlay ? availableAxis(overlay.curve, shown) : null;
  const overlayPoints =
    overlay && overlayAxis === shown ? smooth(axisPoints(overlay.curve, shown)) : null;
  const summary = powerSummary(curve, shown);
  const [active, setActive] = useState<number | null>(null);
  const clip = useId().replace(/[^a-zA-Z0-9]/g, '');

  const at = (i: number, v: number) => ({ x: g.x(axisValue(i, shown)), y: g.y(toPtsPerMin(v)) });
  const zero = g.y(0);
  const line = runs(points, at);
  const overlayLine = overlayPoints ? runs(overlayPoints, at) : [];
  const known = points.flatMap((v, i) => (v === null ? [] : [i]));
  const ticks = shown === 'level' ? levelTicks : minuteTicks;

  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width === 0 || points.length === 0) return;
    const px = ((e.clientX - box.left) / box.width) * g.width;
    const i = Math.round(((px - MARGIN.left) / g.plotW) * (shown === 'level' ? 17 : 35));
    setActive(Math.min(Math.max(i, 0), points.length - 1));
  };
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (known.length === 0) return;
    const pos = active === null ? -1 : known.indexOf(active);
    const next =
      e.key === 'ArrowRight'
        ? known[Math.min(pos + 1, known.length - 1)]
        : e.key === 'ArrowLeft'
          ? known[Math.max(pos - 1, 0)]
          : e.key === 'Home'
            ? known[0]
            : e.key === 'End'
              ? known.at(-1)
              : undefined;
    if (next === undefined) return;
    e.preventDefault();
    setActive(next);
  };

  const value = active === null ? null : (points[active] ?? null);
  const overlayValue = active === null || !overlayPoints ? null : (overlayPoints[active] ?? null);
  const readout =
    active === null
      ? ''
      : `${sentence(axisLabel(active, shown))}: ${value === null ? 'too few games' : ptsPerMinText(value)}` +
        (overlay && overlayValue !== null
          ? ` · ${overlay.name} ${ptsPerMinText(overlayValue)}`
          : '');
  const [midFrom, midTo] = POWER_BAND_MINUTES.mid;
  const lateFrom = POWER_BAND_MINUTES.late[0];

  return (
    <figure
      data-slot="power-curve"
      className={cn('flex w-full min-w-0 flex-col gap-1.5', className)}
      style={{ maxWidth: width }}
    >
      {(title || (toggle && curve.byLevel) || overlay) && (
        <div className="flex min-h-7 items-center gap-2">
          {title && (
            <>
              <span aria-hidden="true" className="shrink-0">
                <GameIcon src={title.iconUrl} alt="" size={24} />
              </span>
              <span className="min-w-0 truncate text-sm font-semibold">{title.name}</span>
            </>
          )}
          {overlay && !title && (
            <span className="flex min-w-0 items-center gap-1.5 text-[10px] text-muted-foreground">
              <svg aria-hidden="true" width="14" height="4" className="shrink-0">
                <line x1="0" x2="14" y1="2" y2="2" className="stroke-primary" strokeWidth={2} />
              </svg>
              <span className="truncate">{name ?? 'This pick'}</span>
            </span>
          )}
          {overlay && (
            <span className="flex min-w-0 items-center gap-1.5 text-[10px] text-muted-foreground">
              <svg aria-hidden="true" width="14" height="4" className="shrink-0">
                <line
                  x1="0"
                  x2="14"
                  y1="2"
                  y2="2"
                  className="stroke-foreground/70"
                  strokeWidth={1.5}
                  strokeDasharray="3 2"
                />
              </svg>
              <span className="truncate">{overlay.name}</span>
            </span>
          )}
          {toggle && curve.byLevel && (
            <SegmentedControl<PowerAxis>
              aria-label="Power curve axis"
              value={shown}
              onValueChange={(next) => {
                if (next !== null) {
                  setChosen(next);
                  setActive(null);
                }
              }}
              className="ml-auto gap-0"
            >
              <SegmentedControlItem value="level" className="h-6 px-2 text-[10px]">
                Level
              </SegmentedControlItem>
              <SegmentedControlItem value="minute" className="h-6 px-2 text-[10px]">
                Minute
              </SegmentedControlItem>
            </SegmentedControl>
          )}
        </div>
      )}
      {/* biome-ignore lint/a11y/useSemanticElements: a fieldset groups form controls; this groups a drawing */}
      <div
        role="group"
        aria-label={`${name ?? title?.name ?? 'Power'} power curve, arrow keys read each ${shown === 'level' ? 'level' : 'minute'}`}
        // biome-ignore lint/a11y/noNoninteractiveTabindex: the arrow keys read the curve point by point
        tabIndex={0}
        className="relative outline-none focus-visible:ring-1 focus-visible:ring-ring"
        onKeyDown={onKeyDown}
        onFocus={() => setActive((a) => a ?? known[0] ?? null)}
        onBlur={() => setActive(null)}
      >
        {/* Its own line above the plot, so it never covers the curve or the axis labels. */}
        <div
          aria-hidden="true"
          className={cn(
            'h-4 truncate pl-[34px] text-[11px] leading-4 tabular-nums',
            active === null && 'text-[10px] text-muted-foreground/70',
          )}
        >
          {readout || 'Hover or focus and use ← → to read a point'}
        </div>
        <svg
          role="img"
          aria-label={summary}
          viewBox={`0 0 ${g.width} ${g.height}`}
          className="block w-full touch-none select-none"
          onPointerMove={onMove}
          onPointerLeave={() => setActive(null)}
        >
          <defs>
            <clipPath id={`${clip}-up`}>
              <rect x={0} y={0} width={g.width} height={zero} />
            </clipPath>
            <clipPath id={`${clip}-down`}>
              <rect x={0} y={zero} width={g.width} height={g.height - zero} />
            </clipPath>
          </defs>
          {shown === 'minute' && (
            <g>
              <rect
                x={g.x(midFrom)}
                y={MARGIN.top}
                width={g.x(midTo + 1) - g.x(midFrom)}
                height={g.plotH}
                className="fill-foreground/[0.04]"
              />
              {[midFrom, lateFrom].map((m) => (
                <line
                  key={m}
                  x1={g.x(m)}
                  x2={g.x(m)}
                  y1={MARGIN.top}
                  y2={g.bottom}
                  className="stroke-border"
                  strokeDasharray="2 3"
                />
              ))}
              {(
                [
                  ['early', 0, midFrom],
                  ['mid', midFrom, lateFrom],
                  ['late', lateFrom, 35],
                ] as const
              ).map(([label, from, to]) => (
                <text
                  key={label}
                  x={(g.x(from) + g.x(to)) / 2}
                  y={g.bottom - 4}
                  textAnchor="middle"
                  className="fill-muted-foreground/70 text-[8px] tracking-wider uppercase"
                >
                  {label}
                </text>
              ))}
            </g>
          )}
          {[POWER_DOMAIN, 0, -POWER_DOMAIN].map((v) => (
            <g key={v}>
              <line
                x1={MARGIN.left}
                x2={g.width - MARGIN.right}
                y1={g.y(v)}
                y2={g.y(v)}
                className={v === 0 ? 'stroke-muted-foreground/60' : 'stroke-border/60'}
                strokeWidth={1}
              />
              <text
                x={MARGIN.left - 4}
                y={g.y(v)}
                textAnchor="end"
                dominantBaseline="middle"
                className="fill-muted-foreground text-[9px] tabular-nums"
              >
                {v > 0 ? `+${v}` : v < 0 ? `−${-v}` : '0'}
              </text>
            </g>
          ))}
          <text
            transform={`translate(9 ${MARGIN.top + g.plotH / 2}) rotate(-90)`}
            textAnchor="middle"
            className="fill-muted-foreground text-[9px]"
          >
            pts / min
          </text>
          {ticks.map((t) => (
            <text
              key={t}
              x={g.x(t)}
              y={g.bottom + 11}
              textAnchor="middle"
              className="fill-muted-foreground text-[9px] tabular-nums"
            >
              {t}
            </text>
          ))}
          <text
            x={MARGIN.left + g.plotW / 2}
            y={g.height - 3}
            textAnchor="middle"
            className="fill-muted-foreground text-[9px]"
          >
            {shown === 'level' ? 'level' : 'min'}
          </text>
          {line.map((run) => {
            const area = areaPath(run, zero, MARGIN.top, g.bottom);
            return (
              <g key={`fill-${run[0]?.x}`}>
                <path
                  d={area}
                  clipPath={`url(#${clip}-up)`}
                  className="fill-up/20"
                  data-slot="power-area-up"
                />
                <path
                  d={area}
                  clipPath={`url(#${clip}-down)`}
                  className="fill-down/20"
                  data-slot="power-area-down"
                />
              </g>
            );
          })}
          {overlayLine.length > 0 && (
            <path
              data-slot="power-overlay"
              d={overlayLine.map((run) => linePath(run, MARGIN.top, g.bottom)).join(' ')}
              fill="none"
              className="stroke-foreground/70"
              strokeWidth={1.5}
              strokeDasharray="4 3"
            />
          )}
          {line.length > 0 && (
            <path
              data-slot="power-line"
              d={line.map((run) => linePath(run, MARGIN.top, g.bottom)).join(' ')}
              fill="none"
              className="stroke-primary"
              strokeWidth={2}
              strokeLinejoin="round"
              strokeLinecap="round"
            />
          )}
          {active !== null && (
            <g>
              <line
                x1={g.x(axisValue(active, shown))}
                x2={g.x(axisValue(active, shown))}
                y1={MARGIN.top}
                y2={g.bottom}
                className="stroke-muted-foreground"
                strokeWidth={1}
              />
              {value !== null && (
                <circle
                  cx={g.x(axisValue(active, shown))}
                  cy={g.y(toPtsPerMin(value))}
                  r={3.5}
                  className="fill-primary stroke-card"
                  strokeWidth={1.5}
                />
              )}
            </g>
          )}
        </svg>
        <span className="sr-only" aria-live="polite">
          {readout}
        </span>
      </div>
      {caption && (
        <figcaption className="flex flex-col gap-0.5 text-[11px] leading-snug">
          <span className="text-muted-foreground">{summary}</span>
          <span className="tabular-nums" title={bandsTitle()}>
            {bandsText(curve.bands)}
            <span className="text-muted-foreground"> win-rate points</span>
          </span>
          {footnote && (
            <span className="text-[10px] text-muted-foreground">
              From team gold and XP minute by minute, vs the role's average. Not part of the score.
            </span>
          )}
        </figcaption>
      )}
    </figure>
  );
}

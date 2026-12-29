'use client';

import { IMPACT_AXES } from '@pick-league/shared';
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '@pick-league/ui/components/ui/popover';
import { Tooltip, TooltipContent, TooltipTrigger } from '@pick-league/ui/components/ui/tooltip';
import {
  axesText,
  axisDifferences,
  EVEN_POINTS,
  IMPACT_AXIS_HINT,
  IMPACT_AXIS_LABEL,
  type ImpactAxes,
  impactToneClass,
  radarPoint,
  radarPolygon,
  signedPoints,
} from '@pick-league/ui/lib/impact';
import { cn } from '@pick-league/ui/lib/utils';
import { type ReactNode, useState } from 'react';

/*
 * The five axes of an impact score as a radar, with the same figures as a table: one player, or
 * an average of games, against the lane opponent. One component for every place that shows it.
 */

export interface ImpactShape {
  label: string;
  axes: ImpactAxes;
}

/** The drawing, in its own units: the plot around (0, 0), the axis names outside it. */
const VIEW = { left: -134, top: -102, width: 268, height: 180, radius: 74 } as const;
const RINGS = [25, 50, 75, 100] as const;

const ring = (value: number): ImpactAxes => ({
  fighting: value,
  farming: value,
  early: value,
  vision: value,
  objectives: value,
});

/** Where the name of each axis starts, and where its first line sits from the end of the spoke. */
const NAME_AT = [
  { anchor: 'middle', dx: 0, lines: -1.6 },
  { anchor: 'start', dx: 8, lines: 0 },
  { anchor: 'start', dx: 8, lines: 0.3 },
  { anchor: 'end', dx: -8, lines: 0.3 },
  { anchor: 'end', dx: -8, lines: 0 },
] as const;

function RadarChart({
  main,
  reference,
  size,
}: {
  main: ImpactShape;
  reference: ImpactShape | null;
  size: number;
}) {
  // The names keep their size whatever the drawing's: 10 px, on lines of 11.
  const px = VIEW.height / size;
  return (
    <svg
      role="img"
      aria-label={axesText(main.axes)}
      viewBox={`${VIEW.left} ${VIEW.top} ${VIEW.width} ${VIEW.height}`}
      style={{ width: (size * VIEW.width) / VIEW.height }}
      className="block h-auto max-w-full shrink-0 select-none"
    >
      {RINGS.map((value) => (
        <polygon
          key={value}
          points={radarPolygon(ring(value), VIEW.radius)}
          fill="none"
          className={value === 50 ? 'stroke-muted-foreground/50' : 'stroke-muted-foreground/25'}
          strokeWidth={1}
        />
      ))}
      {IMPACT_AXES.map((axis, i) => {
        const end = radarPoint(i, 100, VIEW.radius);
        return (
          <line
            key={axis}
            x1={0}
            y1={0}
            x2={end.x}
            y2={end.y}
            className="stroke-muted-foreground/25"
          />
        );
      })}
      {reference && (
        <polygon
          data-slot="radar-reference"
          points={radarPolygon(reference.axes, VIEW.radius)}
          fill="none"
          className="stroke-muted-foreground"
          strokeWidth={1.5}
          strokeDasharray="4 3"
          strokeLinejoin="round"
        />
      )}
      <polygon
        data-slot="radar-main"
        points={radarPolygon(main.axes, VIEW.radius)}
        className="fill-primary/20 stroke-primary"
        strokeWidth={2}
        strokeLinejoin="round"
      />
      {IMPACT_AXES.map((axis, i) => {
        const { x, y } = radarPoint(i, main.axes[axis], VIEW.radius);
        return <circle key={axis} cx={x} cy={y} r={2.5} className="fill-primary" />;
      })}
      {IMPACT_AXES.map((axis, i) => {
        const end = radarPoint(i, 100, VIEW.radius);
        const { anchor, dx, lines } = NAME_AT[i] ?? NAME_AT[0];
        const y = end.y + lines * 11 * px;
        return (
          <text key={axis} textAnchor={anchor} style={{ fontSize: 10 * px }}>
            <tspan x={end.x + dx} y={y} className="fill-muted-foreground">
              {IMPACT_AXIS_LABEL[axis]}
            </tspan>
            <tspan
              x={end.x + dx}
              y={y + 11 * px}
              className={cn(
                'fill-current font-semibold tabular-nums',
                impactToneClass(main.axes[axis]),
              )}
            >
              {Math.round(main.axes[axis])}
            </tspan>
          </text>
        );
      })}
    </svg>
  );
}

function Legend({ main, reference }: { main: ImpactShape; reference: ImpactShape | null }) {
  return (
    <div className="flex min-w-0 items-center gap-4 text-[11px] leading-4">
      <span className="flex min-w-0 items-center gap-1.5">
        <span
          aria-hidden="true"
          className="size-2.5 shrink-0 border border-primary bg-primary/20"
        />
        <span className="truncate">{main.label}</span>
      </span>
      {reference && (
        <span className="flex min-w-0 items-center gap-1.5 text-muted-foreground">
          <svg aria-hidden="true" width="14" height="4" className="shrink-0">
            <line
              x1="0"
              x2="14"
              y1="2"
              y2="2"
              className="stroke-muted-foreground"
              strokeWidth={1.5}
              strokeDasharray="4 3"
            />
          </svg>
          <span className="truncate">{reference.label}</span>
        </span>
      )}
    </div>
  );
}

const FIGURE = 'py-px text-right tabular-nums';

function AxisTable({ main, reference }: { main: ImpactShape; reference: ImpactShape | null }) {
  const differences = reference && axisDifferences(main.axes, reference.axes);
  return (
    <table aria-label="Impact by axis" className="w-full table-fixed text-xs leading-4">
      <colgroup>
        <col />
        <col className="w-10" />
        {reference && <col className="w-10" />}
        {reference && <col className="w-10" />}
      </colgroup>
      <thead className="sr-only">
        <tr>
          <th scope="col">Axis</th>
          <th scope="col">{main.label}</th>
          {reference && <th scope="col">{reference.label}</th>}
          {reference && <th scope="col">Difference</th>}
        </tr>
      </thead>
      <tbody>
        {IMPACT_AXES.map((axis) => {
          const difference = differences?.[axis] ?? 0;
          return (
            <tr key={axis}>
              <th scope="row" className="py-px text-left font-normal">
                {/* Toggled by a tap: its only job is the hint, and a phone has no hover. */}
                <Tooltip toggleable>
                  <TooltipTrigger className="cursor-help text-left underline decoration-muted-foreground/60 decoration-dotted underline-offset-3 outline-none focus-visible:ring-2 focus-visible:ring-ring">
                    {IMPACT_AXIS_LABEL[axis]}
                  </TooltipTrigger>
                  <TooltipContent className="max-w-64 text-left font-normal whitespace-normal normal-case">
                    {IMPACT_AXIS_HINT[axis]}
                  </TooltipContent>
                </Tooltip>
              </th>
              <td className={cn(FIGURE, 'font-semibold')}>{Math.round(main.axes[axis])}</td>
              {reference && (
                <td className={cn(FIGURE, 'text-muted-foreground')}>
                  {Math.round(reference.axes[axis])}
                </td>
              )}
              {reference && (
                <td
                  className={cn(
                    FIGURE,
                    difference > EVEN_POINTS
                      ? 'text-up'
                      : difference < -EVEN_POINTS
                        ? 'text-down'
                        : 'text-muted-foreground',
                  )}
                >
                  {signedPoints(difference)}
                </td>
              )}
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

/**
 * The radar with its legend and figures, the figures under the drawing (`className` may put them
 * beside it). The reference is an outline under the main shape; without one, only the main shape.
 */
export function ImpactRadar({
  main,
  reference,
  size,
  heading,
  note,
  className,
}: {
  main: ImpactShape;
  reference: ImpactShape | null;
  /** Height of the drawing in px; it is about half as wide again, less in a narrower container. */
  size: number;
  /** Over the legend. */
  heading?: ReactNode;
  /** Under the figures. */
  note?: ReactNode;
  className?: string;
}) {
  return (
    <div
      data-slot="impact-radar"
      className={cn('flex min-w-0 flex-col items-center gap-2', className)}
    >
      <RadarChart main={main} reference={reference} size={size} />
      <div className="flex w-full max-w-md min-w-0 flex-1 flex-col gap-1.5">
        {heading}
        <Legend main={main} reference={reference} />
        <AxisTable main={main} reference={reference} />
        {note}
      </div>
    </div>
  );
}

/**
 * From this window width the popover fits beside its button, whichever side has the room, where it
 * may move up or down to stay in a short window. Narrower, it goes under or over the button.
 */
const BESIDE_MIN_WIDTH = 720;

/** A figure that opens its radar: `children` is what the button shows, `label` its name. */
export function ImpactPopover({
  label,
  title,
  main,
  reference,
  className,
  children,
}: {
  label: string;
  title: string;
  main: ImpactShape;
  reference: ImpactShape | null;
  className?: string;
  children: ReactNode;
}) {
  const [side, setSide] = useState<'right' | 'bottom'>('bottom');
  return (
    <Popover
      onOpenChange={(open) => {
        if (open) setSide(window.innerWidth >= BESIDE_MIN_WIDTH ? 'right' : 'bottom');
      }}
    >
      <PopoverTrigger
        aria-label={label}
        className={cn(
          'outline-none hover:underline hover:decoration-dotted hover:underline-offset-2 focus-visible:ring-2 focus-visible:ring-ring',
          className,
        )}
      >
        {children}
      </PopoverTrigger>
      <PopoverContent
        // The popover itself: on the first axis's name, focus would open its hint at once.
        initialFocus="content"
        side={side}
        // It renders inside the row it was opened from: none of the row's text styles apply.
        className="max-h-(--available-height) w-75 p-0 text-left font-normal tracking-normal whitespace-normal text-popover-foreground normal-case"
      >
        <div className="relative flex min-h-0 flex-col gap-2 overflow-y-auto p-3">
          <PopoverTitle className="text-xs font-semibold normal-case">{title}</PopoverTitle>
          <ImpactRadar main={main} reference={reference} size={180} />
        </div>
      </PopoverContent>
    </Popover>
  );
}

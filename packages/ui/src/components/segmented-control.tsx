'use client';

import * as Primitive from '@ui-sdk/react/segmented-control';
import { cn } from 'cn';
import type * as React from 'react';

/**
 * One choice among a few, in a compact row (ui-sdk Segmented Control, a radio group with a single
 * tab stop), styled like the theme's small buttons. Name it with a `FieldLabel` or `aria-label`.
 */
function SegmentedControl<T extends string>({
  className,
  children,
  ...props
}: Omit<React.ComponentProps<typeof Primitive.SegmentedControl<T>>, 'children'> & {
  children?: React.ReactNode;
}) {
  return (
    <Primitive.SegmentedControl<T>
      className={cn('relative isolate flex flex-wrap items-center gap-1', className)}
      {...props}
    >
      <Primitive.SegmentedControlIndicator className="absolute -z-1 hidden bg-secondary transition-all duration-150 data-[visible]:block left-(--segmented-control-indicator-left) top-(--segmented-control-indicator-top) h-(--segmented-control-indicator-height) w-(--segmented-control-indicator-width) data-[activation-direction=none]:transition-none" />
      {children}
    </Primitive.SegmentedControl>
  );
}

function SegmentedControlItem({
  className,
  ...props
}: React.ComponentProps<typeof Primitive.SegmentedControlItem>) {
  return (
    <Primitive.SegmentedControlItem
      className={cn(
        'inline-flex h-7 shrink-0 items-center justify-center gap-1 px-3 text-xs font-semibold tracking-widest whitespace-nowrap text-muted-foreground uppercase transition-colors outline-none select-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/30 data-checked:text-foreground data-disabled:pointer-events-none data-disabled:opacity-50',
        className,
      )}
      {...props}
    />
  );
}

export { SegmentedControl, SegmentedControlItem };

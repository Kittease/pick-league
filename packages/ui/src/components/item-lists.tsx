'use client';

import type { ItemOption, Reason, StarterOption } from '@pick-league/shared';
import { ConfidencePips } from '@pick-league/ui/components/confidence-pips';
import { GameIcon } from '@pick-league/ui/components/game-icon';
import { DeltaText, ReasonList } from '@pick-league/ui/components/reasons';
import {
  SegmentedControl,
  SegmentedControlItem,
} from '@pick-league/ui/components/segmented-control';
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '@pick-league/ui/components/ui/popover';
import { percent } from '@pick-league/ui/lib/format';
import type { StaticLookup } from '@pick-league/ui/lib/static-lookup';
import { cn } from '@pick-league/ui/lib/utils';

/** An option's reasons open after the pointer rests this long (ms). */
const REASONS_DELAY = 600;
const REASONS_CLOSE_DELAY = 300;

export const ITEM_SORTS = ['impact', 'order', 'popularity'] as const;
export type ItemSort = (typeof ITEM_SORTS)[number];

const SORT_LABEL: Record<ItemSort, string> = {
  impact: 'Impact',
  order: 'Build order',
  popularity: 'Popularity',
};

/** Options in the chosen order; ties keep the API's order (by impact). */
export function sortOptions(options: readonly ItemOption[], sort: ItemSort): ItemOption[] {
  const list = [...options];
  if (sort === 'order') {
    return list.sort(
      (a, b) => (a.avgPos ?? Number.POSITIVE_INFINITY) - (b.avgPos ?? Number.POSITIVE_INFINITY),
    );
  }
  if (sort === 'popularity') return list.sort((a, b) => b.share - a.share);
  return list.sort((a, b) => b.impact - a.impact);
}

/** "Doran's Blade + Health Potion ×2" from a starting purchase's item ids. */
export function starterName(itemIds: readonly number[], lookup: StaticLookup | null): string {
  const counts = new Map<number, number>();
  for (const id of itemIds) counts.set(id, (counts.get(id) ?? 0) + 1);
  return [...counts]
    .map(([id, n]) => {
      const name = lookup?.item(id)?.name ?? `Item ${id}`;
      return n > 1 ? `${name} ×${n}` : name;
    })
    .join(' + ');
}

/** The context reason that moves the option most, else its record. */
function headline(reasons: readonly Reason[]): Reason | undefined {
  return reasons.find((r) => r.delta !== 0 && r.kind !== 'base' && r.kind !== 'popularity');
}

const HEADER =
  'text-[10px] font-semibold tracking-wider text-muted-foreground uppercase border-b border-border pb-1';

/** Fixed columns shared by every row of a list: rank, icon(s), name, then the figures. */
const ITEM_GRID =
  'grid grid-cols-[16px_32px_minmax(0,1fr)_56px_40px_48px_44px_22px] items-center gap-x-2';
const STARTER_GRID =
  'grid grid-cols-[16px_minmax(84px,auto)_minmax(0,1fr)_56px_48px_44px_22px] items-center gap-x-2';

function Figures({
  option,
  order,
}: {
  option: ItemOption | StarterOption;
  /** Item lists show the usual slot; starters have none. */
  order?: number | null;
}) {
  return (
    <>
      <DeltaText delta={option.impact} className="text-right text-xs font-semibold" />
      {order !== undefined && (
        <span className="num text-right text-[11px] text-muted-foreground">
          {order === null ? '—' : order.toFixed(1)}
        </span>
      )}
      <span className="num text-right text-[11px]">{percent(option.share, 0)}</span>
      <span className="num text-right text-[11px] text-muted-foreground">
        {percent(option.winRate, 0)}
      </span>
      <span className="flex justify-end">
        <ConfidencePips confidence={option.confidence} />
      </span>
    </>
  );
}

function OptionRow({
  grid,
  rank,
  name,
  icons,
  reasons,
  children,
}: {
  grid: string;
  rank: number;
  name: string;
  icons: React.ReactNode;
  reasons: Reason[];
  children: React.ReactNode;
}) {
  const top = headline(reasons);
  return (
    <li>
      <Popover openOnHover delay={REASONS_DELAY} closeDelay={REASONS_CLOSE_DELAY}>
        <PopoverTrigger
          className={cn(
            grid,
            'w-full py-1 text-left outline-none hover:bg-accent/60 focus-visible:ring-1 focus-visible:ring-ring',
          )}
        >
          <span className="num text-[10px] text-muted-foreground">{rank}</span>
          {icons}
          <span className="flex min-w-0 flex-col leading-tight">
            <span className="truncate text-xs font-medium">{name}</span>
            {top && <span className="truncate text-[10px] text-muted-foreground">{top.label}</span>}
          </span>
          {children}
        </PopoverTrigger>
        <PopoverContent className="w-[440px] gap-2" side="top">
          <PopoverTitle className="text-xs font-semibold">{name}</PopoverTitle>
          <ReasonList reasons={reasons} />
        </PopoverContent>
      </Popover>
    </li>
  );
}

/** Every starting purchase, best vs the lane opponent(s) first. */
export function StarterList({
  starters,
  lookup,
}: {
  starters: readonly StarterOption[];
  lookup: StaticLookup | null;
}) {
  if (starters.length === 0) return <p className="text-xs text-muted-foreground">—</p>;
  return (
    <div className="min-w-0">
      <div className={cn(STARTER_GRID, HEADER)}>
        <span />
        <span className="col-span-2">Start</span>
        <span
          className="text-right"
          title="Win-rate points vs the other starts, adjusted for your lane opponent(s)"
        >
          Impact
        </span>
        <span className="text-right" title="Share of games started this way">
          Taken
        </span>
        <span className="text-right" title="Win rate">
          Win
        </span>
        <span />
      </div>
      <ol aria-label="Starting items">
        {starters.map((s, i) => {
          const name = starterName(s.itemIds, lookup);
          return (
            <OptionRow
              key={s.itemIds.join(',')}
              grid={STARTER_GRID}
              rank={i + 1}
              name={name}
              reasons={s.reasons}
              icons={
                <span className="flex gap-0.5">
                  {s.itemIds.map((id, j) => (
                    <GameIcon
                      // biome-ignore lint/suspicious/noArrayIndexKey: duplicates allowed (2 potions)
                      key={`${id}-${j}`}
                      src={lookup?.item(id)?.iconUrl}
                      alt={lookup?.item(id)?.name ?? `Item ${id}`}
                      size={24}
                    />
                  ))}
                </span>
              }
            >
              <Figures option={s} />
            </OptionRow>
          );
        })}
      </ol>
    </div>
  );
}

/** Boots or legendary items in the chosen order, one fixed grid for every row. */
export function ItemOptionList({
  label,
  options,
  sort,
  lookup,
}: {
  label: string;
  options: readonly ItemOption[];
  sort: ItemSort;
  lookup: StaticLookup | null;
}) {
  if (options.length === 0) return <p className="text-xs text-muted-foreground">—</p>;
  return (
    <div className="min-w-0">
      <div className={cn(ITEM_GRID, HEADER)}>
        <span />
        <span className="col-span-2">{label}</span>
        <span
          className={cn('text-right', sort === 'impact' && 'text-foreground')}
          title="Win-rate points for this game: the item vs the alternatives, adjusted for your lane opponent(s), both teams' compositions and your duo"
        >
          Impact
        </span>
        <span
          className={cn('text-right', sort === 'order' && 'text-foreground')}
          title="Usual slot among the completed items (1 = first item)"
        >
          Slot
        </span>
        <span
          className={cn('text-right', sort === 'popularity' && 'text-foreground')}
          title="Share of games where it is built"
        >
          Built
        </span>
        <span className="text-right" title="Win rate when built">
          Win
        </span>
        <span />
      </div>
      <ol aria-label={label}>
        {sortOptions(options, sort).map((o, i) => {
          const item = lookup?.item(o.itemId);
          const name = item?.name ?? `Item ${o.itemId}`;
          return (
            <OptionRow
              key={o.itemId}
              grid={ITEM_GRID}
              rank={i + 1}
              name={name}
              reasons={o.reasons}
              icons={<GameIcon src={item?.iconUrl} alt={name} size={30} />}
            >
              <Figures option={o} order={o.avgPos} />
            </OptionRow>
          );
        })}
      </ol>
    </div>
  );
}

/** How boots and legendary items are sorted (one choice for both lists). */
export function ItemSortControl({
  value,
  onChange,
}: {
  value: ItemSort;
  onChange: (sort: ItemSort) => void;
}) {
  return (
    <SegmentedControl<ItemSort>
      aria-label="Sort boots and items by"
      value={value}
      onValueChange={(next) => {
        if (next !== null) onChange(next);
      }}
    >
      {ITEM_SORTS.map((s) => (
        <SegmentedControlItem key={s} value={s}>
          {SORT_LABEL[s]}
        </SegmentedControlItem>
      ))}
    </SegmentedControl>
  );
}

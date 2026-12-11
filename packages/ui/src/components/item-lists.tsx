'use client';

import type { ItemFlag, ItemOption, Reason, StarterOption } from '@pick-league/shared';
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
import { visibleAdaptations } from '@pick-league/ui/lib/adaptations';
import { percent } from '@pick-league/ui/lib/format';
import type { StaticLookup } from '@pick-league/ui/lib/static-lookup';
import { cn } from '@pick-league/ui/lib/utils';

/** An option's reasons open after the pointer rests this long (ms). */
const REASONS_DELAY = 600;
const REASONS_CLOSE_DELAY = 300;

export const ITEM_SORTS = ['usual', 'popularity'] as const;
export type ItemSort = (typeof ITEM_SORTS)[number];

const SORT_LABEL: Record<ItemSort, string> = {
  usual: 'Usual build',
  popularity: 'Popularity',
};

/** The build stage a row describes (`usualStage`: API responses before 2026-12-11). */
export function stageOf(option: ItemOption): number | null {
  return option.stage ?? option.usualStage ?? null;
}

/**
 * Each item once (a legendary item has one row per slot where it is a regular choice): its row
 * at the slot where it is bought most.
 */
export function uniqueItems(options: readonly ItemOption[]): ItemOption[] {
  const best = new Map<number, ItemOption>();
  for (const o of options) {
    const seen = best.get(o.itemId);
    if (!seen || (o.stagePurchases ?? 0) > (seen.stagePurchases ?? 0)) best.set(o.itemId, o);
  }
  return [...best.values()];
}

/**
 * Options in the chosen order: the API's (the usual build) or each item once, the most built
 * first.
 */
export function sortOptions(options: readonly ItemOption[], sort: ItemSort): ItemOption[] {
  if (sort === 'popularity') return uniqueItems(options).sort((a, b) => b.share - a.share);
  return [...options];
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

/** Which list: legendary items say "item 2", boots "after 1" (legendary items before them). */
export type ItemListKind = 'legendary' | 'boots';

/** Usual stage as shown in its column: "item 2" / "after 1", "—" when unknown. */
export function stageLabel(kind: ItemListKind, stage: number | null | undefined): string {
  if (stage === null || stage === undefined) return '—';
  if (kind === 'legendary') return `item ${stage + 1}`;
  return stage === 0 ? 'first' : `after ${stage}`;
}

/** "Avoid −2.4" / "Underrated +1.9". */
export function flagText(flag: ItemFlag): string {
  const sign = flag.points > 0 ? '+' : flag.points < 0 ? '−' : '';
  return `${flag.kind === 'avoid' ? 'Avoid' : 'Underrated'} ${sign}${Math.abs(flag.points).toFixed(1)}`;
}

/** Compact flag on an item row: negative tone to avoid, positive tone when underrated. */
function FlagBadge({ flag }: { flag: ItemFlag }) {
  return (
    <span
      className={cn(
        'num inline-flex shrink-0 items-center border px-1 py-px text-[9px] font-semibold tracking-wider uppercase',
        flag.kind === 'avoid' ? 'border-down/50 text-down' : 'border-up/50 text-up',
      )}
    >
      {flagText(flag)}
    </span>
  );
}

const HEADER =
  'text-[10px] font-semibold tracking-wider text-muted-foreground uppercase border-b border-border pb-1';

/**
 * Fixed columns shared by every row of a list: icon(s), name, then the figures. No row numbers:
 * none of the lists is a ranking.
 */
const ITEM_GRID = 'grid grid-cols-[32px_minmax(0,1fr)_52px_44px] items-center gap-x-2';
/** Legendary items slot by slot: the group says the slot, no "Usually" column. */
const GROUPED_GRID = 'grid grid-cols-[32px_minmax(0,1fr)_44px] items-center gap-x-2';
const STARTER_GRID =
  'grid grid-cols-[minmax(84px,auto)_minmax(0,1fr)_56px_48px_44px_22px] items-center gap-x-2';

/** "Item 1", "Item 2"… (legendary items completed before + 1); "Other" when unknown. */
export function stageGroupLabel(stage: number | null | undefined): string {
  return stage === null || stage === undefined ? 'Other' : `Item ${stage + 1}`;
}

/** Share shown for a row of a slot: of that slot's purchases, else (no such data) of games. */
export function slotShare(option: ItemOption): number {
  return option.stageShare ?? option.share;
}

/**
 * Legendary items slot by slot (earliest first, unknown last, empty slots absent), the most
 * chosen first inside a slot.
 */
export function stageGroups(
  options: readonly ItemOption[],
): { stage: number | null; options: ItemOption[] }[] {
  const groups = new Map<number | null, ItemOption[]>();
  for (const o of options) {
    const stage = stageOf(o);
    groups.set(stage, [...(groups.get(stage) ?? []), o]);
  }
  return [...groups]
    .sort(([a], [b]) => (a ?? Number.POSITIVE_INFINITY) - (b ?? Number.POSITIVE_INFINITY))
    .map(([stage, list]) => ({
      stage,
      options: list.sort((a, b) => slotShare(b) - slotShare(a)),
    }));
}

function OptionRow({
  grid,
  name,
  icons,
  badge,
  details = [],
  popover,
  children,
}: {
  grid: string;
  name: string;
  icons: React.ReactNode;
  /** Next to the name (an item's flag). */
  badge?: React.ReactNode;
  /** Muted lines under the name (what players do in this game). */
  details?: readonly string[];
  popover: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <li>
      <Popover openOnHover delay={REASONS_DELAY} closeDelay={REASONS_CLOSE_DELAY}>
        <PopoverTrigger
          className={cn(
            grid,
            'w-full py-1 text-left outline-none hover:bg-accent/60 focus-visible:ring-1 focus-visible:ring-ring',
          )}
        >
          {icons}
          <span className="flex min-w-0 flex-col leading-tight">
            <span className="flex min-w-0 items-center gap-1.5">
              <span className="truncate text-xs font-medium">{name}</span>
              {badge}
            </span>
            {details.map((detail) => (
              <span
                key={detail}
                className="truncate text-[10px] text-muted-foreground"
                title={detail}
              >
                {detail}
              </span>
            ))}
          </span>
          {children}
        </PopoverTrigger>
        <PopoverContent className="w-[440px] gap-2" side="top">
          <PopoverTitle className="text-xs font-semibold">{name}</PopoverTitle>
          {popover}
        </PopoverContent>
      </Popover>
    </li>
  );
}

const ITEM_REASON_LABELS: Partial<Record<Reason['kind'], string>> = {
  matchup: 'Vs lane opponent',
  popularity: 'Usual build',
};

/** Every starting purchase, the best record vs the other starts first. */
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
        <span className="col-span-2">Start</span>
        <span className="text-right" title="Win-rate points vs the other starts">
          Delta
        </span>
        <span className="text-right" title="Share of games started this way">
          Taken
        </span>
        <span className="text-right" title="Win rate">
          Win
        </span>
        <span />
      </div>
      <ul aria-label="Starting items">
        {starters.map((s) => {
          const name = starterName(s.itemIds, lookup);
          return (
            <OptionRow
              key={s.itemIds.join(',')}
              grid={STARTER_GRID}
              name={name}
              details={visibleAdaptations(s.adaptations).map((x) => x.label)}
              popover={<ReasonList reasons={s.reasons} kindLabels={ITEM_REASON_LABELS} />}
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
              <DeltaText delta={s.impact} className="text-right text-xs font-semibold" />
              <span className="num text-right text-[11px]">{percent(s.share, 0)}</span>
              <span className="num text-right text-[11px] text-muted-foreground">
                {percent(s.winRate, 0)}
              </span>
              <span className="flex justify-end">
                <ConfidencePips confidence={s.confidence} />
              </span>
            </OptionRow>
          );
        })}
      </ul>
    </div>
  );
}

const ORDINAL = ['first', 'second', 'third', 'fourth', 'fifth', 'sixth'];

/** The flag in plain words, e.g. "Players who bought it as their second item won 2.4 points…". */
export function flagSentence(kind: ItemListKind, stage: number | null | undefined, flag: ItemFlag) {
  const when =
    stage === null || stage === undefined
      ? ''
      : kind === 'legendary'
        ? ` as their ${ORDINAL[stage] ?? `${stage + 1}th`} item`
        : stage === 0
          ? ' before their first item'
          : ` after ${stage} ${stage === 1 ? 'item' : 'items'}`;
  const pts = Math.abs(flag.points).toFixed(1);
  return `Players who bought ${kind === 'legendary' ? 'it' : 'them'}${when} won ${pts} points ${flag.points < 0 ? 'less' : 'more'} often than their gold and experience at that moment predicted (± ${flag.uncertainty.toFixed(1)} points, ${flag.purchases.toLocaleString('en-US')} purchases).`;
}

/** The flag explained in full, then what players adapt, then the usual build record. */
function ItemDetails({ option, kind }: { option: ItemOption; kind: ItemListKind }) {
  // The API's flag reason (its `base` one) for older clients: said in full above instead.
  const rest = option.reasons.filter((r) => r.kind !== 'base');
  return (
    <>
      {option.flag && (
        <p className="flex items-start gap-2 text-xs text-foreground/90">
          <FlagBadge flag={option.flag} />
          <span>{flagSentence(kind, stageOf(option), option.flag)}</span>
        </p>
      )}
      <ReasonList reasons={rest} kindLabels={ITEM_REASON_LABELS} />
    </>
  );
}

/** Boots or legendary items in the chosen order, one fixed grid for every row. */
export function ItemOptionList({
  label,
  kind,
  options,
  sort,
  lookup,
}: {
  label: string;
  kind: ItemListKind;
  options: readonly ItemOption[];
  sort: ItemSort;
  lookup: StaticLookup | null;
}) {
  if (options.length === 0) return <p className="text-xs text-muted-foreground">—</p>;
  // Legendary items in the usual build: one group per slot, with each item's share of that slot.
  const grouped = kind === 'legendary' && sort === 'usual';
  const grid = grouped ? GROUPED_GRID : ITEM_GRID;
  const row = (o: ItemOption) => {
    const item = lookup?.item(o.itemId);
    const name = item?.name ?? `Item ${o.itemId}`;
    return (
      <OptionRow
        key={`${o.itemId}-${stageOf(o) ?? 'other'}`}
        grid={grid}
        name={name}
        badge={o.flag && <FlagBadge flag={o.flag} />}
        details={visibleAdaptations(o.adaptations).map((x) => x.label)}
        popover={<ItemDetails option={o} kind={kind} />}
        icons={<GameIcon src={item?.iconUrl} alt={name} size={30} />}
      >
        {!grouped && (
          <span className="num text-right text-[11px] text-muted-foreground">
            {stageLabel(kind, stageOf(o))}
          </span>
        )}
        <span className="num text-right text-[11px]">
          {percent(grouped ? slotShare(o) : o.share, 0)}
        </span>
      </OptionRow>
    );
  };
  return (
    <div className="min-w-0">
      <div className={cn(grid, HEADER)}>
        <span className="col-span-2">{label}</span>
        {!grouped && (
          <span
            className="text-right"
            title={
              kind === 'legendary'
                ? 'When most players complete it: item 2 = their second legendary item'
                : 'Legendary items most players complete before them'
            }
          >
            Usually
          </span>
        )}
        <span
          className={cn('text-right', sort === 'popularity' && 'text-foreground')}
          title={
            grouped
              ? 'Of the players who complete an item in that slot, the share who chose this one'
              : 'Share of games where it is bought'
          }
        >
          {grouped ? 'Chosen' : 'Built'}
        </span>
      </div>
      {grouped ? (
        <ul aria-label={label}>
          {stageGroups(options).map(({ stage, options: inStage }) => {
            const title = stageGroupLabel(stage);
            const id = `${label}-stage-${stage ?? 'other'}`.replace(/\W+/g, '-');
            return (
              <li key={stage ?? 'other'}>
                <h4
                  id={id}
                  className="pt-2 pb-0.5 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase"
                  title={
                    stage === null
                      ? 'Slot unknown'
                      : `What players complete as their legendary item ${stage + 1}`
                  }
                >
                  {title}
                </h4>
                <ul aria-labelledby={id}>{inStage.map(row)}</ul>
              </li>
            );
          })}
        </ul>
      ) : (
        <ul aria-label={label}>{sortOptions(options, sort).map(row)}</ul>
      )}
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

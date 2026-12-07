'use client';

import type { Reason, SpellOption } from '@pick-league/shared';
import { ConfidencePips } from '@pick-league/ui/components/confidence-pips';
import { GameIcon } from '@pick-league/ui/components/game-icon';
import { DeltaText, ReasonList } from '@pick-league/ui/components/reasons';
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from '@pick-league/ui/components/ui/hover-card';
import { percent } from '@pick-league/ui/lib/format';
import type { StaticLookup } from '@pick-league/ui/lib/static-lookup';
import { cn } from '@pick-league/ui/lib/utils';
import { createHoverCardController } from '@ui-sdk/react/hover-card';
import { Radio, RadioGroup } from '@ui-sdk/react/radio';
import { useState } from 'react';

const GRID = 'grid grid-cols-[16px_52px_minmax(0,1fr)_56px_48px_44px_22px] items-center gap-x-2';
const HEADER =
  'text-[10px] font-semibold tracking-wider text-muted-foreground uppercase border-b border-border pb-1';

/** Same pair, whatever the D/F order. */
export const pairKey = (ids: readonly number[]) => [...ids].sort((a, b) => a - b).join(',');

const headline = (reasons: readonly Reason[]) =>
  reasons.find((r) => r.delta !== 0 && r.kind !== 'base' && r.kind !== 'popularity');

/**
 * Every summoner spell pair taken regularly, best for this game first; choosing a row picks the
 * pair (`selected`, any D/F order).
 */
export function SpellOptionList({
  options,
  selected,
  recommended,
  onSelect,
  lookup,
}: {
  options: readonly SpellOption[];
  selected: readonly number[];
  recommended: readonly number[];
  onSelect: (spellIds: [number, number]) => void;
  lookup: StaticLookup | null;
}) {
  const [card] = useState(() => createHoverCardController<string>());
  const name = (o: SpellOption) =>
    o.spellIds.map((id) => lookup?.spell(id)?.name ?? `Spell ${id}`).join(' + ');
  const byKey = new Map(options.map((o) => [pairKey(o.spellIds), o]));
  return (
    <div className="min-w-0">
      <div className={cn(GRID, HEADER)}>
        <span />
        <span className="col-span-2">Pair</span>
        <span
          className="text-right"
          title="Win-rate points vs the other pairs, adjusted for your lane opponent(s) and the enemy team"
        >
          Impact
        </span>
        <span className="text-right" title="Share of games with this pair">
          Taken
        </span>
        <span className="text-right" title="Win rate">
          Win
        </span>
        <span />
      </div>
      <RadioGroup
        aria-label="Summoner spells"
        value={pairKey(selected)}
        onValueChange={(next: string | null) => {
          const o = next === null ? undefined : byKey.get(next);
          if (o) onSelect(o.spellIds);
        }}
        className="flex flex-col"
      >
        {options.map((o, i) => {
          const key = pairKey(o.spellIds);
          const top = headline(o.reasons);
          const isRecommended = key === pairKey(recommended);
          return (
            <HoverCardTrigger
              key={key}
              controller={card}
              payload={key}
              render={
                <Radio
                  value={key}
                  aria-label={`${name(o)}${isRecommended ? ', recommended' : ''}`}
                  className={cn(
                    GRID,
                    'w-full py-1 text-left outline-none hover:bg-accent/60 focus-visible:ring-1 focus-visible:ring-ring',
                    'border-l-2 border-transparent data-checked:border-primary data-checked:bg-accent/40',
                  )}
                />
              }
            >
              <span className="num text-[10px] text-muted-foreground">{i + 1}</span>
              <span className="flex gap-0.5">
                {o.spellIds.map((id) => (
                  <GameIcon
                    key={id}
                    src={lookup?.spell(id)?.iconUrl}
                    alt={lookup?.spell(id)?.name ?? `Spell ${id}`}
                    size={24}
                  />
                ))}
              </span>
              <span className="flex min-w-0 flex-col leading-tight">
                <span className="truncate text-xs font-medium">
                  {name(o)}
                  {isRecommended && (
                    <span className="ml-1.5 text-[9px] font-semibold tracking-wider text-primary uppercase">
                      recommended
                    </span>
                  )}
                </span>
                {top && (
                  <span className="truncate text-[10px] text-muted-foreground">{top.label}</span>
                )}
              </span>
              <DeltaText delta={o.impact} className="text-right text-xs font-semibold" />
              <span className="num text-right text-[11px]">{percent(o.share, 0)}</span>
              <span className="num text-right text-[11px] text-muted-foreground">
                {percent(o.winRate, 0)}
              </span>
              <span className="flex justify-end">
                <ConfidencePips confidence={o.confidence} />
              </span>
            </HoverCardTrigger>
          );
        })}
      </RadioGroup>
      <HoverCard controller={card} delay={600}>
        <HoverCardContent aria-label="Why this pair" keepMounted className="w-[440px]" side="top">
          {(state) => {
            const o = byKey.get(state.payload as string);
            return o ? (
              <div className="flex flex-col gap-2">
                <span className="text-xs font-semibold">{name(o)}</span>
                <ReasonList reasons={o.reasons} />
              </div>
            ) : null;
          }}
        </HoverCardContent>
      </HoverCard>
    </div>
  );
}

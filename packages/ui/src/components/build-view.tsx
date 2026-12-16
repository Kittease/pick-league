'use client';

import {
  type BuildResponse,
  type LateSwap,
  type Reason,
  type RecommendedItem,
  STAT_SHARD_ROWS,
} from '@pick-league/shared';
import { ChampionIcon, GameIcon } from '@pick-league/ui/components/game-icon';
import {
  ItemOptionList,
  type ItemSort,
  ItemSortControl,
  StarterList,
} from '@pick-league/ui/components/item-lists';
import { Notice } from '@pick-league/ui/components/notice';
import { DeltaText, LanePhaseLine, ReasonList } from '@pick-league/ui/components/reasons';
import { KeystoneAdaptations, RunePage } from '@pick-league/ui/components/rune-page';
import { SpellOptionList } from '@pick-league/ui/components/spell-options';
import { Button } from '@pick-league/ui/components/ui/button';
import {
  Popover,
  PopoverContent,
  PopoverTitle,
  PopoverTrigger,
} from '@pick-league/ui/components/ui/popover';
import { Skeleton } from '@pick-league/ui/components/ui/skeleton';
import {
  compact,
  confidenceLabel,
  lateSwapText,
  patchesText,
  percent,
  SKILL_KEY,
} from '@pick-league/ui/lib/format';
import { type BuildChoice, choiceEdited, choiceOf, draftOf } from '@pick-league/ui/lib/rune-draft';
import { arrangeSpells, DEFAULT_FLASH_KEY, type FlashKey } from '@pick-league/ui/lib/spells';
import type { StaticLookup } from '@pick-league/ui/lib/static-lookup';
import type { Loadable, MasteryEntry } from '@pick-league/ui/lib/types';
import { cn } from '@pick-league/ui/lib/utils';
import { ArrowRightIcon } from 'lucide-react';
import { useState } from 'react';

/** An item's reasons open after the pointer rests this long (ms), like the hover cards before. */
const REASONS_DELAY = 600;
const REASONS_CLOSE_DELAY = 300;

function SectionTitle({ children, meta }: { children: React.ReactNode; meta?: React.ReactNode }) {
  return (
    <div className="mb-2 flex items-baseline gap-3">
      <h3 className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
        {children}
      </h3>
      {meta && <span className="num text-[10px] text-muted-foreground/80">{meta}</span>}
    </div>
  );
}

function strongest(reasons: Reason[]): Reason | undefined {
  return [...reasons].sort((a, b) => Math.abs(b.delta) - Math.abs(a.delta))[0];
}

function ItemTile({
  rec,
  lookup,
  variant = 'normal',
}: {
  rec: RecommendedItem;
  lookup: StaticLookup | null;
  variant?: 'normal' | 'situational';
}) {
  const item = lookup?.item(rec.itemId);
  const replaced = rec.replacesItemId ? lookup?.item(rec.replacesItemId) : undefined;
  const top = strongest(rec.reasons);
  return (
    <Popover openOnHover delay={REASONS_DELAY} closeDelay={REASONS_CLOSE_DELAY}>
      <PopoverTrigger
        className={cn(
          'flex w-full items-start gap-2 p-1.5 text-left outline-none hover:bg-accent/60 focus-visible:ring-1 focus-visible:ring-ring',
          variant === 'situational' && 'bg-card',
        )}
      >
        <GameIcon src={item?.iconUrl} alt={item?.name ?? `Item ${rec.itemId}`} size={34} />
        <span className="flex min-w-0 flex-col gap-0.5 leading-tight">
          <span className="truncate text-xs font-medium">{item?.name ?? `Item ${rec.itemId}`}</span>
          {variant === 'situational' && (
            <span className="text-[10px] text-muted-foreground">
              {replaced ? `instead of ${replaced.name}` : 'extra slot'}
            </span>
          )}
          {top && (
            <span className="line-clamp-2 text-[10px] text-muted-foreground">
              {top.delta !== 0 && <DeltaText delta={top.delta} className="mr-1" />}
              {top.label}
            </span>
          )}
        </span>
      </PopoverTrigger>
      <PopoverContent className="w-[420px] gap-2" side="top">
        <PopoverTitle className="text-xs font-semibold">
          {item?.name ?? `Item ${rec.itemId}`}
        </PopoverTitle>
        <ReasonList reasons={rec.reasons} />
      </PopoverContent>
    </Popover>
  );
}

function ItemList({
  items,
  lookup,
  ordered,
}: {
  items: RecommendedItem[];
  lookup: StaticLookup | null;
  ordered?: boolean;
}) {
  if (items.length === 0) return <p className="text-xs text-muted-foreground">—</p>;
  return (
    <ol className="flex flex-col stacked:grid stacked:grid-cols-[repeat(auto-fill,minmax(13rem,1fr))] stacked:gap-x-2">
      {items.map((rec, i) => (
        // biome-ignore lint/suspicious/noArrayIndexKey: duplicates allowed (2 potions)
        <li key={`${rec.itemId}-${i}`} className="flex min-w-0 items-center gap-1">
          {ordered && <span className="num w-3 text-[10px] text-muted-foreground">{i + 1}</span>}
          <ItemTile rec={rec} lookup={lookup} />
        </li>
      ))}
    </ol>
  );
}

function ItemGroup({
  title,
  items,
  lookup,
  ordered,
}: {
  title: string;
  items: RecommendedItem[];
  lookup: StaticLookup | null;
  ordered?: boolean;
}) {
  return (
    <div className="min-w-0">
      <SectionTitle>{title}</SectionTitle>
      <ItemList items={items} lookup={lookup} ordered={ordered} />
    </div>
  );
}

/**
 * Late-game swaps players make once the build is full (sold item → item bought in its place).
 * Explains and never scores. Nothing is shown without any (an API predating them sends none).
 */
function LateSwaps({
  swaps,
  lookup,
}: {
  swaps: LateSwap[] | undefined;
  lookup: StaticLookup | null;
}) {
  const pairs = swaps ?? [];
  if (pairs.length === 0) return null;
  return (
    <section>
      <SectionTitle>Swapped at full build</SectionTitle>
      <ul className="flex flex-wrap gap-1">
        {pairs.map((swap) => {
          const sold = lookup?.item(swap.sellItemId);
          const bought = lookup?.item(swap.buyItemId);
          const soldName = sold?.name ?? `Item ${swap.sellItemId}`;
          const boughtName = bought?.name ?? `Item ${swap.buyItemId}`;
          return (
            <li
              key={`${swap.sellItemId}-${swap.buyItemId}`}
              className="flex items-center gap-1.5 bg-card py-1 pr-2.5 pl-1"
              title={`${soldName} sold, ${boughtName} bought in its place: ${swap.games.toLocaleString('en-US')} games, around minute ${Math.round(swap.minute)} on average`}
            >
              <GameIcon src={sold?.iconUrl} alt={soldName} size={28} />
              <ArrowRightIcon className="size-3 shrink-0 text-muted-foreground" />
              <GameIcon src={bought?.iconUrl} alt={boughtName} size={28} />
              <span className="num ml-0.5 text-[10px] whitespace-nowrap text-muted-foreground">
                {lateSwapText(swap)}
              </span>
            </li>
          );
        })}
      </ul>
    </section>
  );
}

function Runes({ build, lookup }: { build: BuildResponse; lookup: StaticLookup | null }) {
  const r = build.runes;
  const primary = lookup?.tree(r.primaryTreeId);
  const secondary = lookup?.tree(r.secondaryTreeId);
  const [keystone, ...minors] = r.runeIds;
  const rune = (id: number, size: number) => {
    const x = lookup?.rune(id);
    return <GameIcon key={id} src={x?.iconUrl} alt={x?.name ?? `Rune ${id}`} size={size} round />;
  };
  const keystoneName = keystone ? lookup?.rune(keystone)?.name : undefined;
  return (
    <section>
      <SectionTitle meta={`${percent(r.winRate)} wr · ${compact(r.games)} games`}>
        Runes
      </SectionTitle>
      <div className="mb-3 flex items-center gap-4 stacked:flex-wrap">
        <div className="flex items-center gap-2">
          <GameIcon src={primary?.iconUrl} alt={primary?.name ?? 'Primary tree'} size={20} round />
          {keystone && rune(keystone, 44)}
          <span className="flex flex-col leading-tight">
            <span className="text-xs font-semibold">{keystoneName ?? 'Keystone'}</span>
            <span className="text-[10px] text-muted-foreground">
              {primary?.name} + {secondary?.name}
            </span>
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          {minors.slice(0, 3).map((id) => rune(id, 26))}
        </div>
        <span className="h-6 w-px bg-border" />
        <div className="flex items-center gap-1.5">
          <GameIcon
            src={secondary?.iconUrl}
            alt={secondary?.name ?? 'Secondary tree'}
            size={16}
            round
          />
          {minors.slice(3).map((id) => rune(id, 24))}
        </div>
        <span className="h-6 w-px bg-border" />
        <div className="flex items-center gap-1">
          {r.statShardIds.map((id, i) => {
            const s = lookup?.shard(id);
            const row = STAT_SHARD_ROWS[i] ?? `extra${id}`;
            return (
              <GameIcon
                key={row}
                src={s?.iconUrl}
                alt={`${s?.name ?? `Shard ${id}`} (${row})`}
                size={18}
                round
              />
            );
          })}
        </div>
      </div>
      <ReasonList reasons={r.reasons} />
    </section>
  );
}

/**
 * The rune page heatmap (APIs from desktop 0.11.0 on), else the recommended page alone. Choosing
 * cells edits `choice.runes`; "Recommended page" puts the build's page back.
 */
function RunesSection({
  build,
  lookup,
  choice,
  onChoiceChange,
}: {
  build: BuildResponse;
  lookup: StaticLookup | null;
  choice: BuildChoice;
  onChoiceChange: (next: BuildChoice) => void;
}) {
  const r = build.runes;
  if (!r.options || !lookup) return <Runes build={build} lookup={lookup} />;
  const edited = choiceEdited(choice, build).runes;
  return (
    <section>
      <div className="mb-2 flex flex-wrap items-center gap-x-3 gap-y-1">
        <h3 className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
          Rune page
        </h3>
        <span className="text-[10px] text-muted-foreground/80">
          tint = win-rate points vs the other choices · dot = recommended · outline = your page
        </span>
        {edited && (
          <Button
            variant="outline"
            size="xs"
            className="ml-auto"
            onClick={() => onChoiceChange({ ...choice, runes: draftOf(r) })}
          >
            Recommended page
          </Button>
        )}
      </div>
      <RunePage
        runes={r}
        draft={choice.runes}
        onDraftChange={(runes) => onChoiceChange({ ...choice, runes })}
        lookup={lookup}
      />
      <KeystoneAdaptations runes={r} lookup={lookup} className="mt-3" />
      <div className="mt-3">
        <ReasonList reasons={r.reasons} />
      </div>
    </section>
  );
}

function Spells({
  build,
  lookup,
  mySpells,
  flashKey,
  choice,
  onChoiceChange,
}: {
  build: BuildResponse;
  lookup: StaticLookup | null;
  mySpells: [number, number] | null;
  flashKey: FlashKey;
  choice: BuildChoice;
  onChoiceChange: (next: BuildChoice) => void;
}) {
  const s = build.summonerSpells;
  const options = s.options ?? [];
  // Same D/F order as applying them (no current spells outside champion select).
  const ordered = arrangeSpells(
    options.length > 0 ? choice.spellIds : s.spellIds,
    mySpells ?? [0, 0],
    flashKey,
  );
  return (
    <section>
      <SectionTitle meta={`${percent(s.winRate)} wr · ${compact(s.games)} games`}>
        Summoner spells
      </SectionTitle>
      <div className="mb-3 flex items-center gap-3">
        {ordered.map((id, i) => {
          const sp = lookup?.spell(id);
          return (
            <span key={id} className="flex items-center gap-2">
              <span className="relative">
                <GameIcon src={sp?.iconUrl} alt={sp?.name ?? `Spell ${id}`} size={34} />
                <span className="num absolute -bottom-1 -left-1 bg-background px-1 text-[10px] font-semibold">
                  {i === 0 ? 'D' : 'F'}
                </span>
              </span>
              <span className="text-xs">{sp?.name ?? id}</span>
            </span>
          );
        })}
      </div>
      {options.length > 0 ? (
        <SpellOptionList
          options={options}
          selected={choice.spellIds}
          recommended={s.spellIds}
          onSelect={(spellIds) => onChoiceChange({ ...choice, spellIds })}
          lookup={lookup}
        />
      ) : (
        <ReasonList reasons={s.reasons} />
      )}
    </section>
  );
}

function SkillOrder({ build }: { build: BuildResponse }) {
  const s = build.skillOrder;
  const levels = s.sequence.length > 0 ? s.sequence : s.firstLevels;
  return (
    <section>
      <SectionTitle meta={`${percent(s.winRate)} wr · ${compact(s.games)} games`}>
        Skill order
      </SectionTitle>
      <div className="mb-2 flex items-center gap-1.5 text-sm font-semibold">
        {s.maxOrder.map((slot, i) => (
          <span key={slot} className="flex items-center gap-1.5">
            {i > 0 && <ArrowRightIcon className="size-3 text-muted-foreground" />}
            <span className="num">{SKILL_KEY[slot]}</span>
          </span>
        ))}
        <span className="ml-2 text-[11px] font-normal text-muted-foreground">
          start {s.firstLevels.map((k) => SKILL_KEY[k]).join(' ')}
        </span>
      </div>
      <div className="mb-3 grid grid-cols-[14px_repeat(18,minmax(0,1fr))] gap-px">
        {[1, 2, 3, 4].map((slot) => (
          <div key={slot} className="contents">
            <span className="num text-[10px] leading-4 text-muted-foreground">
              {SKILL_KEY[slot]}
            </span>
            {Array.from({ length: 18 }, (_, lvl) => (
              <span
                // biome-ignore lint/suspicious/noArrayIndexKey: fixed grid
                key={lvl}
                className={cn(
                  'num h-4 text-center text-[9px] leading-4',
                  levels[lvl] === slot
                    ? slot === 4
                      ? 'bg-gold text-[#1b1406]'
                      : 'bg-foreground/80 text-background'
                    : 'bg-secondary/70',
                )}
              >
                {levels[lvl] === slot ? lvl + 1 : ''}
              </span>
            ))}
          </div>
        ))}
      </div>
      <ReasonList reasons={s.reasons} />
    </section>
  );
}

/**
 * How the lane phase goes vs the lane opponent the build adapts to: gold / CS / XP difference at
 * 10 and 15 min (bot lane 2v2). Explains the matchup, changes nothing in the build.
 */
function LanePhase({ build, lookup }: { build: BuildResponse; lookup: StaticLookup | null }) {
  const reasons = (build.lanePhase ?? []).filter((r) => r.lane);
  const first = reasons[0];
  if (!first) return null;
  const opponentId = first.championIds?.[0];
  const champ = opponentId !== undefined ? lookup?.champion(opponentId) : undefined;
  const name = champ?.name ?? (opponentId !== undefined ? `#${opponentId}` : 'lane opponent');
  return (
    <section>
      <SectionTitle meta={`${compact(first.games)} matchups`}>Lane phase</SectionTitle>
      <div className="flex items-center gap-3">
        <ChampionIcon src={champ?.iconUrl} name={name} size={30} />
        <span className="text-xs text-muted-foreground">vs {name}</span>
        <span className="flex flex-col gap-0.5 text-xs">
          {reasons.map(
            (r) => r.lane && <LanePhaseLine key={r.lane.minute} lane={r.lane} title={r.label} />,
          )}
        </span>
      </div>
    </section>
  );
}

/**
 * A build with its header (champion, badge, patch + sample), error and loading states: the live
 * champion select one (desktop) or any other given build (draft planner).
 */
export function BuildView({
  championId,
  build,
  lookup,
  mastery,
  badge,
  badgeTone,
  leading,
  actions,
  onRetry,
  mySpells = null,
  flashKey = DEFAULT_FLASH_KEY,
  choice,
  onChoiceChange,
}: {
  championId: number;
  build: Loadable<BuildResponse>;
  lookup: StaticLookup | null;
  mastery?: MasteryEntry;
  /** Short uppercase label next to the name ("locked in", "preview"…). */
  badge: string;
  badgeTone: 'primary' | 'muted';
  /** Before the champion icon (e.g. a back button). */
  leading?: React.ReactNode;
  /** Right end of the header (e.g. the Apply button). */
  actions?: React.ReactNode;
  onRetry: () => void;
  /** The user's current spells (champion select), so spells without Flash keep their key. */
  mySpells?: [number, number] | null;
  /** Key Flash goes on (desktop setting; F by default). */
  flashKey?: FlashKey;
  /** The runes and spells picked on the page (see `BuildDetails`). */
  choice?: BuildChoice;
  onChoiceChange?: (next: BuildChoice) => void;
}) {
  const data = build.status === 'idle' ? null : build.data;
  const champ = lookup?.champion(championId);
  const name = champ?.name ?? `#${championId}`;
  return (
    <div className="@container flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-3 border-b border-border px-4 py-3 stacked:flex-wrap">
        {leading}
        <ChampionIcon src={champ?.iconUrl} name={name} size={44} mastery={mastery} />
        <div className="flex min-w-0 flex-col leading-tight">
          <span className="flex items-baseline gap-2">
            <span className="text-lg font-semibold">{name}</span>
            <span
              className={cn(
                'text-[10px] font-semibold tracking-wider uppercase',
                badgeTone === 'muted' ? 'text-muted-foreground' : 'text-primary',
              )}
            >
              {badge}
            </span>
          </span>
          {data && (
            <span className="num truncate text-[11px] text-muted-foreground">
              patch {patchesText(data.patchesUsed)} · {compact(data.games)} games ·{' '}
              {confidenceLabel(data.confidence).toLowerCase()} confidence
            </span>
          )}
        </div>
        {actions && <div className="ml-auto">{actions}</div>}
      </div>

      {build.status === 'error' && (
        <Notice
          tone={build.code === 'NO_DATA' ? 'warn' : 'bad'}
          title="Build unavailable"
          message={build.message}
          action={{ label: 'Retry', onClick: onRetry }}
        />
      )}

      <div className="relative min-h-0 flex-1 overflow-y-auto">
        {!data && build.status === 'loading' && (
          <div className="grid grid-cols-4 gap-3 p-4">
            {Array.from({ length: 8 }, (_, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: placeholders
              <Skeleton key={i} className="h-16" />
            ))}
          </div>
        )}
        {data && (
          <BuildDetails
            build={data}
            lookup={lookup}
            mySpells={mySpells}
            flashKey={flashKey}
            {...(choice && onChoiceChange ? { choice, onChoiceChange } : {})}
          />
        )}
      </div>
    </div>
  );
}

/** Items, runes, spells and skill order of a build, each with its reasons. */
export function BuildDetails({
  build,
  lookup,
  mySpells = null,
  flashKey = DEFAULT_FLASH_KEY,
  choice,
  onChoiceChange,
}: {
  build: BuildResponse;
  lookup: StaticLookup | null;
  /** The user's current spells (champion select), so spells without Flash keep their key. */
  mySpells?: [number, number] | null;
  /** Key Flash goes on (desktop setting; F by default). */
  flashKey?: FlashKey;
  /**
   * The runes and spells picked on the page, for a parent that applies them (the desktop);
   * without it the page keeps its own, back to the recommendation with every new build.
   */
  choice?: BuildChoice;
  onChoiceChange?: (next: BuildChoice) => void;
}) {
  const [sort, setSort] = useState<ItemSort>('usual');
  const [own, setOwn] = useState<{ build: BuildResponse; choice: BuildChoice } | null>(null);
  const picked = choice ?? (own?.build === build ? own.choice : choiceOf(build));
  const pick = onChoiceChange ?? ((next: BuildChoice) => setOwn({ build, choice: next }));
  const items = build.items;
  return (
    // Wide: starts and boots beside the legendary items. Stacked: one list under the other.
    <div className="@container">
      <div className="flex flex-col gap-6 p-4">
        <LanePhase build={build} lookup={lookup} />
        <section className="flex flex-col gap-3">
          <div className="flex items-center gap-3">
            <h3 className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
              Items
            </h3>
            <span className="text-[10px] text-muted-foreground/80">
              items without a badge show no measurable difference in win rate
            </span>
            <span className="ml-auto shrink-0">
              <ItemSortControl value={sort} onChange={setSort} />
            </span>
          </div>
          <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1.15fr)] gap-6 stacked:grid-cols-1 stacked:gap-5">
            <div className="flex min-w-0 flex-col gap-5">
              <StarterList starters={items.starters ?? []} lookup={lookup} />
              <ItemOptionList
                label="Boots"
                kind="boots"
                options={items.boots ?? []}
                sort={sort}
                lookup={lookup}
              />
              {items.questUpgrade && (
                <ItemGroup title="Quest upgrade" items={[items.questUpgrade]} lookup={lookup} />
              )}
            </div>
            <ItemOptionList
              label="Legendary items"
              kind="legendary"
              options={items.legendary ?? []}
              sort={sort}
              lookup={lookup}
            />
          </div>
        </section>
        <LateSwaps swaps={items.lateSwaps} lookup={lookup} />
        <RunesSection build={build} lookup={lookup} choice={picked} onChoiceChange={pick} />
        <div className="grid grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)] gap-6 stacked:grid-cols-1">
          <Spells
            build={build}
            lookup={lookup}
            mySpells={mySpells}
            flashKey={flashKey}
            choice={picked}
            onChoiceChange={pick}
          />
          <SkillOrder build={build} />
        </div>
      </div>
    </div>
  );
}

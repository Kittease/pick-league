'use client';

import type { RuneCell, RunesRecommendation } from '@pick-league/shared';
import { STAT_SHARD_ROWS } from '@pick-league/shared';
import { ConfidencePips } from '@pick-league/ui/components/confidence-pips';
import { GameIcon } from '@pick-league/ui/components/game-icon';
import { ReasonList } from '@pick-league/ui/components/reasons';
import {
  HoverCard,
  HoverCardContent,
  HoverCardTrigger,
} from '@pick-league/ui/components/ui/hover-card';
import { visibleAdaptations } from '@pick-league/ui/lib/adaptations';
import { deltaPoints, percent } from '@pick-league/ui/lib/format';
import {
  chooseKeystone,
  chooseMinor,
  choosePrimaryTree,
  chooseSecondaryRune,
  chooseSecondaryTree,
  chooseShard,
  type RuneDraft,
} from '@pick-league/ui/lib/rune-draft';
import type { StaticLookup } from '@pick-league/ui/lib/static-lookup';
import { cn } from '@pick-league/ui/lib/utils';
import { createHoverCardController } from '@ui-sdk/react/hover-card';
import { Radio, RadioGroup } from '@ui-sdk/react/radio';
import { useState } from 'react';

/** What the shared card shows for the cell under the pointer. */
interface CellInfo {
  name: string;
  slot: string;
  cell: RuneCell | undefined;
}

type CellCard = ReturnType<typeof createHoverCardController<CellInfo>>;

/** Win-rate points at which a cell's tint is full. */
const FULL_TINT = 0.02;

/**
 * Background tint of a cell: green above 0, red below, stronger with its `delta` (the base value:
 * no context of the game moves a rune).
 */
export function heatStyle(cell: RuneCell | undefined): React.CSSProperties | undefined {
  if (!cell || deltaPoints(cell.delta) === '0.0') return undefined;
  const strength = Math.min(Math.abs(cell.delta) / FULL_TINT, 1);
  const mix = Math.round(8 + strength * 42);
  return {
    backgroundColor: `color-mix(in oklab, var(${cell.delta > 0 ? '--up' : '--down'}) ${mix}%, transparent)`,
  };
}

const cellsById = (cells: readonly RuneCell[] | undefined) =>
  new Map((cells ?? []).map((c) => [c.id, c]));

function Cell({
  value,
  iconUrl,
  name,
  slot,
  size,
  cell,
  recommended,
  card,
  disabled = false,
  compact = false,
}: {
  value: number;
  iconUrl: string | undefined;
  name: string;
  slot: string;
  size: number;
  cell: RuneCell | undefined;
  recommended: boolean;
  card: CellCard;
  disabled?: boolean;
  /** Tree selectors: tint only, no figure, narrower. */
  compact?: boolean;
}) {
  const impact = cell ? deltaPoints(cell.delta) : null;
  return (
    <HoverCardTrigger
      controller={card}
      payload={{ name, slot, cell }}
      render={
        <Radio
          value={String(value)}
          disabled={disabled}
          aria-label={`${name}${impact ? `, ${impact} points` : ', rarely taken'}${recommended ? ', recommended' : ''}`}
          className={cn(
            'relative flex flex-col items-center gap-0.5 rounded-sm px-0.5 pt-1 pb-0.5 outline-none',
            compact ? 'w-[30px] pb-1' : 'w-[46px]',
            'ring-offset-1 ring-offset-background hover:bg-accent/40 focus-visible:ring-1 focus-visible:ring-ring',
            'data-checked:ring-2 data-checked:ring-foreground data-checked:[&_img]:opacity-100',
            'disabled:cursor-not-allowed disabled:opacity-30',
            !cell && 'text-muted-foreground',
          )}
          style={heatStyle(cell)}
        />
      }
    >
      <GameIcon
        src={iconUrl}
        alt=""
        size={size}
        round
        className={cn('opacity-55', !cell && 'grayscale')}
      />
      <span
        className={cn(
          'num text-[10px] leading-none',
          compact && 'sr-only',
          cell && cell.delta > 0 && impact !== '0.0' && 'text-up',
          cell && cell.delta < 0 && impact !== '0.0' && 'text-down',
        )}
      >
        {impact ?? '—'}
      </span>
      {recommended && (
        <span aria-hidden className="absolute top-0.5 right-0.5 size-1.5 rounded-full bg-primary" />
      )}
    </HoverCardTrigger>
  );
}

function CellRow({
  label,
  value,
  onChange,
  children,
}: {
  label: string;
  value: number | undefined;
  onChange: (id: number) => void;
  children: React.ReactNode;
}) {
  return (
    <RadioGroup
      aria-label={label}
      value={value ? String(value) : null}
      onValueChange={(next: string | null) => {
        if (next !== null) onChange(Number(next));
      }}
      // `relative`: the radios' hidden inputs are absolutely positioned; without a positioned
      // ancestor inside the scrolling panel they escape it and make the whole page scroll.
      className="relative flex items-start justify-center gap-1"
    >
      {children}
    </RadioGroup>
  );
}

const COLUMN = 'm-0 flex min-w-0 flex-col gap-2 border-0 p-0';
const COLUMN_TITLE =
  'mb-2 w-full text-[10px] font-semibold tracking-wider text-muted-foreground uppercase text-center';

/**
 * The rune page of a build as the League client shows it, every rune, tree and shard tinted by
 * how it does vs the other choices of its slot, the recommended ones dotted, the chosen ones
 * outlined. Choosing a
 * cell edits `draft` (the client's rules: one rune per row, two secondary rows).
 */
export function RunePage({
  runes,
  draft,
  onDraftChange,
  lookup,
}: {
  runes: RunesRecommendation;
  draft: RuneDraft;
  onDraftChange: (next: RuneDraft) => void;
  lookup: StaticLookup;
}) {
  const [card] = useState(() => createHoverCardController<CellInfo>());
  const options = runes.options;
  const keystone = options?.keystones.find((k) => k.id === draft.keystoneId);
  const keystones = cellsById(options?.keystones);
  const minors = cellsById(keystone?.minors);
  const secondaryTrees = cellsById(keystone?.secondaryTrees);
  const secondaryRunes = cellsById(
    keystone?.secondaryTrees.find((t) => t.id === draft.secondaryTreeId)?.runes,
  );
  const recommended = new Set([runes.primaryTreeId, runes.secondaryTreeId, ...runes.runeIds]);
  const primaryRows = lookup.treeRows(draft.primaryTreeId);
  const secondaryRows = lookup.treeRows(draft.secondaryTreeId);
  /** A tree's best keystone with data: how the tree itself is tinted. */
  const treeCell = (treeId: number) => options?.keystones.find((k) => k.primaryTreeId === treeId);
  const treeName = (id: number) => lookup.tree(id)?.name ?? `Tree ${id}`;
  const runeName = (id: number) => lookup.rune(id)?.name ?? `Rune ${id}`;
  const edit = (next: RuneDraft) => onDraftChange(next);

  return (
    <div className="flex flex-wrap items-start justify-center gap-x-6 gap-y-4">
      <fieldset className={COLUMN}>
        <legend className={COLUMN_TITLE}>{treeName(draft.primaryTreeId)}</legend>
        <CellRow
          label="Primary tree"
          value={draft.primaryTreeId}
          onChange={(id) => edit(choosePrimaryTree(draft, id, options, lookup))}
        >
          {lookup.trees.map((t) => (
            <Cell
              key={t.id}
              value={t.id}
              iconUrl={t.iconUrl}
              name={t.name}
              slot="Primary tree (tinted by its best keystone)"
              size={20}
              compact
              cell={treeCell(t.id)}
              recommended={t.id === runes.primaryTreeId}
              card={card}
            />
          ))}
        </CellRow>
        <CellRow
          label="Keystone"
          value={draft.keystoneId}
          onChange={(id) => edit(chooseKeystone(draft, id, options, lookup))}
        >
          {(primaryRows[0] ?? []).map((r) => (
            <Cell
              key={r.id}
              value={r.id}
              iconUrl={r.iconUrl}
              name={r.name}
              slot="Keystone"
              size={34}
              cell={keystones.get(r.id)}
              recommended={recommended.has(r.id)}
              card={card}
            />
          ))}
        </CellRow>
        {[1, 2, 3].map((row) => (
          <CellRow
            key={row}
            label={`Primary row ${row}`}
            value={draft.minorIds[row - 1]}
            onChange={(id) => edit(chooseMinor(draft, id, lookup))}
          >
            {(primaryRows[row] ?? []).map((r) => (
              <Cell
                key={r.id}
                value={r.id}
                iconUrl={r.iconUrl}
                name={r.name}
                slot={`Primary row ${row}, with ${runeName(draft.keystoneId)}`}
                size={26}
                cell={minors.get(r.id)}
                recommended={recommended.has(r.id)}
                card={card}
              />
            ))}
          </CellRow>
        ))}
      </fieldset>

      <fieldset className={COLUMN}>
        <legend className={COLUMN_TITLE}>{treeName(draft.secondaryTreeId)}</legend>
        <CellRow
          label="Secondary tree"
          value={draft.secondaryTreeId}
          onChange={(id) => edit(chooseSecondaryTree(draft, id, options, lookup))}
        >
          {lookup.trees.map((t) => (
            <Cell
              key={t.id}
              value={t.id}
              iconUrl={t.iconUrl}
              name={t.name}
              slot={`Secondary tree, with ${runeName(draft.keystoneId)}`}
              size={20}
              compact
              cell={secondaryTrees.get(t.id)}
              recommended={t.id === runes.secondaryTreeId}
              card={card}
              disabled={t.id === draft.primaryTreeId}
            />
          ))}
        </CellRow>
        {[1, 2, 3].map((row) => {
          const chosen = draft.secondaryIds.find((id) => lookup.rune(id)?.row === row);
          return (
            <CellRow
              key={row}
              label={`Secondary row ${row}`}
              value={chosen}
              onChange={(id) => edit(chooseSecondaryRune(draft, id, lookup))}
            >
              {(secondaryRows[row] ?? []).map((r) => (
                <Cell
                  key={r.id}
                  value={r.id}
                  iconUrl={r.iconUrl}
                  name={r.name}
                  slot={`Secondary rune, with ${runeName(draft.keystoneId)} and ${treeName(draft.secondaryTreeId)}`}
                  size={24}
                  cell={secondaryRunes.get(r.id)}
                  recommended={recommended.has(r.id)}
                  card={card}
                />
              ))}
            </CellRow>
          );
        })}
      </fieldset>

      <fieldset className={COLUMN}>
        <legend className={COLUMN_TITLE}>Shards</legend>
        {lookup.shardRows.map((shards, row) => {
          const cells = cellsById(options?.shards[row]);
          const rowName = STAT_SHARD_ROWS[row] ?? 'shard';
          return (
            <CellRow
              key={rowName}
              label={`${rowName[0]?.toUpperCase()}${rowName.slice(1)} shard`}
              value={draft.shardIds[row]}
              onChange={(id) => edit(chooseShard(draft, row, id))}
            >
              {shards.map((s) => (
                <Cell
                  key={s.id}
                  value={s.id}
                  iconUrl={s.iconUrl}
                  name={s.name}
                  slot={`${rowName[0]?.toUpperCase()}${rowName.slice(1)} shard`}
                  size={20}
                  cell={cells.get(s.id)}
                  recommended={runes.statShardIds[row] === s.id}
                  card={card}
                />
              ))}
            </CellRow>
          );
        })}
      </fieldset>

      <HoverCard controller={card} delay={350}>
        <HoverCardContent
          aria-label="How this rune does"
          keepMounted
          className="w-[460px]"
          side="top"
        >
          {(state) => {
            const info = state.payload as CellInfo | undefined;
            if (!info) return null;
            const c = info.cell;
            return (
              <div className="flex flex-col gap-2">
                <div className="flex items-baseline justify-between gap-3">
                  <span className="text-xs font-semibold">{info.name}</span>
                  <span className="text-[10px] text-muted-foreground">{info.slot}</span>
                </div>
                {c ? (
                  <>
                    <div className="flex items-center gap-3 text-[11px]">
                      <span>
                        Impact <b className="num">{deltaPoints(c.delta)}</b>
                      </span>
                      <span className="num">taken {percent(c.share, 1)}</span>
                      <span className="num text-muted-foreground">{percent(c.winRate, 1)} win</span>
                      <ConfidencePips confidence={c.confidence} />
                    </div>
                    <ReasonList reasons={c.reasons} kindLabels={{ matchup: 'Vs lane opponent' }} />
                  </>
                ) : (
                  <p className="text-[11px] text-muted-foreground">
                    Rarely taken here: too few games to measure it.
                  </p>
                )}
              </div>
            );
          }}
        </HoverCardContent>
      </HoverCard>
    </div>
  );
}

/** Keystones listed under the page with what players take in this game, at most. */
const MAX_KEYSTONE_LINES = 4;

/**
 * What players take in this game, keystone by keystone: how often each is taken against the lane
 * opponent(s) and the enemy team's profile (the same lines as in a keystone's details), the
 * keystones taken more in this game first. Descriptive: the page's tints do not read them.
 * Nothing is rendered when no difference is clear.
 */
export function KeystoneAdaptations({
  runes,
  lookup,
  className,
}: {
  runes: RunesRecommendation;
  lookup: StaticLookup;
  className?: string;
}) {
  // Taken more in this game first (the largest rise), then the ones taken less.
  const rise = (x: { share: number; otherShare: number } | undefined) =>
    x ? x.share - x.otherShare : 0;
  const rows = (runes.options?.keystones ?? [])
    .flatMap((keystone) => {
      const lines = visibleAdaptations(keystone.adaptations);
      return lines.length > 0 ? [{ keystone, lines }] : [];
    })
    .sort((a, b) => rise(b.lines[0]) - rise(a.lines[0]) || a.keystone.id - b.keystone.id)
    .slice(0, MAX_KEYSTONE_LINES);
  if (rows.length === 0) return null;
  return (
    <div className={className}>
      <h4
        className="mb-1 border-b border-border pb-1 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase"
        title="How often players of this champion take each keystone against these enemies. It describes what they do: the tints above do not use it."
      >
        Keystones in this game
      </h4>
      <ul aria-label="Keystones in this game" className="flex flex-col">
        {rows.map(({ keystone, lines }) => {
          const rune = lookup.rune(keystone.id);
          return (
            <li
              key={keystone.id}
              className="grid grid-cols-[24px_minmax(0,1fr)] items-center gap-x-2 py-1"
            >
              <GameIcon src={rune?.iconUrl} alt="" size={24} round />
              <span className="flex min-w-0 flex-col leading-tight">
                <span className="truncate text-xs font-medium">
                  {rune?.name ?? `Rune ${keystone.id}`}
                </span>
                {lines.map((x) => (
                  <span
                    key={x.label}
                    className="truncate text-[10px] text-muted-foreground"
                    title={x.label}
                  >
                    {x.label}
                  </span>
                ))}
              </span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

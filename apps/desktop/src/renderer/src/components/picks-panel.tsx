import type { PickCandidate, PicksResponse, PowerCurve } from '@pick-league/shared';
import { ConfidencePips } from '@pick-league/ui/components/confidence-pips';
import { ConfidenceFilter } from '@pick-league/ui/components/filter-select';
import { ChampionIcon } from '@pick-league/ui/components/game-icon';
import { Notice } from '@pick-league/ui/components/notice';
import { PowerCurveChart } from '@pick-league/ui/components/power-curve-chart';
import {
  DeltaText,
  ReasonHeadline,
  ReasonList,
  ReasonStrip,
} from '@pick-league/ui/components/reasons';
import {
  Accordion,
  AccordionContent,
  AccordionItem,
  AccordionTrigger,
} from '@pick-league/ui/components/ui/accordion';
import { Button } from '@pick-league/ui/components/ui/button';
import { Skeleton } from '@pick-league/ui/components/ui/skeleton';
import { useMinConfidence } from '@pick-league/ui/hooks/use-min-confidence';
import { MIN_CONFIDENCE_LABEL, meetsConfidence } from '@pick-league/ui/lib/confidence';
import {
  compact,
  confidenceLabel,
  patchesText,
  percent,
  ROLE_LABEL,
} from '@pick-league/ui/lib/format';
import { bandsText, candidateFits, duoHint } from '@pick-league/ui/lib/power';
import { cn } from '@pick-league/ui/lib/utils';
import { HammerIcon, Link2Icon } from 'lucide-react';
import { useMemo, useState } from 'react';
import type { AppState } from '../../../core/app-state.ts';
import type { StaticLookup } from '../hooks/use-app';
import { DuoLane } from './duo-lane';

/** The bot-lane partner already picked and what its curve suggests, when it suggests something. */
interface Duo {
  name: string;
  iconUrl: string | undefined;
  power: PowerCurve;
  hint: NonNullable<ReturnType<typeof duoHint>>;
}

const STYLE_TAG = { early: 'Early', late: 'Scales' } as const;

function CandidateRow({
  rank,
  candidate,
  lookup,
  mastery,
  previewing,
  open,
  duo,
  mine,
}: {
  rank: number;
  /** The user's own champion (hovered or locked): marked, and kept whatever the filter. */
  mine: boolean;
  candidate: PickCandidate;
  lookup: StaticLookup | null;
  mastery: AppState['mastery'];
  previewing: boolean;
  open: boolean;
  duo: Duo | null;
}) {
  const champ = lookup?.champion(candidate.championId);
  const name = champ?.name ?? `#${candidate.championId}`;
  const power = candidate.power;
  const style = power && power.bands.style !== 'even' ? power.bands.style : null;
  const fits = duo && power ? candidateFits(power, duo.hint.wants) : false;
  return (
    <AccordionItem
      value={name}
      className={cn(
        'border-b border-border data-open:bg-card',
        mine && 'border-l-2 border-l-primary bg-primary/5',
      )}
    >
      <AccordionTrigger className="grid w-full grid-cols-[22px_44px_1fr_64px_80px_60px_16px] items-center gap-3 border-0 px-3 py-2 font-normal hover:bg-accent/60 hover:no-underline focus-visible:ring-0 focus-visible:outline-1 focus-visible:outline-ring">
        <span className="num text-[11px] text-muted-foreground">{rank}</span>
        <ChampionIcon
          src={champ?.iconUrl}
          name={name}
          size={40}
          mastery={mastery[candidate.championId]}
        />
        <span className="flex min-w-0 flex-col gap-1.5">
          <span className="flex min-w-0 items-baseline gap-2">
            <span className="truncate text-sm font-semibold">{name}</span>
            {mine && (
              <span className="shrink-0 text-[10px] font-semibold tracking-wider text-primary uppercase">
                Your pick
              </span>
            )}
            {style && power && (
              <span
                className="shrink-0 text-[10px] tracking-wider text-muted-foreground uppercase"
                title={`Power: ${bandsText(power.bands)} win-rate points`}
              >
                {STYLE_TAG[style]}
              </span>
            )}
            {fits && duo && (
              <span className="shrink-0 self-center text-primary" title={duo.hint.text}>
                <Link2Icon aria-hidden="true" className="size-3.5" />
                <span className="sr-only">fits {duo.name}'s plan</span>
              </span>
            )}
          </span>
          {!open && <ReasonHeadline reasons={candidate.reasons} />}
          <ReasonStrip reasons={candidate.reasons} />
        </span>
        <span className="flex flex-col items-end leading-tight">
          <DeltaText delta={candidate.score} className="text-sm font-semibold" />
          <span className="text-[10px] text-muted-foreground">score</span>
        </span>
        <span className="flex flex-col items-end leading-tight">
          <span className="num text-xs">{percent(candidate.winRate)}</span>
          <span className="num text-[10px] text-muted-foreground">
            {compact(candidate.games)} games
          </span>
        </span>
        <span className="flex justify-end">
          <ConfidencePips confidence={candidate.confidence} />
        </span>
      </AccordionTrigger>
      <AccordionContent className="pt-0 pb-0">
        <div className="flex flex-col gap-3 pr-3 pb-3 pl-[81px]">
          {power && (
            <PowerCurveChart
              curve={power}
              axis="level"
              width={360}
              name={name}
              overlay={duo ? { curve: duo.power, name: duo.name } : undefined}
            />
          )}
          <ReasonList reasons={candidate.reasons} />
          <div className="flex items-center gap-3">
            <Button
              size="xs"
              variant={previewing ? 'secondary' : 'outline'}
              onClick={() =>
                void window.pickleague.previewBuild(previewing ? null : candidate.championId)
              }
            >
              <HammerIcon data-icon="inline-start" />
              {previewing ? 'Hide build preview' : 'Preview build'}{' '}
              <span className="sr-only">for {name}</span>
            </Button>
            <span className="text-[11px] text-muted-foreground">
              {confidenceLabel(candidate.confidence)} confidence · patch{' '}
              {patchesText(candidate.patchesUsed)}
            </span>
          </div>
        </div>
      </AccordionContent>
    </AccordionItem>
  );
}

export function PicksPanel({ state, lookup }: { state: AppState; lookup: StaticLookup | null }) {
  const { picks, champSelect } = state;
  const data: PicksResponse | null = picks.status === 'idle' ? null : picks.data;
  const previewId = state.buildTarget?.preview ? state.buildTarget.championId : null;
  const [minConfidence] = useMinConfidence();
  const pinned = data?.pinned ?? null;
  // Each keeps its rank in the API's order: hidden candidates leave gaps in the numbers. The
  // user's own champion keeps its rank among every candidate (it may come past the limit) and
  // shows whatever the confidence filter.
  const shown = useMemo(
    () =>
      (data?.candidates ?? [])
        .map((candidate, i) => ({
          candidate,
          rank: candidate.championId === pinned?.championId ? pinned.rank : i + 1,
        }))
        .filter(
          ({ candidate }) =>
            candidate.championId === pinned?.championId ||
            meetsConfidence(candidate.confidence, minConfidence),
        ),
    [data, minConfidence, pinned],
  );
  // The top pick stays expanded until the user toggles it themselves.
  const [toggled, setToggled] = useState<ReadonlyMap<string, boolean>>(new Map());
  // Items are keyed by champion name: an assistant opens one by the name it reads.
  const nameOf = (id: number) => lookup?.champion(id)?.name ?? `#${id}`;
  const keys = shown.map(({ candidate }) => nameOf(candidate.championId));
  const openKeys = keys.filter((key, i) => toggled.get(key) ?? i === 0);
  const onOpenChange = (next: string[]) =>
    setToggled((prev) => {
      const map = new Map(prev);
      for (const key of keys) {
        if (next.includes(key) !== openKeys.includes(key)) map.set(key, next.includes(key));
      }
      return map;
    });
  const hidden = (data?.candidates.length ?? 0) - shown.length;
  const pinnedCandidate = pinned
    ? data?.candidates.find((c) => c.championId === pinned.championId)
    : undefined;
  const duo = useMemo<Duo | null>(() => {
    for (const p of data?.partners ?? []) {
      const champ = lookup?.champion(p.championId);
      const name = champ?.name ?? `#${p.championId}`;
      const hint = data ? duoHint({ name, role: p.role, power: p.power }, data.role) : null;
      if (hint) return { name, iconUrl: champ?.iconUrl, power: p.power, hint };
    }
    return null;
  }, [data, lookup]);

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-3 border-b border-border px-3 py-1.5 text-[11px] text-muted-foreground">
        <span className="font-semibold tracking-[0.18em] text-foreground uppercase">
          Best {champSelect ? ROLE_LABEL[champSelect.role] : ''} picks
        </span>
        {data && <span>patch {data.patch}</span>}
        {state.settings.ownedOnly && state.availableCount !== null && (
          <span>· from your {state.availableCount} champions</span>
        )}
        {state.settings.masteryPicks && Object.keys(state.mastery).length > 0 && (
          <span>· ranked for your mastery{state.experience ? ' and recent games' : ''}</span>
        )}
        {hidden > 0 && <span>· {hidden} below the confidence filter</span>}
        <span className="ml-auto hidden xl:inline">
          score = sum of win-rate deltas (points), shrunk by sample size
        </span>
        <span className="ml-auto xl:ml-0">
          <ConfidenceFilter />
        </span>
      </div>

      {pinned && pinnedCandidate && (
        <div
          aria-live="polite"
          className="flex items-center gap-2 border-b border-border bg-primary/5 px-3 py-1.5 text-[12px]"
        >
          <span className="shrink-0 text-[10px] font-semibold tracking-[0.18em] whitespace-nowrap text-primary uppercase">
            Your pick
          </span>
          <span className="shrink-0 font-semibold whitespace-nowrap">
            {nameOf(pinned.championId)}
          </span>
          <span className="num shrink-0 whitespace-nowrap">
            #{pinned.rank} of {pinned.of}
          </span>
          <DeltaText delta={pinnedCandidate.score} className="shrink-0 font-semibold" />
          <span className="min-w-0 truncate text-muted-foreground">
            score for this draft so far, updated until the last champion is locked
          </span>
        </div>
      )}

      {picks.status === 'error' && (
        <Notice
          tone={picks.code === 'NO_DATA' ? 'warn' : 'bad'}
          title={picks.code === 'NO_DATA' ? 'No data yet' : 'Recommendations unavailable'}
          message={picks.message}
          action={{ label: 'Retry', onClick: () => void window.pickleague.refresh() }}
        />
      )}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {!data && picks.status === 'loading' && (
          <div className="flex flex-col gap-2 p-3">
            {Array.from({ length: 6 }, (_, i) => (
              // biome-ignore lint/suspicious/noArrayIndexKey: placeholders
              <Skeleton key={i} className="h-12 w-full" />
            ))}
          </div>
        )}
        {data && data.candidates.length === 0 && (
          <p className="p-6 text-sm text-muted-foreground">
            No candidate left for this role — everything is banned, picked or not owned.
          </p>
        )}
        {data && data.candidates.length > 0 && shown.length === 0 && (
          <p className="p-6 text-sm text-muted-foreground">
            No candidate reaches {MIN_CONFIDENCE_LABEL[minConfidence].toLowerCase()} — lower the
            confidence filter to see all {data.candidates.length}.
          </p>
        )}
        <DuoLane state={state} lookup={lookup} />
        {data && shown.length > 0 && (
          <Accordion multiple value={openKeys} onValueChange={onOpenChange} aria-label="Picks">
            {shown.map(({ candidate: c, rank }) => (
              <CandidateRow
                key={c.championId}
                rank={rank}
                candidate={c}
                lookup={lookup}
                mastery={state.mastery}
                previewing={previewId === c.championId}
                open={openKeys.includes(nameOf(c.championId))}
                duo={duo}
                mine={c.championId === pinned?.championId}
              />
            ))}
          </Accordion>
        )}
      </div>
    </div>
  );
}

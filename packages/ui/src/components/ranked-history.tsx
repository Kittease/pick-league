'use client';

import type {
  HistoryGame,
  HistoryParticipant,
  HistoryPlayer,
  HistoryQueue,
  HistoryQueueRanks,
  HistorySeriesPoint,
  SoloTier,
} from '@pick-league/shared';
import { usePickLeagueData } from '@pick-league/ui/components/data-provider';
import { GameIcon } from '@pick-league/ui/components/game-icon';
import { Notice } from '@pick-league/ui/components/notice';
import {
  SegmentedControl,
  SegmentedControlItem,
} from '@pick-league/ui/components/segmented-control';
import { Button } from '@pick-league/ui/components/ui/button';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from '@pick-league/ui/components/ui/collapsible';
import { Tooltip, TooltipContent, TooltipTrigger } from '@pick-league/ui/components/ui/tooltip';
import { useApiCall } from '@pick-league/ui/hooks/use-api-call';
import type { PickLeagueData } from '@pick-league/ui/lib/data';
import { timeAgo } from '@pick-league/ui/lib/format';
import {
  csPerMinute,
  durationText,
  HISTORY_QUEUE_NAME,
  kdaRatio,
  lpGrid,
  lpLine,
  rankAtGameText,
  rankName,
  rankText,
  seriesChange,
  TIER_SHORT,
  winRateText,
} from '@pick-league/ui/lib/ranked-history';
import type { StaticLookup } from '@pick-league/ui/lib/static-lookup';
import { cn } from '@pick-league/ui/lib/utils';
import { Meter, MeterIndicator, MeterTrack } from '@ui-sdk/react/meter';
import { ChevronDownIcon } from 'lucide-react';
import { type PointerEvent, useCallback, useEffect, useRef, useState } from 'react';

/*
 * The ranked history of a player who uses the desktop app: rank cards with an LP graph for both
 * ranked queues on the left, their ranked games on the right. Tier emblems are coloured text
 * badges: the licence of Riot's emblem images for this use is not clear.
 */

const TIER_BADGE: Record<SoloTier, string> = {
  IRON: 'border-[#7d7470] bg-[#7d7470]/20',
  BRONZE: 'border-[#a7714f] bg-[#a7714f]/20',
  SILVER: 'border-[#9aa7b0] bg-[#9aa7b0]/20',
  GOLD: 'border-[#d9b46a] bg-[#d9b46a]/20',
  PLATINUM: 'border-[#4fb3a9] bg-[#4fb3a9]/20',
  EMERALD: 'border-[#3fae6a] bg-[#3fae6a]/20',
  DIAMOND: 'border-[#6f8fe0] bg-[#6f8fe0]/20',
  MASTER: 'border-[#b06fd8] bg-[#b06fd8]/20',
  GRANDMASTER: 'border-[#d8584f] bg-[#d8584f]/20',
  CHALLENGER: 'border-[#e8c56a] bg-[#e8c56a]/20',
};

function TierBadge({ tier, className }: { tier: SoloTier | null; className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn(
        'grid size-10 shrink-0 place-items-center border-2 text-sm font-bold text-foreground',
        tier ? TIER_BADGE[tier] : 'border-border bg-secondary text-muted-foreground',
        className,
      )}
    >
      {tier ? TIER_SHORT[tier] : '–'}
    </span>
  );
}

const QUEUES: { value: HistoryQueue; label: string }[] = [
  { value: '420', label: 'Ranked Solo' },
  { value: '440', label: 'Ranked Flex' },
  { value: 'all', label: 'All ranked' },
];

export function RankedHistoryPage({
  player,
  lookup,
  dataKey,
}: {
  /** The account whose history is shown; null while none is known. */
  player: HistoryPlayer | null;
  lookup: StaticLookup | null;
  dataKey: string;
}) {
  const api = usePickLeagueData();
  const [queue, setQueue] = useState<HistoryQueue>('420');
  if (!api.getRankedHistory || !api.getRankedHistoryRanks) {
    return <Empty title="Ranked history" text="The ranked history is not available here yet." />;
  }
  if (!player) {
    return (
      <Empty
        title="Ranked history"
        text="Open League of Legends once: your ranked history is shown for the account logged in."
      />
    );
  }
  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
      <header className="flex items-baseline gap-2 px-4 pt-3">
        <h1 className="text-lg font-semibold">
          {player.gameName}
          <span className="text-muted-foreground"> #{player.tagLine}</span>
        </h1>
        <span className="text-xs text-muted-foreground">{player.platform}</span>
      </header>
      <div className="flex flex-wrap items-start gap-3 p-3">
        <RankColumn api={api} player={player} dataKey={dataKey} />
        <section aria-label="Match History" className="flex min-w-0 flex-1 basis-96 flex-col gap-2">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <h2 className="text-xs font-semibold tracking-widest uppercase">Match History</h2>
            <SegmentedControl<HistoryQueue>
              aria-label="Queue"
              value={queue}
              onValueChange={(next) => {
                if (next !== null) setQueue(next);
              }}
            >
              {QUEUES.map((q) => (
                <SegmentedControlItem key={q.value} value={q.value}>
                  {q.label}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          </div>
          <GameList api={api} player={player} queue={queue} lookup={lookup} dataKey={dataKey} />
        </section>
      </div>
    </div>
  );
}

function Empty({ title, text }: { title: string; text: string }) {
  return (
    <main className="grid flex-1 place-items-center p-8">
      <div className="flex max-w-md flex-col gap-3">
        <span className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
          {title}
        </span>
        <p className="text-sm text-muted-foreground">{text}</p>
      </div>
    </main>
  );
}

// ---------------------------------------------------------------------------
// Rank cards
// ---------------------------------------------------------------------------

function RankColumn({
  api,
  player,
  dataKey,
}: {
  api: PickLeagueData;
  player: HistoryPlayer;
  dataKey: string;
}) {
  const getRanks = api.getRankedHistoryRanks;
  const { result } = useApiCall(
    player,
    (p: HistoryPlayer) =>
      getRanks ? getRanks(p) : Promise.resolve({ ok: false as const, code: null, message: '' }),
    dataKey,
    true,
  );
  const queues = result.status === 'ok' || result.status === 'loading' ? result.data?.queues : null;
  return (
    <aside aria-label="Ranks" className="flex w-full flex-col gap-3 sm:w-72">
      {[420, 440].map((queueId) => (
        <RankCard
          key={queueId}
          queueId={queueId}
          ranks={queues?.find((q) => q.queueId === queueId) ?? null}
          loading={result.status === 'loading' || result.status === 'idle'}
        />
      ))}
    </aside>
  );
}

function RankCard({
  queueId,
  ranks,
  loading,
}: {
  queueId: number;
  ranks: HistoryQueueRanks | null;
  loading: boolean;
}) {
  const name = HISTORY_QUEUE_NAME[queueId] ?? `Queue ${queueId}`;
  const current = ranks?.current ?? null;
  const change = ranks ? seriesChange(ranks.series) : null;
  return (
    <Collapsible defaultOpen className="border border-border bg-card">
      <CollapsibleTrigger className="group flex w-full items-center justify-between px-3 py-2 text-xs font-semibold tracking-widest uppercase outline-none hover:bg-secondary/50 focus-visible:ring-2 focus-visible:ring-ring">
        {name}
        <ChevronDownIcon
          aria-hidden="true"
          className="size-4 transition-transform group-data-open:rotate-180"
        />
      </CollapsibleTrigger>
      <CollapsibleContent className="flex flex-col gap-3 px-3 pb-3">
        {current ? (
          <div className="flex items-center gap-3">
            <TierBadge tier={current.tier} />
            <div className="flex flex-col">
              <span className="font-semibold">{rankName(current)}</span>
              <span className="num text-xs text-muted-foreground">
                {current.lp} LP · {current.wins}W {current.losses}L ·{' '}
                {winRateText(current.wins, current.losses)}
              </span>
            </div>
          </div>
        ) : (
          <div className="flex items-center gap-3">
            <TierBadge tier={null} />
            <span className="text-sm text-muted-foreground">
              {loading ? 'Loading…' : 'Unranked'}
            </span>
          </div>
        )}
        {change && change.games > 0 && (
          <p className="text-xs text-muted-foreground">
            Last {change.games} {change.games === 1 ? 'game' : 'games'}{' '}
            <span
              className={cn(
                'num font-semibold',
                change.delta > 0 ? 'text-up' : change.delta < 0 ? 'text-down' : 'text-foreground',
              )}
            >
              {change.delta >= 0 ? '▲' : '▼'} {Math.abs(change.delta)} LP
            </span>
          </p>
        )}
        {ranks && ranks.series.length >= 2 && <LpChart queueName={name} series={ranks.series} />}
      </CollapsibleContent>
    </Collapsible>
  );
}

const CHART = { width: 264, height: 132, left: 30, right: 8, top: 8, bottom: 18 } as const;

function pointLabel(p: HistorySeriesPoint): string {
  return rankText({ tier: p.tier, division: p.division, lp: p.lp });
}

/**
 * The rank after each game on one LP scale, a line at each division. Hover shows the point under
 * the pointer; every point is also in the table below it.
 */
export function LpChart({
  queueName,
  series,
}: {
  queueName: string;
  series: readonly HistorySeriesPoint[];
}) {
  const [hover, setHover] = useState<number | null>(null);
  const grid = lpGrid(series);
  const plotW = CHART.width - CHART.left - CHART.right;
  const plotH = CHART.height - CHART.top - CHART.bottom;
  const x = (i: number) => CHART.left + (series.length > 1 ? (i / (series.length - 1)) * plotW : 0);
  const y = (v: number) => CHART.top + (1 - (v - grid.min) / (grid.max - grid.min)) * plotH;
  const path = series.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i)},${y(p.ladderLp)}`).join(' ');
  const area = `${path} L${x(series.length - 1)},${y(grid.min)} L${x(0)},${y(grid.min)} Z`;
  const first = series[0] as HistorySeriesPoint;
  const last = series.at(-1) as HistorySeriesPoint;
  const shown = hover === null ? null : (series[hover] ?? null);

  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width === 0) return;
    const px = ((e.clientX - box.left) / box.width) * CHART.width;
    const i = Math.round(((px - CHART.left) / plotW) * (series.length - 1));
    setHover(Math.min(Math.max(i, 0), series.length - 1));
  };

  return (
    <div className="flex flex-col gap-1">
      <div className="relative">
        <svg
          role="img"
          aria-label={`${queueName} LP: ${pointLabel(first)} to ${pointLabel(last)}`}
          viewBox={`0 0 ${CHART.width} ${CHART.height}`}
          className="w-full touch-none"
          onPointerMove={onMove}
          onPointerLeave={() => setHover(null)}
        >
          {grid.lines.map((l) => (
            <g key={l.ladderLp}>
              <line
                x1={CHART.left}
                x2={CHART.width - CHART.right}
                y1={y(l.ladderLp)}
                y2={y(l.ladderLp)}
                className={l.tier ? 'stroke-muted-foreground/50' : 'stroke-border'}
                strokeWidth={1}
              />
              <text
                x={CHART.left - 4}
                y={y(l.ladderLp)}
                textAnchor="end"
                dominantBaseline="middle"
                className="fill-muted-foreground text-[9px]"
              >
                {l.label}
              </text>
            </g>
          ))}
          <path d={area} className="fill-primary/10" />
          <path
            d={path}
            fill="none"
            className="stroke-primary"
            strokeWidth={2}
            strokeLinejoin="round"
            strokeLinecap="round"
          />
          {shown && hover !== null && (
            <line
              x1={x(hover)}
              x2={x(hover)}
              y1={CHART.top}
              y2={CHART.top + plotH}
              className="stroke-muted-foreground"
              strokeWidth={1}
            />
          )}
          <circle
            cx={x(hover ?? series.length - 1)}
            cy={y((shown ?? last).ladderLp)}
            r={4}
            className="fill-primary stroke-card"
            strokeWidth={2}
          />
          <text
            x={CHART.width - CHART.right}
            y={CHART.height - 4}
            textAnchor="end"
            className="fill-muted-foreground text-[9px]"
          >
            Last game
          </text>
        </svg>
        {shown && hover !== null && (
          <div
            className="pointer-events-none absolute top-0 flex -translate-x-1/2 flex-col bg-popover px-2 py-1 text-[11px] whitespace-nowrap text-popover-foreground shadow-md ring-1 ring-foreground/10"
            style={{ left: `${(x(hover) / CHART.width) * 100}%` }}
          >
            <strong className="num">{pointLabel(shown)}</strong>
            <span className="text-muted-foreground">
              {shown.matchId ? 'after a game' : 'LP adjustment'} · {timeAgo(shown.at)}
            </span>
          </div>
        )}
      </div>
      <Collapsible>
        <CollapsibleTrigger className="group flex items-center gap-1 text-[11px] text-muted-foreground outline-none hover:text-foreground focus-visible:text-foreground">
          Show as a table
          <ChevronDownIcon aria-hidden="true" className="size-3 group-data-open:rotate-180" />
        </CollapsibleTrigger>
        <CollapsibleContent>
          <table className="mt-1 w-full text-[11px]">
            <caption className="sr-only">{queueName} LP, oldest first</caption>
            <thead className="text-muted-foreground">
              <tr>
                <th className="text-left font-normal">When</th>
                <th className="text-left font-normal">Rank</th>
                <th className="text-right font-normal">After</th>
              </tr>
            </thead>
            <tbody>
              {series.map((p) => (
                <tr key={`${p.at}-${p.matchId ?? 'adjustment'}`}>
                  <td>{timeAgo(p.at)}</td>
                  <td className="num">{pointLabel(p)}</td>
                  <td className="text-right text-muted-foreground">
                    {p.matchId ? 'game' : 'adjustment'}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </CollapsibleContent>
      </Collapsible>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Games
// ---------------------------------------------------------------------------

type Pages =
  | { status: 'loading'; games: HistoryGame[]; next: string | null }
  | { status: 'ok'; games: HistoryGame[]; next: string | null }
  | { status: 'error'; games: HistoryGame[]; next: string | null; message: string };

/** Pages of games, each one asked when the previous one's end is reached. */
function useHistoryPages(
  api: PickLeagueData,
  player: HistoryPlayer,
  queue: HistoryQueue,
  dataKey: string,
) {
  const key = JSON.stringify([player, queue, dataKey]);
  const [pages, setPages] = useState<Pages>({ status: 'loading', games: [], next: null });
  const current = useRef(key);
  const busy = useRef(false);

  const load = useCallback(
    async (before: string | null, reset: boolean) => {
      const get = api.getRankedHistory;
      if (!get || busy.current) return;
      busy.current = true;
      const asked = key;
      setPages((p) => ({ status: 'loading', games: reset ? [] : p.games, next: p.next }));
      const r = await get(player, before ? { queue, before } : { queue });
      busy.current = false;
      if (current.current !== asked) return;
      setPages((p) =>
        r.ok
          ? {
              status: 'ok',
              games: [...(reset ? [] : p.games), ...r.data.games],
              next: r.data.nextBefore,
            }
          : { status: 'error', games: reset ? [] : p.games, next: p.next, message: r.message },
      );
    },
    [api, player, queue, key],
  );

  useEffect(() => {
    current.current = key;
    busy.current = false;
    void load(null, true);
  }, [key, load]);

  const more = useCallback(() => {
    if (pages.status === 'ok' && pages.next) void load(pages.next, false);
  }, [pages, load]);
  const retry = useCallback(() => {
    void load(pages.games.at(-1)?.matchId ?? null, pages.games.length === 0);
  }, [pages, load]);
  return { pages, more, retry };
}

function GameList({
  api,
  player,
  queue,
  lookup,
  dataKey,
}: {
  api: PickLeagueData;
  player: HistoryPlayer;
  queue: HistoryQueue;
  lookup: StaticLookup | null;
  dataKey: string;
}) {
  const { pages, more, retry } = useHistoryPages(api, player, queue, dataKey);
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((e) => e.isIntersecting)) more();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [more]);

  if (pages.status === 'error' && pages.games.length === 0) {
    return (
      <Notice
        tone="bad"
        title="Ranked history unavailable"
        message={pages.message}
        action={{ label: 'Retry', onClick: retry }}
        className="m-0"
      />
    );
  }
  if (pages.status === 'ok' && pages.games.length === 0) {
    return (
      <p className="border border-border bg-card p-6 text-center text-sm text-muted-foreground">
        Your ranked games appear here after your next game.
      </p>
    );
  }
  return (
    <div className="flex flex-col gap-2">
      <ul aria-label="Games" className="flex flex-col gap-2">
        {pages.games.map((g) => (
          <li key={g.matchId}>
            <GameCard game={g} lookup={lookup} />
          </li>
        ))}
      </ul>
      {pages.status === 'loading' && (
        <p className="p-3 text-center text-xs text-muted-foreground">Loading games…</p>
      )}
      {pages.status === 'error' && (
        <Notice
          tone="bad"
          title="More games unavailable"
          message={pages.message}
          action={{ label: 'Retry', onClick: retry }}
          className="m-0"
        />
      )}
      {pages.status === 'ok' && pages.next && (
        <div ref={sentinel} className="flex justify-center p-2">
          <Button size="xs" variant="outline" onClick={more}>
            Load more games
          </Button>
        </div>
      )}
    </div>
  );
}

function outcome(game: HistoryGame): { label: string; className: string } {
  if (game.remake) return { label: 'Remake', className: 'text-muted-foreground' };
  return game.win
    ? { label: 'Win', className: 'text-up' }
    : { label: 'Loss', className: 'text-down' };
}

function LpLine({ game }: { game: HistoryGame }) {
  const line = lpLine(game.lp);
  if (!line) return null;
  const tone =
    line.tone === 'up' ? 'text-up' : line.tone === 'down' ? 'text-down' : 'text-muted-foreground';
  return (
    <span className="flex items-center gap-1.5 text-xs">
      {line.tooltip ? (
        <Tooltip>
          <TooltipTrigger
            className={cn(
              'num text-left font-semibold outline-none focus-visible:ring-2 focus-visible:ring-ring',
              tone,
            )}
          >
            {line.text}
          </TooltipTrigger>
          <TooltipContent>{line.tooltip}</TooltipContent>
        </Tooltip>
      ) : (
        <span className={cn('num font-semibold', tone)}>{line.text}</span>
      )}
      {line.badge && (
        <span
          className={cn(
            'num border px-1 text-[10px] font-semibold',
            line.badge.startsWith('▲') ? 'border-up/50 text-up' : 'border-down/50 text-down',
          )}
        >
          {line.badge}
        </span>
      )}
    </span>
  );
}

function Loadout({
  p,
  lookup,
  size,
}: {
  p: HistoryParticipant;
  lookup: StaticLookup | null;
  size: number;
}) {
  const spells = [
    { slot: 'spell1', id: p.spell1Id },
    { slot: 'spell2', id: p.spell2Id },
  ];
  const keystone = p.keystoneId ? lookup?.rune(p.keystoneId) : undefined;
  const sub = p.subStyleId ? lookup?.tree(p.subStyleId) : undefined;
  return (
    <span className="grid shrink-0 grid-cols-2 gap-0.5">
      {spells.map(({ slot, id }) => {
        const spell = lookup?.spell(id);
        return (
          <GameIcon
            key={slot}
            src={spell?.iconUrl}
            alt={spell?.name ?? 'Summoner spell'}
            size={size}
          />
        );
      })}
      <GameIcon src={keystone?.iconUrl} alt={keystone?.name ?? 'Keystone'} size={size} round />
      <GameIcon src={sub?.iconUrl} alt={sub?.name ?? 'Secondary tree'} size={size} round />
    </span>
  );
}

const ITEM_SLOTS = ['item0', 'item1', 'item2', 'item3', 'item4', 'item5', 'item6'] as const;

function Items({
  items,
  lookup,
  size,
}: {
  items: readonly number[];
  lookup: StaticLookup | null;
  size: number;
}) {
  return (
    <span className="flex shrink-0 gap-0.5">
      {ITEM_SLOTS.map((slot, i) => {
        const id = items[i] ?? 0;
        const item = lookup?.item(id);
        return id > 0 ? (
          <GameIcon key={slot} src={item?.iconUrl} alt={item?.name ?? `Item ${id}`} size={size} />
        ) : (
          <span
            key={slot}
            className="shrink-0 bg-secondary"
            style={{ width: size, height: size }}
          />
        );
      })}
    </span>
  );
}

function riotName(p: HistoryParticipant): string {
  return p.gameName ?? 'Unknown player';
}

function GameCard({ game, lookup }: { game: HistoryGame; lookup: StaticLookup | null }) {
  const me = game.me;
  const champ = lookup?.champion(me.championId);
  const result = outcome(game);
  const teams = [100, 200].map((teamId) => game.participants.filter((p) => p.teamId === teamId));
  return (
    <Collapsible
      className={cn(
        'border-l-4 border-y border-r border-border bg-card',
        game.remake ? 'border-l-muted-foreground/40' : game.win ? 'border-l-up' : 'border-l-down',
      )}
    >
      <div className="flex flex-wrap items-center gap-3 p-2">
        <div className="flex w-36 shrink-0 flex-col gap-0.5">
          <span className="text-xs font-semibold">
            {HISTORY_QUEUE_NAME[game.queueId] ?? 'Ranked'}
          </span>
          <span className="text-[11px] text-muted-foreground">{timeAgo(game.startedAt)}</span>
          <LpLine game={game} />
          <span className="text-[11px]">
            <span className={cn('font-semibold uppercase', result.className)}>{result.label}</span>{' '}
            <span className="num text-muted-foreground">{durationText(game.durationS)}</span>
          </span>
        </div>
        <div className="flex items-center gap-1.5">
          <span className="relative">
            <GameIcon src={champ?.iconUrl} alt={champ?.name ?? 'Champion'} size={44} />
            <span className="num absolute -right-1 -bottom-1 bg-background px-1 text-[10px] font-semibold">
              {me.champLevel}
            </span>
          </span>
          <Loadout p={me} lookup={lookup} size={20} />
        </div>
        <div className="flex w-24 shrink-0 flex-col">
          <span className="num text-sm font-semibold">
            {me.kills} / <span className="text-down">{me.deaths}</span> / {me.assists}
          </span>
          <span className="num text-[11px] text-muted-foreground">
            {kdaRatio(me.kills, me.deaths, me.assists)} KDA
          </span>
          <span className="num text-[11px] text-muted-foreground">
            {me.cs} CS ({csPerMinute(me.cs, game.durationS)})
          </span>
          <span className="num text-[11px] text-muted-foreground">Vision {me.visionScore}</span>
        </div>
        <Items items={me.items} lookup={lookup} size={24} />
        <div className="ml-auto grid grid-cols-2 gap-x-3 gap-y-0.5">
          {teams.map((team, t) => (
            <ul key={t === 0 ? 'blue' : 'red'} className="flex flex-col gap-0.5">
              {team.map((p) => {
                const c = lookup?.champion(p.championId);
                return (
                  <li key={p.participantId} className="flex items-center gap-1 text-[11px]">
                    <GameIcon src={c?.iconUrl} alt={c?.name ?? 'Champion'} size={16} />
                    <span
                      className={cn(
                        'max-w-24 truncate',
                        p.me ? 'font-bold' : 'text-muted-foreground',
                      )}
                    >
                      {riotName(p)}
                    </span>
                  </li>
                );
              })}
            </ul>
          ))}
        </div>
        <CollapsibleTrigger
          aria-label="Game details"
          className="group grid size-7 shrink-0 place-items-center self-stretch text-muted-foreground outline-none hover:bg-secondary hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
        >
          <ChevronDownIcon
            aria-hidden="true"
            className="size-4 transition-transform group-data-open:rotate-180"
          />
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent className="flex flex-col gap-2 border-t border-border p-2">
        {teams.map((team) => (
          <TeamTable key={team[0]?.teamId ?? 'team'} game={game} team={team} lookup={lookup} />
        ))}
      </CollapsibleContent>
    </Collapsible>
  );
}

function TeamTable({
  game,
  team,
  lookup,
}: {
  game: HistoryGame;
  team: HistoryParticipant[];
  lookup: StaticLookup | null;
}) {
  const first = team[0];
  if (!first) return null;
  const maxDamage = Math.max(1, ...game.participants.map((p) => p.damageToChampions));
  const title = `${game.remake ? 'Remake' : first.win ? 'Victory' : 'Defeat'} (${first.teamId === 100 ? 'Blue' : 'Red'} Team)`;
  return (
    <table className="w-full table-fixed text-[11px]">
      <caption
        className={cn(
          'pb-1 text-left text-xs font-semibold',
          game.remake ? 'text-muted-foreground' : first.win ? 'text-up' : 'text-down',
        )}
      >
        {title}
      </caption>
      <thead className="text-muted-foreground">
        <tr>
          <th className="w-14 text-left font-normal">Champion</th>
          <th className="w-10 text-left font-normal">Spells</th>
          <th className="w-32 text-left font-normal">Player</th>
          <th className="w-14 text-left font-normal">KDA</th>
          <th className="w-24 text-left font-normal">Damage</th>
          <th className="w-14 text-right font-normal">Gold</th>
          <th className="w-10 text-right font-normal">CS</th>
          <th className="w-20 pl-2 text-left font-normal">Vision</th>
          <th className="w-36 text-left font-normal">Items</th>
        </tr>
      </thead>
      <tbody>
        {team.map((p) => {
          const c = lookup?.champion(p.championId);
          return (
            <tr key={p.participantId} className={cn(p.me && 'bg-primary/10')}>
              <td className="py-0.5">
                <span className="flex items-center gap-1">
                  <GameIcon src={c?.iconUrl} alt={c?.name ?? 'Champion'} size={24} />
                  <span className="num">{p.champLevel}</span>
                </span>
              </td>
              <td>
                <Loadout p={p} lookup={lookup} size={12} />
              </td>
              <td className="max-w-32">
                <span className={cn('block truncate', p.me && 'font-bold')}>{riotName(p)}</span>
                <span className="num block text-muted-foreground">
                  {rankAtGameText(p.rankAtGame)}
                </span>
              </td>
              <td className="num">
                {p.kills}/{p.deaths}/{p.assists}
                <span className="block text-muted-foreground">
                  {kdaRatio(p.kills, p.deaths, p.assists)}
                </span>
              </td>
              <td className="w-24">
                <Meter
                  value={p.damageToChampions}
                  max={maxDamage}
                  aria-label={`Damage to champions of ${riotName(p)}`}
                  format={{ style: 'decimal' }}
                  className="flex flex-col gap-0.5"
                >
                  <span className="num">{p.damageToChampions.toLocaleString()}</span>
                  <MeterTrack className="h-1.5 w-20 bg-secondary">
                    <MeterIndicator className="h-full w-(--meter-value) bg-primary" />
                  </MeterTrack>
                </Meter>
              </td>
              <td className="num text-right">{p.goldEarned.toLocaleString()}</td>
              <td className="num text-right">{p.cs}</td>
              <td className="pl-2">
                <Tooltip>
                  <TooltipTrigger
                    aria-label={`Vision score ${p.visionScore}; ${p.wardsPlaced} wards placed, ${p.controlWardsPlaced} control wards placed, ${p.wardsKilled} wards destroyed`}
                    className="num flex flex-col items-start outline-none focus-visible:ring-2 focus-visible:ring-ring"
                  >
                    <span>{p.visionScore}</span>
                    <span className="text-muted-foreground">
                      {p.wardsPlaced} · {p.controlWardsPlaced} · {p.wardsKilled}
                    </span>
                  </TooltipTrigger>
                  <TooltipContent>
                    Vision score · wards placed · control wards placed · wards destroyed
                  </TooltipContent>
                </Tooltip>
              </td>
              <td>
                <Items items={p.items} lookup={lookup} size={18} />
              </td>
            </tr>
          );
        })}
      </tbody>
    </table>
  );
}

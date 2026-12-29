'use client';

import {
  HISTORY_SYNC_ACTIVE_STATES,
  HISTORY_SYNC_POLL_MAX_MS,
  HISTORY_SYNC_POLL_MS,
  type HistoryGame,
  type HistoryImpact,
  type HistoryParticipant,
  type HistoryPlayer,
  type HistoryQueue,
  type HistoryQueueRanks,
  type HistoryRegisterStatus,
  type HistorySeriesPoint,
  type HistorySync,
  type SoloTier,
} from '@pick-league/shared';
import { ChampionStatsView } from '@pick-league/ui/components/champion-stats';
import { usePickLeagueData } from '@pick-league/ui/components/data-provider';
import { GameIcon } from '@pick-league/ui/components/game-icon';
import { Fetching } from '@pick-league/ui/components/history-fetching';
import { ImpactPopover } from '@pick-league/ui/components/impact-radar';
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
import { Skeleton } from '@pick-league/ui/components/ui/skeleton';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@pick-league/ui/components/ui/tabs';
import { Tooltip, TooltipContent, TooltipTrigger } from '@pick-league/ui/components/ui/tooltip';
import { useApiCall } from '@pick-league/ui/hooks/use-api-call';
import type { PickLeagueData } from '@pick-league/ui/lib/data';
import { timeAgo } from '@pick-league/ui/lib/format';
import { impactToneClass, ordinal } from '@pick-league/ui/lib/impact';
import { RANKED_EMBLEMS } from '@pick-league/ui/lib/ranked-emblems';
import {
  csPerMinute,
  durationText,
  HISTORY_QUEUE_NAME,
  kdaRatio,
  kdaTone,
  killParticipation,
  laneOpponent,
  lpBands,
  lpLine,
  type PendingGame,
  type PendingGamePlayer,
  pendingInQueue,
  rankAtGameParts,
  rankName,
  rankText,
  samePlayer,
  seriesChange,
  TIER_COLOR,
  thousands,
  winRateText,
} from '@pick-league/ui/lib/ranked-history';
import type { StaticLookup } from '@pick-league/ui/lib/static-lookup';
import { cn } from '@pick-league/ui/lib/utils';
import { Meter, MeterIndicator, MeterTrack } from '@ui-sdk/react/meter';
import { Progress, ProgressIndicator, ProgressLabel, ProgressTrack } from '@ui-sdk/react/progress';
import { ChevronDownIcon, LoaderCircleIcon } from 'lucide-react';
import {
  type PointerEvent,
  type ReactNode,
  useCallback,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';

/*
 * The ranked history of a player who uses the desktop app: rank cards with an LP graph for both
 * ranked queues on the left; on the right, in tabs, their ranked games and their stats on each
 * champion (`champion-stats.tsx`). With Riot's tier emblems.
 */

/** The tier's emblem; unranked shows a muted dash in the same space. Decorative: the rank is written next to it. */
function TierBadge({ tier, className }: { tier: SoloTier | null; className?: string }) {
  if (!tier) {
    return (
      <span
        aria-hidden="true"
        className={cn(
          'grid size-12 shrink-0 place-items-center text-sm font-bold text-muted-foreground',
          className,
        )}
      >
        –
      </span>
    );
  }
  return (
    <img
      src={RANKED_EMBLEMS[tier]}
      alt=""
      aria-hidden="true"
      className={cn('size-12 shrink-0 object-contain', className)}
    />
  );
}

const QUEUES: { value: HistoryQueue; label: string }[] = [
  { value: '420', label: 'Ranked Solo' },
  { value: '440', label: 'Ranked Flex' },
  { value: 'all', label: 'All ranked' },
];

/**
 * Where the registration of the account logged into the League client stands: `none` when the
 * host sent nothing (no client connected, or no League client at all).
 */
type Registration = 'idle' | 'asking' | 'none' | 'error' | HistoryRegisterStatus;

const isActive = (sync: HistorySync | null) =>
  sync !== null && HISTORY_SYNC_ACTIVE_STATES.includes(sync.state);

/**
 * Registers the client's account when the view is shown (the host decides for which account and
 * how often), then asks the reads again every `HISTORY_SYNC_POLL_MS` while the registration is
 * pending or the server says a sync is active, for at most `HISTORY_SYNC_POLL_MAX_MS`.
 */
function useHistorySync(
  api: PickLeagueData,
  player: HistoryPlayer | null,
  active: boolean,
  clientKey: string | null,
  pollMs: number,
) {
  const playerKey = player ? JSON.stringify(player) : null;
  const [registration, setRegistration] = useState<Registration>('idle');
  const [sync, setSync] = useState<HistorySync | null>(null);
  const [refresh, setRefresh] = useState(0);
  const [tick, setTick] = useState(0);
  const pollStarted = useRef<number | null>(null);
  const register = useRef(api.registerRankedHistory);
  register.current = api.registerRankedHistory;

  const ask = useCallback(async () => {
    const send = register.current;
    if (!send) {
      setRegistration('none');
      return;
    }
    setRegistration((r) => (r === 'idle' ? 'asking' : r));
    const r = await send();
    if (!r.ok) {
      setRegistration('error');
      return;
    }
    if (!r.data) {
      setRegistration('none');
      return;
    }
    const { status, sync: next } = r.data;
    setRegistration(status);
    if (next) setSync(next);
    // Registered: the server may have just made a refresh due, which the reads must show.
    if (status === 'registered') setRefresh((n) => n + 1);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: the player and client account are the triggers (a new account, a client that connected), read through `register`
  useEffect(() => {
    if (!active || playerKey === null) return;
    setSync(null);
    void ask();
  }, [active, playerKey, clientKey, ask]);

  const syncing = registration === 'pending' || registration === 'asking' || isActive(sync);
  // biome-ignore lint/correctness/useExhaustiveDependencies: each tick arms the next poll (a pending answer repeated changes no state)
  useEffect(() => {
    if (!syncing || !active) {
      pollStarted.current = null;
      return;
    }
    pollStarted.current ??= Date.now();
    if (Date.now() - pollStarted.current > HISTORY_SYNC_POLL_MAX_MS) return;
    const timer = setTimeout(() => {
      if (registration === 'pending') void ask();
      else setRefresh((n) => n + 1);
      setTick((n) => n + 1);
    }, pollMs);
    return () => clearTimeout(timer);
  }, [syncing, active, registration, tick, ask, pollMs]);

  return { registration, sync, setSync, refresh };
}

/** The server lists a finished game a little after it ends: asked again this often… */
export const PENDING_GAME_POLL_MS = 15_000;
/** …for at most this long after the game ended. */
export const PENDING_GAME_POLL_MAX_MS = 10 * 60_000;

type PendingStatus = 'waiting' | 'found' | 'gone';

/**
 * The game just played, until the history lists it: the first page of all ranked games is asked
 * at once, then every `pollMs` until it holds the game, for at most `maxMs` after the game ended.
 * Each new answer after the first, and the one that finds the game, bumps `refresh` so the games
 * shown and the rank cards are asked again. `gone`: never listed in time, dropped quietly.
 */
function usePendingGame(
  api: PickLeagueData,
  player: HistoryPlayer | null,
  pending: PendingGame | null,
  pollMs: number,
  maxMs: number,
) {
  const mine = pending && player && samePlayer(pending.player, player) ? pending : null;
  const key = mine ? `${mine.matchId}|${mine.endedAt}` : null;
  const [state, setState] = useState<{ key: string | null; status: PendingStatus }>({
    key: null,
    status: 'gone',
  });
  const [refresh, setRefresh] = useState(0);
  const latest = useRef({ api, player, mine });
  latest.current = { api, player, mine };

  useEffect(() => {
    const { api: data, player: p, mine: game } = latest.current;
    if (key === null || !game || !p) return;
    const get = data.getRankedHistory;
    const over = () => Date.now() - game.endedAt > maxMs;
    if (!get || over()) {
      setState({ key, status: 'gone' });
      return;
    }
    setState({ key, status: 'waiting' });
    let stopped = false;
    let asked = 0;
    let timer: ReturnType<typeof setTimeout> | null = null;
    const ask = async () => {
      const r = await get(p, { queue: 'all' });
      if (stopped) return;
      const found = r.ok && r.data.games.some((g) => g.matchId === game.matchId);
      if (found || asked++ > 0) setRefresh((n) => n + 1);
      if (found) {
        setState({ key, status: 'found' });
        return;
      }
      if (Date.now() + pollMs - game.endedAt > maxMs) {
        setState({ key, status: 'gone' });
        return;
      }
      timer = setTimeout(() => void ask(), pollMs);
    };
    void ask();
    return () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
  }, [key, pollMs, maxMs]);

  // A game just handed over waits from its first render, before the effect runs.
  const status: PendingStatus =
    key === null ? 'gone' : state.key === key ? state.status : 'waiting';
  return { game: status === 'gone' ? null : mine, waiting: status === 'waiting', refresh };
}

export function RankedHistoryPage({
  player,
  lookup,
  dataKey,
  active = true,
  clientKey = null,
  pollMs = HISTORY_SYNC_POLL_MS,
  pendingGame = null,
  pendingPollMs = PENDING_GAME_POLL_MS,
  pendingMaxMs = PENDING_GAME_POLL_MAX_MS,
  own = true,
}: {
  /** The account whose history is shown; null while none is known. */
  player: HistoryPlayer | null;
  lookup: StaticLookup | null;
  dataKey: string;
  /** The view is on screen: the host registers the client's account then. */
  active?: boolean;
  /** Changes when the account logged into the League client does (registered again then). */
  clientKey?: string | null;
  /** How often a sync in progress is asked again (tests shorten it). */
  pollMs?: number;
  /**
   * A game the player just finished: shown on top of the games as a placeholder until the
   * history lists it (ignored for another player).
   */
  pendingGame?: PendingGame | null;
  /** How often, and how long, the pending game is looked for (tests shorten them). */
  pendingPollMs?: number;
  pendingMaxMs?: number;
  /**
   * The history is the viewer's own (the desktop's account). False where anyone may look a player
   * up (the web): the texts then speak of the player, not of "your" games.
   */
  own?: boolean;
}) {
  const api = usePickLeagueData();
  const [queue, setQueue] = useState<HistoryQueue>('420');
  const [tab, setTab] = useState<'games' | 'champions'>('games');
  // Asked on its first visit, then kept: its filters survive the games.
  const [championsVisited, setChampionsVisited] = useState(false);
  if (tab === 'champions' && !championsVisited) setChampionsVisited(true);
  const { registration, sync, setSync, refresh } = useHistorySync(
    api,
    player,
    active,
    clientKey,
    pollMs,
  );
  const pending = usePendingGame(api, player, pendingGame, pendingPollMs, pendingMaxMs);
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
  // Both counters only grow: their sum changes whenever either asks the reads again.
  const reads = refresh + pending.refresh;
  const readsKey = `${dataKey}|${reads}`;
  // An older host has no champion stats to give.
  const hasChampions = api.getRankedHistoryChampions !== undefined;
  const fetching = registration === 'asking' || registration === 'pending' || isActive(sync);
  return (
    // The page is a container: from 880 px the rank cards are a sticky column beside the games,
    // below it they sit side by side above them. `min-w-0` all the way down: never a sideways scroll.
    <div className="@container/page relative flex min-h-0 min-w-0 flex-1 flex-col overflow-x-hidden overflow-y-auto">
      <header className="flex flex-wrap items-baseline gap-x-2 gap-y-1 px-4 pt-3">
        <h1 className="text-lg font-semibold">
          {player.gameName}
          <span className="text-muted-foreground"> #{player.tagLine}</span>
        </h1>
        <span className="text-xs text-muted-foreground">{player.platform}</span>
        {pending.waiting && <Refreshing />}
        {sync?.state === 'season' && <SeasonProgress sync={sync} />}
      </header>
      <div className="flex min-w-0 flex-col gap-3 p-3 @min-[880px]/page:flex-row @min-[880px]/page:items-start">
        <RankColumn
          api={api}
          player={player}
          dataKey={readsKey}
          fetching={fetching}
          onSync={setSync}
          own={own}
        />
        <Tabs
          value={tab}
          onValueChange={(next) => {
            if (next === 'games' || next === 'champions') setTab(next);
          }}
          className="min-w-0 flex-1 gap-2"
        >
          <div className="flex flex-wrap items-center justify-between gap-2">
            <TabsList variant="line" aria-label="Ranked history" className="-ml-1 p-0">
              <TabsTrigger value="games" className="px-2.5">
                Match History
              </TabsTrigger>
              {hasChampions && (
                <TabsTrigger value="champions" className="px-2.5">
                  Champions
                </TabsTrigger>
              )}
            </TabsList>
            <SegmentedControl<HistoryQueue>
              aria-label="Queue"
              value={queue}
              onValueChange={(next) => {
                if (next !== null) setQueue(next);
              }}
              // One line on a phone.
              className="gap-0 @min-[560px]/page:gap-1"
            >
              {QUEUES.map((q) => (
                <SegmentedControlItem
                  key={q.value}
                  value={q.value}
                  className="px-2 @min-[560px]/page:px-3"
                >
                  {q.label}
                </SegmentedControlItem>
              ))}
            </SegmentedControl>
          </div>
          {/* Kept mounted: the pages of games loaded survive the other tab. */}
          <TabsContent value="games" keepMounted className="min-w-0">
            <GameList
              api={api}
              player={player}
              queue={queue}
              lookup={lookup}
              dataKey={dataKey}
              refresh={reads}
              pending={pending.game}
              registration={registration}
              fetching={fetching}
              onSync={setSync}
              pollMs={pollMs}
              own={own}
            />
          </TabsContent>
          {hasChampions && (
            <TabsContent value="champions" keepMounted={championsVisited} className="min-w-0">
              <ChampionStatsView
                api={api}
                player={player}
                queue={queue}
                lookup={lookup}
                dataKey={readsKey}
                fetching={fetching}
                unregistered={unregisteredText(registration, own)}
                onSync={setSync}
                own={own}
              />
            </TabsContent>
          )}
        </Tabs>
      </div>
    </div>
  );
}

/** The season's games still coming in the background: stored against Riot's count. */
function SeasonProgress({ sync }: { sync: HistorySync }) {
  const total = sync.seasonGames;
  return (
    <Progress
      value={total ? Math.min(sync.games, total) : null}
      max={total ?? 100}
      className="ml-auto flex w-56 flex-col gap-1"
    >
      <div className="flex justify-between text-xs text-muted-foreground">
        <ProgressLabel>Fetching this season's games</ProgressLabel>
        {total ? (
          <span className="tabular-nums">
            {Math.min(sync.games, total)} / {total}
          </span>
        ) : null}
      </div>
      <ProgressTrack className="h-1 w-full overflow-hidden bg-secondary">
        <ProgressIndicator className="h-full bg-primary data-indeterminate:w-1/3" />
      </ProgressTrack>
    </Progress>
  );
}

/** The reads are asked again until the game just played is listed. */
function Refreshing() {
  return (
    <span role="status" className="flex items-center gap-1 text-xs text-muted-foreground">
      <LoaderCircleIcon aria-hidden="true" className="size-3 motion-safe:animate-spin" />
      Refreshing…
    </span>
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
  fetching,
  onSync,
  own,
}: {
  api: PickLeagueData;
  player: HistoryPlayer;
  dataKey: string;
  /** A registration or a sync is under way: no rank yet means one may still come. */
  fetching: boolean;
  onSync: (sync: HistorySync) => void;
  own: boolean;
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
  const sync = result.status === 'ok' ? result.data.sync : null;
  const report = useRef(onSync);
  report.current = onSync;
  useEffect(() => {
    if (sync) report.current(sync);
  }, [sync]);
  return (
    <aside
      aria-label="Ranks"
      className="grid grid-cols-2 items-start gap-3 @min-[880px]/page:sticky @min-[880px]/page:top-3 @min-[880px]/page:flex @min-[880px]/page:w-72 @min-[880px]/page:items-stretch @min-[880px]/page:shrink-0 @min-[880px]/page:flex-col"
    >
      {[420, 440].map((queueId) => (
        <RankCard
          key={queueId}
          queueId={queueId}
          ranks={queues?.find((q) => q.queueId === queueId) ?? null}
          loading={result.status === 'loading' || result.status === 'idle' || fetching}
          own={own}
        />
      ))}
    </aside>
  );
}

function RankCard({
  queueId,
  ranks,
  loading,
  own,
}: {
  queueId: number;
  ranks: HistoryQueueRanks | null;
  loading: boolean;
  own: boolean;
}) {
  const name = HISTORY_QUEUE_NAME[queueId] ?? `Queue ${queueId}`;
  const current = ranks?.current ?? null;
  const change = ranks ? seriesChange(ranks.series) : null;
  return (
    <Collapsible defaultOpen className="min-w-0 border border-border bg-card">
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
              <span className="text-xs text-muted-foreground tabular-nums">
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
                'font-semibold tabular-nums',
                change.delta > 0 ? 'text-up' : change.delta < 0 ? 'text-down' : 'text-foreground',
              )}
            >
              {change.delta >= 0 ? '▲' : '▼'} {Math.abs(change.delta)} LP
            </span>
          </p>
        )}
        {ranks && ranks.series.length >= 2 ? (
          <LpChart queueName={name} series={ranks.series} />
        ) : (
          !loading && (
            <p className="text-xs text-muted-foreground">
              {own ? 'The LP graph fills in as you play.' : 'The LP graph fills in with new games.'}
            </p>
          )
        )}
      </CollapsibleContent>
    </Collapsible>
  );
}

const CHART = { width: 264, height: 168, left: 36, right: 10, bottom: 16 } as const;
const LINE_WIDTH = 2;
/** A thinner band (the end of a tier at the edge of a wide range) has no room for its label. */
const BAND_LABEL_MIN_HEIGHT = 10;

function pointLabel(p: HistorySeriesPoint): string {
  return rankText({ tier: p.tier, division: p.division, lp: p.lp });
}

/**
 * The rank after each game on one LP scale, over a band per division in the colour of its tier;
 * the line takes the colour of the tier it is in. The dot marks where the player stands now, or
 * the point under the pointer.
 */
export function LpChart({
  queueName,
  series,
}: {
  queueName: string;
  series: readonly HistorySeriesPoint[];
}) {
  const [hover, setHover] = useState<number | null>(null);
  const gradient = useId().replace(/[^a-zA-Z0-9]/g, '');
  const { min, max, bands } = lpBands(series);
  const plotW = CHART.width - CHART.left - CHART.right;
  const plotH = CHART.height - CHART.bottom;
  const x = (i: number) => CHART.left + (series.length > 1 ? (i / (series.length - 1)) * plotW : 0);
  const y = (v: number) => (1 - (v - min) / (max - min)) * plotH;
  const path = series.map((p, i) => `${i === 0 ? 'M' : 'L'}${x(i)},${y(p.ladderLp)}`).join(' ');
  const first = series[0] as HistorySeriesPoint;
  const last = series.at(-1) as HistorySeriesPoint;
  const shown = hover === null ? null : (series[hover] ?? null);
  const dot = shown ?? last;

  const onMove = (e: PointerEvent<SVGSVGElement>) => {
    const box = e.currentTarget.getBoundingClientRect();
    if (box.width === 0) return;
    const px = ((e.clientX - box.left) / box.width) * CHART.width;
    const i = Math.round(((px - CHART.left) / plotW) * (series.length - 1));
    setHover(Math.min(Math.max(i, 0), series.length - 1));
  };

  return (
    // The graph keeps the size it has in the column when the cards sit above the games, full width.
    <div className="relative w-full max-w-80">
      <svg
        role="img"
        aria-label={`${queueName} LP: ${pointLabel(first)} to ${pointLabel(last)}`}
        viewBox={`0 0 ${CHART.width} ${CHART.height}`}
        className="w-full touch-none"
        onPointerMove={onMove}
        onPointerLeave={() => setHover(null)}
      >
        <defs>
          {/* Hard stops at the band edges, half a line lower: 0 LP in a division is in it. */}
          <linearGradient
            id={gradient}
            gradientUnits="userSpaceOnUse"
            x1={0}
            x2={0}
            y1={plotH + LINE_WIDTH / 2}
            y2={LINE_WIDTH / 2}
          >
            {bands.flatMap((b) =>
              [b.from, b.to].map((v) => (
                <stop
                  key={`${b.from}-${v}`}
                  offset={(v - min) / (max - min)}
                  style={{ stopColor: TIER_COLOR[b.tier] }}
                />
              )),
            )}
          </linearGradient>
        </defs>
        {bands.map((b) => (
          <g key={b.from} style={{ color: TIER_COLOR[b.tier] }}>
            <rect
              x={0}
              y={y(b.to)}
              width={CHART.width}
              height={y(b.from) - y(b.to)}
              className="fill-current/15"
            />
            {b.to < max && (
              <line
                x1={0}
                x2={CHART.width}
                y1={y(b.to)}
                y2={y(b.to)}
                className="stroke-current/50"
                strokeWidth={1}
                strokeDasharray="4 3"
              />
            )}
            {y(b.from) - y(b.to) >= BAND_LABEL_MIN_HEIGHT && (
              <text
                x={6}
                y={(y(b.from) + y(b.to)) / 2}
                dominantBaseline="central"
                className="fill-current text-[9px] font-medium"
              >
                {b.label}
              </text>
            )}
          </g>
        ))}
        {shown && hover !== null && (
          <line
            x1={x(hover)}
            x2={x(hover)}
            y1={0}
            y2={plotH}
            className="stroke-muted-foreground"
            strokeWidth={1}
          />
        )}
        <path
          d={path}
          fill="none"
          stroke={`url(#${gradient})`}
          strokeWidth={LINE_WIDTH}
          strokeLinejoin="round"
          strokeLinecap="round"
        />
        <circle
          cx={x(hover ?? series.length - 1)}
          cy={y(dot.ladderLp)}
          r={4}
          className="stroke-card"
          style={{ fill: TIER_COLOR[dot.tier] }}
          strokeWidth={2}
        />
        <text
          x={CHART.width}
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
          <strong className="tabular-nums">{pointLabel(shown)}</strong>
          <span className="text-muted-foreground">
            {shown.matchId ? 'after a game' : 'LP adjustment'} · {timeAgo(shown.at)}
          </span>
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Games
// ---------------------------------------------------------------------------

type Pages = {
  status: 'loading' | 'ok' | 'error';
  games: HistoryGame[];
  next: string | null;
  /** The last answer's sync (null before the first one). */
  sync: HistorySync | null;
  /** The page after the last stored game was asked for: older games are being fetched. */
  tail: boolean;
  code: string | null;
  message: string;
};

type LoadMode = 'reset' | 'more' | 'refresh' | 'tail';

/**
 * Pages of games, each one asked when the previous one's end is reached. Keyed by value: a host
 * re-rendering with an equal player object does not reload anything. `refresh` reloads the first
 * page in place (the games shown stay until it lands).
 */
function useHistoryPages(
  api: PickLeagueData,
  player: HistoryPlayer,
  queue: HistoryQueue,
  dataKey: string,
  refresh: number,
  onSync: (sync: HistorySync) => void,
  pollMs: number,
) {
  const key = JSON.stringify([player, queue, dataKey]);
  const [pages, setPages] = useState<Pages>({
    status: 'loading',
    games: [],
    next: null,
    sync: null,
    tail: false,
    code: null,
    message: '',
  });
  const latest = useRef({ api, player, queue, onSync });
  latest.current = { api, player, queue, onSync };
  const current = useRef(key);
  const busy = useRef(false);

  const load = useCallback(async (before: string | null, mode: LoadMode) => {
    const { api: data, player: p, queue: q } = latest.current;
    const get = data.getRankedHistory;
    if (!get || busy.current) return;
    busy.current = true;
    const asked = current.current;
    if (mode === 'reset' || mode === 'more' || mode === 'tail') {
      setPages((prev) => ({
        ...prev,
        status: mode === 'tail' ? prev.status : 'loading',
        games: mode === 'reset' ? [] : prev.games,
        tail: mode === 'tail' || (mode !== 'reset' && prev.tail),
      }));
    }
    const r = await get(p, before ? { queue: q, before } : { queue: q });
    busy.current = false;
    if (current.current !== asked) return;
    if (r.ok) latest.current.onSync(r.data.sync);
    setPages((prev) => {
      if (!r.ok) {
        // A refresh that fails leaves the games shown; without any, its error is the page's.
        if (mode === 'refresh' && prev.games.length > 0) return prev;
        if (mode === 'tail') return { ...prev, tail: false, code: r.code, message: r.message };
        return {
          ...prev,
          status: 'error',
          games: mode === 'reset' || mode === 'refresh' ? [] : prev.games,
          code: r.code,
          message: r.message,
        };
      }
      const { games, nextBefore, sync } = r.data;
      const base = { status: 'ok' as const, sync, code: null, message: '' };
      if (mode === 'reset') return { ...base, games, next: nextBefore, tail: false };
      if (mode === 'refresh') {
        // The newest games replace the first page; older pages already loaded stay below them.
        const last = games.at(-1);
        const ids = new Set(games.map((g) => g.matchId));
        const older = last
          ? prev.games.filter((g) => !ids.has(g.matchId) && g.startedAt < last.startedAt)
          : [];
        return {
          ...base,
          games: [...games, ...older],
          next: older.length > 0 ? prev.next : nextBefore,
          tail: prev.tail,
        };
      }
      return {
        ...base,
        games: [...prev.games, ...games],
        next: nextBefore,
        // Still at the end: the older games are not stored yet.
        tail: mode === 'tail' && games.length === 0 && sync.state === 'season',
      };
    });
  }, []);

  useEffect(() => {
    current.current = key;
    busy.current = false;
    void load(null, 'reset');
  }, [key, load]);

  const lastRefresh = useRef(refresh);
  useEffect(() => {
    if (lastRefresh.current === refresh) return;
    lastRefresh.current = refresh;
    void load(null, 'refresh');
  }, [refresh, load]);

  const lastId = pages.games.at(-1)?.matchId ?? null;
  // Older games asked for: the next page is asked again until they are stored.
  const tailStarted = useRef<number | null>(null);
  useEffect(() => {
    if (!pages.tail || lastId === null) {
      tailStarted.current = null;
      return;
    }
    tailStarted.current ??= Date.now();
    if (Date.now() - tailStarted.current > HISTORY_SYNC_POLL_MAX_MS) return;
    const timer = setTimeout(() => void load(lastId, 'tail'), pollMs);
    return () => clearTimeout(timer);
  }, [pages, lastId, load, pollMs]);

  const more = useCallback(() => {
    if (pages.status !== 'ok' || pages.tail || lastId === null) return;
    if (pages.next) void load(pages.next, 'more');
    else if (pages.sync?.state === 'season') void load(lastId, 'tail');
  }, [pages, lastId, load]);
  const retry = useCallback(() => {
    void load(lastId, pages.games.length === 0 ? 'reset' : 'more');
  }, [pages, lastId, load]);
  return { pages, more, retry };
}

/** Why there is no history to show for a Riot ID the server does not know. */
function unregisteredText(registration: Registration, own: boolean): string {
  if (!own) return 'This player does not use PickLeague.';
  switch (registration) {
    case 'refused':
      return 'Too many new accounts were registered from this network today. Try again tomorrow.';
    case 'failed':
      return 'Riot could not find this account. Open this tab again later to retry.';
    case 'unsupported':
      return 'PickLeague does not collect the ranked games of this server.';
    default:
      return 'Open League of Legends, then this tab: your ranked games are fetched for the account logged in.';
  }
}

function GameList({
  api,
  player,
  queue,
  lookup,
  dataKey,
  refresh,
  pending,
  registration,
  fetching,
  onSync,
  pollMs,
  own,
}: {
  api: PickLeagueData;
  player: HistoryPlayer;
  queue: HistoryQueue;
  lookup: StaticLookup | null;
  dataKey: string;
  refresh: number;
  /** The game just played while the history may not list it yet. */
  pending: PendingGame | null;
  registration: Registration;
  /** A registration or a sync is under way: games may still come. */
  fetching: boolean;
  onSync: (sync: HistorySync) => void;
  pollMs: number;
  own: boolean;
}) {
  const { pages, more, retry } = useHistoryPages(
    api,
    player,
    queue,
    dataKey,
    refresh,
    onSync,
    pollMs,
  );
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

  const fetchingText = own ? 'Fetching your ranked games…' : 'Fetching the ranked games…';

  // Until the list holds the game just played; replaced in place by its card when it does.
  const placeholder =
    pending &&
    pendingInQueue(pending, queue) &&
    !pages.games.some((g) => g.matchId === pending.matchId)
      ? pending
      : null;

  if (pages.games.length === 0 && !placeholder) {
    if (pages.status === 'error' && pages.code === 'NOT_FOUND') {
      // Not registered (yet): a state of its own, not a failure.
      if (fetching) return <Fetching label={fetchingText} />;
      return (
        <p className="border border-border bg-card p-6 text-center text-sm text-muted-foreground">
          {unregisteredText(registration, own)}
        </p>
      );
    }
    if (pages.status === 'error') {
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
    if (pages.status === 'ok') {
      if (fetching || pages.sync?.state === 'season') {
        return <Fetching label={fetchingText} />;
      }
      return (
        <p className="border border-border bg-card p-6 text-center text-sm text-muted-foreground">
          {own
            ? 'Your ranked games appear here after your next game.'
            : 'Ranked games appear here after the next game.'}
        </p>
      );
    }
  }
  const atEnd = pages.status === 'ok' && !pages.next;
  return (
    <div className="flex flex-col gap-2">
      <ul aria-label="Games" className="flex flex-col gap-2">
        {placeholder && (
          <li key={`pending-${placeholder.matchId}`}>
            <PendingGameCard game={placeholder} lookup={lookup} />
          </li>
        )}
        {pages.games.map((g) => (
          <li key={g.matchId}>
            <GameCard game={g} lookup={lookup} own={own} />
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
      {pages.tail && <Fetching label="Fetching older games…" />}
      {pages.status === 'ok' &&
        !pages.tail &&
        (pages.next || (atEnd && pages.sync?.state === 'season')) && (
          <div ref={sentinel} className="flex justify-center p-2">
            <Button size="xs" variant="outline" onClick={more}>
              Load more games
            </Button>
          </div>
        )}
    </div>
  );
}

type Result = 'win' | 'loss' | 'remake';

function resultOf(game: HistoryGame): Result {
  return game.remake ? 'remake' : game.win ? 'win' : 'loss';
}

/** The result's colours: a strip on the card's left edge, a faint tint of the card, its text. */
const RESULT_STYLE: Record<
  Result,
  { label: string; strip: string; tint: string; text: string; trigger: string }
> = {
  win: {
    label: 'Win',
    strip: 'border-l-up',
    tint: 'bg-up/8',
    text: 'text-up',
    trigger: 'bg-up/12 text-up hover:bg-up/25',
  },
  loss: {
    label: 'Loss',
    strip: 'border-l-down',
    tint: 'bg-down/8',
    text: 'text-down',
    trigger: 'bg-down/12 text-down hover:bg-down/25',
  },
  remake: {
    label: 'Remake',
    strip: 'border-l-muted-foreground/50',
    tint: 'bg-card',
    text: 'text-muted-foreground',
    trigger: 'bg-secondary/60 text-muted-foreground hover:bg-secondary',
  },
};

/** Blue side (100) first and red side (200) second, in every game whichever side the user was on. */
const TEAMS = [
  { id: 100, name: 'Blue', bar: 'bg-[#5ba4e5]', text: 'text-[#5ba4e5]' },
  { id: 200, name: 'Red', bar: 'bg-[#e2555f]', text: 'text-[#e2555f]' },
] as const;

const KDA_TONE = { great: 'text-gold', good: 'text-up', plain: 'text-muted-foreground' } as const;

function LpLine({ game }: { game: HistoryGame }) {
  const line = lpLine(game.lp);
  // No LP known: the line keeps its place, so the result sits at the same height in every card.
  if (!line) return <span aria-hidden="true" className="h-4" />;
  const tone =
    line.tone === 'up' ? 'text-up' : line.tone === 'down' ? 'text-down' : 'text-muted-foreground';
  return (
    <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
      {line.tooltip ? (
        <Tooltip>
          <TooltipTrigger
            className={cn(
              'truncate text-left font-semibold tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring',
              tone,
            )}
          >
            {line.text}
          </TooltipTrigger>
          <TooltipContent>{line.tooltip}</TooltipContent>
        </Tooltip>
      ) : (
        <span className={cn('font-semibold tabular-nums', tone)}>{line.text}</span>
      )}
      {line.badge && (
        <span
          className={cn(
            'border px-1 text-[10px] leading-3.5 font-semibold tabular-nums',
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

/** A champion icon with the level it ended the game at, pinned on its corner. */
function ChampionLevel({
  championId,
  level,
  lookup,
  size,
}: {
  championId: number;
  level: number;
  lookup: StaticLookup | null;
  size: number;
}) {
  const champ = lookup?.champion(championId);
  return (
    <span className="relative shrink-0">
      <GameIcon src={champ?.iconUrl} alt={champ?.name ?? 'Champion'} size={size} />
      <span
        title={`Level ${level}`}
        className={cn(
          'absolute right-0 bottom-0 bg-background/90 text-center font-semibold tabular-nums',
          size >= 40 ? 'min-w-4.5 px-0.5 text-[11px] leading-4' : 'min-w-3.5 text-[9px] leading-3',
        )}
      >
        {level}
      </span>
    </span>
  );
}

const ITEM_SLOTS = ['item0', 'item1', 'item2', 'item3', 'item4', 'item5', 'item6'] as const;

/** The seven slots, empty ones drawn as empty squares; `className` sets the grid's columns. */
function Items({
  items,
  lookup,
  size,
  className,
}: {
  items: readonly number[];
  lookup: StaticLookup | null;
  size: number;
  className?: string;
}) {
  return (
    <span className={cn('grid w-max gap-0.5', className)}>
      {ITEM_SLOTS.map((slot, i) => {
        const id = items[i] ?? 0;
        const item = lookup?.item(id);
        return id > 0 ? (
          <GameIcon key={slot} src={item?.iconUrl} alt={item?.name ?? `Item ${id}`} size={size} />
        ) : (
          <span
            key={slot}
            className="shrink-0 bg-secondary/70"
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

function visionLabel(p: HistoryParticipant): string {
  return `Vision score ${p.visionScore}; ${p.wardsPlaced} wards placed, ${p.controlWardsPlaced} control wards placed, ${p.wardsKilled} wards destroyed`;
}

/** The button of a player's impact in a game, opening its radar against their lane opponent's. */
function PlayerImpact({
  p,
  impact,
  game,
  lookup,
  own,
  label,
  className,
  children,
}: {
  p: HistoryParticipant;
  impact: HistoryImpact;
  game: HistoryGame;
  lookup: StaticLookup | null;
  own: boolean;
  /** Before the figures in the button's name, where several players have one. */
  label?: string;
  className?: string;
  children: ReactNode;
}) {
  const score = Math.round(impact.score);
  const rank = `${ordinal(impact.rank)} of ${game.participants.filter((x) => x.impact).length}`;
  const opponent = laneOpponent(p, game.participants);
  const champion = opponent && lookup?.champion(opponent.championId);
  return (
    <ImpactPopover
      label={`${label ? `${label}: ` : ''}Impact ${score}, ${rank}: details`}
      title={`Impact ${score} · ${rank}`}
      main={{ label: p.me && own ? 'You' : riotName(p), axes: impact.axes }}
      reference={
        opponent?.impact
          ? { label: `vs ${champion?.name ?? 'lane opponent'}`, axes: opponent.impact.axes }
          : null
      }
      className={cn('tabular-nums', className)}
    >
      {children}
    </ImpactPopover>
  );
}

const rankTone = (rank: number) => (rank === 1 ? 'text-gold' : 'text-muted-foreground');

/** `Impact 62 · 2nd` on the user's game card. */
function CardImpact({
  game,
  lookup,
  own,
}: {
  game: HistoryGame;
  lookup: StaticLookup | null;
  own: boolean;
}) {
  const impact = game.me.impact ?? null;
  // No score: the line keeps its place, so the KDA sits at the same height in every card.
  if (!impact) return <span aria-hidden="true" className="h-4" />;
  return (
    <PlayerImpact
      p={game.me}
      impact={impact}
      game={game}
      lookup={lookup}
      own={own}
      className="w-max text-left text-[11px] leading-4 text-muted-foreground"
    >
      {/* The card of a 360 px phone has no room for the word: the button's name says it. */}
      <span className="hidden @min-[350px]:inline">Impact </span>
      <span className={cn('font-semibold', impactToneClass(impact.score))}>
        {Math.round(impact.score)}
      </span>{' '}
      · <span className={rankTone(impact.rank)}>{ordinal(impact.rank)}</span>
    </PlayerImpact>
  );
}

/*
 * The game card's one column template per width of the card itself (it is its own container; the
 * placeholder of the game just played shares it): every card puts the same element at
 * the same x whatever the names. Narrow: two rows. From 560 px: one row of fixed tracks, the free
 * space before the expand strip. From 680 px: the champions of both teams as two rows of icons
 * against the strip. From 900 px: the ten players by name instead. From 680 px the free width is
 * shared by spacer tracks between the groups (from 900 px each at most 128 px, what is left goes
 * before the players), so a wide card is neither crammed to the left nor empty in the middle.
 */
const CARD_GRID = cn(
  'grid min-h-24 gap-x-3',
  "grid-cols-[112px_104px_minmax(0,1fr)_28px] [grid-template-areas:'meta_champ_score_exp'_'stats_items_items_exp']",
  "@min-[560px]:h-24 @min-[560px]:grid-cols-[112px_104px_112px_120px_102px_minmax(0,1fr)_28px] @min-[560px]:[grid-template-areas:'meta_champ_score_stats_items_._exp']",
  "@min-[680px]:gap-x-0 @min-[680px]:grid-cols-[104px_minmax(6px,1fr)_98px_minmax(6px,1fr)_100px_minmax(6px,1fr)_112px_minmax(6px,1fr)_102px_minmax(6px,1fr)_110px_28px] @min-[680px]:[grid-template-areas:'meta_._champ_._score_._stats_._items_._icons_exp']",
  "@min-[900px]:grid-cols-[112px_minmax(12px,128px)_104px_minmax(12px,128px)_112px_minmax(12px,128px)_120px_minmax(12px,128px)_102px_minmax(12px,128px)_minmax(0,1fr)_minmax(240px,320px)_28px] @min-[900px]:[grid-template-areas:'meta_._champ_._score_._stats_._items_._._players_exp']",
);

/**
 * One ranked game: result, LP, champion, score, stats, items and the ten players, expanding into
 * both teams' tables.
 */
function GameCard({
  game,
  lookup,
  own,
}: {
  game: HistoryGame;
  lookup: StaticLookup | null;
  own: boolean;
}) {
  const me = game.me;
  const result = resultOf(game);
  const style = RESULT_STYLE[result];
  const tone = kdaTone(me.kills, me.deaths, me.assists);
  return (
    <Collapsible
      className={cn('@container border border-l-[5px] border-border', style.strip, style.tint)}
    >
      <div className={CARD_GRID}>
        <div className="flex min-w-0 flex-col justify-center gap-0.5 py-2 pl-2.5 text-[11px] leading-4 [grid-area:meta]">
          <span className="truncate text-xs font-semibold">
            {HISTORY_QUEUE_NAME[game.queueId] ?? 'Ranked'}
          </span>
          <span className="truncate text-muted-foreground">{timeAgo(game.startedAt)}</span>
          <LpLine game={game} />
          <span className="whitespace-nowrap">
            <span className={cn('font-semibold uppercase', style.text)}>{style.label}</span>{' '}
            <span className="text-muted-foreground tabular-nums">
              {durationText(game.durationS)}
            </span>
          </span>
        </div>
        <div className="flex items-center gap-1 [grid-area:champ]">
          <ChampionLevel
            championId={me.championId}
            level={me.champLevel}
            lookup={lookup}
            size={48}
          />
          <Loadout p={me} lookup={lookup} size={22} />
        </div>
        <div className="flex min-w-0 flex-col justify-center whitespace-nowrap [grid-area:score]">
          <span className="text-[15px] font-semibold tabular-nums">
            {me.kills} <span className="text-muted-foreground">/</span>{' '}
            <span className="text-down">{me.deaths}</span>{' '}
            <span className="text-muted-foreground">/</span> {me.assists}
          </span>
          <span className={cn('text-[11px] font-semibold tabular-nums', KDA_TONE[tone])}>
            {kdaRatio(me.kills, me.deaths, me.assists)} KDA
          </span>
          <CardImpact game={game} lookup={lookup} own={own} />
        </div>
        <div className="flex min-w-0 flex-col justify-center pb-2 pl-2.5 text-[11px] leading-4 whitespace-nowrap text-muted-foreground tabular-nums [grid-area:stats] @min-[560px]:p-0">
          <span>
            P/Kill{' '}
            <span className="text-foreground">{killParticipation(me, game.participants)}</span>
          </span>
          <span>
            CS <span className="text-foreground">{me.cs}</span> (
            {csPerMinute(me.cs, game.durationS)})
          </span>
          <Tooltip>
            <TooltipTrigger
              aria-label={visionLabel(me)}
              className="w-max text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
            >
              Vision <span className="text-foreground">{me.visionScore}</span>
            </TooltipTrigger>
            <TooltipContent>
              {me.wardsPlaced} placed · {me.controlWardsPlaced} control · {me.wardsKilled} destroyed
            </TooltipContent>
          </Tooltip>
        </div>
        <div className="flex items-center pb-2 [grid-area:items] @min-[560px]:p-0">
          <Items items={me.items} lookup={lookup} size={24} className="grid-cols-4" />
        </div>
        <PlayerColumns game={game} lookup={lookup} />
        <PlayerIcons game={game} lookup={lookup} />
        <CollapsibleTrigger
          aria-label="Game details"
          className={cn(
            'group grid place-items-center outline-none [grid-area:exp] focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset',
            style.trigger,
          )}
        >
          <ChevronDownIcon
            aria-hidden="true"
            className="size-4 transition-transform group-data-open:rotate-180"
          />
        </CollapsibleTrigger>
      </div>
      <CollapsibleContent className="grid gap-2 border-t border-border bg-background/40 p-2 @min-[1320px]:grid-cols-2">
        <TeamTable game={game} team={TEAMS[0]} lookup={lookup} own={own} />
        <TeamTotals game={game} />
        <TeamTable game={game} team={TEAMS[1]} lookup={lookup} own={own} />
      </CollapsibleContent>
    </Collapsible>
  );
}

/** Skeletons a shade lighter than the default: the card's own background is the muted one. */
const SKELETON = 'bg-foreground/10';

/** A skeleton bar centred in a text line of the card, where a figure will be. */
function Line({ className }: { className: string }) {
  return (
    <span aria-hidden="true" className="flex h-4 items-center">
      <Skeleton className={cn('h-2.5', SKELETON, className)} />
    </span>
  );
}

function pendingName(p: PendingGamePlayer): string {
  if (p.hidden) return 'Hidden';
  return p.riotId?.gameName ?? 'Unknown player';
}

/**
 * The game just played before the history lists it, on the same grid as the games: what the app
 * saw in game (queue, the user's champion, the ten players) and skeletons where the figures go.
 */
function PendingGameCard({ game, lookup }: { game: PendingGame; lookup: StaticLookup | null }) {
  const me = game.players.find((p) => p.me);
  const champ = me?.championId ? lookup?.champion(me.championId) : undefined;
  return (
    <section
      aria-label="Game just played"
      aria-busy="true"
      className="@container border border-l-[5px] border-border border-l-muted-foreground/50 bg-card"
    >
      <div className={CARD_GRID}>
        <div className="flex min-w-0 flex-col justify-center gap-0.5 py-2 pl-2.5 text-[11px] leading-4 [grid-area:meta]">
          <span className="truncate text-xs font-semibold">
            {(game.queueId !== null && HISTORY_QUEUE_NAME[game.queueId]) || 'Ranked'}
          </span>
          <span className="truncate text-muted-foreground">just now</span>
          <Line className="w-12" />
          <Line className="w-16" />
        </div>
        <div className="flex items-center gap-1 [grid-area:champ]">
          <GameIcon src={champ?.iconUrl} alt={champ?.name ?? 'Champion'} size={48} />
          <span aria-hidden="true" className="grid shrink-0 grid-cols-2 gap-0.5">
            {['spell1', 'spell2', 'keystone', 'tree'].map((slot) => (
              <Skeleton key={slot} className={cn('size-[22px]', SKELETON)} />
            ))}
          </span>
        </div>
        <Progress
          value={null}
          className="flex min-w-0 flex-col justify-center gap-1 whitespace-nowrap [grid-area:score]"
        >
          <span aria-hidden="true" className="flex h-[22px] items-center">
            <Skeleton className={cn('h-4 w-20', SKELETON)} />
          </span>
          <ProgressLabel className="text-[10px] leading-4 text-muted-foreground">
            Fetching your game…
          </ProgressLabel>
          <ProgressTrack className="h-0.5 w-20 overflow-hidden bg-secondary">
            <ProgressIndicator className="h-full w-1/3 bg-primary motion-safe:animate-pulse" />
          </ProgressTrack>
        </Progress>
        <div className="flex min-w-0 flex-col justify-center pb-2 pl-2.5 [grid-area:stats] @min-[560px]:p-0">
          <Line className="w-20" />
          <Line className="w-16" />
          <Line className="w-14" />
        </div>
        <div className="flex items-center pb-2 [grid-area:items] @min-[560px]:p-0">
          <span aria-hidden="true" className="grid w-max grid-cols-4 gap-0.5">
            {ITEM_SLOTS.map((slot) => (
              <Skeleton key={slot} className={cn('size-6', SKELETON)} />
            ))}
          </span>
        </div>
        <PendingPlayerColumns game={game} lookup={lookup} />
        <PendingPlayerIcons game={game} lookup={lookup} />
        <span
          aria-hidden="true"
          className="grid place-items-center bg-secondary/60 text-muted-foreground [grid-area:exp]"
        >
          <LoaderCircleIcon className="size-4 motion-safe:animate-spin" />
        </span>
      </div>
    </section>
  );
}

/** The pending game's players as `PlayerColumns` shows a game's: blue left, red right. */
function PendingPlayerColumns({
  game,
  lookup,
}: {
  game: PendingGame;
  lookup: StaticLookup | null;
}) {
  return (
    <div className="hidden min-w-0 grid-cols-2 gap-x-3 self-center pr-3 [grid-area:players] @min-[900px]:grid">
      {TEAMS.map((team) => (
        <ul
          key={team.id}
          aria-label={`${team.name} team`}
          className="flex min-w-0 flex-col gap-0.5"
        >
          {game.players
            .filter((p) => p.teamId === team.id)
            .map((p) => {
              const c = p.championId ? lookup?.champion(p.championId) : undefined;
              return (
                <li key={p.key} className="flex h-4 min-w-0 items-center gap-1.5">
                  <GameIcon src={c?.iconUrl} alt={c?.name ?? 'Champion'} size={16} />
                  <span
                    className={cn(
                      'truncate text-[11px] leading-4',
                      p.me ? 'font-bold text-foreground' : 'text-muted-foreground',
                      p.hidden && 'italic',
                    )}
                  >
                    {pendingName(p)}
                  </span>
                </li>
              );
            })}
        </ul>
      ))}
    </div>
  );
}

/** The pending game's champions as `PlayerIcons` shows a game's, for cards too narrow for names. */
function PendingPlayerIcons({ game, lookup }: { game: PendingGame; lookup: StaticLookup | null }) {
  return (
    <div className="hidden flex-col gap-0.5 self-center justify-self-end pr-3 [grid-area:icons] @min-[680px]:flex @min-[900px]:hidden">
      {TEAMS.map((team) => (
        <ul key={team.id} aria-label={`${team.name} team champions`} className="flex gap-0.5">
          {game.players
            .filter((p) => p.teamId === team.id)
            .map((p) => {
              const c = p.championId ? lookup?.champion(p.championId) : undefined;
              return (
                <li
                  key={p.key}
                  className={cn(
                    'relative',
                    p.me &&
                      "after:pointer-events-none after:absolute after:inset-0 after:ring-2 after:ring-primary after:ring-inset after:content-['']",
                  )}
                >
                  <GameIcon
                    src={c?.iconUrl}
                    alt={`${pendingName(p)} (${c?.name ?? 'Champion'})`}
                    size={18}
                  />
                </li>
              );
            })}
        </ul>
      ))}
    </div>
  );
}

/** The ten players in two fixed columns of five, blue left and red right; the user in bold. */
function PlayerColumns({ game, lookup }: { game: HistoryGame; lookup: StaticLookup | null }) {
  return (
    <div className="hidden min-w-0 grid-cols-2 gap-x-3 self-center pr-3 [grid-area:players] @min-[900px]:grid">
      {TEAMS.map((team) => (
        <ul
          key={team.id}
          aria-label={`${team.name} team`}
          className="flex min-w-0 flex-col gap-0.5"
        >
          {game.participants
            .filter((p) => p.teamId === team.id)
            .map((p) => {
              const c = lookup?.champion(p.championId);
              return (
                <li key={p.participantId} className="flex h-4 min-w-0 items-center gap-1.5">
                  <GameIcon src={c?.iconUrl} alt={c?.name ?? 'Champion'} size={16} />
                  <span
                    className={cn(
                      'truncate text-[11px] leading-4',
                      p.me ? 'font-bold text-foreground' : 'text-muted-foreground',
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
  );
}

/**
 * The ten champions as two rows of icons, blue on top and red below, the user's ringed; each
 * icon is named by its player and champion. For cards too narrow for the names.
 */
function PlayerIcons({ game, lookup }: { game: HistoryGame; lookup: StaticLookup | null }) {
  return (
    <div className="hidden flex-col gap-0.5 self-center justify-self-end pr-3 [grid-area:icons] @min-[680px]:flex @min-[900px]:hidden">
      {TEAMS.map((team) => (
        <ul key={team.id} aria-label={`${team.name} team champions`} className="flex gap-0.5">
          {game.participants
            .filter((p) => p.teamId === team.id)
            .map((p) => {
              const c = lookup?.champion(p.championId);
              return (
                <li
                  key={p.participantId}
                  className={cn(
                    'relative',
                    p.me &&
                      "after:pointer-events-none after:absolute after:inset-0 after:ring-2 after:ring-primary after:ring-inset after:content-['']",
                  )}
                >
                  <GameIcon
                    src={c?.iconUrl}
                    alt={`${riotName(p)} (${c?.name ?? 'Champion'})`}
                    size={18}
                  />
                </li>
              );
            })}
        </ul>
      ))}
    </div>
  );
}

function RankAtGame({ rank }: { rank: HistoryParticipant['rankAtGame'] }) {
  const { pill, tier, rest } = rankAtGameParts(rank);
  return (
    <span className="flex items-center gap-1 text-[10px] leading-3.5 whitespace-nowrap text-muted-foreground tabular-nums">
      {pill && tier && (
        <span
          className="border border-current/50 px-1 font-semibold"
          style={{ color: TIER_COLOR[tier] }}
        >
          {pill}
        </span>
      )}
      {pill && rest ? ' · ' : null}
      {rest}
    </span>
  );
}

/*
 * The fixed tracks of a team table, the same in both tables so their columns line up. Each table
 * is its own container: the items fit one row from 720 px, gold and wards show from 640 px, the
 * impact and the damage from 480 px (narrower, the impact is a third line of the KDA).
 */
const WIDE_ONLY = 'hidden @min-[640px]:table-cell';
/** Narrower than a desktop window makes it (a phone, on the web): room for the player's name. */
const NOT_PHONE = 'hidden @min-[480px]:table-cell';

function TeamTable({
  game,
  team,
  lookup,
  own,
}: {
  game: HistoryGame;
  team: (typeof TEAMS)[number];
  lookup: StaticLookup | null;
  own: boolean;
}) {
  const players = game.participants.filter((p) => p.teamId === team.id);
  const first = players[0];
  if (!first) return null;
  const maxDamage = Math.max(1, ...game.participants.map((p) => p.damageToChampions));
  const outcomeText = game.remake ? 'Remake' : first.win ? 'Victory' : 'Defeat';
  const title = `${outcomeText} (${team.name} Team)`;
  const kills = players.reduce((sum, p) => sum + p.kills, 0);
  const gold = players.reduce((sum, p) => sum + p.goldEarned, 0);
  const th = 'px-1 pb-1 text-[10px] font-normal tracking-wide text-muted-foreground uppercase';
  return (
    <div className="@container min-w-0">
      <table aria-label={title} className="w-full table-fixed border-collapse text-[11px]">
        <caption className="pb-1">
          <span className="flex items-baseline justify-between gap-2 px-1">
            <span
              className={cn(
                'text-xs font-semibold',
                game.remake ? 'text-muted-foreground' : first.win ? 'text-up' : 'text-down',
              )}
            >
              {outcomeText} <span className={cn('font-normal', team.text)}>({team.name} Team)</span>
            </span>
            <span className="text-[11px] text-muted-foreground tabular-nums">
              <span className="text-foreground">{kills}</span> kills ·{' '}
              <span className="text-foreground">{thousands(gold)}</span> gold
            </span>
          </span>
        </caption>
        <colgroup>
          <col className="w-[72px]" />
          <col />
          <col className="w-14 @min-[480px]:w-[72px]" />
          <col className="hidden w-11 @min-[480px]:table-column" />
          <col className="hidden w-[104px] @min-[480px]:table-column" />
          <col className="hidden w-14 @min-[640px]:table-column" />
          <col className="w-14" />
          <col className="hidden w-16 @min-[640px]:table-column" />
          <col className="w-[94px] @min-[720px]:w-[160px]" />
        </colgroup>
        <thead>
          <tr>
            <th className={cn(th, 'text-left')}>Champion</th>
            <th className={cn(th, 'text-left')}>Player</th>
            <th className={cn(th, 'text-left')}>KDA</th>
            <th className={cn(th, NOT_PHONE, 'text-right')}>Impact</th>
            <th className={cn(th, NOT_PHONE, 'pl-3 text-left')}>Damage</th>
            <th className={cn(th, WIDE_ONLY, 'text-right')}>Gold</th>
            <th className={cn(th, 'text-right')}>CS</th>
            <th className={cn(th, WIDE_ONLY, 'text-right')}>Wards</th>
            <th className={cn(th, 'pl-2 text-left')}>Items</th>
          </tr>
        </thead>
        <tbody>
          {players.map((p) => {
            const tone = kdaTone(p.kills, p.deaths, p.assists);
            const impact = p.impact ?? null;
            const score = impact && (
              <span className={cn('font-semibold', impactToneClass(impact.score))}>
                {Math.round(impact.score)}
              </span>
            );
            return (
              <tr
                key={p.participantId}
                className={cn(
                  'border-t border-border/60',
                  p.me && 'bg-primary/10 shadow-[inset_2px_0_0_var(--primary)]',
                )}
              >
                <td className="px-1 py-1">
                  <span className="flex items-center gap-0.5">
                    <ChampionLevel
                      championId={p.championId}
                      level={p.champLevel}
                      lookup={lookup}
                      size={32}
                    />
                    <Loadout p={p} lookup={lookup} size={15} />
                  </span>
                </td>
                <td className="px-1">
                  <span className="flex min-w-0 flex-col gap-0.5">
                    <span className={cn('truncate', p.me && 'font-bold')}>{riotName(p)}</span>
                    <RankAtGame rank={p.rankAtGame} />
                  </span>
                </td>
                <td className="px-1 whitespace-nowrap tabular-nums">
                  <span className="block">
                    {p.kills}/<span className="text-down">{p.deaths}</span>/{p.assists}
                  </span>
                  <span className={cn('block text-[10px] font-semibold', KDA_TONE[tone])}>
                    {kdaRatio(p.kills, p.deaths, p.assists)}
                  </span>
                  <span className="block text-[10px] text-muted-foreground @min-[480px]:hidden">
                    {impact ? (
                      <PlayerImpact
                        p={p}
                        impact={impact}
                        game={game}
                        lookup={lookup}
                        own={own}
                        label={riotName(p)}
                      >
                        {score} ·{' '}
                        <span className={rankTone(impact.rank)}>{ordinal(impact.rank)}</span>
                      </PlayerImpact>
                    ) : (
                      '–'
                    )}
                  </span>
                </td>
                <td className={cn(NOT_PHONE, 'px-1 text-right')}>
                  {impact ? (
                    <PlayerImpact
                      p={p}
                      impact={impact}
                      game={game}
                      lookup={lookup}
                      own={own}
                      label={riotName(p)}
                      className="ml-auto flex flex-col items-end whitespace-nowrap"
                    >
                      {score}
                      <span className={cn('text-[10px]', rankTone(impact.rank))}>
                        {ordinal(impact.rank)}
                      </span>
                    </PlayerImpact>
                  ) : (
                    <span className="text-muted-foreground">–</span>
                  )}
                </td>
                <td className={cn(NOT_PHONE, 'pr-1 pl-3')}>
                  <Meter
                    value={p.damageToChampions}
                    max={maxDamage}
                    aria-label={`Damage to champions of ${riotName(p)}`}
                    format={{ style: 'decimal' }}
                    className="flex flex-col gap-0.5"
                  >
                    <span className="tabular-nums">{p.damageToChampions.toLocaleString()}</span>
                    <MeterTrack className="h-1.5 w-full bg-secondary">
                      <MeterIndicator className={cn('h-full w-(--meter-value)', team.bar)} />
                    </MeterTrack>
                  </Meter>
                </td>
                <td className={cn(WIDE_ONLY, 'px-1 text-right tabular-nums')}>
                  {thousands(p.goldEarned)}
                </td>
                <td className="px-1 text-right whitespace-nowrap tabular-nums">
                  <span className="block">{p.cs}</span>
                  <span className="block text-[10px] text-muted-foreground">
                    {csPerMinute(p.cs, game.durationS)}/m
                  </span>
                </td>
                <td className={cn(WIDE_ONLY, 'px-1 text-right')}>
                  <Tooltip>
                    <TooltipTrigger
                      aria-label={visionLabel(p)}
                      className="ml-auto flex flex-col items-end whitespace-nowrap tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring"
                    >
                      <span>{p.visionScore}</span>
                      <span className="text-[10px] text-muted-foreground">
                        {p.wardsPlaced}/{p.controlWardsPlaced}/{p.wardsKilled}
                      </span>
                    </TooltipTrigger>
                    <TooltipContent>
                      Vision score · wards placed / control wards placed / wards destroyed
                    </TooltipContent>
                  </Tooltip>
                </td>
                <td className="py-1 pr-1 pl-2">
                  <Items
                    items={p.items}
                    lookup={lookup}
                    size={20}
                    className="grid-cols-4 @min-[720px]:grid-cols-7"
                  />
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/** Both teams' kills and gold as two-colour bars, blue left, red right. */
function TeamTotals({ game }: { game: HistoryGame }) {
  const sums = TEAMS.map((team) => {
    const players = game.participants.filter((p) => p.teamId === team.id);
    return {
      kills: players.reduce((sum, p) => sum + p.kills, 0),
      gold: players.reduce((sum, p) => sum + p.goldEarned, 0),
    };
  });
  const [blue, red] = sums as [(typeof sums)[number], (typeof sums)[number]];
  const rows = [
    { label: 'Total kills', blue: blue.kills, red: red.kills, text: String },
    { label: 'Total gold', blue: blue.gold, red: red.gold, text: thousands },
  ];
  return (
    <div className="flex flex-col gap-1 px-1 @min-[1320px]:order-last @min-[1320px]:col-span-2">
      {rows.map((row) => {
        const total = row.blue + row.red;
        const share = total > 0 ? (row.blue / total) * 100 : 50;
        return (
          <div
            key={row.label}
            className="relative flex h-4 items-center overflow-hidden text-[10px] font-semibold tabular-nums"
          >
            <span className={cn('h-full', TEAMS[0].bar)} style={{ width: `${share}%` }} />
            <span className={cn('h-full flex-1', TEAMS[1].bar)} />
            <span className="absolute inset-0 flex items-center justify-between px-2 text-[#0f1519]">
              <span>{row.text(row.blue)}</span>
              <span className="tracking-wide uppercase">{row.label}</span>
              <span>{row.text(row.red)}</span>
            </span>
          </div>
        );
      })}
    </div>
  );
}

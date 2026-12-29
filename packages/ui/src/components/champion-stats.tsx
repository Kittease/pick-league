'use client';

import {
  type HistoryPlayer,
  type HistoryQueue,
  type HistorySync,
  POSITIONS,
  type Position,
} from '@pick-league/shared';
import { FilterSelect } from '@pick-league/ui/components/filter-select';
import { GameIcon } from '@pick-league/ui/components/game-icon';
import { Fetching } from '@pick-league/ui/components/history-fetching';
import { ImpactPopover, ImpactRadar } from '@pick-league/ui/components/impact-radar';
import { Notice } from '@pick-league/ui/components/notice';
import {
  SegmentedControl,
  SegmentedControlItem,
} from '@pick-league/ui/components/segmented-control';
import { Tooltip, TooltipContent, TooltipTrigger } from '@pick-league/ui/components/ui/tooltip';
import { useApiCall } from '@pick-league/ui/hooks/use-api-call';
import {
  type ChampionSortKey,
  type ChampionStats,
  type ChampionStatsFilters,
  championStats,
  type ImpactAverage,
  impactProfile,
  seasonsOf,
  sortChampionStats,
} from '@pick-league/ui/lib/champion-stats';
import type { PickLeagueData } from '@pick-league/ui/lib/data';
import { compact, ROLE_LABEL } from '@pick-league/ui/lib/format';
import { impactToneClass, profileSentence } from '@pick-league/ui/lib/impact';
import { kdaRatio, kdaTone, signedLp, winRateText } from '@pick-league/ui/lib/ranked-history';
import type { StaticLookup } from '@pick-league/ui/lib/static-lookup';
import { cn } from '@pick-league/ui/lib/utils';
import { Button as ButtonPrimitive } from '@ui-sdk/react/button';
import { ArrowDownIcon, ArrowUpIcon, EyeIcon, EyeOffIcon } from 'lucide-react';
import { type ReactNode, useEffect, useMemo, useRef, useState } from 'react';

/*
 * The champion stats of the ranked history: one row per champion the player had in the games of
 * the queue, lane and season chosen. Every game comes in one answer; the filters sum it here.
 */

type Lane = Position | 'ALL';
type Sort = { key: ChampionSortKey; desc: boolean };

/** Not the bare year: an object lists integer keys in ascending order, and the newest goes first. */
const seasonKey = (season: number) => `s${season}`;

/** The control ward's item: its icon stands for those bought. */
const CONTROL_WARD = 2055;

/** Fewer games with a score than this say little of a player: no profile. */
const PROFILE_GAMES = 5;

/**
 * One grid for the header and every row, by the width of the view: eight columns; two lines of
 * five from 560 px (champion over two, win rate, LP, impact; then mastery, KDA over two, farm,
 * vision); three lines on a phone (champion, mastery; win rate, LP, impact; KDA, farm, vision).
 */
const GRID = cn(
  'grid grid-cols-12 items-center gap-x-1.5 gap-y-2 px-3',
  '@min-[560px]/champions:grid-cols-[minmax(56px,0.6fr)_minmax(0,1fr)_minmax(64px,0.9fr)_minmax(152px,1.2fr)_minmax(122px,1fr)] @min-[560px]/champions:gap-x-3',
  '@min-[800px]/champions:grid-cols-[minmax(116px,1.5fr)_50px_minmax(68px,0.7fr)_minmax(152px,1.2fr)_minmax(64px,0.7fr)_minmax(86px,1fr)_minmax(58px,0.7fr)_minmax(122px,1fr)] @min-[800px]/champions:gap-x-1.5 @min-[880px]/champions:gap-x-3',
);
/** On the second line of the two-line layout. */
const SECOND = '@min-[560px]/champions:order-1 @min-[800px]/champions:order-none';
const ONE = '@min-[560px]/champions:col-span-1';
const CELL = {
  champion: 'col-span-9 @min-[560px]/champions:col-span-2 @min-[800px]/champions:col-span-1',
  mastery: `col-span-3 ${ONE} ${SECOND}`,
  winRate: `col-span-4 ${ONE}`,
  lp: `col-span-4 ${ONE}`,
  impact: `col-span-4 ${ONE}`,
  kda: `col-span-4 @min-[560px]/champions:col-span-2 @min-[800px]/champions:col-span-1 ${SECOND}`,
  farm: `col-span-3 ${ONE} ${SECOND}`,
  vision: `col-span-5 ${ONE} ${SECOND}`,
} as const;

const COLUMNS: {
  cell: keyof typeof CELL;
  sorts: { key: ChampionSortKey; label: string; title: string }[];
}[] = [
  {
    cell: 'champion',
    sorts: [
      { key: 'name', label: 'Champion', title: 'Sort by name' },
      { key: 'games', label: 'Games', title: 'Sort by games played' },
    ],
  },
  {
    cell: 'mastery',
    sorts: [{ key: 'mastery', label: 'Mastery', title: 'Mastery level and points' }],
  },
  {
    cell: 'winRate',
    sorts: [
      {
        key: 'winRate',
        label: 'Win rate',
        title:
          'Sorted with 10 even games added to each record, so that a short streak is not first',
      },
    ],
  },
  { cell: 'lp', sorts: [{ key: 'lp', label: 'LP', title: 'LP won or lost, and its trend' }] },
  {
    cell: 'impact',
    sorts: [
      { key: 'impact', label: 'Impact', title: 'Average impact score; in wins and in losses' },
    ],
  },
  {
    cell: 'kda',
    sorts: [
      { key: 'kda', label: 'KDA', title: 'KDA, kill participation; kills / deaths / assists' },
    ],
  },
  {
    cell: 'farm',
    sorts: [
      { key: 'cs', label: 'CS', title: 'CS per minute' },
      { key: 'gold', label: 'Gold', title: 'Gold per minute' },
    ],
  },
  {
    cell: 'vision',
    sorts: [
      {
        key: 'vision',
        label: 'Vision',
        title: 'Vision score; wards placed, destroyed and control wards bought, per game',
      },
    ],
  },
];

export function ChampionStatsView({
  api,
  player,
  queue,
  lookup,
  dataKey,
  fetching,
  unregistered,
  onSync,
  own,
}: {
  api: PickLeagueData;
  player: HistoryPlayer;
  queue: HistoryQueue;
  lookup: StaticLookup | null;
  dataKey: string;
  /** A registration or a sync is under way: games may still come. */
  fetching: boolean;
  /** Said when the server does not know the player. */
  unregistered: string;
  onSync: (sync: HistorySync) => void;
  own: boolean;
}) {
  const getChampions = api.getRankedHistoryChampions;
  const { result, retry } = useApiCall(
    player,
    (p: HistoryPlayer) =>
      getChampions
        ? getChampions(p)
        : Promise.resolve({ ok: false as const, code: null, message: 'Not available here yet' }),
    dataKey,
    true,
  );
  const [lane, setLane] = useState<Lane>('ALL');
  /** Null until chosen: the newest season with games. */
  const [chosenSeason, setSeason] = useState<string | null>(null);
  const [sort, setSort] = useState<Sort>({ key: 'winRate', desc: true });

  const sync = result.status === 'ok' ? result.data.sync : null;
  const report = useRef(onSync);
  report.current = onSync;
  useEffect(() => {
    if (sync) report.current(sync);
  }, [sync]);

  const data = result.status === 'ok' || result.status === 'loading' ? result.data : null;
  const seasons = useMemo(() => (data ? seasonsOf(data.games) : []), [data]);
  const season = chosenSeason ?? (seasons[0] === undefined ? 'all' : seasonKey(seasons[0]));
  const year = seasons.find((s) => seasonKey(s) === season) ?? null;
  const filters = useMemo<ChampionStatsFilters>(
    () => ({ queue, position: lane === 'ALL' ? null : lane, season: year }),
    [queue, lane, year],
  );
  const rows = useMemo(() => {
    const nameOf = (id: number) => lookup?.champion(id)?.name ?? `Champion ${id}`;
    const stats = championStats(data?.games ?? [], data?.masteries ?? null, filters);
    return sortChampionStats(stats, sort, nameOf);
  }, [data, lookup, filters, sort]);
  const profile = useMemo(() => impactProfile(data?.games ?? [], filters), [data, filters]);

  if (!data) {
    if (result.status === 'error' && result.code !== 'NOT_FOUND') {
      return (
        <Notice
          tone="bad"
          title="Champion stats unavailable"
          message={result.message}
          action={{ label: 'Retry', onClick: retry }}
          className="m-0"
        />
      );
    }
    if (result.status === 'error' && !fetching) return <Message>{unregistered}</Message>;
    return <Fetching label={own ? 'Fetching your ranked games…' : 'Fetching the ranked games…'} />;
  }

  const games = rows.reduce((n, r) => n + r.games, 0);
  return (
    <div className="@container/champions flex min-w-0 flex-col gap-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SegmentedControl<Lane>
          aria-label="Lane"
          value={lane}
          onValueChange={(next) => {
            if (next !== null) setLane(next);
          }}
          className="gap-0"
        >
          <SegmentedControlItem
            value="ALL"
            className="px-1.5 tracking-wider @min-[560px]/champions:px-2 @min-[560px]/champions:tracking-widest"
          >
            All lanes
          </SegmentedControlItem>
          {POSITIONS.map((p) => (
            <SegmentedControlItem
              key={p}
              value={p}
              className="px-1.5 tracking-wider @min-[560px]/champions:px-2 @min-[560px]/champions:tracking-widest"
            >
              {ROLE_LABEL[p]}
            </SegmentedControlItem>
          ))}
        </SegmentedControl>
        {seasons.length > 0 && (
          <FilterSelect
            label="Season"
            value={season}
            labels={{
              ...Object.fromEntries(seasons.map((s) => [seasonKey(s), `Season ${s}`])),
              all: 'All seasons',
            }}
            onChange={setSeason}
          />
        )}
      </div>
      {rows.length === 0 ? (
        fetching || data.sync.state === 'season' ? (
          <Fetching label={own ? 'Fetching your ranked games…' : 'Fetching the ranked games…'} />
        ) : (
          <Message>
            {data.games.length === 0
              ? 'Champion stats appear here after the next ranked game.'
              : 'No ranked game matches these filters.'}
          </Message>
        )
      ) : (
        <>
          <ImpactProfile
            profile={profile}
            name={own ? 'You' : player.gameName}
            // The scores come with the games' own reading, after the games themselves.
            reading={(fetching || data.sync.state !== 'done') && !data.games.some((g) => g.impact)}
          />
          <table
            aria-label="Champion stats"
            className="block min-w-0 border border-border bg-card text-xs tabular-nums"
          >
            <thead className="block">
              <tr
                className={cn(
                  GRID,
                  'border-b border-border py-1.5 text-[10px] font-semibold tracking-wider text-muted-foreground uppercase',
                )}
              >
                {COLUMNS.map((c) => (
                  <HeaderCell key={c.cell} column={c} sort={sort} onSort={setSort} />
                ))}
              </tr>
            </thead>
            <tbody className="block divide-y divide-border">
              {rows.map((s) => (
                <ChampionRow key={s.championId} stats={s} lookup={lookup} />
              ))}
            </tbody>
          </table>
          <p className="text-[11px] text-muted-foreground">
            {rows.length} {rows.length === 1 ? 'champion' : 'champions'} over {games}{' '}
            {games === 1 ? 'game' : 'games'}, remakes left out.
            {sort.key === 'winRate' &&
              ' The win rate order adds 10 even games to each record, so a short streak does not come first.'}
          </p>
        </>
      )}
    </div>
  );
}

/** `W 59 · L 38`: the average impact in wins and in losses, a side without games left out. */
function resultsText({ inWins, inLosses }: ImpactAverage): string {
  return [
    ...(inWins === null ? [] : [`W ${Math.round(inWins)}`]),
    ...(inLosses === null ? [] : [`L ${Math.round(inLosses)}`]),
  ].join(' · ');
}

const opponentsOf = (impact: ImpactAverage) =>
  impact.opponentAxes && { label: 'Lane opponents', axes: impact.opponentAxes };

/** The player's average impact over the games shown, axis by axis against their lane opponents. */
function ImpactProfile({
  profile,
  name,
  reading,
}: {
  profile: ImpactAverage | null;
  name: string;
  /** No game has a score yet, and some may still come. */
  reading: boolean;
}) {
  if (!profile && reading) return <Fetching label="Fetching the impact scores…" />;
  if (!profile || profile.games < PROFILE_GAMES) {
    return (
      <p className="border border-border bg-card px-3 py-2 text-xs text-muted-foreground">
        Not enough scored games yet ({profile?.games ?? 0})
      </p>
    );
  }
  const sentence = profileSentence(profile.axes, profile.opponentAxes);
  return (
    <section aria-label="Impact profile" className="border border-border bg-card p-3">
      <ImpactRadar
        main={{ label: name, axes: profile.axes }}
        reference={opponentsOf(profile)}
        size={220}
        className="justify-center @min-[560px]/champions:flex-row @min-[560px]/champions:gap-6"
        heading={
          <p className="flex items-baseline gap-2 text-xs text-muted-foreground tabular-nums">
            <span className="text-sm font-medium text-foreground">Impact</span>
            <span
              className={cn('text-2xl leading-7 font-semibold', impactToneClass(profile.average))}
            >
              {Math.round(profile.average)}
            </span>
            <span>over {profile.games} games</span>
            <span title="Average in wins and in losses" className="ml-auto">
              {resultsText(profile)}
            </span>
          </p>
        }
        note={sentence && <p className="text-xs">{sentence}</p>}
      />
    </section>
  );
}

function Message({ children }: { children: ReactNode }) {
  return (
    <p className="border border-border bg-card p-6 text-center text-sm text-muted-foreground">
      {children}
    </p>
  );
}

function HeaderCell({
  column,
  sort,
  onSort,
}: {
  column: (typeof COLUMNS)[number];
  sort: Sort;
  onSort: (sort: Sort) => void;
}) {
  const sorted = column.sorts.some((s) => s.key === sort.key);
  const Arrow = sort.desc ? ArrowDownIcon : ArrowUpIcon;
  return (
    <th
      scope="col"
      aria-sort={sorted ? (sort.desc ? 'descending' : 'ascending') : undefined}
      className={cn('flex min-w-0 items-center gap-2 text-left', CELL[column.cell])}
    >
      {column.sorts.map((s) => {
        const active = s.key === sort.key;
        return (
          <ButtonPrimitive
            key={s.key}
            title={s.title}
            onClick={() => onSort({ key: s.key, desc: active ? !sort.desc : s.key !== 'name' })}
            className={cn(
              'flex items-center gap-0.5 whitespace-nowrap uppercase outline-none hover:text-foreground focus-visible:text-foreground focus-visible:underline',
              active && 'text-foreground',
            )}
          >
            {s.label}
            {active && <Arrow aria-hidden="true" className="size-3 shrink-0" />}
          </ButtonPrimitive>
        );
      })}
    </th>
  );
}

const KDA_TONE = { great: 'text-gold', good: 'text-up', plain: 'text-foreground' } as const;
const perGame = (total: number, games: number) => (total / games).toFixed(1);

/** A figure over its detail: every cell but the champion's. */
function Figure({
  value,
  detail,
  className,
}: {
  value: ReactNode;
  detail: ReactNode;
  className?: string | undefined;
}) {
  return (
    <span className="flex min-w-0 flex-col gap-0.5">
      <span className={cn('text-[13px] leading-tight font-semibold', className)}>{value}</span>
      <span className="text-[11px] leading-tight whitespace-nowrap text-muted-foreground">
        {detail}
      </span>
    </span>
  );
}

function ChampionRow({ stats: s, lookup }: { stats: ChampionStats; lookup: StaticLookup | null }) {
  const champion = lookup?.champion(s.championId);
  const name = champion?.name ?? `Champion ${s.championId}`;
  return (
    <tr className={cn(GRID, 'py-2')}>
      <th
        scope="row"
        className={cn('flex min-w-0 items-center gap-2.5 text-left font-normal', CELL.champion)}
      >
        <span aria-hidden="true" className="contents">
          <GameIcon src={champion?.iconUrl} alt={name} size={36} />
        </span>
        <span className="flex min-w-0 flex-col leading-tight">
          <span className="truncate text-sm font-medium">{name}</span>
          <span className="truncate text-[11px] text-muted-foreground">
            {s.games} {s.games === 1 ? 'game' : 'games'}
            {s.position && ` · ${ROLE_LABEL[s.position]}`}
          </span>
        </span>
      </th>
      <td className={CELL.mastery}>
        {s.mastery ? (
          <Figure value={`Lv ${s.mastery.level}`} detail={compact(s.mastery.points)} />
        ) : (
          <Unknown />
        )}
      </td>
      <td className={CELL.winRate}>
        <div className="flex max-w-32 flex-col gap-1">
          <Figure
            value={winRateText(s.wins, s.losses)}
            detail={`${s.wins}W ${s.losses}L`}
            className={s.wins > s.losses ? 'text-up' : s.wins < s.losses ? 'text-down' : undefined}
          />
          <span aria-hidden="true" className="flex h-1 w-full overflow-hidden bg-secondary">
            <span className="bg-up" style={{ width: `${(s.wins / s.games) * 100}%` }} />
          </span>
        </div>
      </td>
      <td className={CELL.lp}>
        <LpCell stats={s} />
      </td>
      <td className={CELL.impact}>
        {s.impact ? (
          <ImpactPopover
            label={`Impact ${Math.round(s.impact.average)} on ${name}: details`}
            title={`Impact ${Math.round(s.impact.average)} over ${s.impact.games} ${s.impact.games === 1 ? 'game' : 'games'}`}
            main={{ label: name, axes: s.impact.axes }}
            reference={opponentsOf(s.impact)}
            className="flex flex-col gap-0.5 text-left leading-tight"
          >
            <span className={cn('text-[13px] font-semibold', impactToneClass(s.impact.average))}>
              {Math.round(s.impact.average)}
            </span>
            <span className="text-[10px] whitespace-nowrap text-muted-foreground">
              {resultsText(s.impact)}
            </span>
          </ImpactPopover>
        ) : (
          <Unknown />
        )}
      </td>
      <td className={CELL.kda}>
        <Figure
          value={
            <>
              <span className={KDA_TONE[kdaTone(s.kills, s.deaths, s.assists)]}>
                {kdaRatio(s.kills, s.deaths, s.assists)}
              </span>
              <span
                title="Kill participation"
                className="ml-1.5 text-[11px] font-normal text-muted-foreground"
              >
                {Math.round(s.killParticipation * 100)}% KP
              </span>
            </>
          }
          detail={
            <span title="Kills / deaths / assists per game">
              {perGame(s.kills, s.games)} / {perGame(s.deaths, s.games)} /{' '}
              {perGame(s.assists, s.games)}
            </span>
          }
        />
      </td>
      <td className={CELL.farm}>
        <Figure
          value={<span title="CS per minute">{s.csPerMinute.toFixed(1)} CS/m</span>}
          detail={<span title="Gold per minute">{Math.round(s.goldPerMinute)} g/m</span>}
        />
      </td>
      <td className={CELL.vision}>
        <Figure
          value={<span title="Vision score per game">{s.visionScore.toFixed(1)}</span>}
          detail={
            <span className="flex items-center gap-1.5 @min-[560px]/champions:gap-2">
              <Ward
                label="Wards placed per game"
                icon={<EyeIcon aria-hidden="true" className="size-3" />}
                value={s.wardsPlaced}
              />
              <Ward
                label="Wards destroyed per game"
                icon={<EyeOffIcon aria-hidden="true" className="size-3" />}
                value={s.wardsKilled}
              />
              <Ward
                label="Control wards bought per game"
                icon={
                  <span aria-hidden="true" className="contents">
                    <GameIcon src={lookup?.item(CONTROL_WARD)?.iconUrl} alt="" size={13} />
                  </span>
                }
                value={s.controlWardsBought}
              />
            </span>
          }
        />
      </td>
    </tr>
  );
}

function Unknown() {
  return <span className="text-muted-foreground">–</span>;
}

function Ward({ label, icon, value }: { label: string; icon: ReactNode; value: number | null }) {
  return (
    <span title={label} className="flex items-center gap-1">
      {icon}
      <span className="sr-only">{label}</span>
      {value === null ? '–' : value.toFixed(1)}
    </span>
  );
}

function LpCell({ stats: s }: { stats: ChampionStats }) {
  if (!s.lp) {
    return (
      <Tooltip>
        <TooltipTrigger className="cursor-default text-muted-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring">
          –
        </TooltipTrigger>
        <TooltipContent>
          PickLeague did not see the rank right before and after these games
        </TooltipContent>
      </Tooltip>
    );
  }
  const { delta, games, trend } = s.lp;
  const tone = delta > 0 ? 'text-up' : delta < 0 ? 'text-down' : 'text-foreground';
  return (
    <Tooltip>
      <TooltipTrigger className="flex w-full min-w-0 cursor-default items-center gap-2 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring">
        {/* As wide on every row: the trends line up. */}
        <span className="w-22 shrink-0">
          <Figure
            value={signedLp(delta)}
            detail={games === s.games ? 'every game' : `${games} of ${s.games} games`}
            className={cn('whitespace-nowrap', tone)}
          />
        </span>
        <Sparkline trend={trend} className={tone} />
      </TooltipTrigger>
      <TooltipContent>
        {signedLp(delta)} over {games} of {s.games} {s.games === 1 ? 'game' : 'games'}; highest{' '}
        {signedLp(Math.max(...trend))}, lowest {signedLp(Math.min(...trend))}. Games PickLeague did
        not see the rank around are left out.
      </TooltipContent>
    </Tooltip>
  );
}

const SPARK = { width: 56, height: 26, pad: 3 } as const;

/** The running LP total from 0 (dashed), in the colour of where it stands. Said in the tooltip. */
function Sparkline({ trend, className }: { trend: readonly number[]; className: string }) {
  const min = Math.min(...trend);
  const span = Math.max(...trend) - min || 1;
  const x = (i: number) =>
    SPARK.pad + (i / Math.max(trend.length - 1, 1)) * (SPARK.width - 2 * SPARK.pad);
  const y = (v: number) => SPARK.pad + (1 - (v - min) / span) * (SPARK.height - 2 * SPARK.pad);
  return (
    <svg
      aria-hidden="true"
      viewBox={`0 0 ${SPARK.width} ${SPARK.height}`}
      width={SPARK.width}
      height={SPARK.height}
      className={cn('shrink-0', className)}
    >
      <line
        x1={0}
        x2={SPARK.width}
        y1={y(0)}
        y2={y(0)}
        className="stroke-muted-foreground/40"
        strokeDasharray="2 2"
      />
      <polyline
        points={trend.map((v, i) => `${x(i)},${y(v)}`).join(' ')}
        fill="none"
        className="stroke-current"
        strokeWidth={1.5}
        strokeLinejoin="round"
        strokeLinecap="round"
      />
      <circle cx={x(trend.length - 1)} cy={y(trend.at(-1) ?? 0)} r={2} className="fill-current" />
    </svg>
  );
}

import { ChampionIcon } from '@pick-league/ui/components/game-icon';
import { ROLE_LABEL } from '@pick-league/ui/lib/format';
import { RANKED_EMBLEMS } from '@pick-league/ui/lib/ranked-emblems';
import { cn } from '@pick-league/ui/lib/utils';
import { Meter, MeterIndicator, MeterTrack } from '@ui-sdk/react/meter';
import type { AppState } from '../../../core/app-state.ts';
import type { ChampSelectView, SelectPlayerView } from '../../../core/champ-select.ts';
import { type LobbyEntry, RANK_QUEUE_NAME, rankName } from '../../../core/lobby-info.ts';
import type { StaticLookup } from '../hooks/use-app';

interface Team {
  key: string;
  label: string;
  note: string | null;
  tone: string;
  players: SelectPlayerView[];
}

/** Blue side first, whichever side the user is on; without a side, the user's team first. */
function teamsOf(view: ChampSelectView): Team[] {
  const mine = [...view.allies, view.me].sort((a, b) => a.cellId - b.cellId);
  const ours = { players: mine, note: view.side ? 'Your team' : null };
  const theirs = { players: view.enemies, note: view.side ? 'Enemy team' : null };
  if (!view.side) {
    return [
      { key: 'ours', label: 'Your team', tone: 'text-up', ...ours },
      { key: 'theirs', label: 'Enemy team', tone: 'text-down', ...theirs },
    ];
  }
  const blue = view.side === 'blue' ? ours : theirs;
  const red = view.side === 'blue' ? theirs : ours;
  return [
    { key: 'blue', label: 'Blue team', tone: 'text-[#5ba4e5]', ...blue },
    { key: 'red', label: 'Red team', tone: 'text-[#e2555f]', ...red },
  ];
}

/** The game's ranked queue, from the first player whose rank was read. */
function queueName(lobby: AppState['lobby']): string | null {
  for (const entry of Object.values(lobby ?? {})) {
    if (entry.status === 'done' && entry.info.rank) return RANK_QUEUE_NAME[entry.info.rank.queue];
  }
  return null;
}

/**
 * The game in progress as two tables, what the board shows with room to read it: champion and
 * role, Riot ID, rank with its emblem, season record with its win rate, mastery points. Only
 * what `AppState.lobby` holds: nothing about a hidden player.
 */
export function LobbyPanel({
  view,
  lobby,
  lookup,
  gameOver,
}: {
  view: ChampSelectView;
  lobby: AppState['lobby'];
  lookup: StaticLookup | null;
  gameOver: boolean;
}) {
  const queue = queueName(lobby);
  return (
    <div className="@container/lobby flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-x-hidden overflow-y-auto p-3">
      <div className="flex items-baseline gap-2 px-1">
        <h2 className="text-[10px] font-semibold tracking-[0.18em] uppercase">Lobby</h2>
        {queue && <span className="text-xs text-muted-foreground">{queue}</span>}
        {gameOver && (
          <span className="ml-auto text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
            Game over
          </span>
        )}
      </div>
      <div className="grid min-w-0 gap-4 @min-[1400px]/lobby:grid-cols-2">
        {teamsOf(view).map((team) => (
          <TeamTable
            key={team.key}
            team={team}
            lobby={lobby}
            lookup={lookup}
            meCell={view.me.cellId}
          />
        ))}
      </div>
    </div>
  );
}

/*
 * Fixed tracks, the same in both tables so their columns line up. Each table is its own
 * container: from 680 px the champion's name and role and the mastery points show.
 */
const WIDE_ONLY = 'hidden @min-[680px]:table-cell';

function TeamTable({
  team,
  lobby,
  lookup,
  meCell,
}: {
  team: Team;
  lobby: AppState['lobby'];
  lookup: StaticLookup | null;
  meCell: number;
}) {
  const th = 'px-1.5 pb-1 text-[10px] font-normal tracking-wide text-muted-foreground uppercase';
  return (
    <div className="@container min-w-0">
      <table aria-label={team.label} className="w-full table-fixed border-collapse text-xs">
        <caption className="px-1.5 pb-1 text-left">
          <span className={cn('text-[10px] font-semibold tracking-[0.18em] uppercase', team.tone)}>
            {team.label}
          </span>
          {team.note && <span className="ml-2 text-[11px] text-muted-foreground">{team.note}</span>}
        </caption>
        <colgroup>
          <col className="w-12 @min-[680px]:w-[150px]" />
          <col />
          <col className="w-[136px]" />
          <col className="w-[136px]" />
          <col className="hidden w-[88px] @min-[680px]:table-column" />
        </colgroup>
        <thead>
          <tr>
            <th className={cn(th, 'text-left')}>
              {/* The narrow column holds only the icon: the header would run into the next one. */}
              <span className="sr-only @min-[680px]:not-sr-only">Champion</span>
            </th>
            <th className={cn(th, 'text-left')}>Player</th>
            <th className={cn(th, 'text-left')}>Rank</th>
            <th className={cn(th, 'text-left')}>Season</th>
            <th className={cn(th, WIDE_ONLY, 'text-right')}>Mastery</th>
          </tr>
        </thead>
        <tbody>
          {team.players.map((p) => (
            <PlayerRow
              key={p.cellId}
              player={p}
              entry={lobby?.[p.cellId]}
              lookup={lookup}
              me={p.cellId === meCell}
            />
          ))}
        </tbody>
      </table>
    </div>
  );
}

function PlayerRow({
  player,
  entry,
  lookup,
  me,
}: {
  player: SelectPlayerView;
  entry: LobbyEntry | undefined;
  lookup: StaticLookup | null;
  me: boolean;
}) {
  const champ = player.championId ? lookup?.champion(player.championId) : undefined;
  const champName = champ?.name ?? (player.championId ? `#${player.championId}` : 'Champion');
  const known = entry?.status === 'done' ? entry : null;
  const role = player.role ? ROLE_LABEL[player.role] : 'Role unknown';
  const muted = 'text-muted-foreground';
  return (
    <tr
      className={cn(
        'h-12 border-t border-border/60',
        me && 'bg-primary/10 shadow-[inset_2px_0_0_var(--primary)]',
      )}
    >
      <td className="px-1.5">
        <span className="flex min-w-0 items-center gap-2">
          <ChampionIcon
            src={champ?.iconUrl}
            name={champName}
            size={32}
            mastery={known?.info.mastery}
            masteryOwner={me ? 'You' : null}
          />
          <span className="hidden min-w-0 flex-col leading-tight @min-[680px]:flex">
            <span className="truncate">{champName}</span>
            <span className="truncate text-[10px] tracking-wider text-muted-foreground uppercase">
              {role}
            </span>
          </span>
        </span>
      </td>
      <td className="px-1.5">
        {known ? (
          <span className={cn('block truncate', me && 'font-semibold')}>
            {known.info.riotId.gameName}
            {known.info.riotId.tagLine && (
              <span className="font-normal text-muted-foreground">
                #{known.info.riotId.tagLine}
              </span>
            )}
          </span>
        ) : (
          <span className={muted}>
            {entry?.status === 'hidden' ? 'Hidden' : entry?.status === 'loading' ? '…' : '—'}
          </span>
        )}
      </td>
      <td className="px-1.5">{known && <RankCell entry={known} />}</td>
      <td className="px-1.5">{known && <RecordCell entry={known} />}</td>
      <td className={cn(WIDE_ONLY, 'px-1.5 text-right whitespace-nowrap tabular-nums')}>
        {known?.info.mastery ? (
          <span className="flex flex-col items-end leading-tight">
            <span>{known.info.mastery.points.toLocaleString('en-US')}</span>
            <span className="text-[10px] text-muted-foreground">
              Level {known.info.mastery.level}
            </span>
          </span>
        ) : (
          known && <span className={muted}>—</span>
        )}
      </td>
    </tr>
  );
}

type Known = Extract<LobbyEntry, { status: 'done' }>;

function RankCell({ entry }: { entry: Known }) {
  const rank = entry.info.rank;
  if (!rank) return <span className="text-muted-foreground">—</span>;
  const record = rank.record;
  return (
    <span className="flex min-w-0 items-center gap-1.5 whitespace-nowrap">
      {record ? (
        <img
          src={RANKED_EMBLEMS[record.tier]}
          alt=""
          aria-hidden="true"
          className="size-7 shrink-0 object-contain"
        />
      ) : (
        <span
          aria-hidden="true"
          className="grid size-7 shrink-0 place-items-center text-muted-foreground"
        >
          –
        </span>
      )}
      {record ? (
        <span className="flex min-w-0 flex-col leading-tight">
          <span className="truncate">{rankName(record)}</span>
          <span className="text-[10px] text-muted-foreground tabular-nums">{record.lp} LP</span>
        </span>
      ) : (
        <span className="text-muted-foreground">Unranked</span>
      )}
    </span>
  );
}

function RecordCell({ entry }: { entry: Known }) {
  const record = entry.info.rank?.record ?? null;
  if (!record || record.losses === null) {
    // The client's rank has no losses: the server's record may still come.
    return (
      <span className={entry.serverPending ? 'text-muted-foreground/70' : 'text-muted-foreground'}>
        {entry.serverPending ? '…' : '—'}
      </span>
    );
  }
  const games = record.wins + record.losses;
  const rate = games > 0 ? Math.round((record.wins / games) * 100) : 0;
  return (
    <span className="flex flex-col gap-0.5 whitespace-nowrap tabular-nums">
      <span>
        {record.wins}W <span className="text-muted-foreground">{record.losses}L</span>
      </span>
      <Meter
        value={rate}
        max={100}
        aria-label={`Season win rate of ${entry.info.riotId.gameName}`}
        className="flex items-center gap-1.5"
      >
        <MeterTrack className="h-1 w-16 bg-down/40">
          <MeterIndicator className="h-full w-(--meter-value) bg-up" />
        </MeterTrack>
        <span className={cn('text-[10px]', rate >= 50 ? 'text-up' : 'text-muted-foreground')}>
          {rate}%
        </span>
      </Meter>
    </span>
  );
}

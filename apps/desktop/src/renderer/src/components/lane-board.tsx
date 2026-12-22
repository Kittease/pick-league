import type { Position } from '@pick-league/shared';
import { ChampionIcon } from '@pick-league/ui/components/game-icon';
import { ROLE_LABEL } from '@pick-league/ui/lib/format';
import { RANKED_EMBLEMS } from '@pick-league/ui/lib/ranked-emblems';
import { cn } from '@pick-league/ui/lib/utils';
import { announce, bindDrag, dragThreshold } from '@ui-sdk/core';
import { Meter, MeterIndicator, MeterTrack } from '@ui-sdk/react/meter';
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import type { AppState } from '../../../core/app-state.ts';
import type { SelectPlayerView } from '../../../core/champ-select.ts';
import type { LaneRow, LaneTeam } from '../../../core/lanes.ts';
import { type LobbyEntry, rankName } from '../../../core/lobby-info.ts';
import type { StaticLookup } from '../hooks/use-app';

const ROLE_SHORT: Record<Position, string> = {
  TOP: 'Top',
  JUNGLE: 'Jgl',
  MIDDLE: 'Mid',
  BOTTOM: 'Bot',
  UTILITY: 'Sup',
};

/*
 * Fixed tracks, the same in every row: icon · Riot ID over champion · rank · season record. The
 * enemy half is the mirror image (icon on the outer edge), so each row reads as the matchup.
 */
const ALLY_TRACKS = 'grid-cols-[36px_minmax(0,1fr)_96px_64px]';
const ENEMY_TRACKS = 'grid-cols-[64px_96px_minmax(0,1fr)_36px]';

interface Drag {
  team: LaneTeam;
  from: number;
  over: number;
  dy: number;
}

/**
 * The game in progress, 5 vs 5: one row per role, our player on the left, the enemy of that lane
 * on the right. A player dragged onto another row (or moved with Alt+↑/↓ on its champion)
 * swaps with the one there: that is how a wrong enemy role guess is fixed. Only what
 * `AppState.lobby` holds: nothing about a hidden player.
 */
export function LaneBoard({
  rows,
  lobby,
  lookup,
  meCell,
  onSwap,
}: {
  rows: LaneRow[];
  lobby: AppState['lobby'];
  lookup: StaticLookup | null;
  meCell: number;
  onSwap: (team: LaneTeam, from: number, to: number) => void;
}) {
  const list = useRef<HTMLOListElement>(null);
  const [drag, setDrag] = useState<Drag | null>(null);
  const dragRef = useRef<Drag | null>(null);
  const stopDrag = useRef<(() => void) | null>(null);
  const [focusCell, setFocusCell] = useState<number | null>(null);
  const hint = useId();
  // A drag ends with the rows of the render it ends in (an evaluation may land meanwhile).
  const latest = useRef({ rows, onSwap });
  latest.current = { rows, onSwap };

  useEffect(() => () => stopDrag.current?.(), []);
  // After a keyboard swap the player sits in another row: its handle gets the focus back.
  useLayoutEffect(() => {
    if (focusCell === null) return;
    list.current?.querySelector<HTMLElement>(`[data-lane-handle="${focusCell}"]`)?.focus();
    setFocusCell(null);
  }, [focusCell]);

  const champName = (p: SelectPlayerView) =>
    (p.championId && lookup?.champion(p.championId)?.name) ||
    (p.championId ? `#${p.championId}` : 'Champion');

  const swap = (team: LaneTeam, from: number, to: number) => {
    const { rows, onSwap } = latest.current;
    const moved = rows[from]?.[team];
    const target = rows[to];
    if (!moved || !target || from === to) return;
    onSwap(team, from, to);
    const other = target[team];
    announce(
      `${champName(moved)} moved to ${ROLE_LABEL[target.role]}` +
        (other ? `, ${champName(other)} to ${ROLE_LABEL[rows[from]?.role ?? target.role]}` : ''),
    );
  };

  const rowAt = (y: number) => {
    const items = [...(list.current?.children ?? [])];
    for (const [i, li] of items.entries()) {
      const r = li.getBoundingClientRect();
      if (y < r.bottom) return i;
    }
    return Math.max(0, items.length - 1);
  };

  const setDragState = (next: Drag | null) => {
    dragRef.current = next;
    setDrag(next);
  };

  const startDrag = (event: PointerEvent, el: HTMLElement, team: LaneTeam, row: number) => {
    if (event.button !== 0) return;
    const startY = event.clientY;
    stopDrag.current?.();
    stopDrag.current = bindDrag(el, event, {
      threshold: dragThreshold,
      cancelOnEscape: true,
      onStart: () => {
        setDragState({ team, from: row, over: row, dy: 0 });
        return true;
      },
      onMove: ({ y }) => {
        const d = dragRef.current;
        if (d) setDragState({ ...d, dy: y - startY, over: rowAt(y) });
      },
      onEnd: (_event, canceled) => {
        const d = dragRef.current;
        setDragState(null);
        if (d && !canceled) swap(d.team, d.from, d.over);
      },
    });
  };

  const keyDown = (event: React.KeyboardEvent, team: LaneTeam, row: number, cellId: number) => {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    const to = row + (event.key === 'ArrowUp' ? -1 : 1);
    if (to < 0 || to >= rows.length) return;
    swap(team, row, to);
    setFocusCell(cellId);
  };

  return (
    <div className="flex min-w-0 flex-col">
      <p id={hint} className="sr-only">
        Drag a player onto another row, or press Alt with the up or down arrow, to swap the two.
      </p>
      <ol ref={list} aria-label="Lanes" className="flex flex-col">
        {rows.map((row, i) => (
          <li
            key={row.role}
            aria-label={ROLE_LABEL[row.role]}
            className="grid h-12 grid-cols-[minmax(0,1fr)_36px_minmax(0,1fr)] items-stretch border-t border-border/60 first:border-t-0"
          >
            {(['ally', 'enemy'] as const).map((team) => {
              const player = row[team];
              const half = player ? (
                <Half
                  key={player.cellId}
                  team={team}
                  player={player}
                  entry={lobby?.[player.cellId]}
                  champion={champName(player)}
                  iconUrl={
                    player.championId ? lookup?.champion(player.championId)?.iconUrl : undefined
                  }
                  me={player.cellId === meCell}
                  hint={hint}
                  role={row.role}
                  dragged={drag?.team === team && drag.from === i ? drag.dy : null}
                  target={drag?.team === team && drag.over === i && drag.from !== i}
                  onPointerDown={(e, el) => startDrag(e, el, team, i)}
                  onKeyDown={(e) => keyDown(e, team, i, player.cellId)}
                />
              ) : (
                <span key={`${team}-empty`} />
              );
              return team === 'ally'
                ? [
                    half,
                    <span
                      key="role"
                      className="grid place-items-center text-[10px] font-semibold tracking-[0.14em] text-muted-foreground uppercase"
                    >
                      {ROLE_SHORT[row.role]}
                    </span>,
                  ]
                : half;
            })}
          </li>
        ))}
      </ol>
    </div>
  );
}

function Half({
  team,
  player,
  entry,
  champion,
  iconUrl,
  me,
  hint,
  role,
  dragged,
  target,
  onPointerDown,
  onKeyDown,
}: {
  team: LaneTeam;
  player: SelectPlayerView;
  entry: LobbyEntry | undefined;
  champion: string;
  iconUrl: string | undefined;
  me: boolean;
  hint: string;
  role: Position;
  /** Pointer offset while this half is dragged, else null. */
  dragged: number | null;
  /** The dragged half would land here. */
  target: boolean;
  onPointerDown: (event: PointerEvent, el: HTMLElement) => void;
  onKeyDown: (event: React.KeyboardEvent) => void;
}) {
  const enemy = team === 'enemy';
  const known = entry?.status === 'done' ? entry : null;
  const loading = entry?.status === 'loading';
  // The whole half is the drag surface (the handle button is its keyboard alternative), so the
  // pointer is listened to on the element itself.
  const ref = useRef<HTMLDivElement>(null);
  const press = useRef(onPointerDown);
  press.current = onPointerDown;
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const down = (event: PointerEvent) => press.current(event, el);
    // The icons and emblems are images: the browser's own image drag would take the pointer.
    const noImageDrag = (event: DragEvent) => event.preventDefault();
    el.addEventListener('pointerdown', down);
    el.addEventListener('dragstart', noImageDrag);
    return () => {
      el.removeEventListener('pointerdown', down);
      el.removeEventListener('dragstart', noImageDrag);
    };
  }, []);
  return (
    <div
      data-lane-team={team}
      ref={ref}
      style={dragged === null ? undefined : ({ '--drag-y': `${dragged}px` } as React.CSSProperties)}
      className={cn(
        'grid min-w-0 cursor-grab touch-none items-center gap-x-1.5 px-1.5 select-none',
        enemy ? ENEMY_TRACKS : ALLY_TRACKS,
        me && 'bg-primary/10',
        me &&
          (enemy
            ? 'shadow-[inset_-2px_0_0_var(--primary)]'
            : 'shadow-[inset_2px_0_0_var(--primary)]'),
        target && 'bg-accent outline outline-1 -outline-offset-1 outline-primary/60',
        dragged !== null &&
          'relative z-10 translate-y-(--drag-y) cursor-grabbing bg-card shadow-lg outline outline-1 outline-border',
      )}
    >
      <button
        type="button"
        data-lane-handle={player.cellId}
        aria-label={`${champion}, ${ROLE_LABEL[role]}${enemy ? ' (enemy)' : ''}: move to another lane`}
        aria-describedby={hint}
        onKeyDown={onKeyDown}
        className={cn(
          'cursor-grab rounded-none outline-none focus-visible:ring-2 focus-visible:ring-ring',
          enemy && 'order-last',
        )}
      >
        <ChampionIcon
          src={iconUrl}
          name={champion}
          size={32}
          mastery={known ? known.info.mastery : entry?.status === 'hidden' ? entry.mastery : null}
          masteryOwner={me ? 'You' : null}
        />
      </button>
      <span
        className={cn(
          'flex min-w-0 flex-col leading-tight',
          enemy && 'order-3 items-end text-right',
        )}
      >
        {known ? (
          // Only the Riot ID is cut when the column is narrow: the level stays whole after it.
          <span className={cn('flex max-w-full text-[13px]', me && 'font-semibold')}>
            <span className="truncate">
              {known.info.riotId.gameName}
              {known.info.riotId.tagLine && (
                <span className="font-normal text-muted-foreground">
                  #{known.info.riotId.tagLine}
                </span>
              )}
            </span>
            {known.info.level !== null && (
              <span className="shrink-0 font-normal whitespace-pre text-muted-foreground">
                {` (${known.info.level})`}
              </span>
            )}
          </span>
        ) : entry?.status === 'hidden' ? (
          <span className="text-[13px] text-muted-foreground">Hidden</span>
        ) : entry?.status === 'bot' ? (
          <span className="text-[13px] text-muted-foreground">Bot</span>
        ) : loading ? (
          <Bar className="my-[3px] h-2.5 w-24" />
        ) : null}
        <span className="max-w-full truncate text-[11px] text-muted-foreground">{champion}</span>
      </span>
      <span className={cn('min-w-0', enemy && 'order-2')}>
        {known ? (
          <RankCell entry={known} mirrored={enemy} />
        ) : (
          loading && <RankBar mirrored={enemy} />
        )}
      </span>
      <span className={cn('min-w-0', enemy && 'order-1')}>
        {known ? (
          <RecordCell entry={known} mirrored={enemy} />
        ) : (
          loading && <RecordBar mirrored={enemy} />
        )}
      </span>
    </div>
  );
}

type Known = Extract<LobbyEntry, { status: 'done' }>;

function Bar({ className }: { className?: string }) {
  return (
    <span
      aria-hidden="true"
      className={cn('block animate-pulse bg-muted-foreground/15', className)}
    />
  );
}

function RankBar({ mirrored }: { mirrored: boolean }) {
  return (
    <span className={cn('flex items-center gap-1.5', mirrored && 'flex-row-reverse')}>
      <Bar className="size-6 shrink-0 rounded-full" />
      <Bar className="h-2.5 w-12" />
    </span>
  );
}

/** Waiting for the server's record: the size of `73W 61L` and its bar. */
function RecordBar({ mirrored }: { mirrored: boolean }) {
  return (
    <span
      role="status"
      aria-label="Season record loading"
      className={cn('flex flex-col gap-1.5', mirrored && 'items-end')}
    >
      <Bar className="h-2.5 w-14" />
      <Bar className="h-1 w-16" />
    </span>
  );
}

function RankCell({ entry, mirrored }: { entry: Known; mirrored: boolean }) {
  const rank = entry.info.rank;
  if (!rank) return entry.serverPending ? <RankBar mirrored={mirrored} /> : null;
  const record = rank.record;
  return (
    <span
      className={cn(
        'flex min-w-0 items-center gap-1.5 whitespace-nowrap',
        mirrored && 'flex-row-reverse text-right',
      )}
    >
      {record ? (
        <img
          src={RANKED_EMBLEMS[record.tier]}
          alt=""
          aria-hidden="true"
          className="size-6 shrink-0 object-contain"
        />
      ) : null}
      {record ? (
        <span className="flex min-w-0 flex-col text-xs leading-tight">
          <span className="truncate text-[11px]">{rankName(record)}</span>
          <span className="text-[10px] text-muted-foreground tabular-nums">{record.lp} LP</span>
        </span>
      ) : (
        <span className="text-xs text-muted-foreground">Unranked</span>
      )}
    </span>
  );
}

function RecordCell({ entry, mirrored }: { entry: Known; mirrored: boolean }) {
  const record = entry.info.rank?.record ?? null;
  if (!record || record.losses === null) {
    // The client's rank has no losses: the server's record may still come; if not, nothing.
    return entry.serverPending ? <RecordBar mirrored={mirrored} /> : null;
  }
  const games = record.wins + record.losses;
  const rate = games > 0 ? Math.round((record.wins / games) * 100) : 0;
  return (
    <span
      className={cn(
        'flex flex-col gap-0.5 text-xs whitespace-nowrap tabular-nums',
        mirrored && 'items-end',
      )}
    >
      <span>
        {record.wins}W <span className="text-muted-foreground">{record.losses}L</span>
      </span>
      <Meter
        value={rate}
        max={100}
        aria-label={`Season win rate of ${entry.info.riotId.gameName}`}
        className={cn('flex items-center gap-1', mirrored && 'flex-row-reverse')}
      >
        <MeterTrack className="h-1 w-9 bg-down/40">
          <MeterIndicator className="h-full w-(--meter-value) bg-up" />
        </MeterTrack>
        <span className={cn('text-[10px]', rate >= 50 ? 'text-up' : 'text-muted-foreground')}>
          {rate}%
        </span>
      </Meter>
    </span>
  );
}

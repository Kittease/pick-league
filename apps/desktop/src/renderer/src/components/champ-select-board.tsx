import {
  DamageSplit,
  GameLengthLine,
  GameLengthTakeaway,
  type OutlookSide,
  WinProbability,
} from '@pick-league/ui/components/draft-outlook';
import { ChampionIcon, GameIcon } from '@pick-league/ui/components/game-icon';
import { Tooltip, TooltipContent, TooltipTrigger } from '@pick-league/ui/components/ui/tooltip';
import { useApiCall } from '@pick-league/ui/hooks/use-api-call';
import { ROLE_LABEL } from '@pick-league/ui/lib/format';
import { cn } from '@pick-league/ui/lib/utils';
import type { AppState } from '../../../core/app-state.ts';
import {
  buildDraftRequest,
  type ChampSelectView,
  type SelectPlayerView,
} from '../../../core/champ-select.ts';
import {
  type LobbyEntry,
  type LobbyPlayerInfo,
  RANK_QUEUE_NAME,
  rankText,
  seasonText,
} from '../../../core/lobby-info.ts';
import type { StaticLookup } from '../hooks/use-app';

const ALLIES: OutlookSide = { label: 'Your team', text: 'text-up', bar: 'bg-up' };
const ENEMIES: OutlookSide = { label: 'Enemy', text: 'text-down', bar: 'bg-down' };

const PHASE_LABEL: Record<string, string> = {
  PLANNING: 'Declaring',
  BAN_PICK: 'Bans & picks',
  FINALIZATION: 'Finalizing',
  GAME_STARTING: 'Game starting',
};

/**
 * In game, a player's rank and season record in the game's ranked queue, the queue named in a
 * tooltip. `…` while the server may still answer.
 */
function LobbyRank({ info, serverPending }: { info: LobbyPlayerInfo; serverPending: boolean }) {
  const { rank } = info;
  const season = rank?.source === 'server' ? seasonText(rank.record) : null;
  const second = season ?? (serverPending ? '…' : null);
  if (!rank) {
    return second ? <span className="text-muted-foreground">{second}</span> : null;
  }
  return (
    <span className="max-w-full min-w-0">
      <Tooltip>
        {/* The two lines would be read run together: named with a pause between them. */}
        <TooltipTrigger
          aria-label={[
            rankText(rank.record),
            season ?? (serverPending ? 'season record loading' : null),
          ]
            .filter(Boolean)
            .join(', ')}
          className="flex max-w-full flex-col items-end text-right whitespace-nowrap outline-none focus-visible:ring-2 focus-visible:ring-ring"
        >
          <span className="max-w-full truncate tabular-nums">{rankText(rank.record)}</span>
          {second && (
            <span
              className={cn(
                'max-w-full truncate tabular-nums',
                season ? 'text-muted-foreground' : 'text-muted-foreground/70',
              )}
            >
              {second}
            </span>
          )}
        </TooltipTrigger>
        <TooltipContent side="left">{RANK_QUEUE_NAME[rank.queue]}</TooltipContent>
      </Tooltip>
    </span>
  );
}

function PlayerRow({
  player,
  lookup,
  me,
  mastery,
  side,
  lobby,
  inGame = false,
}: {
  player: SelectPlayerView;
  lookup: StaticLookup | null;
  me?: boolean;
  mastery?: AppState['mastery'];
  side: 'ally' | 'enemy';
  /** In game: what is known about the player (nothing for a hidden one). */
  lobby?: LobbyEntry;
  /** In game: the rank block has a fixed track, so every row puts it at the same place. */
  inGame?: boolean;
}) {
  const champ = lookup?.champion(player.championId);
  const name = champ?.name ?? (player.championId ? `#${player.championId}` : null);
  const known = lobby?.status === 'done' ? lobby : null;
  const role = player.role ? ROLE_LABEL[player.role] : side === 'enemy' ? 'Role unknown' : '—';
  return (
    // One template for every row (icon · names · right block) and a fixed height, whatever is
    // known about the player: hidden, loading and unranked rows line up with the others.
    <li
      className={cn(
        'grid h-11 items-center gap-x-2.5 pr-2 pl-2.5',
        inGame ? 'grid-cols-[30px_minmax(0,1fr)_104px]' : 'grid-cols-[30px_minmax(0,1fr)_auto]',
        me && 'bg-primary/8 shadow-[inset_2px_0_0_var(--primary)]',
      )}
    >
      {player.championId ? (
        <ChampionIcon
          src={champ?.iconUrl}
          name={name ?? ''}
          size={30}
          mastery={known ? known.info.mastery : me ? mastery?.[player.championId] : undefined}
          masteryOwner={known && !me ? null : 'You'}
          dim={player.hovering}
        />
      ) : (
        <span className="size-[30px] shrink-0 border border-dashed border-border" />
      )}
      {known ? (
        <span className="flex min-w-0 flex-col leading-tight">
          <span className="truncate text-[13px]">
            {known.info.riotId.gameName}
            {known.info.riotId.tagLine && (
              <span className="text-muted-foreground">#{known.info.riotId.tagLine}</span>
            )}
          </span>
          <span className="truncate text-[10px] tracking-wider text-muted-foreground uppercase">
            {me ? 'You · ' : ''}
            {name ? `${name} · ` : ''}
            {role}
          </span>
        </span>
      ) : (
        <span className="flex min-w-0 flex-col leading-tight">
          <span className={cn('truncate text-[13px]', !name && 'text-muted-foreground')}>
            {name ?? (side === 'enemy' ? 'Hidden' : 'Picking…')}
          </span>
          <span className="truncate text-[10px] tracking-wider text-muted-foreground uppercase">
            {me ? 'You · ' : ''}
            {role}
            {player.hovering ? ' · hovering' : ''}
          </span>
        </span>
      )}
      {/* Two lines tall whatever it holds: a one-line rank lines up with the others' first line. */}
      <span className="flex h-7 min-w-0 flex-col items-end pt-px text-[10px] leading-[14px]">
        {known ? (
          <LobbyRank info={known.info} serverPending={known.serverPending} />
        ) : lobby?.status === 'loading' ? (
          <span className="text-muted-foreground/70">…</span>
        ) : (
          player.locked && <span className="text-muted-foreground">locked</span>
        )}
      </span>
    </li>
  );
}

function BanRow({ ids, lookup }: { ids: number[]; lookup: StaticLookup | null }) {
  return (
    <div className="flex flex-wrap gap-1">
      {ids.length === 0 && <span className="text-[11px] text-muted-foreground">none yet</span>}
      {ids.map((id) => {
        const c = lookup?.champion(id);
        return <GameIcon key={id} src={c?.iconUrl} alt={c?.name ?? `#${id}`} size={22} dim />;
      })}
    </div>
  );
}

export function ChampSelectBoard({
  view,
  lookup,
  mastery,
  inGame,
  gameOver = false,
  lobby,
  apiKey,
}: {
  view: ChampSelectView;
  lookup: StaticLookup | null;
  mastery: AppState['mastery'];
  /** In game: the players' Riot IDs, mastery and ranks, by `cellId`. */
  lobby: AppState['lobby'];
  /** Champion select is over: the teams of the game in progress. */
  inGame: boolean;
  /** The game is over: the board stays until the end of game screen, headed "Game over". */
  gameOver?: boolean;
  /** Identity of the API data (cached evaluations are dropped when it changes). */
  apiKey: string;
}) {
  const mine = [...view.allies, view.me].sort((a, b) => a.cellId - b.cellId);
  // Win chance and damage split of the draft as it stands (hovered champions included).
  const { result: evaluation, retry } = useApiCall(
    buildDraftRequest(view),
    (r) => window.pickleague.evaluateDraft(r),
    apiKey,
    true,
  );
  const evaluated = evaluation.status === 'idle' ? null : evaluation.data;
  return (
    // Portrait window: a band across the top, both teams side by side, the picks / build below.
    // In game the rows carry Riot IDs and ranks: wider, so the names are not cut to nothing.
    <aside
      className={cn(
        'flex shrink-0 flex-col gap-4 overflow-y-auto border-r border-border p-3 tall:grid tall:w-auto tall:grid-cols-2 tall:gap-x-8 tall:overflow-visible tall:border-r-0 tall:border-b',
        inGame ? 'w-[300px]' : 'w-[248px]',
      )}
    >
      <div className="flex items-baseline justify-between px-1 tall:col-span-2">
        <span
          className={cn(
            'text-[10px] font-semibold tracking-[0.18em] uppercase',
            inGame && !gameOver ? 'text-primary' : 'text-muted-foreground',
          )}
        >
          {inGame ? (gameOver ? 'Game over' : 'In game') : (PHASE_LABEL[view.phase] ?? view.phase)}
        </span>
        <span className="text-[11px]">
          <span className="text-muted-foreground">You play </span>
          <span className="font-semibold">{ROLE_LABEL[view.role]}</span>
          {view.roleAssumed && <span className="text-muted-foreground"> (assumed)</span>}
        </span>
      </div>

      <WinProbability
        result={evaluation}
        allies={ALLIES}
        enemies={ENEMIES}
        onRetry={retry}
        className="px-1 tall:col-span-2"
      />
      <GameLengthTakeaway
        gameLength={evaluated?.gameLength}
        allies={ALLIES}
        enemies={ENEMIES}
        own
        className="-mt-2 px-1 tall:col-span-2"
      />

      <section>
        <h3 className="mb-1 px-1 text-[10px] font-semibold tracking-[0.18em] text-up uppercase">
          Your team
          {view.side && (
            <span className="ml-1.5 font-normal tracking-normal text-muted-foreground normal-case">
              {view.side} side
            </span>
          )}
        </h3>
        <ul className="flex flex-col">
          {mine.map((p) => (
            <PlayerRow
              key={p.cellId}
              player={p}
              lookup={lookup}
              me={p.cellId === view.me.cellId}
              mastery={mastery}
              side="ally"
              lobby={inGame ? lobby?.[p.cellId] : undefined}
              inGame={inGame}
            />
          ))}
        </ul>
        <DamageSplit damage={evaluated?.damage.allies} lookup={lookup} className="mt-1.5 px-2.5" />
        <GameLengthLine profile={evaluated?.gameLength?.allies} className="mt-1.5 px-2.5" />
      </section>

      <section>
        <h3 className="mb-1 px-1 text-[10px] font-semibold tracking-[0.18em] text-down uppercase">
          Enemy team
        </h3>
        <ul className="flex flex-col">
          {view.enemies.map((p) => (
            <PlayerRow
              key={p.cellId}
              player={p}
              lookup={lookup}
              side="enemy"
              lobby={inGame ? lobby?.[p.cellId] : undefined}
              inGame={inGame}
            />
          ))}
        </ul>
        <DamageSplit damage={evaluated?.damage.enemies} lookup={lookup} className="mt-1.5 px-2.5" />
        <GameLengthLine profile={evaluated?.gameLength?.enemies} className="mt-1.5 px-2.5" />
      </section>

      {/* Bans are draft information: gone once the game is on. */}
      {!inGame && (
        <section className="flex flex-col gap-2 px-1 tall:col-span-2 tall:grid tall:grid-cols-2 tall:gap-x-8">
          <h3 className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase tall:col-span-2">
            Bans
          </h3>
          <BanRow ids={view.bans.ally} lookup={lookup} />
          <BanRow ids={view.bans.enemy} lookup={lookup} />
        </section>
      )}
    </aside>
  );
}

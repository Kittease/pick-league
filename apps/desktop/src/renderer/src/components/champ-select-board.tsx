import type { TeamGameLength, TeamPower } from '@pick-league/shared';
import {
  DamageSplit,
  type OutlookSide,
  PowerLine,
  PowerTakeaway,
  WinProbability,
} from '@pick-league/ui/components/draft-outlook';
import { ChampionIcon, GameIcon } from '@pick-league/ui/components/game-icon';
import { useApiCall } from '@pick-league/ui/hooks/use-api-call';
import { ROLE_LABEL } from '@pick-league/ui/lib/format';
import {
  gameLengthTitle,
  powerTitle,
  teamGameLengthText,
  teamPowerText,
} from '@pick-league/ui/lib/outlook';
import { cn } from '@pick-league/ui/lib/utils';
import type { AppState } from '../../../core/app-state.ts';
import {
  buildDraftRequest,
  type ChampSelectView,
  type SelectPlayerView,
} from '../../../core/champ-select.ts';
import { laneRows, swapLanes } from '../../../core/lanes.ts';
import type { StaticLookup } from '../hooks/use-app';
import { useLaneOverrides } from '../hooks/use-lane-overrides';
import { LaneBoard } from './lane-board';

const ALLIES: OutlookSide = { label: 'Your team', text: 'text-up', bar: 'bg-up' };
const ENEMIES: OutlookSide = { label: 'Enemy', text: 'text-down', bar: 'bg-down' };

const PHASE_LABEL: Record<string, string> = {
  PLANNING: 'Declaring',
  BAN_PICK: 'Bans & picks',
  FINALIZATION: 'Finalizing',
  GAME_STARTING: 'Game starting',
};

function PlayerRow({
  player,
  lookup,
  me,
  mastery,
  side,
}: {
  player: SelectPlayerView;
  lookup: StaticLookup | null;
  me?: boolean;
  mastery?: AppState['mastery'];
  side: 'ally' | 'enemy';
}) {
  const champ = lookup?.champion(player.championId);
  const name = champ?.name ?? (player.championId ? `#${player.championId}` : null);
  const role = player.role ? ROLE_LABEL[player.role] : side === 'enemy' ? 'Role unknown' : '—';
  return (
    <li
      className={cn(
        'flex items-center gap-2.5 py-1.5 pr-2 pl-2.5',
        me && 'bg-primary/8 shadow-[inset_2px_0_0_var(--primary)]',
      )}
    >
      {player.championId ? (
        <ChampionIcon
          src={champ?.iconUrl}
          name={name ?? ''}
          size={30}
          mastery={me ? mastery?.[player.championId] : undefined}
          dim={player.hovering}
        />
      ) : (
        <span className="size-[30px] shrink-0 border border-dashed border-border" />
      )}
      <span className="flex min-w-0 flex-col leading-tight">
        <span className={cn('truncate text-[13px]', !name && 'text-muted-foreground')}>
          {name ?? (side === 'enemy' ? 'Hidden' : 'Picking…')}
        </span>
        <span className="text-[10px] tracking-wider text-muted-foreground uppercase">
          {me ? 'You · ' : ''}
          {role}
          {player.hovering ? ' · hovering' : ''}
        </span>
      </span>
      {player.locked && <span className="ml-auto text-[10px] text-muted-foreground">locked</span>}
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
  lobby = null,
  apiKey,
}: {
  view: ChampSelectView;
  lookup: StaticLookup | null;
  mastery: AppState['mastery'];
  /**
   * Champion select is over: the board becomes the game's, top to bottom the win chance, each
   * team's game length, both teams 5 vs 5 by lane, and each team's damage split.
   */
  inGame: boolean;
  /** The game is over: the board stays until the end of game screen, headed "Game over". */
  gameOver?: boolean;
  /** The players of the game in progress (`AppState.lobby`). */
  lobby?: AppState['lobby'];
  /** Identity of the API data (cached evaluations are dropped when it changes). */
  apiKey: string;
}) {
  const [overrides, setOverrides] = useLaneOverrides(view.gameId ?? 0);
  // Win chance and damage split of the draft as it stands (hovered champions included); in game
  // with the lanes the user fixed on the board.
  const { result: evaluation, retry } = useApiCall(
    buildDraftRequest(view, inGame ? overrides : {}),
    (r) => window.pickleague.evaluateDraft(r),
    apiKey,
    true,
  );
  const evaluated = evaluation.status === 'idle' ? null : evaluation.data;

  if (inGame) {
    const rows = laneRows(view, evaluated?.roles, overrides);
    return (
      // Landscape: a column wide enough for both teams side by side; a band across the top when
      // the window is portrait, or too narrow to keep the build next to it.
      <aside
        aria-label="Game"
        className={cn(
          'relative flex w-[744px] shrink-0 flex-col gap-4 overflow-y-auto border-r border-border p-3',
          'max-[1319px]:w-auto max-[1319px]:overflow-visible max-[1319px]:border-r-0 max-[1319px]:border-b',
          'tall:w-auto tall:overflow-visible tall:border-r-0 tall:border-b',
        )}
      >
        {gameOver && (
          <span className="-mb-1 px-1 text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
            Game over
          </span>
        )}
        <WinProbability
          result={evaluation}
          allies={ALLIES}
          enemies={ENEMIES}
          onRetry={retry}
          className="px-1"
        />
        <div className="grid grid-cols-2 gap-x-8 px-1">
          <TeamLength
            label="Your team"
            tone="text-up"
            power={evaluated?.power?.allies}
            profile={evaluated?.gameLength?.allies}
          />
          <TeamLength
            label="Enemy team"
            tone="text-down"
            power={evaluated?.power?.enemies}
            profile={evaluated?.gameLength?.enemies}
          />
        </div>
        <LaneBoard
          rows={rows}
          lobby={lobby}
          lookup={lookup}
          meCell={view.me.cellId}
          onSwap={(team, from, to) => setOverrides(swapLanes(rows, team, from, to, overrides))}
        />
        <div className="grid grid-cols-2 gap-x-8 px-1">
          <DamageSplit damage={evaluated?.damage.allies} lookup={lookup} />
          <DamageSplit damage={evaluated?.damage.enemies} lookup={lookup} />
        </div>
      </aside>
    );
  }

  const mine = [...view.allies, view.me].sort((a, b) => a.cellId - b.cellId);
  return (
    // Portrait window: a band across the top, both teams side by side, the picks / build below.
    <aside className="relative flex w-[248px] shrink-0 flex-col gap-4 overflow-y-auto border-r border-border p-3 tall:grid tall:w-auto tall:grid-cols-2 tall:gap-x-8 tall:overflow-visible tall:border-r-0 tall:border-b">
      <div className="flex items-baseline justify-between px-1 tall:col-span-2">
        <span className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase">
          {PHASE_LABEL[view.phase] ?? view.phase}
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
      <PowerTakeaway
        power={evaluated?.power}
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
            />
          ))}
        </ul>
        <DamageSplit damage={evaluated?.damage.allies} lookup={lookup} className="mt-1.5 px-2.5" />
        <PowerLine
          power={evaluated?.power?.allies}
          gameLength={evaluated?.gameLength?.allies}
          className="mt-1.5 px-2.5"
        />
      </section>

      <section>
        <h3 className="mb-1 px-1 text-[10px] font-semibold tracking-[0.18em] text-down uppercase">
          Enemy team
        </h3>
        <ul className="flex flex-col">
          {view.enemies.map((p) => (
            <PlayerRow key={p.cellId} player={p} lookup={lookup} side="enemy" />
          ))}
        </ul>
        <DamageSplit damage={evaluated?.damage.enemies} lookup={lookup} className="mt-1.5 px-2.5" />
        <PowerLine
          power={evaluated?.power?.enemies}
          gameLength={evaluated?.gameLength?.enemies}
          className="mt-1.5 px-2.5"
        />
      </section>

      <section className="flex flex-col gap-2 px-1 tall:col-span-2 tall:grid tall:grid-cols-2 tall:gap-x-8">
        <h3 className="text-[10px] font-semibold tracking-[0.18em] text-muted-foreground uppercase tall:col-span-2">
          Bans
        </h3>
        <BanRow ids={view.bans.ally} lookup={lookup} />
        <BanRow ids={view.bans.enemy} lookup={lookup} />
      </section>
    </aside>
  );
}

/** A team's title with its early / late lean under it: its power bands, else its game length. */
function TeamLength({
  label,
  tone,
  power,
  profile,
}: {
  label: string;
  tone: string;
  power: TeamPower | null | undefined;
  profile: TeamGameLength | null | undefined;
}) {
  const team = power ?? profile;
  const text = power ? teamPowerText(power) : teamGameLengthText(profile);
  const muted = !team || team.champions === 0 || text === 'No clear early or late lean';
  return (
    <section
      className="flex min-w-0 flex-col gap-0.5"
      title={power ? powerTitle(power) : gameLengthTitle(profile)}
    >
      <h3 className={cn('text-[10px] font-semibold tracking-[0.18em] uppercase', tone)}>{label}</h3>
      <span className={cn('text-[11px]', muted && 'text-muted-foreground')}>{text}</span>
    </section>
  );
}

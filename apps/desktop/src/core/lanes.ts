/**
 * The in-game board's rows: one per role, top to bottom, the user's teammate and the enemy of
 * that role side by side, so each row reads as the lane matchup. Our roles come from champion
 * select; the enemy's are the ones the draft evaluation guessed from play rates, until the user
 * puts a player on another row (a swap within the team), which then counts as known.
 */

import { type DraftRole, POSITIONS, type Position } from '@pick-league/shared';
import type { ChampSelectView, SelectPlayerView } from './champ-select.ts';

export type LaneTeam = 'ally' | 'enemy';

/** cellId → the role the user put that player in (both teams; set for a whole team at once). */
export type LaneOverrides = Readonly<Record<number, Position>>;

export interface LaneRow {
  role: Position;
  ally: SelectPlayerView | null;
  enemy: SelectPlayerView | null;
}

/** The roles of the last draft evaluation (`DraftEvaluationResponse.roles`). */
export type GuessedRoles = { allies: DraftRole[]; enemies: DraftRole[] } | null | undefined;

/** Each player on the row of their role when it is free, the others on the rows left. */
function placeTeam(
  players: readonly SelectPlayerView[],
  roleOf: (p: SelectPlayerView) => Position | null | undefined,
): (SelectPlayerView | null)[] {
  const rows: (SelectPlayerView | null)[] = POSITIONS.map(() => null);
  const rest: SelectPlayerView[] = [];
  for (const p of players) {
    const role = roleOf(p);
    const i = role ? POSITIONS.indexOf(role) : -1;
    if (i >= 0 && rows[i] === null) rows[i] = p;
    else rest.push(p);
  }
  for (const p of rest) {
    const i = rows.indexOf(null);
    if (i < 0) break;
    rows[i] = p;
  }
  return rows;
}

const guessOf = (list: readonly DraftRole[] | undefined, championId: number | null) =>
  championId === null ? undefined : list?.find((r) => r.championId === championId)?.role;

/** The five rows, top to bottom. */
export function laneRows(
  view: ChampSelectView,
  guessed: GuessedRoles,
  overrides: LaneOverrides,
): LaneRow[] {
  const mine = [view.me, ...view.allies].sort((a, b) => a.cellId - b.cellId);
  const allies = placeTeam(
    mine,
    (p) =>
      overrides[p.cellId] ??
      (p.cellId === view.me.cellId ? view.role : p.role) ??
      guessOf(guessed?.allies, p.championId),
  );
  const enemies = placeTeam(
    view.enemies,
    (p) => overrides[p.cellId] ?? p.role ?? guessOf(guessed?.enemies, p.championId),
  );
  return POSITIONS.map((role, i) => ({
    role,
    ally: allies[i] ?? null,
    enemy: enemies[i] ?? null,
  }));
}

/**
 * The overrides once the `team` players of rows `from` and `to` swapped: every player of that
 * team gets the role of the row they now sit on (the evaluation then takes them as known).
 */
export function swapLanes(
  rows: readonly LaneRow[],
  team: LaneTeam,
  from: number,
  to: number,
  overrides: LaneOverrides,
): LaneOverrides {
  if (from === to || !rows[from] || !rows[to]) return overrides;
  const players = rows.map((r) => r[team]);
  [players[from], players[to]] = [players[to] ?? null, players[from] ?? null];
  const next: Record<number, Position> = { ...overrides };
  players.forEach((p, i) => {
    const role = POSITIONS[i];
    if (p && role) next[p.cellId] = role;
  });
  return next;
}

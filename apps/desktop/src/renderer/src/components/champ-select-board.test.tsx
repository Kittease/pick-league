import { beforeEach, expect, test } from 'bun:test';
import type { DraftEvaluationResponse, DraftRequestInput } from '@pick-league/shared';
import { page } from '@pick-league/ui/test/dom';
import { act, cleanup, fireEvent, render, within } from '@testing-library/react';
import type { AppState } from '../../../core/app-state.ts';
import { deriveChampSelect } from '../../../core/champ-select.ts';
import {
  ALLY_PICKS,
  champSelectSession,
  ENEMY_PICKS,
  LOCAL_CELL,
  LOCKED_CHAMPION,
} from '../../../core/fixtures.ts';
import type { LobbyEntry } from '../../../core/lobby-info.ts';
import { installFakeBridge } from '../test/fake-app';
import { ChampSelectBoard } from './champ-select-board';

const [e0, e1, e2, e3, e4] = ENEMY_PICKS as [number, number, number, number, number];
const ROWS = ['Top', 'Jungle', 'Mid', 'Bot', 'Support'];

/** Draft evaluation requests the board sent, in order. */
let requests: DraftRequestInput[] = [];
/** Power bands of the evaluations (none: an older server). */
let power: DraftEvaluationResponse['power'];

/** The server guesses the enemies in reverse order: the support first. */
function evaluation(request: DraftRequestInput): DraftEvaluationResponse {
  const guess = ['UTILITY', 'BOTTOM', 'MIDDLE', 'JUNGLE', 'TOP'] as const;
  const team = { physical: 0, magic: 0, true: 0, champions: [] };
  return {
    patch: '99.1',
    patchesUsed: ['99.1'],
    winProbability: 0.52,
    reasons: [],
    damage: { allies: team, enemies: team },
    ...(power ? { power } : {}),
    roles: {
      allies: (request.allies ?? []).map((a) => ({
        championId: a.championId,
        role: a.role ?? 'TOP',
        known: a.role != null,
      })),
      enemies: (request.enemies ?? []).map((e, i) => ({
        championId: e.championId,
        role: e.role ?? guess[i] ?? 'TOP',
        known: e.role != null,
      })),
    },
  };
}

beforeEach(() => {
  installFakeBridge({
    currentVersion: '0.0.1',
    status: 'idle',
    version: null,
    progress: null,
    message: null,
  });
  requests = [];
  power = undefined;
  Object.assign(window.pickleague, {
    evaluateDraft: async (request: DraftRequestInput) => {
      requests.push(request);
      return { ok: true, data: evaluation(request) };
    },
  });
});

const fixture = deriveChampSelect(champSelectSession(), 'MIDDLE');

/** The evaluation is debounced: wait for it to be asked and answered. */
const settle = () => act(() => new Promise((r) => setTimeout(r, 320)));

let nextGameId = 100;

function board(
  inGame: boolean,
  { gameOver = false, lobby = null as AppState['lobby'], gameId = nextGameId++ } = {},
) {
  const view = { ...fixture, bans: { ally: [901], enemy: [902] }, gameId };
  const element = (l: AppState['lobby']) => (
    <ChampSelectBoard
      view={view}
      lookup={null}
      mastery={{}}
      inGame={inGame}
      gameOver={gameOver}
      lobby={l}
      apiKey="test"
    />
  );
  const result = render(element(lobby));
  return { ...result, update: (l: AppState['lobby']) => result.rerender(element(l)) };
}

const lanes = () => within(page().getByRole('list', { name: 'Lanes' }));
const row = (name: string) => lanes().getByRole('listitem', { name });
const half = (name: string, team: 'ally' | 'enemy') =>
  row(name).querySelector(`[data-lane-team="${team}"]`) as HTMLElement;
const champions = (team: 'ally' | 'enemy') =>
  ROWS.map((r) => half(r, team).textContent?.match(/#\d+/)?.[0]);

function done(
  gameName: string,
  losses: number | null,
  serverPending = false,
  level: number | null = null,
): LobbyEntry {
  return {
    status: 'done',
    info: {
      riotId: { gameName, tagLine: 'TEST' },
      level,
      mastery: { level: 7, points: 85_000 },
      rank: {
        queue: 'solo',
        record: { tier: 'GOLD', division: 1, lp: 71, wins: 73, losses },
        source: losses === null ? 'client' : 'server',
      },
    },
    serverPending,
  };
}

test('in game: no header row, no side, no takeaway; win chance, team lines, lanes, damage', async () => {
  board(true);
  await settle();
  expect(page().queryByText('In game')).toBeNull();
  expect(page().queryByText(/You play/)).toBeNull();
  expect(page().queryByText(/side$/)).toBeNull();
  expect(page().queryByText(/outscale/)).toBeNull();
  expect(page().queryByText('Game length')).toBeNull();
  expect(page().queryByRole('tab')).toBeNull();
  expect(page().queryByText('Bans')).toBeNull();
  const order = [
    page().getByText('Win chance'),
    page().getByRole('heading', { name: 'Your team' }),
    page().getByRole('heading', { name: 'Enemy team' }),
    page().getByRole('list', { name: 'Lanes' }),
    page().getAllByText('Damage')[0] as HTMLElement,
  ];
  for (const [a, b] of order.slice(0, -1).map((el, i) => [el, order[i + 1]] as const)) {
    expect(a.compareDocumentPosition(b as Node) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  }
});

test('our team top to support, each enemy on the row of its predicted lane', async () => {
  board(true);
  expect(
    lanes()
      .getAllByRole('listitem')
      .map((li) => li.getAttribute('aria-label')),
  ).toEqual(ROWS);
  expect(champions('ally')).toEqual([...ALLY_PICKS, LOCKED_CHAMPION].map((id) => `#${id}`));
  await settle();
  expect(champions('enemy')).toEqual([e4, e3, e2, e1, e0].map((id) => `#${id}`));
  // The first evaluation leaves the enemy roles to the server.
  expect(requests[0]?.enemies?.every((e) => e.role === null)).toBe(true);
});

test('dragging an enemy onto another row swaps the two, and the evaluation takes the lanes', async () => {
  board(true);
  await settle();
  const items = lanes().getAllByRole('listitem');
  items.forEach((li, i) => {
    li.getBoundingClientRect = () =>
      ({
        top: i * 48,
        bottom: (i + 1) * 48,
        left: 0,
        right: 600,
        height: 48,
        width: 600,
      }) as DOMRect;
  });
  const top = half('Top', 'enemy');
  await act(async () => {
    fireEvent.pointerDown(top, { button: 0, pointerId: 1, clientX: 500, clientY: 20 });
    fireEvent.pointerMove(top, { pointerId: 1, clientX: 500, clientY: 60 });
    fireEvent.pointerMove(top, { pointerId: 1, clientX: 500, clientY: 120 });
    await new Promise((r) => setTimeout(r, 40));
    fireEvent.pointerUp(top, { pointerId: 1, clientX: 500, clientY: 120 });
  });
  expect(champions('enemy')).toEqual([e2, e3, e4, e1, e0].map((id) => `#${id}`));
  // Our side did not move.
  expect(champions('ally')).toEqual([...ALLY_PICKS, LOCKED_CHAMPION].map((id) => `#${id}`));
  await settle();
  expect(requests.at(-1)?.enemies).toEqual([
    { championId: e0, role: 'UTILITY' },
    { championId: e1, role: 'BOTTOM' },
    { championId: e2, role: 'TOP' },
    { championId: e3, role: 'JUNGLE' },
    { championId: e4, role: 'MIDDLE' },
  ]);
});

test('Alt+↓ on a champion swaps it with the row below and keeps the focus on it', async () => {
  board(true);
  await settle();
  const handle = within(half('Bot', 'ally')).getByRole('button', { name: /move to another lane/ });
  expect(handle.getAttribute('aria-describedby')).toBeTruthy();
  handle.focus();
  await act(async () => {
    fireEvent.keyDown(handle, { key: 'ArrowDown', altKey: true });
  });
  const [a0, a1, a2, a3] = ALLY_PICKS as [number, number, number, number];
  expect(champions('ally')).toEqual([a0, a1, a2, LOCKED_CHAMPION, a3].map((id) => `#${id}`));
  expect(document.activeElement?.closest('li')?.getAttribute('aria-label')).toBe('Support');
  // A plain arrow does nothing: only Alt moves.
  await act(async () => {
    fireEvent.keyDown(document.activeElement as Element, { key: 'ArrowUp' });
  });
  expect(champions('ally')[3]).toBe(`#${LOCKED_CHAMPION}`);
  await settle();
  expect(requests.at(-1)?.allies?.[0]).toEqual({ championId: LOCKED_CHAMPION, role: 'BOTTOM' });
});

test('the lanes the user fixed are kept for the game, not for the next one', async () => {
  const first = board(true, { gameId: 7 });
  await settle();
  const handle = within(half('Top', 'enemy')).getByRole('button');
  await act(async () => {
    fireEvent.keyDown(handle, { key: 'ArrowDown', altKey: true });
  });
  first.unmount();
  const second = board(true, { gameId: 7 });
  await settle();
  expect(champions('enemy')).toEqual([e3, e4, e2, e1, e0].map((id) => `#${id}`));
  second.unmount();
  board(true, { gameId: 8 });
  await settle();
  expect(champions('enemy')).toEqual([e4, e3, e2, e1, e0].map((id) => `#${id}`));
});

test('the Riot ID over the champion, rank, record, mastery badge; the user highlighted', async () => {
  board(true, { lobby: { [LOCAL_CELL]: done('Fake Me', 61), 5: done('Fake Five', 61) } });
  await settle();
  const me = half('Support', 'ally');
  expect(me.textContent).toContain('Fake Me#TEST');
  expect(me.className).toContain('bg-primary');
  expect(me.querySelector('[title="Your mastery: level 7 · 85,000 pts"]')).not.toBeNull();
  const five = half('Support', 'enemy');
  expect(five.textContent).toContain('Fake Five#TEST');
  expect(five.textContent).toContain(`#${e0}`);
  expect(five.textContent).toContain('Gold I');
  expect(five.textContent).toContain('71 LP');
  expect(five.textContent).toContain('73W 61L');
  expect(within(five).getByRole('meter', { name: 'Season win rate of Fake Five' })).toBeTruthy();
  expect(five.querySelector('[title="Mastery: level 7 · 85,000 pts"]')).not.toBeNull();
  expect(five.className).not.toContain('bg-primary');
  // No mastery column: the level is on the icon only.
  expect(page().queryByText('85,000')).toBeNull();
});

test('a hidden player is their champion and "Hidden", nothing else, at the same height', async () => {
  board(true, { lobby: { 5: { status: 'hidden', mastery: null }, 6: done('Fake Six', 61) } });
  await settle();
  const hidden = half('Support', 'enemy');
  // The icon without its image shows "?".
  expect(hidden.textContent?.replace('?', '')).toBe(`Hidden#${e0}`);
  expect(hidden.querySelector('[title*="astery"]')).toBeNull();
  expect(within(hidden).queryByRole('meter')).toBeNull();
  expect(within(hidden).queryByRole('status')).toBeNull();
  expect(row('Support').className).toContain('h-12');
});

test("a player's account level follows their Riot ID, when the client gives it", async () => {
  board(true, { lobby: { 5: done('Fake Five', 61, false, 42), 6: done('Fake Six', 61) } });
  await settle();
  expect(half('Support', 'enemy').textContent).toContain('Fake Five#TEST (42)');
  // A long Riot ID is cut before the level, which is outside the truncated text.
  expect(page().getByText('(42)').closest('.truncate')).toBeNull();
  // No level given: the Riot ID alone.
  const six = page().getByText('Fake Six').textContent;
  expect(six).toBe('Fake Six#TEST');
});

test('a bot is its champion and "Bot", nothing else', async () => {
  board(true, { lobby: { 5: { status: 'bot' }, 6: done('Fake Six', 61) } });
  await settle();
  const bot = half('Support', 'enemy');
  expect(bot.textContent?.replace('?', '')).toBe(`Bot#${e0}`);
  expect(bot.querySelector('[title*="astery"]')).toBeNull();
  expect(within(bot).queryByRole('meter')).toBeNull();
  expect(within(bot).queryByRole('status')).toBeNull();
});

test("a private player's mastery shows on their champion, still without Riot ID or rank", async () => {
  const mastery = { level: 12, points: 140_000 };
  board(true, { lobby: { 5: { status: 'hidden', mastery }, 6: done('Fake Six', 61) } });
  await settle();
  const hidden = half('Support', 'enemy');
  expect(hidden.querySelector('[title="Mastery: level 12 · 140,000 pts"]')).not.toBeNull();
  expect(hidden.textContent).toContain('Hidden');
  expect(hidden.textContent).not.toContain('#TEST');
  expect(within(hidden).queryByRole('meter')).toBeNull();
});

test('the season record shows as a skeleton while the server may answer, then the record', async () => {
  const { update } = board(true, { lobby: { 5: done('Fake Five', null, true) } });
  await settle();
  const five = () => half('Support', 'enemy');
  expect(within(five()).getByRole('status', { name: 'Season record loading' })).toBeTruthy();
  expect(five().textContent).toContain('Gold I');
  update({ 5: done('Fake Five', 61) });
  expect(within(five()).queryByRole('status')).toBeNull();
  expect(five().textContent).toContain('73W 61L');
  // The server gave up: nothing, not a dash.
  update({ 5: done('Fake Five', null, false) });
  expect(within(five()).queryByRole('status')).toBeNull();
  expect(five().textContent).not.toContain('—');
  expect(within(five()).queryByRole('meter')).toBeNull();
});

test('a player still loading has skeletons, no name', async () => {
  board(true, { lobby: { 5: { status: 'loading' } } });
  await settle();
  const five = half('Support', 'enemy');
  expect(five.textContent?.replace('?', '')).toBe(`#${e0}`);
  expect(within(five).getByRole('status', { name: 'Season record loading' })).toBeTruthy();
});

test('in champion select the board lists both teams, with their bans', async () => {
  board(false);
  await settle();
  expect(page().getAllByRole('listitem')).toHaveLength(10);
  const enemy = page().getByText(`#${ENEMY_PICKS[0]}`).closest('li') as HTMLElement;
  expect(enemy.textContent).toContain('locked');
  expect(page().getByText('Bans')).toBeTruthy();
  expect(page().queryByRole('list', { name: 'Lanes' })).toBeNull();
});

test('team lines and the takeaway come from the power bands when the server sends them', async () => {
  power = {
    allies: { early: 0.03, mid: 0, late: -0.02, champions: 5 },
    enemies: { early: -0.1, mid: 0.01, late: 0.12, champions: 5 },
  };
  board(false);
  await settle();
  expect(page().getByText('They outscale: favoured if the game goes long')).toBeTruthy();
  expect(page().getByText('Stronger early (+3.0%) — weaker late (-2.0%)')).toBeTruthy();
  expect(page().getByText('Weaker early (-10.0%) — stronger late (+12.0%)')).toBeTruthy();
  expect(page().queryByText('Game length')).toBeNull();
  cleanup();

  board(true);
  await settle();
  expect(page().getByText('Stronger early (+3.0%) — weaker late (-2.0%)')).toBeTruthy();
  expect(page().queryByText(/outscale/)).toBeNull();
});

test('the board stays once the game is over, headed "Game over"', async () => {
  board(true, { gameOver: true });
  await settle();
  expect(page().getByText('Game over')).toBeTruthy();
  expect(page().getByRole('list', { name: 'Lanes' })).toBeTruthy();
});

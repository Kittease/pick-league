import { beforeEach, expect, test } from 'bun:test';
import type { HistoryPlayer } from '@pick-league/shared';
import { page } from '@pick-league/ui/test/dom';
import { act, render, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AppState } from '../../core/app-state.ts';
import { deriveChampSelect } from '../../core/champ-select.ts';
import { champSelectSession } from '../../core/fixtures.ts';
import { App } from './App';
import { fakeState, installFakeBridge } from './test/fake-app';

let state: AppState;
let push: (s: AppState) => void = () => {};

const PLAYER: HistoryPlayer = { platform: 'EUW1', gameName: 'FakePlayer', tagLine: 'TEST' };

beforeEach(() => {
  installFakeBridge({
    currentVersion: '0.0.1',
    status: 'idle',
    version: null,
    progress: null,
    message: null,
  });
  Object.assign(window.pickleague, {
    getState: async () => state,
    getStatic: async () => null,
    onState: (listener: (s: AppState) => void) => {
      push = listener;
      return () => {};
    },
    getRankedHistory: async () => ({
      ok: true,
      data: {
        player: PLAYER,
        games: [],
        nextBefore: null,
        sync: { state: 'done', games: 0, seasonGames: 0 },
      },
    }),
    getRankedHistoryRanks: async () => ({
      ok: true,
      data: { player: PLAYER, queues: [], sync: { state: 'done', games: 0, seasonGames: 0 } },
    }),
    window: {
      getState: async () => ({ customControls: false, maximized: false }),
      minimize() {},
      toggleMaximize() {},
      close() {},
      onState: () => () => {},
    },
  });
});

const view = deriveChampSelect(champSelectSession(), 'MIDDLE');

async function renderApp(s: AppState) {
  state = s;
  render(<App />);
  await act(() => new Promise((r) => setTimeout(r, 0)));
  return within(page().getByRole('tabpanel', { name: 'Champ select' }));
}

async function update(s: AppState) {
  state = s;
  await act(async () => push(s));
}

const selected = () =>
  page()
    .getAllByRole('tab')
    .find((t) => t.getAttribute('aria-selected') === 'true')?.textContent;

const inGame = (): AppState => ({
  ...fakeState({ lastAccount: PLAYER }),
  champSelect: view,
  inGame: true,
  lobby: {},
});

const LAST_GAME: NonNullable<AppState['lastGame']> = {
  player: PLAYER,
  matchId: 'EUW1_1',
  queueId: 420,
  endedAt: Date.now(),
  players: [
    {
      key: 'me',
      teamId: 100,
      championId: 267,
      riotId: { gameName: 'FakePlayer', tagLine: 'TEST' },
      hidden: false,
      me: true,
    },
  ],
};

/** "Game over" (the server was told), then the end of game screen clears the board. */
async function endGame() {
  await update({ ...inGame(), gameOver: true, lastGame: LAST_GAME });
  await update({ ...fakeState({ lastAccount: PLAYER }), lastGame: LAST_GAME });
}

test("Riot's legal notice is only in the settings, never on the main screen", async () => {
  const user = userEvent.setup();
  state = fakeState();
  render(<App />);
  await act(() => new Promise((r) => setTimeout(r, 0)));
  expect(selected()).toBe('Tier list');
  expect(page().queryByText(/isn't endorsed by Riot Games/)).toBeNull();
  await user.click(page().getByRole('button', { name: 'Settings' }));
  const settings = within(await page().findByRole('dialog', { name: 'Settings' }));
  expect(settings.getByText(/isn't endorsed by Riot Games/)).toBeTruthy();
});

test('in game the champion select view has no tabs: the board, then the build', async () => {
  const select = await renderApp({ ...fakeState(), champSelect: view, inGame: true, lobby: {} });
  expect(select.queryAllByRole('tab')).toHaveLength(0);
  expect(select.getByRole('list', { name: 'Lanes' })).toBeTruthy();
  expect(select.getByText(/The build appears when you lock in/)).toBeTruthy();
});

test('in champion select the Picks and Build tabs stay', async () => {
  const select = await renderApp({ ...fakeState(), champSelect: view });
  expect(select.getAllByRole('tab').map((t) => t.textContent)).toEqual(['Picks', 'Build']);
  expect(select.queryByRole('list', { name: 'Lanes' })).toBeNull();
});

test('the end of a game shows the history, once, with the game just played on top', async () => {
  const user = userEvent.setup();
  await renderApp(inGame());
  expect(selected()).toBe('Champ select');
  await update({ ...inGame(), gameOver: true, lastGame: LAST_GAME });
  // "Game over": the board is still up.
  expect(selected()).toBe('Champ select');
  await update({ ...fakeState({ lastAccount: PLAYER }), lastGame: LAST_GAME });
  expect(selected()).toBe('History');
  const history = within(page().getByRole('tabpanel', { name: 'History' }));
  await waitFor(() =>
    expect(history.getByRole('region', { name: 'Game just played' })).toBeTruthy(),
  );
  // The waiting view no longer shows the game.
  await user.click(page().getByRole('tab', { name: 'Champ select' }));
  const select = within(page().getByRole('tabpanel', { name: 'Champ select' }));
  expect(select.getByText('Queue up — picks show here in champ select.')).toBeTruthy();
  expect(select.queryByRole('region', { name: 'Game just played' })).toBeNull();
  // Once: the same game handed over again does not move the user.
  await update({ ...fakeState({ lastAccount: PLAYER }), lastGame: { ...LAST_GAME } });
  expect(selected()).toBe('Champ select');
  // The next champion select still takes over.
  await update({ ...fakeState({ lastAccount: PLAYER }), champSelect: view });
  expect(selected()).toBe('Champ select');
});

test('a user who left the champion select view during the game stays where they are', async () => {
  const user = userEvent.setup();
  await renderApp(inGame());
  await user.click(page().getByRole('tab', { name: 'Tier list' }));
  await endGame();
  expect(selected()).toBe('Tier list');
});

test('a champion select left without a game goes back to the tier list', async () => {
  await renderApp({ ...fakeState({ lastAccount: PLAYER }), champSelect: view });
  await update(fakeState({ lastAccount: PLAYER }));
  expect(selected()).toBe('Tier list');
});

test('the header shows the account level after the Riot ID', async () => {
  const s = fakeState();
  state = { ...s, lcu: { ...s.lcu, level: 312 } };
  render(<App />);
  await act(() => new Promise((r) => setTimeout(r, 0)));
  expect(page().getByText('Tester#0000 (312)')).toBeTruthy();
  await update(s);
  expect(page().getByText('Tester#0000')).toBeTruthy();
});

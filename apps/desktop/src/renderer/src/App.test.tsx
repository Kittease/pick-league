import { beforeEach, expect, test } from 'bun:test';
import { page } from '@pick-league/ui/test/dom';
import { act, render, within } from '@testing-library/react';
import type { AppState } from '../../core/app-state.ts';
import { deriveChampSelect } from '../../core/champ-select.ts';
import { champSelectSession } from '../../core/fixtures.ts';
import { App } from './App';
import { fakeState, installFakeBridge } from './test/fake-app';

let state: AppState;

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
    onState: () => () => {},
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

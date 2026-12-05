import { beforeEach, expect, test } from 'bun:test';
import { page } from '@pick-league/ui/test/dom';
import { act, render } from '@testing-library/react';
import { deriveChampSelect } from '../../../core/champ-select.ts';
import { champSelectSession, ENEMY_PICKS } from '../../../core/fixtures.ts';
import { installFakeBridge } from '../test/fake-app';
import { ChampSelectBoard } from './champ-select-board';

beforeEach(() => {
  installFakeBridge({
    currentVersion: '0.0.1',
    status: 'idle',
    version: null,
    progress: null,
    message: null,
  });
});

const view = {
  ...deriveChampSelect(champSelectSession(), 'MIDDLE'),
  bans: { ally: [901], enemy: [902] },
};

async function renderBoard(inGame: boolean, gameOver = false) {
  render(
    <ChampSelectBoard
      view={view}
      lookup={null}
      mastery={{}}
      inGame={inGame}
      gameOver={gameOver}
      apiKey="test"
    />,
  );
  await act(async () => {});
}

const rowOf = (text: string) => page().getByText(text).closest('li') as HTMLElement;

test('in game the board keeps no player rows: the Lobby tab has them', async () => {
  await renderBoard(true);
  expect(page().getByText('In game')).toBeTruthy();
  expect(page().getByRole('heading', { name: /Your team/ })).toBeTruthy();
  expect(page().getByRole('heading', { name: 'Enemy team' })).toBeTruthy();
  expect(page().queryAllByRole('listitem')).toHaveLength(0);
  expect(page().queryByText('locked')).toBeNull();
});

test('in champion select the board lists both teams', async () => {
  await renderBoard(false);
  expect(page().getAllByRole('listitem')).toHaveLength(10);
  expect(rowOf(`#${ENEMY_PICKS[0]}`).textContent).toContain('locked');
});

test('bans are shown in champion select', async () => {
  await renderBoard(false);
  expect(page().getByText('Bans')).toBeTruthy();
});

test('bans are hidden in game', async () => {
  await renderBoard(true);
  expect(page().queryByText('Bans')).toBeNull();
});

test('the board stays once the game is over, headed "Game over"', async () => {
  await renderBoard(true, true);
  expect(page().getByText('Game over')).toBeTruthy();
  expect(page().queryByText('In game')).toBeNull();
});

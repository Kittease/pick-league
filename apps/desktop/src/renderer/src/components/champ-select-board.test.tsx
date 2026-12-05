import { beforeEach, expect, test } from 'bun:test';
import { page } from '@pick-league/ui/test/dom';
import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { AppState } from '../../../core/app-state.ts';
import { deriveChampSelect } from '../../../core/champ-select.ts';
import { champSelectSession, ENEMY_PICKS, LOCAL_CELL } from '../../../core/fixtures.ts';
import type { LobbyEntry } from '../../../core/lobby-info.ts';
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

const gold = { tier: 'GOLD' as const, division: 1, lp: 71, wins: 73 };

function done(
  gameName: string,
  rank: Extract<LobbyEntry, { status: 'done' }>['info']['rank'],
  serverPending = false,
): LobbyEntry {
  return {
    status: 'done',
    info: {
      riotId: { gameName, tagLine: 'TEST' },
      mastery: { level: 7, points: 85_000 },
      rank,
    },
    serverPending,
  };
}

async function renderBoard(inGame: boolean, lobby: AppState['lobby'], gameOver = false) {
  render(
    <ChampSelectBoard
      view={view}
      lookup={null}
      mastery={{}}
      inGame={inGame}
      gameOver={gameOver}
      lobby={lobby}
      apiKey="test"
    />,
  );
  await act(async () => {});
}

const rowOf = (text: string) => page().getByText(text).closest('li') as HTMLElement;

test("in game: each player's Riot ID, mastery, rank and season record", async () => {
  await renderBoard(true, {
    5: done('Fake Five', {
      queue: 'solo',
      record: { ...gold, losses: 61 },
      source: 'server',
    }),
    [LOCAL_CELL]: done('Fake Me', { queue: 'solo', record: null, source: 'server' }),
  });
  const row = rowOf('Fake Five');
  expect(row.textContent).toContain('#TEST');
  expect(row.textContent).toContain('Role unknown');
  expect(row.textContent).not.toContain('locked');
  expect(row.querySelector('[title="Mastery: level 7 · 85,000 pts"]')).not.toBeNull();
  const rank = page().getByRole('button', { name: 'Gold I · 71 LP, 73W 61L · 54%' });
  expect(rank).toBeTruthy();

  // The tooltip names the queue the record is for.
  await userEvent.setup().hover(rank);
  expect(page().getByRole('tooltip').textContent).toBe('Ranked Solo/Duo');

  const mine = rowOf('Fake Me');
  expect(mine.textContent).toContain('You · ');
  expect(mine.textContent).toContain('Unranked');
  expect(mine.querySelector('[title="Your mastery: level 7 · 85,000 pts"]')).not.toBeNull();
});

test('while the server may answer: the client rank and a muted …', async () => {
  await renderBoard(true, {
    5: done(
      'Fake Five',
      { queue: 'flex', record: { ...gold, losses: null }, source: 'client' },
      true,
    ),
    6: { status: 'loading' },
    7: done('Fake Seven', { queue: 'solo', record: { ...gold, losses: null }, source: 'client' }),
  });
  expect(
    page().getByRole('button', { name: 'Gold I · 71 LP, season record loading' }),
  ).toBeTruthy();
  // No server answer: the rank alone, no season record.
  expect(page().getByRole('button', { name: 'Gold I · 71 LP' })).toBeTruthy();
  const loading = page()
    .getAllByText('…')
    .find((el) => el.closest('li')?.textContent?.includes(`#${ENEMY_PICKS[1]}`));
  expect(loading).toBeTruthy();
});

test('a hidden player stays as in champion select', async () => {
  await renderBoard(true, { 5: { status: 'hidden' } });
  const row = rowOf(`#${ENEMY_PICKS[0]}`);
  expect(row.textContent).toContain('locked');
  expect(row.textContent).not.toContain('TEST');
  expect(row.querySelector('[title^="Mastery"]')).toBeNull();
  expect(page().queryByRole('button', { name: /LP/ })).toBeNull();
});

test('bans are shown in champion select', async () => {
  await renderBoard(false, null);
  expect(page().getByText('Bans')).toBeTruthy();
});

test('bans are hidden in game', async () => {
  await renderBoard(true, null);
  expect(page().queryByText('Bans')).toBeNull();
  // Nothing about the players yet: the rows as in champion select.
  expect(page().getAllByText('locked').length).toBeGreaterThan(0);
});

test('the board stays once the game is over, headed "Game over"', async () => {
  await renderBoard(true, { 5: done('Fake Five', null) }, true);
  expect(page().getByText('Game over')).toBeTruthy();
  expect(page().queryByText('In game')).toBeNull();
  expect(rowOf('Fake Five')).toBeTruthy();
});

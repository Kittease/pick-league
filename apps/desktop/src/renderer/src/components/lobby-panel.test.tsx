import { beforeEach, expect, test } from 'bun:test';
import { page } from '@pick-league/ui/test/dom';
import { act, render, within } from '@testing-library/react';
import type { AppState } from '../../../core/app-state.ts';
import { deriveChampSelect } from '../../../core/champ-select.ts';
import { champSelectSession, LOCAL_CELL } from '../../../core/fixtures.ts';
import type { LobbyEntry } from '../../../core/lobby-info.ts';
import { installFakeBridge } from '../test/fake-app';
import { LobbyPanel } from './lobby-panel';

beforeEach(() => {
  installFakeBridge({
    currentVersion: '0.0.1',
    status: 'idle',
    version: null,
    progress: null,
    message: null,
  });
});

const gold = { tier: 'GOLD' as const, division: 1, lp: 71, wins: 73 };

function done(gameName: string, losses: number | null, serverPending = false): LobbyEntry {
  return {
    status: 'done',
    info: {
      riotId: { gameName, tagLine: 'TEST' },
      mastery: { level: 7, points: 85_000 },
      rank: {
        queue: 'solo',
        record: { ...gold, losses },
        source: losses === null ? 'client' : 'server',
      },
    },
    serverPending,
  };
}

async function renderPanel(side: 'blue' | 'red', lobby: AppState['lobby']) {
  const view = { ...deriveChampSelect(champSelectSession(), 'MIDDLE'), side };
  render(<LobbyPanel view={view} lobby={lobby} lookup={null} gameOver={false} />);
  await act(async () => {});
}

test('the blue team comes first also when the user plays on red', async () => {
  await renderPanel('red', {
    [LOCAL_CELL]: done('Fake Me', 61),
    5: done('Fake Five', 61),
  });
  const tables = page().getAllByRole('table');
  expect(tables.map((t) => t.getAttribute('aria-label'))).toEqual(['Blue team', 'Red team']);
  const [blue, red] = tables as [HTMLElement, HTMLElement];
  expect(blue.textContent).toContain('Enemy team');
  expect(blue.textContent).toContain('Fake Five#TEST');
  expect(red.textContent).toContain('Your team');
  expect(red.textContent).toContain('Fake Me#TEST');
  expect(page().getByText('Ranked Solo/Duo')).toBeTruthy();
  // Rank and season record with its win rate.
  expect(blue.textContent).toContain('Gold I');
  expect(blue.textContent).toContain('73W 61L');
  expect(within(blue).getByRole('meter', { name: 'Season win rate of Fake Five' })).toBeTruthy();
  expect(blue.textContent).toContain('85,000');
});

test('a hidden player is a row saying Hidden and nothing else; a pending record is …', async () => {
  await renderPanel('blue', { 5: { status: 'hidden' }, 6: done('Fake Six', null, true) });
  const enemies = page().getByRole('table', { name: 'Red team' });
  const rows = within(enemies).getAllByRole('row').slice(1);
  expect(rows).toHaveLength(5);
  const hidden = rows[0] as HTMLElement;
  // Their champion (the game shows it to everyone), then nothing but "Hidden".
  const cells = [...hidden.querySelectorAll('td')].map((td) => td.textContent);
  expect(cells.slice(1)).toEqual(['Hidden', '', '', '']);
  const pending = rows[1] as HTMLElement;
  expect(pending.textContent).toContain('Gold I');
  expect(pending.textContent).toContain('…');
  expect(within(pending).queryByRole('meter')).toBeNull();
});

test('mastery badges, a loading player, and a client rank without a season record', async () => {
  await renderPanel('blue', {
    [LOCAL_CELL]: done('Fake Me', 61),
    5: done('Fake Five', null),
    6: { status: 'loading' },
  });
  const ours = page().getByRole('table', { name: 'Blue team' });
  const theirs = page().getByRole('table', { name: 'Red team' });
  expect(ours.querySelector('[title="Your mastery: level 7 · 85,000 pts"]')).not.toBeNull();
  const [five, six] = within(theirs).getAllByRole('row').slice(1) as [HTMLElement, HTMLElement];
  expect(five.querySelector('[title="Mastery: level 7 · 85,000 pts"]')).not.toBeNull();
  // The client's rank only, and no server to wait for: no season record.
  expect(five.textContent).toContain('Gold I');
  expect([...five.querySelectorAll('td')].map((td) => td.textContent)[3]).toBe('—');
  expect(within(six).getAllByRole('cell')[1]?.textContent).toBe('…');
});

test('nothing about a hidden player is shown', async () => {
  await renderPanel('blue', { 5: { status: 'hidden' } });
  const theirs = page().getByRole('table', { name: 'Red team' });
  const hidden = within(theirs).getAllByRole('row')[1] as HTMLElement;
  expect(hidden.textContent).not.toContain('TEST');
  expect(hidden.querySelector('[title*="astery"]')).toBeNull();
  expect(within(hidden).queryByRole('meter')).toBeNull();
  expect(hidden.querySelector('img[src^="data:"]')).toBeNull();
});

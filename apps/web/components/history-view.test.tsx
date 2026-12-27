import { afterEach, describe, expect, test } from 'bun:test';
import type { HistoryPlayer, HistoryRanksResponse, HistoryResponse } from '@pick-league/shared';
import { PickLeagueDataProvider } from '@pick-league/ui/components/data-provider';
import type { PickLeagueData } from '@pick-league/ui/lib/data';
import type { ApiResult } from '@pick-league/ui/lib/types';
import { page } from '@pick-league/ui/test/dom';
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { type DataActions, DataProvider } from './data';
import { HistorySearch } from './history-search';
import { DOWNLOAD_URL, historyStateOf, NotUsingPickLeague, PlayerHistory } from './history-view';

// Set by the DOM preload (`packages/ui/src/test/dom-env.ts`, outside this package's typecheck).
declare global {
  var IS_REACT_ACT_ENVIRONMENT: boolean | undefined;
}

const ME: HistoryPlayer = { platform: 'EUW1', gameName: 'Fake Me', tagLine: 'TEST' };
const DONE = { state: 'done', games: 0, seasonGames: 0 } as const;

let root: Root | null = null;

async function show(node: ReactNode) {
  const container = document.body.appendChild(document.createElement('div'));
  root = createRoot(container);
  await act(async () => root?.render(node));
}

afterEach(async () => {
  await act(async () => root?.unmount());
  root = null;
  document.body.replaceChildren();
});

/** Types into a React-controlled input as the browser does. */
async function type(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(input, value);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
}

async function submit() {
  const form = document.querySelector('search form') as HTMLFormElement;
  await act(async () => form.requestSubmit());
}

describe('historyStateOf', () => {
  test('a history is found, NOT_FOUND is a player without the app, anything else an error', () => {
    expect(historyStateOf({ ok: true, data: {} })).toBe('found');
    expect(historyStateOf({ ok: false, code: 'NOT_FOUND', message: 'No ranked history' })).toBe(
      'not-using',
    );
    expect(historyStateOf({ ok: false, code: 'UNREACHABLE', message: 'down' })).toBe('error');
    expect(historyStateOf({ ok: false, code: 'RATE_LIMITED', message: 'slow down' })).toBe('error');
    expect(historyStateOf({ ok: false, code: null, message: 'API error 500' })).toBe('error');
  });
});

describe('NotUsingPickLeague', () => {
  test('invites to download the app in a new tab, and names the player', async () => {
    await show(<NotUsingPickLeague player={ME} />);
    const link = page().getByRole('link', { name: 'Download PickLeague here' });
    expect(link.textContent).toBe('here');
    expect(link.getAttribute('href')).toBe(DOWNLOAD_URL);
    expect(link.getAttribute('target')).toBe('_blank');
    expect(link.getAttribute('rel')).toBe('noreferrer');
    expect(page().getByRole('img').getAttribute('alt')).toMatch(/naafiri/i);
    expect(document.body.textContent).toContain('Not using PickLeague yet? Download it here!');
    expect(document.body.textContent).toContain('Fake Me#TEST has not opened it yet.');
  });
});

describe('HistorySearch', () => {
  function search(over: { initialError?: string } = {}) {
    const went: string[] = [];
    const node = (
      <HistorySearch
        defaultPlatform="NA1"
        initialError={over.initialError ?? null}
        onNavigate={(href) => went.push(href)}
      />
    );
    return { node, went };
  }

  test("a Riot ID goes to that player's page on the chosen server", async () => {
    const { node, went } = search();
    await show(node);
    await type(
      page().getByRole('textbox', { name: 'Riot ID' }) as HTMLInputElement,
      'Fake Me#TEST',
    );
    await submit();
    expect(went).toEqual(['/history/NA1/Fake%20Me/TEST']);
  });

  test('an input that is not a Riot ID says why under the field and goes nowhere', async () => {
    const { node, went } = search();
    await show(node);
    const input = page().getByRole('textbox', { name: 'Riot ID' }) as HTMLInputElement;
    await type(input, 'Fake Me');
    await submit();
    expect(went).toEqual([]);
    expect(page().getByText('Add the tag line: Name#TAG.')).toBeTruthy();
    expect(input.getAttribute('aria-invalid')).toBe('true');
    // Typing again clears it.
    await type(input, 'Fake Me#');
    expect(page().queryByText('Add the tag line: Name#TAG.')).toBeNull();
  });

  test("a link's error shows until the text changes", async () => {
    const { node } = search({ initialError: 'This link names no player: enter a Riot ID.' });
    await show(node);
    expect(page().getByText('This link names no player: enter a Riot ID.')).toBeTruthy();
    await type(page().getByRole('textbox', { name: 'Riot ID' }) as HTMLInputElement, 'F');
    expect(page().queryByText('This link names no player: enter a Riot ID.')).toBeNull();
  });
});

describe('PlayerHistory', () => {
  const RANKS: HistoryRanksResponse = {
    // Riot's spelling, whatever the link's.
    player: { platform: 'EUW1', gameName: 'Fake ME', tagLine: 'Test' },
    queues: [
      { queueId: 420, current: null, series: [] },
      { queueId: 440, current: null, series: [] },
    ],
    sync: DONE,
  };
  const HISTORY: HistoryResponse = {
    player: RANKS.player,
    games: [],
    nextBefore: null,
    sync: DONE,
  };

  function host(answers: ApiResult<HistoryRanksResponse>[]) {
    const calls = { ranks: 0, history: 0 };
    const unused = () => Promise.resolve({ ok: false as const, code: null, message: 'unused' });
    const data: PickLeagueData = {
      getTierList: unused,
      getTierListChampion: unused,
      getGenericBuild: unused,
      draftPicks: unused,
      draftBuild: unused,
      evaluateDraft: unused,
      getPatchNotesIndex: unused,
      getPatchNotes: unused,
      getRankedHistory: async () => {
        calls.history++;
        return { ok: true, data: HISTORY };
      },
      getRankedHistoryChampions: async () => ({ ok: false, code: null, message: 'unused' }),
      getRankedHistoryRanks: async () => {
        const answer = answers[Math.min(calls.ranks, answers.length - 1)];
        calls.ranks++;
        return answer as ApiResult<HistoryRanksResponse>;
      },
    };
    const node = (
      <PickLeagueDataProvider value={data}>
        <PlayerHistory player={ME} lookup={null} dataKey="k" active />
      </PickLeagueDataProvider>
    );
    return { node, data, calls };
  }

  test('a Riot ID without history shows the invitation, not an error', async () => {
    const { node } = host([{ ok: false, code: 'NOT_FOUND', message: 'No ranked history' }]);
    await show(node);
    await page().findByText(/Not using PickLeague yet\?/);
    expect(page().queryByText('Ranked history unavailable')).toBeNull();
  });

  test('a failure offers to try again, which reads again', async () => {
    const { node, calls } = host([
      { ok: false, code: 'UNREACHABLE', message: 'Cannot reach the PickLeague server' },
      { ok: true, data: RANKS },
    ]);
    await show(node);
    await page().findByText('Cannot reach the PickLeague server');
    expect(page().queryByRole('img')).toBeNull();
    await act(async () => page().getByRole('button', { name: 'Try again' }).click());
    await page().findByRole('heading', { name: /Fake ME/ });
    expect(calls.ranks).toBe(2);
  });

  test("a found player gets the shared view, handed the first read, in Riot's spelling", async () => {
    const { node, calls } = host([{ ok: true, data: RANKS }]);
    await show(node);
    const heading = await page().findByRole('heading', { name: /Fake ME/ });
    expect(heading.textContent).toBe('Fake ME #Test');
    await page().findByText('Ranked games appear here after the next game.');
    // The rank cards' first read was this page's own: the view did not ask for it again.
    await act(async () => new Promise((r) => setTimeout(r, 400)));
    expect(calls.ranks).toBe(1);
    expect(calls.history).toBeGreaterThan(0);
  });

  test("the site's own provider hands over the champion stats: their tab shows and reads", async () => {
    const { data } = host([{ ok: true, data: RANKS }]);
    let asked: HistoryPlayer | null = null;
    const actions = {
      ...data,
      getRankedHistoryChampions: async (player: HistoryPlayer) => {
        asked = player;
        return {
          ok: true as const,
          data: { player: RANKS.player, games: [], masteries: null, sync: DONE },
        };
      },
    } as DataActions;
    await show(
      <DataProvider actions={actions} initialTierList={null}>
        <PlayerHistory player={ME} lookup={null} dataKey="k" active />
      </DataProvider>,
    );
    const tab = await page().findByRole('tab', { name: 'Champions' });
    await act(async () => tab.click());
    await page().findByText('Champion stats appear here after the next ranked game.');
    expect(asked as HistoryPlayer | null).toEqual(RANKS.player);
  });
});

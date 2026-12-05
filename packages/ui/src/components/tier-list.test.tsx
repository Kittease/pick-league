import { beforeEach, expect, test } from 'bun:test';
import type {
  Position,
  StaticChampionDto,
  TierListChampionResponse,
  TierListEntry,
  TierListFilters,
  TierListResponse,
} from '@pick-league/shared';
import { PickLeagueDataProvider } from '@pick-league/ui/components/data-provider';
import { type TierListHandle, TierListPage } from '@pick-league/ui/components/tier-list';
import type { PickLeagueData } from '@pick-league/ui/lib/data';
import type { StaticLookup } from '@pick-league/ui/lib/static-lookup';
import { page, runAgent } from '@pick-league/ui/test/dom';
import { act, render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAgent } from '@ui-sdk/react/agent';
import { createRef } from 'react';

const agent = createAgent();

const CHAMPIONS: Record<number, string> = { 9001: 'Alphanaut', 9002: 'Bravoka', 9003: 'Corvex' };

const lookup = {
  champion: (id: number | null | undefined) =>
    id && CHAMPIONS[id]
      ? ({ id, name: CHAMPIONS[id], iconUrl: '' } as unknown as StaticChampionDto)
      : undefined,
} as unknown as StaticLookup;

function entry(championId: number, score: number): TierListEntry {
  return {
    championId,
    tier: 'A',
    score,
    winRate: 0.5 + score,
    games: 1000,
    pickRate: 0.05,
    banRate: 0.01,
    confidence: 0.9,
    patchesUsed: ['99.1'],
  };
}

let requests: { role: Position; filters?: TierListFilters }[] = [];

const data = {
  getTierList: async (role: Position, filters?: TierListFilters) => {
    requests.push({ role, filters });
    const response: TierListResponse = {
      role,
      patch: '99.1',
      filters: filters ?? { platform: 'ALL', rank: 'DIAMOND' },
      roleGames: 3000,
      entries: [entry(9001, 0.03), entry(9002, 0.02), entry(9003, 0.01)],
    };
    return { ok: true, data: response };
  },
  getTierListChampion: async () =>
    championDetails
      ? { ok: true, data: championDetails }
      : { ok: false, code: null, message: 'not in this test' },
} as unknown as PickLeagueData;

let championDetails: TierListChampionResponse | null = null;

function details(over: Partial<TierListChampionResponse> = {}): TierListChampionResponse {
  return {
    role: 'MIDDLE',
    patch: '99.1',
    filters: { platform: 'ALL', rank: 'DIAMOND' },
    championId: 9002,
    patchesUsed: ['99.1'],
    games: 1000,
    winRate: 0.52,
    matchups: [],
    duos: [],
    synergies: [],
    gameLength: { early: 0.024, late: -0.018, earlyGames: 400, lateGames: 300 },
    ...over,
  };
}

function renderTierList() {
  const handle = createRef<TierListHandle>();
  render(
    <PickLeagueDataProvider value={data}>
      <TierListPage lookup={lookup} initialRole="MIDDLE" handleRef={handle} />
    </PickLeagueDataProvider>,
  );
  return handle;
}

const option = (name: string) => page().getByRole('option', { name: new RegExp(name) });

async function loaded() {
  await page().findByRole('listbox', { name: 'Champions' });
}

beforeEach(() => {
  requests = [];
  championDetails = null;
  localStorage.clear();
});

test('champion details show the power curve when served, the game length buckets otherwise', async () => {
  championDetails = details({
    powerCurve: {
      byMinute: Array.from({ length: 36 }, (_, m) => (m < 15 ? -0.005 : 0.004)),
      bands: { early: -0.05, mid: 0.02, late: 0.04, style: 'late' },
      games: 4200,
    },
  });
  renderTierList();
  await loaded();
  const user = userEvent.setup();
  await user.click(option('Bravoka'));
  expect(
    await page().findByRole('img', { name: /^Weaker until 14 min, stronger from 15 min/ }),
  ).toBeTruthy();
  expect(page().queryByText('Early game')).toBeNull();

  championDetails = details({ championId: 9003 });
  await user.click(option('Corvex'));
  expect(await page().findByText('Early game')).toBeTruthy();
  expect(page().queryByRole('img', { name: /stronger from/ })).toBeNull();
});

test('every control an agent sees has a name', async () => {
  renderTierList();
  await loaded();

  const entries = agent
    .snapshot()
    .filter((e) => !e.offPage && e.component !== 'more' && e.component !== 'closed');
  for (const e of entries) expect(e.label, `${e.component} ${e.ref} has no name`).toBeTruthy();
  const labels = entries.map((e) => e.label);
  for (const label of ['Role', 'Server', 'Search champion', 'Champions']) {
    expect(labels, `${label} is missing from the snapshot`).toContain(label);
  }
  expect(entries.find((e) => e.label === 'Champions')?.items?.map((i) => i.label)).toEqual([
    'Alphanaut',
    'Bravoka',
    'Corvex',
  ]);
});

test('an agent switches the role, sets the server and opens a champion', async () => {
  renderTierList();
  await loaded();

  const result = await runAgent(agent, [
    { ref: 'Role', action: 'setValue', args: ['Top'] },
    { ref: 'Server', action: 'setValue', args: ['KR'] },
    { ref: 'Champions', action: 'setValue', args: ['Bravoka'] },
  ]);
  expect(result.ok, result.error?.message).toBe(true);
  await waitFor(() =>
    expect(requests.at(-1)).toMatchObject({ role: 'TOP', filters: { platform: 'KR' } }),
  );
  await waitFor(() => expect(option('Bravoka').getAttribute('aria-selected')).toBe('true'));
  expect(page().getByRole('button', { name: 'Close details' })).toBeTruthy();
});

test('each champion is named by its name and described by its figures', async () => {
  renderTierList();
  await loaded();
  expect(
    page().getByRole('option', {
      name: 'Bravoka',
      description:
        'Tier A, +2.0 vs the role, 52.0% win rate, 1.0k games, 5.0% pick rate, 1.0% ban rate, High confidence',
    }),
  ).toBeTruthy();
});

test('the search field leads into the list, arrows browse and Enter opens a champion', async () => {
  const handle = renderTierList();
  await loaded();
  const user = userEvent.setup();

  await user.click(page().getByRole('searchbox', { name: 'Search champion' }));
  await user.keyboard('{Tab}');
  expect(document.activeElement).toBe(option('Alphanaut'));
  await user.keyboard('{ArrowDown}');
  expect(document.activeElement).toBe(option('Bravoka'));
  expect(option('Bravoka').getAttribute('aria-selected')).toBe('false');

  await user.keyboard('{Enter}');
  expect(option('Bravoka').getAttribute('aria-selected')).toBe('true');
  expect(handle.current?.escapeState().tierList).toBe('details');

  act(() => handle.current?.escape('close-details'));
  expect(option('Bravoka').getAttribute('aria-selected')).toBe('false');
  expect(handle.current?.escapeState().tierList).toBe('list');
});

test('pressing the open champion again closes its details', async () => {
  const handle = renderTierList();
  await loaded();
  const user = userEvent.setup();

  await user.click(option('Corvex'));
  expect(handle.current?.escapeState().tierList).toBe('details');
  await user.click(option('Corvex'));
  expect(handle.current?.escapeState().tierList).toBe('list');
});

test('arrows move between roles without loading them, Enter loads the focused one', async () => {
  renderTierList();
  await loaded();
  const user = userEvent.setup();

  const tab = (name: string) => page().getByRole('tab', { name });
  act(() => tab('Mid').focus());
  await user.keyboard('{ArrowRight}');
  expect(document.activeElement).toBe(tab('Bot'));
  expect(tab('Mid').getAttribute('aria-selected')).toBe('true');
  expect(requests.some((r) => r.role === 'BOTTOM')).toBe(false);

  await user.keyboard('{Enter}');
  expect(tab('Bot').getAttribute('aria-selected')).toBe('true');
  await waitFor(() => expect(requests.some((r) => r.role === 'BOTTOM')).toBe(true));
});

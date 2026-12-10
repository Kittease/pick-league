import { expect, test } from 'bun:test';
import type {
  PickCandidate,
  PicksRequestInput,
  StaticChampionDto,
  StaticItemDto,
} from '@pick-league/shared';
import { PickLeagueDataProvider } from '@pick-league/ui/components/data-provider';
import { DraftPlanner } from '@pick-league/ui/components/draft-planner';
import type { PickLeagueData } from '@pick-league/ui/lib/data';
import type { StaticLookup } from '@pick-league/ui/lib/static-lookup';
import { page, runAgent } from '@pick-league/ui/test/dom';
import { render, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAgent } from '@ui-sdk/react/agent';

const agent = createAgent();

// Obviously fake champions: the planner only needs ids, names and icons.
const NAMES = ['Ashfang', 'Brightmoor', 'Cindervale', 'Duskwhit', 'Emberlyn', 'Frostkell'];
const CHAMPIONS: StaticChampionDto[] = NAMES.map((name, i) => ({
  id: i + 1,
  slug: name.toLowerCase(),
  name,
  tags: [],
  attackRange: 125,
  info: { attack: 5, defense: 5, magic: 5, difficulty: 5 },
  iconUrl: `https://example.test/${name}.png`,
  spells: [],
}));

const lookup: StaticLookup = {
  version: '0.0.0',
  patch: '99.1',
  champions: CHAMPIONS,
  champion: (id) => CHAMPIONS.find((c) => c.id === id),
  item: () => undefined as StaticItemDto | undefined,
  rune: () => undefined,
  tree: () => undefined,
  shard: () => undefined,
  spell: () => undefined,
  trees: [],
  treeRows: () => [],
  shardRows: [],
};

const candidate = (championId: number, score: number): PickCandidate => ({
  championId,
  score,
  confidence: 0.9,
  patchesUsed: ['99.1'],
  games: 1000,
  winRate: 0.5 + score,
  reasons: [{ kind: 'base', label: `Fake reason for #${championId}`, delta: score, games: 1000 }],
});

const unavailable = { ok: false as const, code: null, message: 'not in this test' };

function fakeData(picks: PicksRequestInput[]): PickLeagueData {
  return {
    getTierList: async () => unavailable,
    getTierListChampion: async () => unavailable,
    getGenericBuild: async () => unavailable,
    draftPicks: async (request) => {
      picks.push(request);
      return {
        ok: true,
        data: {
          role: request.role,
          patch: '99.1',
          // No `tier` (an older API): tiered here, Duskwhit 4 points below the best.
          candidates: [
            candidate(2, 0.03),
            candidate(1, 0.02),
            candidate(3, 0.01),
            candidate(4, -0.01),
          ],
        },
      };
    },
    draftBuild: async () => unavailable,
    evaluateDraft: async () => unavailable,
    getPatchNotesIndex: async () => unavailable,
    getPatchNotes: async () => unavailable,
  };
}

function renderPlanner() {
  const picks: PicksRequestInput[] = [];
  render(
    <PickLeagueDataProvider value={fakeData(picks)}>
      <DraftPlanner lookup={lookup} />
    </PickLeagueDataProvider>,
  );
  return { picks };
}

/** Skips the ten bans of a solo/duo draft and waits for the first pick's ranking. */
async function skipBans() {
  const user = userEvent.setup();
  for (let i = 0; i < 10; i++) {
    await user.click(page().getByRole('button', { name: 'No ban' }));
  }
  await page().findByRole('group', { name: 'Champions to pick' });
  await page().findByText('Best picks · Blue Top', {}, { timeout: 2000 });
}

const tilesOf = (name: string) => [
  ...page().getByRole('group', { name }).querySelectorAll('[data-slot="champion-pool-tile"]'),
];

test('every control is named, for people and agents', async () => {
  renderPlanner();
  const banning = agent
    .snapshot()
    .filter((e) => !e.offPage && e.component !== 'more' && e.component !== 'closed');
  for (const entry of banning) {
    expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
  }
  expect(banning.map((e) => e.label)).toContain('Champions to ban');

  await skipBans();
  const picking = agent
    .snapshot()
    .filter((e) => !e.offPage && e.component !== 'more' && e.component !== 'closed');
  for (const entry of picking) {
    expect(entry.label, `${entry.component} ${entry.ref} has no name`).toBeTruthy();
  }
  const labels = picking.map((e) => e.label);
  for (const label of ['Champions to pick', 'Role picked for', 'Search champion']) {
    expect(labels, `${label} is missing from the snapshot`).toContain(label);
  }
});

test('an agent changes the role, then picks a champion by its name', async () => {
  const { picks } = renderPlanner();
  await skipBans();

  const role = await runAgent(agent, [
    { ref: 'Role picked for', action: 'setValue', args: ['Jungle'] },
  ]);
  expect(role.ok, role.error?.message).toBe(true);
  expect(page().getByRole('radio', { name: 'Jungle' }).getAttribute('aria-checked')).toBe('true');
  await waitFor(() => expect(picks.at(-1)?.role).toBe('JUNGLE'));
  await page().findByText('Best picks · Blue Jungle', {}, { timeout: 2000 });

  const pick = await runAgent(agent, [
    { ref: 'Champions to pick', action: 'choose', args: ['Brightmoor'] },
  ]);
  expect(pick.ok, pick.error?.message).toBe(true);
  expect(page().getByText(/R1 · Red picks/)).toBeTruthy();
  const blue = page().getByText('Blue side').closest('aside') ?? document.body;
  expect(blue.textContent).toContain('Brightmoor');
});

test('picks grouped under their tiers, then the rest, with one tab stop for the whole pool', async () => {
  renderPlanner();
  await skipBans();
  expect(tilesOf('Best picks · Blue Top, tier 1').map((t) => t.textContent)).toEqual([
    expect.stringContaining('Brightmoor'),
    expect.stringContaining('Ashfang'),
    expect.stringContaining('Cindervale'),
  ]);
  expect(tilesOf('Best picks · Blue Top, tier 2').map((t) => t.textContent)).toEqual([
    expect.stringContaining('Duskwhit'),
  ]);
  // Only the tiers with picks, and no rank numbers on the tiles.
  expect(page().getByText('within 2.5 points of the best')).toBeTruthy();
  expect(page().getByText('2.5–5 points below the best')).toBeTruthy();
  expect(page().queryByText('5–7.5 points below the best')).toBeNull();
  expect(tilesOf('Best picks · Blue Top, tier 1')[0]?.textContent).toMatch(/^Brightmoor/);
  expect(page().getByText(/not reliably distinguishable/)).toBeTruthy();
  const pool = page().getByRole('group', { name: 'Champions to pick' });
  expect(pool.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
});

test('Tab or ArrowDown from the search enters the pool, Enter picks the focused champion', async () => {
  renderPlanner();
  await skipBans();
  const user = userEvent.setup();
  const search = page().getByRole('searchbox', { name: 'Search champion' });

  search.focus();
  await user.keyboard('{ArrowDown}');
  expect(document.activeElement?.textContent).toContain('Brightmoor');

  search.focus();
  await user.tab();
  expect(document.activeElement?.textContent).toContain('Brightmoor');
  await user.keyboard('{Enter}');
  expect(page().getByText(/R1 · Red picks/)).toBeTruthy();
});

test('arrows move the role chooser, which keeps one tab stop', async () => {
  renderPlanner();
  await skipBans();
  const user = userEvent.setup();
  const top = page().getByRole('radio', { name: 'Top' });
  expect(top.getAttribute('aria-checked')).toBe('true');
  top.focus();
  await user.keyboard('{ArrowRight}');
  expect(page().getByRole('radio', { name: 'Jungle' }).getAttribute('aria-checked')).toBe('true');
  const group = page().getByRole('radiogroup', { name: 'Role picked for' });
  expect(group.querySelectorAll('[tabindex="0"]')).toHaveLength(1);
});

test("a ranked champion's reasons show on keyboard focus, without taking the press", async () => {
  renderPlanner();
  await skipBans();
  const user = userEvent.setup();
  page().getByRole('searchbox', { name: 'Search champion' }).focus();
  await user.tab();
  const card = await page().findByText('Fake reason for #2', {}, { timeout: 2000 });
  expect(card).toBeTruthy();
});

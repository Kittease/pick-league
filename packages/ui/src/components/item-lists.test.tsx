import { expect, test } from 'bun:test';
import type { ItemOption } from '@pick-league/shared';
import {
  flagSentence,
  flagText,
  ItemOptionList,
  type ItemSort,
  ItemSortControl,
  StarterList,
  slotShare,
  sortOptions,
  stageGroupLabel,
  stageGroups,
  stageLabel,
  stageOf,
  starterName,
} from '@pick-league/ui/components/item-lists';
import { page } from '@pick-league/ui/test/dom';
import { render, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';

function option(itemId: number, usualStage: number | null, share: number): ItemOption {
  return {
    itemId,
    avgPos: null,
    usualStage,
    games: 1000,
    share,
    winRate: 0.5,
    delta: 0,
    impact: 0,
    confidence: 0.8,
    reasons: [],
  };
}

// In the API's order: the usual build.
const OPTIONS: ItemOption[] = [
  option(902, 0, 0.7),
  {
    ...option(901, 1, 0.1),
    delta: -0.024,
    impact: -0.024,
    flag: { kind: 'avoid', points: -2.4, uncertainty: 0.5, purchases: 3120 },
    reasons: [
      { kind: 'base', label: 'Avoid as item 2: …', delta: -0.024, games: 3120 },
      {
        kind: 'popularity',
        label: 'Usually item 2, bought in 10.0% of games',
        delta: 0,
        games: 1000,
      },
    ],
  },
  {
    ...option(903, 1, 0.3),
    flag: { kind: 'underrated', points: 1.9, uncertainty: 0.4, purchases: 4000 },
    adaptations: [
      {
        kind: 'vs_comp',
        label: 'Bought in 57% of games against AD-heavy teams (24% otherwise)',
        share: 0.57,
        otherShare: 0.24,
        games: 2000,
        trait: 'AD_HEAVY',
      },
    ],
  },
];

test('the usual build keeps the API order; popularity puts the most built first', () => {
  const ids = (sort: ItemSort) => sortOptions(OPTIONS, sort).map((o) => o.itemId);
  expect(ids('usual')).toEqual([902, 901, 903]);
  expect(ids('popularity')).toEqual([902, 903, 901]);
});

test('usual stage and flags as shown', () => {
  expect(stageLabel('legendary', 0)).toBe('item 1');
  expect(stageLabel('legendary', null)).toBe('—');
  expect(stageLabel('boots', 0)).toBe('first');
  expect(stageLabel('boots', 2)).toBe('after 2');
  expect(stageLabel('boots', undefined)).toBe('—');
  expect(flagText({ kind: 'avoid', points: -2.4, uncertainty: 0.5, purchases: 1 })).toBe(
    'Avoid −2.4',
  );
  expect(flagText({ kind: 'underrated', points: 1.9, uncertainty: 0.4, purchases: 1 })).toBe(
    'Underrated +1.9',
  );
  expect(
    flagSentence('legendary', 1, {
      kind: 'avoid',
      points: -2.4,
      uncertainty: 0.5,
      purchases: 3120,
    }),
  ).toBe(
    'Players who bought it as their second item won 2.4 points less often than their gold and experience at that moment predicted (± 0.5 points, 3,120 purchases).',
  );
  expect(
    flagSentence('boots', 0, { kind: 'underrated', points: 1.2, uncertainty: 0.3, purchases: 900 }),
  ).toMatch(/^Players who bought them before their first item won 1\.2 points more often/);
});

test('a starting purchase names each item once, with its count', () => {
  expect(starterName([1055, 2003, 2003], null)).toBe('Item 1055 + Item 2003 ×2');
});

function Lists() {
  const [sort, setSort] = useState<ItemSort>('usual');
  return (
    <>
      <ItemSortControl value={sort} onChange={setSort} />
      <ItemOptionList
        label="Legendary items"
        kind="legendary"
        options={OPTIONS}
        sort={sort}
        lookup={null}
      />
    </>
  );
}

/** Each row's text, in order (rows are the popover triggers). */
const rows = (name = 'Legendary items') =>
  within(page().getByRole('list', { name }))
    .getAllByRole('button')
    .map((b) => b.textContent ?? '');

test('usual build: one group per usual stage, the most built first inside it', () => {
  expect(stageGroups(OPTIONS).map((g) => [g.stage, g.options.map((o) => o.itemId)])).toEqual([
    [0, [902]],
    [1, [903, 901]],
  ]);
  expect(stageGroupLabel(1)).toBe('Item 2');
  expect(stageGroupLabel(null)).toBe('Other');
  // Unknown stages last; stages nobody buys at have no group.
  expect(stageGroups([option(1, null, 0.5), option(2, 3, 0.2)]).map((g) => g.stage)).toEqual([
    3,
    null,
  ]);
});

test('rows: no numbers, badges only on flagged items, the adaptation under the name', () => {
  render(<Lists />);
  expect(within(page().getByRole('list', { name: 'Item 1' })).getAllByRole('button')).toHaveLength(
    1,
  );
  expect(page().queryByRole('list', { name: 'Item 3' })).toBeNull();
  const [plain, underrated, avoid] = rows();
  // Icon fallback, name, built share: no rank, no "Usually" column inside the groups.
  expect(plain).toBe('?Item 90270%');
  expect(avoid).toBe('?Item 901Avoid −2.410%');
  expect(underrated).toContain('Underrated +1.9');
  expect(underrated).toContain('Bought in 57% of games against AD-heavy teams (24% otherwise)');
  expect(page().queryByText('Impact')).toBeNull();
  expect(page().queryByText('Usually')).toBeNull();
});

test('two sorts, "Usual build" first: popularity has no groups and says the usual stage', async () => {
  render(<Lists />);
  const user = userEvent.setup();
  const ids = () => rows().map((r) => r.match(/^\?Item (90\d)/)?.[1]);
  expect(
    page()
      .getAllByRole('radio')
      .map((r) => r.textContent),
  ).toEqual(['Usual build', 'Popularity']);
  expect(ids()).toEqual(['902', '903', '901']);
  await user.click(page().getByRole('radio', { name: 'Popularity' }));
  expect(page().queryByRole('heading', { name: 'Item 1' })).toBeNull();
  expect(page().getByText('Usually')).toBeTruthy();
  expect(rows()).toEqual([
    '?Item 902item 170%',
    expect.stringMatching(/^\?Item 903Underrated \+1\.9.*item 230%$/),
    '?Item 901Avoid −2.4item 210%',
  ]);
  await user.click(page().getByRole('radio', { name: 'Usual build' }));
  expect(
    page()
      .getAllByRole('heading')
      .map((h) => h.textContent),
  ).toEqual(['Item 1', 'Item 2']);
});

/** A row of a slot as the API sends it now: the item's share of that slot's purchases. */
const slot = (
  itemId: number,
  stage: number,
  stageShare: number,
  stagePurchases: number,
  share: number,
): ItemOption => ({ ...option(itemId, stage, share), stage, stageShare, stagePurchases });

// Item 903 is a regular choice in two slots.
const SLOTS: ItemOption[] = [
  slot(902, 0, 0.9, 900, 0.7),
  slot(903, 0, 0.1, 100, 0.6),
  slot(903, 1, 0.55, 500, 0.6),
  slot(901, 1, 0.45, 410, 0.45),
];

test('slot rows: each slot shows its own shares, an item once per slot', () => {
  expect(
    stageGroups(SLOTS).map((g) => [g.stage, g.options.map((o) => [o.itemId, slotShare(o)])]),
  ).toEqual([
    [
      0,
      [
        [902, 0.9],
        [903, 0.1],
      ],
    ],
    [
      1,
      [
        [903, 0.55],
        [901, 0.45],
      ],
    ],
  ]);
  render(
    <ItemOptionList
      label="Legendary items"
      kind="legendary"
      options={SLOTS}
      sort="usual"
      lookup={null}
    />,
  );
  // The shares of a slot add up to 100% at most: they are shares of that slot, not of games.
  expect(rows()).toEqual(['?Item 90290%', '?Item 90310%', '?Item 90355%', '?Item 90145%']);
  expect(page().getByText('Chosen')).toBeTruthy();
  expect(page().queryByText('Built')).toBeNull();
});

test('slot rows by popularity: each item once, at its most bought slot, by share of games', () => {
  expect(sortOptions(SLOTS, 'popularity').map((o) => [o.itemId, stageOf(o)])).toEqual([
    [902, 0],
    [903, 1],
    [901, 1],
  ]);
  render(
    <ItemOptionList
      label="Legendary items"
      kind="legendary"
      options={SLOTS}
      sort="popularity"
      lookup={null}
    />,
  );
  expect(rows()).toEqual(['?Item 902item 170%', '?Item 903item 260%', '?Item 901item 245%']);
  expect(page().getByText('Built')).toBeTruthy();
});

test('boots: no groups, no numbers, they say when they are usually bought', () => {
  render(
    <ItemOptionList
      label="Boots"
      kind="boots"
      options={[option(3047, 1, 0.6), option(3111, 0, 0.3)]}
      sort="usual"
      lookup={null}
    />,
  );
  expect(page().queryAllByRole('heading')).toHaveLength(0);
  expect(rows('Boots')).toEqual(['?Item 3047after 160%', '?Item 3111first30%']);
});

test('starters in the order the server ranked them, with their delta', () => {
  render(
    <StarterList
      lookup={null}
      starters={[
        {
          itemIds: [1055, 2003],
          games: 500,
          share: 0.08,
          winRate: 0.51,
          delta: 0.004,
          impact: 0.004,
          confidence: 0.6,
          reasons: [
            {
              kind: 'base',
              label: 'Started in 8.0% of games, 51.0% win rate, +0.4% vs the other starts',
              delta: 0.004,
              games: 500,
            },
          ],
        },
      ]}
    />,
  );
  const list = page().getByRole('list', { name: 'Starting items' });
  expect(list.textContent).toContain('Item 1055 + Item 2003');
  expect(list.textContent).toContain('+0.4');
});

test('a start says how it is taken against the lane opponent; an item names both enemy bot laners', () => {
  const vsChampion = (name: string, championId: number, share: number) => ({
    kind: 'matchup' as const,
    label: `in ${share}% of games against ${name}`,
    share: share / 100,
    otherShare: 0.1,
    games: 800,
    championId,
  });
  render(
    <>
      <StarterList
        lookup={null}
        starters={[
          {
            itemIds: [1054, 2003],
            games: 500,
            share: 0.18,
            winRate: 0.5,
            delta: 0,
            impact: 0,
            confidence: 0.6,
            adaptations: [
              {
                ...vsChampion('Vayne', 67, 51),
                label: 'Started in 51% of games against Vayne (17% otherwise)',
              },
            ],
            reasons: [],
          },
        ]}
      />
      <ItemOptionList
        label="Legendary"
        kind="legendary"
        sort="popularity"
        lookup={null}
        options={[
          {
            ...option(3222, 1, 0.14),
            adaptations: [
              {
                ...vsChampion('Ashe', 22, 29),
                label: 'Bought in 29% of games against Ashe (13% otherwise)',
              },
              {
                kind: 'vs_comp',
                label: 'Bought in 25% of games against high-CC teams (12% otherwise)',
                share: 0.25,
                otherShare: 0.12,
                games: 9000,
                trait: 'HIGH_CC',
              },
              {
                ...vsChampion('Leona', 89, 28),
                label: 'Bought in 28% of games against Leona (12% otherwise)',
              },
            ],
          },
        ]}
      />
    </>,
  );
  expect(page().getByRole('list', { name: 'Starting items' }).textContent).toContain(
    'Started in 51% of games against Vayne (17% otherwise)',
  );
  const item = page().getByRole('list', { name: 'Legendary' }).textContent;
  expect(item).toContain('Bought in 29% of games against Ashe (13% otherwise)');
  expect(item).toContain('Bought in 28% of games against Leona (12% otherwise)');
  expect(item).not.toContain('high-CC');
});

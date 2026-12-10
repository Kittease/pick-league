import { expect, test } from 'bun:test';
import type { ItemOption } from '@pick-league/shared';
import {
  flagSentence,
  flagText,
  ItemOptionList,
  type ItemSort,
  ItemSortControl,
  StarterList,
  sortOptions,
  stageLabel,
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

const rows = () =>
  within(page().getByRole('list', { name: 'Legendary items' }))
    .getAllByRole('listitem')
    .map((li) => li.textContent ?? '');

test('rows: badges only on flagged items, the adaptation under the name, no score column', () => {
  render(<Lists />);
  const [plain, avoid, underrated] = rows();
  expect(plain).toBe('1?Item 902item 170%');
  expect(avoid).toBe('2?Item 901Avoid −2.4item 210%');
  expect(underrated).toContain('Underrated +1.9');
  expect(underrated).toContain('Bought in 57% of games against AD-heavy teams (24% otherwise)');
  expect(page().queryByText('Impact')).toBeNull();
  expect(page().getByText('Usually')).toBeTruthy();
});

test('two sorts, "Usual build" first; the control reorders the list and renumbers it', async () => {
  render(<Lists />);
  const user = userEvent.setup();
  const order = () =>
    rows().map((r) =>
      r
        .match(/^(\d)\?Item (\d+)/)
        ?.slice(1)
        .join(':'),
    );
  expect(
    page()
      .getAllByRole('radio')
      .map((r) => r.textContent),
  ).toEqual(['Usual build', 'Popularity']);
  expect(order()).toEqual(['1:902', '2:901', '3:903']);
  await user.click(page().getByRole('radio', { name: 'Popularity' }));
  expect(order()).toEqual(['1:902', '2:903', '3:901']);
  await user.click(page().getByRole('radio', { name: 'Usual build' }));
  expect(order()).toEqual(['1:902', '2:901', '3:903']);
});

test('boots say when they are usually bought', () => {
  render(
    <ItemOptionList
      label="Boots"
      kind="boots"
      options={[option(3047, 1, 0.6), option(3111, 0, 0.3)]}
      sort="usual"
      lookup={null}
    />,
  );
  expect(
    within(page().getByRole('list', { name: 'Boots' }))
      .getAllByRole('listitem')
      .map((li) => li.textContent),
  ).toEqual(['1?Item 3047after 160%', '2?Item 3111first30%']);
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

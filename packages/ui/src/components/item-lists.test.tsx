import { expect, test } from 'bun:test';
import type { ItemOption } from '@pick-league/shared';
import {
  ItemOptionList,
  type ItemSort,
  ItemSortControl,
  StarterList,
  sortOptions,
  starterName,
} from '@pick-league/ui/components/item-lists';
import { page } from '@pick-league/ui/test/dom';
import { render, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useState } from 'react';

function option(itemId: number, impact: number, avgPos: number | null, share: number): ItemOption {
  return {
    itemId,
    avgPos,
    games: 1000,
    share,
    winRate: 0.5,
    delta: impact,
    impact,
    confidence: 0.8,
    reasons: [],
  };
}

const OPTIONS = [
  option(901, 0.02, 3, 0.1),
  option(902, -0.01, 1, 0.7),
  option(903, 0.005, null, 0.3),
];

test('sorted by impact, build order (unknown slots last) or popularity', () => {
  const ids = (sort: ItemSort) => sortOptions(OPTIONS, sort).map((o) => o.itemId);
  expect(ids('impact')).toEqual([901, 903, 902]);
  expect(ids('order')).toEqual([902, 901, 903]);
  expect(ids('popularity')).toEqual([902, 903, 901]);
});

test('a starting purchase names each item once, with its count', () => {
  expect(starterName([1055, 2003, 2003], null)).toBe('Item 1055 + Item 2003 ×2');
});

function Lists() {
  const [sort, setSort] = useState<ItemSort>('impact');
  return (
    <>
      <ItemSortControl value={sort} onChange={setSort} />
      <ItemOptionList label="Legendary items" options={OPTIONS} sort={sort} lookup={null} />
    </>
  );
}

test('the sort control reorders the list and renumbers it', async () => {
  render(<Lists />);
  const user = userEvent.setup();
  const rows = () =>
    within(page().getByRole('list', { name: 'Legendary items' }))
      .getAllByRole('listitem')
      .map((li) =>
        li.textContent
          ?.match(/^(\d+)\?Item (\d+)/)
          ?.slice(1)
          .join(':'),
      );
  expect(rows()).toEqual(['1:901', '2:903', '3:902']);
  await user.click(page().getByRole('radio', { name: 'Build order' }));
  expect(rows()).toEqual(['1:902', '2:901', '3:903']);
  await user.click(page().getByRole('radio', { name: 'Popularity' }));
  expect(rows()).toEqual(['1:902', '2:903', '3:901']);
});

test('starters in the order the server ranked them, with their context reason', () => {
  render(
    <StarterList
      lookup={null}
      starters={[
        {
          itemIds: [1055, 2003],
          games: 500,
          share: 0.08,
          winRate: 0.51,
          delta: -0.001,
          impact: 0.004,
          confidence: 0.6,
          reasons: [
            {
              kind: 'matchup',
              label: '+0.5% than usual vs Caitlyn (512 games)',
              delta: 0.005,
              games: 512,
            },
          ],
        },
      ]}
    />,
  );
  const list = page().getByRole('list', { name: 'Starting items' });
  expect(list.textContent).toContain('Item 1055 + Item 2003');
  expect(list.textContent).toContain('vs Caitlyn');
});

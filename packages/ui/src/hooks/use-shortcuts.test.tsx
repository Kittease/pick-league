import { expect, test } from 'bun:test';
import { FilterSelect } from '@pick-league/ui/components/filter-select';
import { useShortcuts } from '@pick-league/ui/hooks/use-shortcuts';
import type { Shortcut } from '@pick-league/ui/lib/shortcuts';
import { page } from '@pick-league/ui/test/dom';
import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { Listbox, ListboxItem } from '@ui-sdk/react/listbox';

function Page({ onShortcut }: { onShortcut: (s: Shortcut) => void }) {
  useShortcuts((s) => {
    onShortcut(s);
    return true;
  });
  return (
    <>
      <FilterSelect<'all' | 'kr'>
        label="Server"
        value="all"
        labels={{ all: 'All servers', kr: 'KR' }}
        onChange={() => {}}
      />
      <Listbox aria-label="Champions">
        <ListboxItem value="alpha">Alphanaut</ListboxItem>
        <ListboxItem value="bravo">Bravoka</ListboxItem>
      </Listbox>
    </>
  );
}

test('an always-visible list does not hold back the shortcuts', async () => {
  const used: Shortcut[] = [];
  render(<Page onShortcut={(s) => used.push(s)} />);
  await act(async () => {});
  const user = userEvent.setup();

  act(() => page().getByRole('option', { name: 'Alphanaut' }).focus());
  await user.keyboard('{Escape}');
  await user.keyboard('{Control>}k{/Control}');
  expect(used).toEqual(['escape', 'focus-search']);
});

test('Escape closes an open select list, not the page', async () => {
  const used: Shortcut[] = [];
  render(<Page onShortcut={(s) => used.push(s)} />);
  await act(async () => {});
  const user = userEvent.setup();

  await user.click(page().getByRole('combobox', { name: 'Server' }));
  await page().findByRole('listbox', { name: 'Server' });
  await user.keyboard('{Escape}');
  expect(used).toEqual([]);
  expect(page().queryByRole('listbox', { name: 'Server' })).toBeNull();
});

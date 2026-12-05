import '@pick-league/ui/test/dom';
import { expect, test } from 'bun:test';
import { FilterSelect } from '@pick-league/ui/components/filter-select';
import { page, runAgent } from '@pick-league/ui/test/dom';
import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAgent } from '@ui-sdk/react/agent';
import { useState } from 'react';

const SERVERS = { all: 'All servers', kr: 'KR', euw1: 'EUW' } as const;
type Server = keyof typeof SERVERS;

const agent = createAgent();

function ServerFilter({ onChange }: { onChange: (value: Server) => void }) {
  const [value, setValue] = useState<Server>('all');
  return (
    <FilterSelect<Server>
      label="Server"
      value={value}
      labels={SERVERS}
      onChange={(v) => {
        setValue(v);
        onChange(v);
      }}
    />
  );
}

function renderServerFilter(onChange: (value: Server) => void) {
  return render(<ServerFilter onChange={onChange} />);
}

test('names the trigger and shows the current label', () => {
  renderServerFilter(() => {});
  const trigger = page().getByRole('combobox', { name: 'Server' });
  expect(trigger.textContent).toContain('All servers');
});

test('an agent can find the filter and choose a server by its label', async () => {
  const changes: Server[] = [];
  renderServerFilter((v) => changes.push(v));

  const entry = agent.snapshot().find((e) => e.label === 'Server' && !e.offPage);
  expect(entry, 'Server is missing from the snapshot').toBeDefined();

  const result = await runAgent(agent, [{ ref: 'Server', action: 'setValue', args: ['KR'] }]);
  expect(result.ok, result.error?.message).toBe(true);
  expect(changes).toEqual(['kr']);
});

test('the keyboard opens the list and picks an option', async () => {
  const changes: Server[] = [];
  renderServerFilter((v) => changes.push(v));
  const user = userEvent.setup();

  await user.tab();
  expect(document.activeElement).toBe(page().getByRole('combobox', { name: 'Server' }));
  await user.keyboard('{Enter}');
  await page().findByRole('listbox', { name: 'Server' });
  await user.keyboard('{ArrowDown}{Enter}');
  expect(changes).toEqual(['kr']);
});

import '@pick-league/ui/test/dom';
import { expect, test } from 'bun:test';
import {
  SegmentedControl,
  SegmentedControlItem,
} from '@pick-league/ui/components/segmented-control';
import { page, runAgent } from '@pick-league/ui/test/dom';
import { render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAgent } from '@ui-sdk/react/agent';
import { useState } from 'react';

const agent = createAgent();

function FlashKey({ onChange }: { onChange: (key: string) => void }) {
  const [value, setValue] = useState('F');
  return (
    <SegmentedControl
      aria-label="Flash key"
      value={value}
      onValueChange={(v) => {
        if (v === null) return;
        setValue(v);
        onChange(v);
      }}
    >
      <SegmentedControlItem value="D">D</SegmentedControlItem>
      <SegmentedControlItem value="F">F</SegmentedControlItem>
    </SegmentedControl>
  );
}

test('one tab stop on the checked item, arrows move the choice', async () => {
  const changes: string[] = [];
  render(<FlashKey onChange={(v) => changes.push(v)} />);
  const user = userEvent.setup();

  const group = page().getByRole('radiogroup', { name: 'Flash key' });
  expect(page().getByRole('radio', { name: 'F' }).getAttribute('aria-checked')).toBe('true');
  await user.tab();
  expect(document.activeElement).toBe(page().getByRole('radio', { name: 'F' }));
  await user.keyboard('{ArrowLeft}');
  expect(changes).toEqual(['D']);
  expect(group.contains(document.activeElement)).toBe(true);
  await user.tab();
  expect(group.contains(document.activeElement)).toBe(false);
});

test('an agent chooses an item by its text', async () => {
  const changes: string[] = [];
  render(<FlashKey onChange={(v) => changes.push(v)} />);

  const result = await runAgent(agent, [{ ref: 'Flash key', action: 'setValue', args: ['D'] }]);
  expect(result.ok, result.error?.message).toBe(true);
  expect(changes).toEqual(['D']);
});

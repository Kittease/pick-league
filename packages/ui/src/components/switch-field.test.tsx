import { expect, test } from 'bun:test';
import { SwitchField } from '@pick-league/ui/components/switch-field';
import { page, runAgent } from '@pick-league/ui/test/dom';
import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAgent } from '@ui-sdk/react/agent';
import { useState } from 'react';

const agent = createAgent();

function Competitive({ onChange }: { onChange: (on: boolean) => void }) {
  const [on, setOn] = useState(false);
  return (
    <SwitchField
      label="Competitive"
      title="Tournament draft"
      checked={on}
      onCheckedChange={(v) => {
        setOn(v);
        onChange(v);
      }}
    />
  );
}

test('the visible label names the switch, and pressing it or Space toggles it', async () => {
  const changes: boolean[] = [];
  render(<Competitive onChange={(v) => changes.push(v)} />);
  await act(async () => {});
  const user = userEvent.setup();

  const control = page().getByRole('switch', { name: 'Competitive' });
  await user.click(page().getByText('Competitive'));
  expect(control.getAttribute('aria-checked')).toBe('true');
  act(() => control.focus());
  await user.keyboard(' ');
  expect(control.getAttribute('aria-checked')).toBe('false');
  expect(changes).toEqual([true, false]);
});

test('an agent turns it on by its label', async () => {
  const changes: boolean[] = [];
  render(<Competitive onChange={(v) => changes.push(v)} />);
  await act(async () => {});

  const result = await runAgent(agent, [
    { ref: 'Competitive', action: 'setChecked', args: [true] },
  ]);
  expect(result.ok, result.error?.message).toBe(true);
  expect(changes).toEqual([true]);
});

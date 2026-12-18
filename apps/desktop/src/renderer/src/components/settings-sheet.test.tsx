import { beforeEach, expect, test } from 'bun:test';
import { Sheet } from '@pick-league/ui/components/ui/sheet';
import { page, runAgent } from '@pick-league/ui/test/dom';
import { act, render, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAgent } from '@ui-sdk/react/agent';
import { useEffect, useState } from 'react';
import type { Settings } from '../../../core/app-state.ts';
import { type FakeBridge, fakeState, installFakeBridge } from '../test/fake-app';
import { SettingsContent, SettingsTrigger } from './settings-sheet';

let approve = false;
const agent = createAgent({ allow: (step) => !step.confirm || approve });
let bridge: FakeBridge;

beforeEach(() => {
  approve = false;
  bridge = installFakeBridge({
    currentVersion: '0.0.1',
    status: 'ready',
    version: '0.0.2',
    progress: null,
    message: null,
  });
});

function Harness() {
  const [state, setState] = useState(fakeState);
  useEffect(() => {
    bridge.onSettings = (patch: Partial<Settings>) =>
      setState((s) => ({ ...s, settings: { ...s.settings, ...patch } }));
  }, []);
  return (
    <Sheet>
      <SettingsTrigger />
      <SettingsContent state={state} />
    </Sheet>
  );
}

async function openSettings() {
  const user = userEvent.setup();
  render(<Harness />);
  await act(async () => {});
  await user.click(page().getByRole('button', { name: 'Settings' }));
  await page().findByRole('dialog', { name: 'Settings' });
  await act(async () => {});
  return user;
}

const SWITCHES = [
  'Apply runes and spells on lock-in',
  'Only champions I own',
  'Rank picks for my mastery and recent games',
  'Show the champions I play first',
];

test('every control is named, and the switches are named by their field label', async () => {
  await openSettings();
  for (const name of SWITCHES) expect(page().getByRole('switch', { name })).toBeDefined();
  for (const name of ['Flash key', 'Role when none is assigned', 'Zoom']) {
    expect(page().getByRole('radiogroup', { name })).toBeDefined();
  }
  expect(page().getByRole('textbox', { name: 'API address' })).toBeDefined();
  const described = page().getByRole('switch', { name: 'Only champions I own' });
  const hint = document.getElementById(described.getAttribute('aria-describedby') ?? '');
  expect(hint?.textContent).toContain('free rotation counts as owned');
});

test('Space toggles each switch, arrows move each choice', async () => {
  const user = await openSettings();
  for (const name of SWITCHES) {
    const control = page().getByRole('switch', { name });
    const before = control.getAttribute('aria-checked');
    act(() => control.focus());
    await user.keyboard(' ');
    expect(control.getAttribute('aria-checked'), name).not.toBe(before);
  }
  act(() => page().getByRole('radio', { name: 'F' }).focus());
  await user.keyboard('{ArrowLeft}');
  act(() => page().getByRole('radio', { name: 'Mid' }).focus());
  await user.keyboard('{ArrowRight}');
  act(() => page().getByRole('radio', { name: '100%' }).focus());
  await user.keyboard('{ArrowRight}');
  expect(bridge.settings.slice(-3)).toEqual([
    { flashKey: 'D' },
    { fallbackRole: 'BOTTOM' },
    { zoom: 1.1 },
  ]);
});

test('Escape closes the sheet and returns focus to the Settings button', async () => {
  const user = userEvent.setup();
  render(<Harness />);
  await act(async () => {});
  const trigger = page().getByRole('button', { name: 'Settings' });
  await user.tab();
  expect(document.activeElement).toBe(trigger);
  await user.keyboard('{Enter}');
  await page().findByRole('dialog', { name: 'Settings' });
  await user.keyboard('{Escape}');
  await act(() => new Promise((resolve) => setTimeout(resolve, 100)));
  expect(page().queryByRole('dialog', { name: 'Settings' })).toBeNull();
  expect(document.activeElement).toBe(trigger);
});

test('an assistant can find and change every setting', async () => {
  await openSettings();
  const entries = agent
    .snapshot()
    .filter((e) => !e.offPage && e.component !== 'more' && e.component !== 'closed');
  for (const e of entries) expect(e.label, `${e.component} ${e.ref} has no name`).toBeTruthy();
  const labels = entries.map((e) => e.label);
  for (const label of [...SWITCHES, 'Flash key', 'Role when none is assigned', 'Zoom']) {
    expect(labels, `${label} is missing from the snapshot`).toContain(label);
  }

  const result = await runAgent(agent, [
    { ref: 'Apply runes and spells on lock-in', action: 'setChecked', args: [false] },
    { ref: 'Only champions I own', action: 'setChecked', args: [true] },
    { ref: 'Show the champions I play first', action: 'setChecked', args: [false] },
    { ref: 'Flash key', action: 'setValue', args: ['D'] },
    { ref: 'Role when none is assigned', action: 'setValue', args: ['Support'] },
    { ref: 'Zoom', action: 'setValue', args: ['125%'] },
  ]);
  expect(result.ok, result.error?.message).toBe(true);
  expect(bridge.settings).toEqual([
    { autoApply: false },
    { ownedOnly: true },
    { myChampionsFirst: false },
    { flashKey: 'D' },
    { fallbackRole: 'UTILITY' },
    { zoom: 1.25 },
  ]);
});

test('sharing mastery, changing the API and restarting wait for the person', async () => {
  await openSettings();
  const guarded = [
    { ref: 'Rank picks for my mastery and recent games', action: 'setChecked', args: [false] },
    { ref: 'Restart to update', action: 'press' },
  ];
  for (const step of guarded) {
    expect((await runAgent(agent, [step])).ok, step.ref).toBe(false);
  }
  expect(bridge.settings).toEqual([]);
  expect(bridge.installs).toBe(0);

  approve = true;
  for (const step of guarded) {
    const result = await runAgent(agent, [step]);
    expect(result.ok, result.error?.message).toBe(true);
  }
  expect(bridge.settings).toEqual([{ masteryPicks: false }]);
  expect(bridge.installs).toBe(1);
});

test("the settings end with Riot's legal notice, as plain text", async () => {
  await openSettings();
  const dialog = within(page().getByRole('dialog', { name: 'Settings' }));
  const notice = dialog.getByText(/isn't endorsed by Riot Games/);
  expect(notice.closest('a, button, input, [role="button"]')).toBeNull();
  expect(notice.hasAttribute('tabindex')).toBe(false);
  expect(dialog.getByText('Legal')).toBeTruthy();
});

test('a new API address is saved only with the person, and a bad one shows an error', async () => {
  const user = await openSettings();
  const address = page().getByRole('textbox', { name: 'API address' });
  await user.clear(address);
  await user.type(address, 'ftp://nope');
  expect(address.getAttribute('aria-invalid')).toBe('true');
  const describedBy = (address.getAttribute('aria-describedby') ?? '').split(' ');
  const descriptions = describedBy.map((id) => document.getElementById(id)?.textContent ?? '');
  expect(descriptions.join(' ')).toContain('Enter an address starting with http:// or https://');

  const set = await runAgent(agent, [
    { ref: 'API address', action: 'setValue', args: ['http://localhost:3999'] },
  ]);
  expect(set.ok, set.error?.message).toBe(true);
  expect((await runAgent(agent, [{ ref: 'Save address', action: 'press' }])).ok).toBe(false);
  expect(bridge.settings).toEqual([]);
  approve = true;
  const saved = await runAgent(agent, [{ ref: 'Save address', action: 'press' }]);
  expect(saved.ok, saved.error?.message).toBe(true);
  expect(bridge.settings).toEqual([{ apiUrl: 'http://localhost:3999' }]);
});

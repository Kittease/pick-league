import '@pick-league/ui/test/dom';
import { beforeEach, expect, test } from 'bun:test';
import type { PickCandidate } from '@pick-league/shared';
import { page, runAgent } from '@pick-league/ui/test/dom';
import { act, render } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAgent } from '@ui-sdk/react/agent';
import type { AppState } from '../../../core/app-state.ts';
import { type FakeBridge, fakeState, installFakeBridge } from '../test/fake-app';
import { PicksPanel } from './picks-panel';

const agent = createAgent();
let bridge: FakeBridge;

beforeEach(() => {
  localStorage.clear();
  bridge = installFakeBridge({
    currentVersion: '0.0.1',
    status: 'idle',
    version: null,
    progress: null,
    message: null,
  });
});

function candidate(championId: number, score: number): PickCandidate {
  return {
    championId,
    score,
    confidence: 0.9,
    patchesUsed: ['99.1'],
    games: 1234,
    winRate: 0.52,
    reasons: [],
  };
}

function stateWithPicks(): AppState {
  const state = fakeState();
  return {
    ...state,
    picks: {
      status: 'ok',
      data: {
        role: 'MIDDLE',
        patch: '99.1',
        candidates: [candidate(901, 3), candidate(902, 2), candidate(903, 1)],
      },
    },
  };
}

async function renderPicks() {
  render(<PicksPanel state={stateWithPicks()} lookup={null} />);
  await act(async () => {});
  const header = (id: number) =>
    page().getByRole('button', { name: new RegExp(`^\\d+ ?#${id}`), expanded: undefined });
  return { header, user: userEvent.setup() };
}

test('the top pick starts open, the others closed', async () => {
  const { header } = await renderPicks();
  expect(header(901).getAttribute('aria-expanded')).toBe('true');
  expect(header(902).getAttribute('aria-expanded')).toBe('false');
  expect(header(903).getAttribute('aria-expanded')).toBe('false');
});

test('Tab goes through the headers and into the open pick, Enter and Space toggle', async () => {
  const { header, user } = await renderPicks();
  header(901).focus();
  await user.tab();
  expect(document.activeElement).toBe(
    page().getByRole('button', { name: 'Preview build for #901' }),
  );
  await user.tab();
  expect(document.activeElement).toBe(header(902));

  await user.keyboard('{Enter}');
  expect(header(902).getAttribute('aria-expanded')).toBe('true');
  expect(header(901).getAttribute('aria-expanded')).toBe('true');
  await user.keyboard(' ');
  expect(header(902).getAttribute('aria-expanded')).toBe('false');

  header(901).focus();
  await user.keyboard('{Enter}');
  expect(header(901).getAttribute('aria-expanded')).toBe('false');
});

test('an assistant opens a pick by its champion and previews its build', async () => {
  await renderPicks();
  const picks = agent.snapshot().find((e) => e.label === 'Picks' && !e.offPage);
  expect(picks, 'Picks is missing from the snapshot').toBeDefined();

  const result = await runAgent(agent, [
    { ref: 'Picks', action: 'open', args: ['#902'] },
    { ref: 'Preview build for #902', action: 'press' },
  ]);
  expect(result.ok, result.error?.message).toBe(true);
  expect(bridge.previews).toEqual([902]);
});

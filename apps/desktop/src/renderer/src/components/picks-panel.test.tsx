import { beforeEach, expect, test } from 'bun:test';
import type { PickCandidate } from '@pick-league/shared';
import { page, runAgent } from '@pick-league/ui/test/dom';
import { act, render, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createAgent } from '@ui-sdk/react/agent';
import type { AppState } from '../../../core/app-state.ts';
import { deriveChampSelect } from '../../../core/champ-select.ts';
import { champSelectSession } from '../../../core/fixtures.ts';
import { type FakeBridge, fakePowerCurve, fakeState, installFakeBridge } from '../test/fake-app';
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

function duoState(
  role: 'UTILITY' | 'MIDDLE',
  partnerStyle: 'early' | 'late' | 'even' = 'late',
): AppState {
  const state = fakeState();
  return {
    ...state,
    picks: {
      status: 'ok',
      data: {
        role,
        patch: '99.1',
        candidates: [
          { ...candidate(901, 3), power: fakePowerCurve('early') },
          { ...candidate(902, 2), power: fakePowerCurve('late') },
          { ...candidate(903, 1), power: fakePowerCurve('even') },
          candidate(904, 0.5),
        ],
        partners: [{ championId: 950, role: 'BOTTOM', power: fakePowerCurve(partnerStyle) }],
      },
    },
  };
}

const duoCard = () => page().queryByRole('region', { name: 'Bot lane duo' });

test('a support sees the hint of a scaling bot laner, with its curve', async () => {
  render(<PicksPanel state={duoState('UTILITY')} lookup={null} />);
  await act(async () => {});
  const card = duoCard() as HTMLElement;
  expect(card).toBeTruthy();
  expect(card.textContent).toContain(
    '#950 scales: a partner who keeps the early lane safe fits that plan',
  );
  expect(within(card).getByRole('img')).toBeTruthy();
});

test('no card outside the bot lane; an even partner gets the card without a hint', async () => {
  const { unmount } = render(<PicksPanel state={duoState('MIDDLE')} lookup={null} />);
  await act(async () => {});
  expect(duoCard()).toBeNull();
  expect(page().queryByText(/fits that plan/)).toBeNull();
  unmount();
  render(<PicksPanel state={duoState('UTILITY', 'even')} lookup={null} />);
  await act(async () => {});
  expect(duoCard()?.textContent).toContain('#950 has no timing edge');
  expect(page().queryByText(/fits that plan/)).toBeNull();
});

test('bot lane before anyone hovers: the card says what it will show', async () => {
  const state = duoState('UTILITY');
  if (state.picks.status !== 'ok') throw new Error('fixture');
  render(
    <PicksPanel
      state={{ ...state, picks: { ...state.picks, data: { ...state.picks.data, partners: [] } } }}
      lookup={null}
    />,
  );
  await act(async () => {});
  expect(duoCard()?.textContent).toContain('as soon as you or your partner hover a champion');
});

test("the user's own pick: marked, ranked among every candidate, shown whatever the filter", async () => {
  const state = duoState('UTILITY');
  if (state.picks.status !== 'ok') throw new Error('fixture');
  const view = deriveChampSelect(champSelectSession(), 'UTILITY');
  const me = { ...view.me, championId: 960 };
  render(
    <PicksPanel
      state={{
        ...state,
        champSelect: { ...view, role: 'UTILITY', me },
        picks: {
          ...state.picks,
          data: {
            ...state.picks.data,
            candidates: [
              ...state.picks.data.candidates,
              { ...candidate(960, -1.5), confidence: 0.05, power: fakePowerCurve('early') },
            ],
            pinned: { championId: 960, rank: 31, of: 58 },
          },
        },
      }}
      lookup={null}
    />,
  );
  await act(async () => {});
  expect(page().getByText('#31 of 58')).toBeTruthy();
  const row = page().getByRole('button', { name: /^31 ?#960/ });
  expect(row.textContent).toContain('Your pick');
  // Partner scales, the user is strongest early.
  expect(duoCard()?.textContent).toContain(
    '#960 is strongest early and #950 scales: look for kills while #960 is ahead',
  );
});

test('style tags and the fit marker, in the order the server gave', async () => {
  render(<PicksPanel state={duoState('UTILITY')} lookup={null} />);
  await act(async () => {});
  const headers = page()
    .getAllByRole('button')
    .filter((b) => b.hasAttribute('aria-expanded'));
  expect(headers.map((h) => h.textContent?.match(/#\d+/)?.[0])).toEqual([
    '#901',
    '#902',
    '#903',
    '#904',
  ]);
  const [early, late, even, none] = headers as [HTMLElement, HTMLElement, HTMLElement, HTMLElement];
  expect(early.textContent).toContain('Early');
  expect(late.textContent).toContain('Scales');
  expect(even.textContent).not.toMatch(/Early|Scales/);
  // A safe partner for a scaling bot laner: not weaker than the role early.
  expect(early.textContent).toContain("fits #950's plan");
  expect(late.textContent).not.toContain('fits');
  expect(even.textContent).toContain("fits #950's plan");
  expect(none.textContent).not.toContain('fits');
});

test('an open pick shows its curve with the partner dashed over it, and Tab reaches it', async () => {
  render(<PicksPanel state={duoState('UTILITY')} lookup={null} />);
  await act(async () => {});
  const curve = page().getByRole('group', { name: /^#901 power curve/ });
  expect(curve.querySelector('[data-slot="power-overlay"]')).toBeTruthy();
  expect(curve.querySelector('[role="img"]')?.getAttribute('aria-label')).toStartWith(
    'Stronger early',
  );
  const user = userEvent.setup();
  const header = page()
    .getAllByRole('button')
    .find((b) => b.getAttribute('aria-expanded') === 'true') as HTMLElement;
  header.focus();
  await user.tab();
  expect(document.activeElement).toBe(curve);
  await user.tab();
  expect(document.activeElement).toBe(
    page().getByRole('button', { name: 'Preview build for #901' }),
  );
});

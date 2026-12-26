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

function stateWithPicks(
  candidates = [candidate(901, 3), candidate(902, 2), candidate(903, 1)],
): AppState {
  const state = fakeState();
  return {
    ...state,
    picks: {
      status: 'ok',
      data: {
        role: 'MIDDLE',
        patch: '99.1',
        candidates,
      },
    },
  };
}

async function renderPicks() {
  const { rerender } = render(<PicksPanel state={stateWithPicks()} lookup={null} />);
  await act(async () => {});
  /** The list the server sends after another champion is picked in the lobby. */
  const refresh = async (candidates: PickCandidate[]) => {
    rerender(<PicksPanel state={stateWithPicks(candidates)} lookup={null} />);
    await act(async () => {});
  };
  const header = (id: number) =>
    page().getByRole('button', { name: new RegExp(`^Tier \\d ?#${id}`), expanded: undefined });
  return { header, refresh, user: userEvent.setup() };
}

test('every pick starts closed, and a refresh with a new top pick opens none', async () => {
  const { header, refresh } = await renderPicks();
  for (const id of [901, 902, 903]) {
    expect(header(id).getAttribute('aria-expanded')).toBe('false');
  }
  await refresh([candidate(904, 4), candidate(902, 2), candidate(903, 1)]);
  for (const id of [904, 902, 903]) {
    expect(header(id).getAttribute('aria-expanded')).toBe('false');
  }
});

test('a pick the user opened stays open through refreshes, even after leaving the list', async () => {
  const { header, refresh, user } = await renderPicks();
  await user.click(header(902));
  await refresh([candidate(903, 4), candidate(902, 2), candidate(901, 1)]);
  expect(header(902).getAttribute('aria-expanded')).toBe('true');
  expect(header(903).getAttribute('aria-expanded')).toBe('false');

  await refresh([candidate(903, 4), candidate(901, 1)]);
  await user.click(header(903));
  await refresh([candidate(903, 4), candidate(902, 2), candidate(901, 1)]);
  expect(header(902).getAttribute('aria-expanded')).toBe('true');
  expect(header(903).getAttribute('aria-expanded')).toBe('true');
  expect(header(901).getAttribute('aria-expanded')).toBe('false');
});

test('Tab goes through the headers and into the open pick, Enter and Space toggle', async () => {
  const { header, user } = await renderPicks();
  header(901).focus();
  await user.keyboard('{Enter}');
  expect(header(901).getAttribute('aria-expanded')).toBe('true');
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

test("the user's own pick: marked, its tier and distance to the best, shown whatever the filter", async () => {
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
              {
                ...candidate(960, 2.969),
                tier: 2,
                confidence: 0.05,
                power: fakePowerCurve('early'),
              },
            ],
            pinned: { championId: 960, tier: 2, pointsBelowBest: 3.1 },
          },
        },
      }}
      lookup={null}
    />,
  );
  await act(async () => {});
  expect(page().getByText(/Tier 2 · 3\.1 points below the best/)).toBeTruthy();
  expect(page().queryByText(/#31|of 58/)).toBeNull();
  const row = page().getByRole('button', { name: /^Tier 2 ?#960/ });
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
  const user = userEvent.setup();
  const header = page().getByRole('button', { name: /^Tier \d ?#901/ });
  await user.click(header);
  const curve = page().getByRole('group', { name: /^#901 power curve/ });
  expect(curve.querySelector('[data-slot="power-overlay"]')).toBeTruthy();
  expect(curve.querySelector('[role="img"]')?.getAttribute('aria-label')).toStartWith(
    'Stronger early',
  );
  header.focus();
  await user.tab();
  expect(document.activeElement).toBe(curve);
  await user.tab();
  expect(document.activeElement).toBe(
    page().getByRole('button', { name: 'Preview build for #901' }),
  );
});

/** Candidates a realistic distance apart (scores are win-rate differences): tiers 1, 1, 2, 3. */
function tieredState(
  settings: Partial<AppState['settings']>,
  mastery: AppState['mastery'] = {},
  experience: AppState['experience'] = null,
): AppState {
  const state = fakeState();
  return {
    ...state,
    settings: { ...state.settings, ...settings },
    mastery,
    experience,
    picks: {
      status: 'ok',
      data: {
        role: 'MIDDLE',
        patch: '99.1',
        candidates: [
          { ...candidate(901, 0.04), tier: 1 },
          { ...candidate(902, 0.03), tier: 1 },
          { ...candidate(903, 0.01), tier: 2 },
          { ...candidate(904, -0.02), tier: 3 },
          { ...candidate(905, -0.025), tier: 3 },
        ],
      },
    },
  };
}

/** The list as read top to bottom: section titles, tier headers and champions. */
function listOutline(): string[] {
  const list = document.querySelector('[aria-label="Picks"]') ?? document.body;
  const out: string[] = [];
  for (const el of list.querySelectorAll('[data-picks-section], [data-pick-tier], button')) {
    if (el.hasAttribute('data-picks-section'))
      out.push(`## ${el.getAttribute('data-picks-section')}`);
    else if (el.hasAttribute('data-pick-tier'))
      out.push(`Tier ${el.getAttribute('data-pick-tier')}`);
    else if (el.hasAttribute('aria-expanded')) out.push(el.textContent?.match(/#\d+/)?.[0] ?? '?');
  }
  return out;
}

test('setting off: one list under tier headers, no rank numbers, no empty tier', async () => {
  render(
    <PicksPanel
      state={tieredState({ myChampionsFirst: false }, { 903: { level: 7, points: 90_000 } })}
      lookup={null}
    />,
  );
  await act(async () => {});
  expect(listOutline()).toEqual([
    'Tier 1',
    '#901',
    '#902',
    'Tier 2',
    '#903',
    'Tier 3',
    '#904',
    '#905',
  ]);
  expect(page().queryByText('Your champions')).toBeNull();
  expect(page().getByText(/not reliably distinguishable/)).toBeTruthy();
});

test("setting on: the user's champions first, in their tiers against every pick, then the others", async () => {
  render(
    <PicksPanel
      state={tieredState(
        { myChampionsFirst: true, masteryPicks: false },
        { 904: { level: 7, points: 90_000 }, 902: { level: 4, points: 12_000 } },
        [{ championId: 903, games: 5 }],
      )}
      lookup={null}
    />,
  );
  await act(async () => {});
  expect(listOutline()).toEqual([
    '## Your champions',
    'Tier 2',
    '#903',
    'Tier 3',
    '#904',
    '## Other picks',
    'Tier 1',
    '#901',
    '#902',
    'Tier 3',
    '#905',
  ]);
});

test('setting on without any champion of the user: one list, no empty section', async () => {
  render(
    <PicksPanel
      state={tieredState({ myChampionsFirst: true }, { 901: { level: 2, points: 3_000 } })}
      lookup={null}
    />,
  );
  await act(async () => {});
  expect(page().queryByText('Your champions')).toBeNull();
  expect(page().queryByText('Other picks')).toBeNull();
  expect(listOutline()[0]).toBe('Tier 1');
});

test('a tier emptied by the confidence filter shows no header', async () => {
  // The default filter: high confidence.
  const state = tieredState({ myChampionsFirst: false });
  if (state.picks.status !== 'ok') throw new Error('fixture');
  const candidates = state.picks.data.candidates.map((c) =>
    c.championId === 903 ? { ...c, confidence: 0.05 } : c,
  );
  render(
    <PicksPanel
      state={{ ...state, picks: { ...state.picks, data: { ...state.picks.data, candidates } } }}
      lookup={null}
    />,
  );
  await act(async () => {});
  expect(listOutline()).not.toContain('Tier 2');
  expect(listOutline()).not.toContain('#903');
});

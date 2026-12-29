import { expect, test } from 'bun:test';
import type {
  HistoryChampionGame,
  HistoryChampionsResponse,
  HistoryGame,
  HistoryParticipant,
  HistoryPlayer,
  HistoryQueryInput,
  HistoryRanksResponse,
  HistoryResponse,
  HistorySync,
} from '@pick-league/shared';
import { PickLeagueDataProvider } from '@pick-league/ui/components/data-provider';
import { RankedHistoryPage } from '@pick-league/ui/components/ranked-history';
import type { PickLeagueData, RankedHistoryRegistration } from '@pick-league/ui/lib/data';
import type { PendingGame } from '@pick-league/ui/lib/ranked-history';
import type { ApiResult } from '@pick-league/ui/lib/types';
import { page } from '@pick-league/ui/test/dom';
import { render, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const PLAYER: HistoryPlayer = { platform: 'EUW1', gameName: 'Fake Me', tagLine: 'TEST' };
const DONE: HistorySync = { state: 'done', games: 3, seasonGames: 3 };

function participant(id: number, over: Partial<HistoryParticipant> = {}): HistoryParticipant {
  return {
    participantId: id,
    me: id === 1,
    gameName: id === 1 ? 'Fake Me' : `Fake Player ${id}`,
    tagLine: 'TEST',
    teamId: id <= 5 ? 100 : 200,
    win: id <= 5,
    championId: 10 + id,
    position: null,
    champLevel: 15,
    spell1Id: 4,
    spell2Id: 14,
    keystoneId: 8010,
    primaryStyleId: 8000,
    subStyleId: 8400,
    items: [3078, 0, 0, 0, 0, 0, 3340],
    kills: 4,
    deaths: 2,
    assists: 6,
    damageToChampions: 1000 * id,
    goldEarned: 9000,
    cs: 186,
    visionScore: 21,
    wardsPlaced: 9,
    wardsKilled: 3,
    controlWardsPlaced: 2,
    impact: null,
    rankAtGame:
      id === 2 ? { tier: 'GOLD', division: 2, lp: 54, wins: 27, losses: 23, winRate: 0.54 } : null,
    ...over,
  };
}

function game(n: number, over: Partial<HistoryGame> = {}): HistoryGame {
  const participants = Array.from({ length: 10 }, (_, i) => participant(i + 1));
  return {
    matchId: `EUW1_${n}`,
    queueId: 420,
    startedAt: new Date(Date.now() - n * 3_600_000).toISOString(),
    durationS: 1860,
    win: true,
    remake: false,
    lp: {
      kind: 'exact',
      delta: 21,
      games: 1,
      before: { tier: 'GOLD', division: 2, lp: 90 },
      after: { tier: 'GOLD', division: 1, lp: 11 },
      promotion: 'up',
    },
    me: participants[0] as HistoryParticipant,
    participants,
    ...over,
  };
}

const RANKS: HistoryRanksResponse = {
  player: PLAYER,
  queues: [
    {
      queueId: 420,
      current: { tier: 'GOLD', division: 1, lp: 11, wins: 32, losses: 38, winRate: 32 / 70 },
      series: [
        {
          at: '2026-12-01T10:00:00Z',
          ladderLp: 1490,
          tier: 'GOLD',
          division: 2,
          lp: 90,
          matchId: null,
        },
        {
          at: '2026-12-01T11:00:00Z',
          ladderLp: 1511,
          tier: 'GOLD',
          division: 1,
          lp: 11,
          matchId: 'EUW1_1',
        },
      ],
    },
    { queueId: 440, current: null, series: [] },
  ],
  sync: DONE,
};

function fakeData(pages: Record<string, HistoryResponse>) {
  const asked: HistoryQueryInput[] = [];
  const ok = <T,>(data: T): Promise<ApiResult<T>> => Promise.resolve({ ok: true, data });
  const unused = () => Promise.resolve({ ok: false as const, code: null, message: 'unused' });
  const data: PickLeagueData = {
    getTierList: unused,
    getTierListChampion: unused,
    getGenericBuild: unused,
    draftPicks: unused,
    draftBuild: unused,
    evaluateDraft: unused,
    getPatchNotesIndex: unused,
    getPatchNotes: unused,
    getRankedHistory: (_p, query) => {
      asked.push(query);
      const page = pages[`${query.queue}:${query.before ?? ''}`];
      return page ? ok(page) : unused();
    },
    getRankedHistoryRanks: () => ok(RANKS),
  };
  return { data, asked };
}

function renderPage(data: PickLeagueData) {
  render(
    <PickLeagueDataProvider value={data}>
      <RankedHistoryPage player={PLAYER} lookup={null} dataKey="k" />
    </PickLeagueDataProvider>,
  );
}

test('rank cards, games with their LP, and the next page on demand', async () => {
  const first = Array.from({ length: 2 }, (_, i) => game(i + 1));
  const { data, asked } = fakeData({
    '420:': { player: PLAYER, games: first, nextBefore: 'EUW1_2', sync: DONE },
    '420:EUW1_2': {
      player: PLAYER,
      games: [
        game(3, {
          win: false,
          lp: { kind: 'combined', delta: 42, games: 3, before: null, after: null, promotion: null },
        }),
      ],
      nextBefore: null,
      sync: DONE,
    },
  });
  renderPage(data);

  const ranks = page().getByRole('complementary', { name: 'Ranks' });
  await within(ranks).findByText('Gold 1');
  expect(ranks.textContent).toContain('11 LP · 32W 38L · 46%');
  expect(ranks.textContent).toContain('Last 1 game');
  expect(
    within(ranks).getByRole('img', { name: 'Ranked Solo LP: Gold 2 · 90 LP to Gold 1 · 11 LP' }),
  ).toBeTruthy();
  expect(ranks.textContent).toContain('Unranked');

  const games = await page().findByRole('list', { name: 'Games' });
  await waitFor(() => expect(games.children).toHaveLength(2));
  expect(games.textContent).toContain('▲ 21 LP');
  expect(games.textContent).toContain('▲ G1');
  expect(games.textContent).toContain('31:00');

  const user = userEvent.setup();
  await user.click(page().getByRole('button', { name: 'Load more games' }));
  await waitFor(() => expect(games.children).toHaveLength(3));
  expect(games.textContent).toContain('+42 LP over 3');
  expect(asked).toEqual([{ queue: '420' }, { queue: '420', before: 'EUW1_2' }]);
  expect(page().queryByRole('button', { name: 'Load more games' })).toBeNull();
});

test('the queue selector asks for that queue; an empty history says when games appear', async () => {
  const { data, asked } = fakeData({
    '420:': { player: PLAYER, games: [game(1)], nextBefore: null, sync: DONE },
    '440:': { player: PLAYER, games: [], nextBefore: null, sync: DONE },
  });
  renderPage(data);
  await page().findByRole('list', { name: 'Games' });

  const user = userEvent.setup();
  await user.click(page().getByRole('radio', { name: 'Ranked Flex' }));
  await page().findByText('Your ranked games appear here after your next game.');
  expect(asked.at(-1)).toEqual({ queue: '440' });
});

test('a game expands into one table per team, with the ranks at the time and vision', async () => {
  const { data } = fakeData({
    '420:': { player: PLAYER, games: [game(1)], nextBefore: null, sync: DONE },
  });
  renderPage(data);
  const games = await page().findByRole('list', { name: 'Games' });
  const user = userEvent.setup();

  const details = within(games).getByRole('button', { name: 'Game details' });
  expect(page().queryByRole('table', { name: 'Victory (Blue Team)' })).toBeNull();
  await user.click(details);
  const blue = await page().findByRole('table', { name: 'Victory (Blue Team)' });
  expect(page().getByRole('table', { name: 'Defeat (Red Team)' })).toBeTruthy();
  expect(blue.textContent).toContain('G2 · 54%');
  expect(blue.textContent).toContain('—');
  expect(
    within(blue).getAllByRole('button', {
      name: 'Vision score 21; 9 wards placed, 2 control wards placed, 3 wards destroyed',
    }),
  ).toHaveLength(5);
  expect(
    within(blue).getByRole('meter', { name: 'Damage to champions of Fake Player 5' }),
  ).toBeTruthy();
});

const AXES = { fighting: 78, farming: 52, early: 61, vision: 34, objectives: 70 };

test('the impact on the card and of every player, each with their radar', async () => {
  const LANES = ['TOP', 'JUNGLE', 'MIDDLE', 'BOTTOM', 'UTILITY'] as const;
  const participants = Array.from({ length: 10 }, (_, i) =>
    participant(i + 1, {
      position: LANES[i % 5] ?? null,
      // Player 7 has no score: neither a figure nor a reference for player 2.
      impact:
        i === 6 ? null : { score: i === 0 ? 61.8 : 50 - i, rank: i === 0 ? 2 : 3, axes: AXES },
    }),
  );
  const { data } = fakeData({
    '420:': {
      player: PLAYER,
      games: [game(1, { me: participants[0] as HistoryParticipant, participants })],
      nextBefore: null,
      sync: DONE,
    },
  });
  renderPage(data);
  const games = await page().findByRole('list', { name: 'Games' });
  const user = userEvent.setup();

  const trigger = within(games).getByRole('button', { name: 'Impact 62, 2nd of 9: details' });
  expect(trigger.textContent).toBe('Impact 62 · 2nd');
  trigger.focus();
  await user.keyboard('{Enter}');
  const dialog = await page().findByRole('dialog', { name: 'Impact 62 · 2nd of 9' });
  expect(
    within(dialog).getByRole('img', {
      name: 'Impact by axis: Fighting 78, Farming 52, Early game 61, Vision 34, Objectives 70',
    }),
  ).toBeTruthy();
  expect(within(dialog).getByRole('columnheader', { name: 'You' })).toBeTruthy();
  expect(within(dialog).getByRole('columnheader', { name: 'vs lane opponent' })).toBeTruthy();
  await user.keyboard('{Escape}');

  await user.click(within(games).getByRole('button', { name: 'Game details' }));
  const blue = await page().findByRole('table', { name: 'Victory (Blue Team)' });
  const red = page().getByRole('table', { name: 'Defeat (Red Team)' });
  expect(within(blue).getByRole('columnheader', { name: 'Impact' })).toBeTruthy();
  const cells = (table: HTMLElement, row: number) =>
    within(within(table).getAllByRole('row')[row] as HTMLElement).getAllByRole('cell');
  expect(cells(blue, 1)[3]?.textContent).toBe('622nd');
  expect(cells(red, 2)[3]?.textContent).toBe('–');
  expect(within(cells(red, 2)[3] as HTMLElement).queryByRole('button')).toBeNull();

  // Player 2's lane opponent has no score: their radar stands alone.
  await user.click(within(cells(blue, 2)[3] as HTMLElement).getByRole('button'));
  const other = await page().findByRole('dialog', { name: 'Impact 49 · 3rd of 9' });
  expect(within(other).getByRole('columnheader', { name: 'Fake Player 2' })).toBeTruthy();
  expect(within(other).queryByRole('columnheader', { name: 'Difference' })).toBeNull();
});

test('a game without a score, or from an API that does not send it, says nothing of it', async () => {
  const older = Array.from({ length: 10 }, (_, i) => {
    const { impact, position, ...p } = participant(i + 1);
    return p as HistoryParticipant;
  });
  const { data } = fakeData({
    '420:': {
      player: PLAYER,
      games: [
        game(1, { remake: true }),
        game(2, { me: older[0] as HistoryParticipant, participants: older }),
      ],
      nextBefore: null,
      sync: DONE,
    },
  });
  renderPage(data);
  const games = await page().findByRole('list', { name: 'Games' });
  expect(games.textContent).not.toContain('Impact');
  const user = userEvent.setup();
  await user.click(
    within(games).getAllByRole('button', { name: 'Game details' })[1] as HTMLElement,
  );
  const blue = await page().findByRole('table', { name: 'Victory (Blue Team)' });
  expect(within(blue).queryByRole('button', { name: /Impact/ })).toBeNull();
});

test('the blue team is always first, also when the user played on the red side', async () => {
  // The user on red, and the participants listed red first: the order must not follow either.
  const participants = Array.from({ length: 10 }, (_, i) => {
    const id = i + 1;
    return participant(id, { me: id === 7, teamId: id <= 5 ? 200 : 100, win: id > 5 });
  });
  const onRed = game(1, {
    win: false,
    me: participants[6] as HistoryParticipant,
    participants,
  });
  const { data } = fakeData({
    '420:': { player: PLAYER, games: [onRed], nextBefore: null, sync: DONE },
  });
  renderPage(data);
  const games = await page().findByRole('list', { name: 'Games' });
  const columns = within(games)
    .getAllByRole('list')
    .map((l) => l.getAttribute('aria-label'));
  // The names (wide cards), then the icons (narrower cards): blue first in both.
  expect(columns).toEqual(['Blue team', 'Red team', 'Blue team champions', 'Red team champions']);
  expect(
    within(within(games).getByRole('list', { name: 'Blue team champions' })).getByRole('img', {
      name: 'Fake Player 7 (Champion)',
    }),
  ).toBeTruthy();
  expect(within(games).getByRole('list', { name: 'Blue team' }).textContent).toContain(
    'Fake Player 7',
  );

  await userEvent.setup().click(within(games).getByRole('button', { name: 'Game details' }));
  await page().findByRole('table', { name: 'Victory (Blue Team)' });
  const tables = page()
    .getAllByRole('table')
    .map((t) => t.getAttribute('aria-label'));
  expect(tables).toEqual(['Victory (Blue Team)', 'Defeat (Red Team)']);
});

test('without a known account, it says how to get one', () => {
  const { data } = fakeData({});
  render(
    <PickLeagueDataProvider value={data}>
      <RankedHistoryPage player={null} lookup={null} dataKey="k" />
    </PickLeagueDataProvider>,
  );
  expect(page().getByText(/Open League of Legends once/)).toBeTruthy();
});

/** A host whose answers the test changes as it goes, counting the calls. */
function liveData() {
  const notFound = { ok: false as const, code: 'NOT_FOUND', message: 'No ranked history' };
  const host = {
    calls: { history: 0, ranks: 0, register: 0 },
    registered: false,
    register: null as RankedHistoryRegistration | null,
    games: [] as HistoryGame[],
    sync: DONE as HistorySync,
    befores: [] as (string | undefined)[],
  };
  const unused = () => Promise.resolve({ ok: false as const, code: null, message: 'unused' });
  const data: PickLeagueData = {
    getTierList: unused,
    getTierListChampion: unused,
    getGenericBuild: unused,
    draftPicks: unused,
    draftBuild: unused,
    evaluateDraft: unused,
    getPatchNotesIndex: unused,
    getPatchNotes: unused,
    getRankedHistory: async (_p, query) => {
      host.calls.history++;
      host.befores.push(query.before);
      if (!host.registered) return notFound;
      const games = query.before ? [] : host.games;
      return { ok: true, data: { player: PLAYER, games, nextBefore: null, sync: host.sync } };
    },
    getRankedHistoryRanks: async () => {
      host.calls.ranks++;
      if (!host.registered) return notFound;
      return { ok: true, data: { ...RANKS, sync: host.sync } };
    },
    registerRankedHistory: async () => {
      host.calls.register++;
      return { ok: true, data: host.register };
    },
  };
  return { host, data };
}

const POLL_MS = 30;
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

function liveView(data: PickLeagueData, over: { player?: HistoryPlayer; active?: boolean } = {}) {
  return (
    <PickLeagueDataProvider value={data}>
      <RankedHistoryPage
        player={over.player ?? PLAYER}
        lookup={null}
        dataKey="k"
        active={over.active ?? true}
        pollMs={POLL_MS}
      />
    </PickLeagueDataProvider>
  );
}

test('a host re-rendering with an equal but new player object reloads nothing', async () => {
  const { host, data } = liveData();
  host.registered = true;
  host.games = [game(1)];
  const { rerender } = render(liveView(data, { player: { ...PLAYER } }));
  const games = await page().findByRole('list', { name: 'Games' });
  await waitFor(() => expect(games.children).toHaveLength(1));
  // The registration's own refresh first: it may land after the games show.
  await wait(300);
  const asked = host.calls.history;
  for (let i = 0; i < 5; i++) rerender(liveView(data, { player: { ...PLAYER } }));
  await wait(300);
  expect(host.calls.history).toBe(asked);
  expect(page().queryByText('Loading games…')).toBeNull();
  expect(page().queryByText('Ranked history unavailable')).toBeNull();
});

test('a Riot ID being registered shows progress, then its games once registered', async () => {
  const { host, data } = liveData();
  host.register = { status: 'pending', sync: null, player: PLAYER };
  render(liveView(data));
  await page().findByRole('progressbar', { name: 'Fetching your ranked games…' });
  expect(page().queryByText('Ranked history unavailable')).toBeNull();
  // The register call is asked again while it is pending.
  await waitFor(() => expect(host.calls.register).toBeGreaterThan(1));

  host.registered = true;
  host.sync = { state: 'first_page', games: 0, seasonGames: 70 };
  host.register = { status: 'registered', sync: host.sync, player: PLAYER };
  await waitFor(() => expect(host.calls.history).toBeGreaterThan(1));
  // Registered, first page not in yet: still progress, never the failure.
  await page().findByRole('progressbar', { name: 'Fetching your ranked games…' });
  expect(page().queryByText('Ranked history unavailable')).toBeNull();

  host.games = [game(1), game(2)];
  host.sync = { state: 'season', games: 2, seasonGames: 70 };
  const games = await page().findByRole('list', { name: 'Games' });
  await waitFor(() => expect(games.children).toHaveLength(2));
  await page().findByRole('progressbar', { name: "Fetching this season's games" });
});

test('polling stops once the sync is done', async () => {
  const { host, data } = liveData();
  host.registered = true;
  host.games = [game(1)];
  host.sync = { state: 'updating', games: 1, seasonGames: 1 };
  host.register = { status: 'registered', sync: host.sync, player: PLAYER };
  render(liveView(data));
  await page().findByRole('list', { name: 'Games' });
  await waitFor(() => expect(host.calls.history).toBeGreaterThan(2));
  host.sync = DONE;
  // The rank cards' call settles after its debounce (250 ms).
  await wait(600);
  const settled = { ...host.calls };
  expect(settled.ranks).toBeGreaterThan(0);
  await wait(400);
  expect(host.calls).toEqual(settled);
  expect(host.calls.register).toBe(1);
});

test('without a registration, a Riot ID the server does not know is not a failure', async () => {
  const { host, data } = liveData();
  render(liveView(data));
  await page().findByText(/Open League of Legends, then this tab/);
  expect(page().queryByText('Ranked history unavailable')).toBeNull();
  expect(page().queryByRole('progressbar')).toBeNull();
  expect(host.calls.register).toBe(1);
});

test('a hidden view registers nothing until it is shown', async () => {
  const { host, data } = liveData();
  host.registered = true;
  host.games = [game(1)];
  host.register = { status: 'registered', sync: DONE, player: PLAYER };
  const { rerender } = render(liveView(data, { active: false }));
  await page().findByRole('list', { name: 'Games' });
  expect(host.calls.register).toBe(0);
  rerender(liveView(data, { active: true }));
  await waitFor(() => expect(host.calls.register).toBe(1));
});

test('the end of the list during the season backfill asks for older games', async () => {
  const { host, data } = liveData();
  host.registered = true;
  host.games = [game(1)];
  host.sync = { state: 'season', games: 1, seasonGames: 40 };
  render(liveView(data));
  const user = userEvent.setup();
  await user.click(await page().findByRole('button', { name: 'Load more games' }));
  await page().findByRole('progressbar', { name: 'Fetching older games…' });
  await waitFor(() => expect(host.befores.filter((b) => b === 'EUW1_1').length).toBeGreaterThan(1));
});

// ---------------------------------------------------------------------------
// The game just played, until the history lists it
// ---------------------------------------------------------------------------

const PENDING: PendingGame = {
  player: PLAYER,
  matchId: 'EUW1_99',
  queueId: 420,
  endedAt: Date.now(),
  players: [
    // Red side handed over first: the card still puts blue first.
    ...[0, 1, 2, 3, 4].map((i) => ({
      key: `red-${i}`,
      teamId: 200 as const,
      championId: 30 + i,
      riotId: i === 2 ? null : { gameName: `Fake Red ${i}`, tagLine: 'TEST' },
      hidden: i === 2,
      me: false,
    })),
    ...[0, 1, 2, 3, 4].map((i) => ({
      key: `blue-${i}`,
      teamId: 100 as const,
      championId: 20 + i,
      riotId: { gameName: i === 4 ? 'Fake Me' : `Fake Blue ${i}`, tagLine: 'TEST' },
      hidden: false,
      me: i === 4,
    })),
  ],
};

/** A history listing the game just played from the `listedFrom`-th call on (first pages only). */
function pendingData(listedFrom: number) {
  const calls = { history: 0, ranks: 0 };
  const { data } = fakeData({});
  data.getRankedHistory = async (_p, query) => {
    calls.history++;
    const games = calls.history >= listedFrom ? [game(99), game(1)] : [game(1)];
    return {
      ok: true,
      data: {
        player: PLAYER,
        games: query.queue === '440' ? [] : games,
        nextBefore: null,
        sync: DONE,
      },
    };
  };
  data.getRankedHistoryRanks = async () => {
    calls.ranks++;
    return { ok: true, data: RANKS };
  };
  return { data, calls };
}

/** `PENDING`, ended as the test starts: the search for it stops some seconds after its end. */
const justEnded = (): PendingGame => ({ ...PENDING, endedAt: Date.now() });

function renderPending(data: PickLeagueData, pending: PendingGame, maxMs = 5_000) {
  render(
    <PickLeagueDataProvider value={data}>
      <RankedHistoryPage
        player={PLAYER}
        lookup={null}
        dataKey="k"
        pendingGame={pending}
        pendingPollMs={30}
        pendingMaxMs={maxMs}
      />
    </PickLeagueDataProvider>,
  );
}

// Plain checks: a failed expectation prints the whole page, slow enough to starve the polls.
const placeholder = () =>
  document.querySelector<HTMLElement>('section[aria-label="Game just played"]');
const shown = () =>
  waitFor(() => expect(placeholder() !== null).toBe(true)).then(() => placeholder() as HTMLElement);

test('the game just played shows on top as a placeholder: the known players, blue first, hidden ones hidden', async () => {
  const { data } = pendingData(Number.POSITIVE_INFINITY);
  renderPending(data, justEnded());
  const card = await shown();
  const games = page().getByRole('list', { name: 'Games' });
  expect(games.firstElementChild?.contains(card)).toBe(true);
  expect(card.getAttribute('aria-busy')).toBe('true');
  expect(within(card).getByRole('progressbar', { name: 'Fetching your game…' })).toBeTruthy();
  expect(card.textContent).toContain('Ranked Solo');
  expect(card.textContent).toContain('just now');
  const blue = within(card).getByRole('list', { name: 'Blue team' });
  const red = within(card).getByRole('list', { name: 'Red team' });
  expect(blue.compareDocumentPosition(red) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  expect(
    within(blue)
      .getAllByRole('listitem')
      .map((li) => li.lastElementChild?.textContent),
  ).toEqual(['Fake Blue 0', 'Fake Blue 1', 'Fake Blue 2', 'Fake Blue 3', 'Fake Me']);
  expect(
    within(red)
      .getAllByRole('listitem')
      .map((li) => li.lastElementChild?.textContent),
  ).toEqual(['Fake Red 0', 'Fake Red 1', 'Hidden', 'Fake Red 3', 'Fake Red 4']);
  // No figure is made up: no KDA, no result, no LP before the server has the game.
  expect(card.textContent).not.toMatch(/KDA|Win|Loss|LP/);
  expect(page().getByRole('status').textContent).toContain('Refreshing…');
});

test('the placeholder gives way to the real card once the history lists it, and the ranks are asked again', async () => {
  const { data, calls } = pendingData(4);
  renderPending(data, justEnded());
  await shown();
  const ranksBefore = calls.ranks;
  await waitFor(() => expect(placeholder() === null).toBe(true));
  const games = [...page().getByRole('list', { name: 'Games' }).children];
  expect(games).toHaveLength(2);
  // The game just played (99 h old in this fixture) where the placeholder was.
  expect(games[0]?.textContent).toContain('4 d ago');
  await waitFor(() => expect(calls.ranks).toBeGreaterThan(ranksBefore));
  await waitFor(() => expect(document.querySelector('[role="status"]') === null).toBe(true));
  // Found: the asking stops.
  const asked = calls.history;
  await new Promise((r) => setTimeout(r, 120));
  expect(calls.history).toBe(asked);
});

test('a game the history never lists is dropped quietly at the cap', async () => {
  const { data, calls } = pendingData(Number.POSITIVE_INFINITY);
  renderPending(data, justEnded(), 150);
  await shown();
  await waitFor(() => expect(placeholder() === null).toBe(true));
  expect(document.querySelector('[role="status"]') === null).toBe(true);
  const games = [...page().getByRole('list', { name: 'Games' }).children];
  expect(games).toHaveLength(1);
  const asked = calls.history;
  await new Promise((r) => setTimeout(r, 120));
  expect(calls.history).toBe(asked);
});

test('the placeholder shows in the list of its queue only', async () => {
  const user = userEvent.setup();
  const { data } = pendingData(Number.POSITIVE_INFINITY);
  renderPending(data, justEnded());
  await shown();
  await user.click(page().getByRole('radio', { name: 'Ranked Flex' }));
  await waitFor(() => expect(placeholder() === null).toBe(true));
  await user.click(page().getByRole('radio', { name: 'All ranked' }));
  await shown();
});

test("another player's game just played is not shown", async () => {
  const { data } = pendingData(Number.POSITIVE_INFINITY);
  renderPending(data, { ...PENDING, player: { ...PLAYER, gameName: 'Fake Other' } });
  await page().findByRole('list', { name: 'Games' });
  expect(placeholder() === null).toBe(true);
  expect(document.querySelector('[role="status"]') === null).toBe(true);
});

/** A host where anyone looks a player up (the web): reads only, no registration. */
function visitorView(data: PickLeagueData) {
  const { registerRankedHistory: _, ...reads } = data;
  return (
    <PickLeagueDataProvider value={reads}>
      <RankedHistoryPage player={PLAYER} lookup={null} dataKey="k" pollMs={POLL_MS} own={false} />
    </PickLeagueDataProvider>
  );
}

test("someone else's history polls a sync by itself and never says 'your'", async () => {
  const { host, data } = liveData();
  host.registered = true;
  host.sync = { state: 'first_page', games: 0, seasonGames: 70 };
  render(visitorView(data));
  await page().findByRole('progressbar', { name: 'Fetching the ranked games…' });
  expect(document.body.textContent).not.toMatch(/\byour\b/i);

  host.games = [game(1)];
  host.sync = DONE;
  const games = await page().findByRole('list', { name: 'Games' });
  await waitFor(() => expect(games.children).toHaveLength(1));
  expect(host.calls.register).toBe(0);
});

test("someone else's empty history and unknown Riot ID speak of the player", async () => {
  const { host, data } = liveData();
  const { unmount } = render(visitorView(data));
  await page().findByText('This player does not use PickLeague.');
  unmount();

  host.registered = true;
  render(visitorView(data));
  await page().findByText('Ranked games appear here after the next game.');
  expect(document.body.textContent).not.toMatch(/\byour\b|\byou\b/i);
});

const championGame = (n: number, over: Partial<HistoryChampionGame>): HistoryChampionGame => ({
  matchId: `EUW1_${n}`,
  queueId: 420,
  season: 2026,
  startedAt: new Date(n * 3_600_000).toISOString(),
  durationS: 1800,
  championId: 11,
  position: 'UTILITY',
  win: true,
  kills: 2,
  deaths: 4,
  assists: 10,
  teamKills: 24,
  goldEarned: 9000,
  cs: 60,
  visionScore: 60,
  wardsPlaced: 20,
  wardsKilled: 6,
  controlWardsBought: 4,
  lp: { delta: 20, run: `EUW1_${n}`, games: 1 },
  impact: null,
  opponentImpact: null,
  ...over,
});

test('the Champions tab: one row per champion, filtered by queue, lane and season, sortable', async () => {
  const { data, asked } = fakeData({
    '420:': { player: PLAYER, games: [game(1)], nextBefore: null, sync: DONE },
    '440:': { player: PLAYER, games: [], nextBefore: null, sync: DONE },
  });
  let reads = 0;
  const champions: HistoryChampionsResponse = {
    player: PLAYER,
    games: [
      championGame(1, { championId: 13, season: 2025 }),
      championGame(2, {}),
      championGame(3, { win: false, lp: { delta: -5, run: 'EUW1_3', games: 1 } }),
      championGame(4, { championId: 12, position: 'TOP', lp: null }),
      championGame(5, { championId: 14, queueId: 440 }),
    ],
    masteries: [{ championId: 11, level: 23, points: 312_000 }],
    sync: DONE,
  };
  data.getRankedHistoryChampions = async () => {
    reads++;
    return { ok: true, data: champions };
  };
  renderPage(data);
  await page().findByRole('list', { name: 'Games' });
  expect(reads).toBe(0);

  const user = userEvent.setup();
  await user.click(page().getByRole('tab', { name: 'Champions' }));
  const table = await page().findByRole('table', { name: 'Champion stats' });
  const names = () =>
    within(table)
      .getAllByRole('rowheader')
      .map((h) => /Champion \d\d/.exec(h.textContent ?? '')?.[0]);
  // The newest season, solo queue; 1 win in 1 before 1 in 2.
  expect(names()).toEqual(['Champion 12', 'Champion 11']);
  const row = within(table).getAllByRole('row')[2] as HTMLElement;
  for (const text of [
    '2 games · Support',
    'Lv 23',
    '312k',
    '50%',
    '1W 1L',
    '+15 LP',
    'every game',
    '3.00',
    '50% KP',
    '2.0 / 4.0 / 10.0',
    '2.0 CS/m',
    '300 g/m',
    '60.0',
    '20.0',
    '6.0',
    '4.0',
  ]) {
    expect(row.textContent).toContain(text);
  }

  await user.click(within(table).getByRole('button', { name: 'Games' }));
  expect(names()).toEqual(['Champion 11', 'Champion 12']);
  expect(
    within(table)
      .getByRole('columnheader', { name: /Champion/ })
      .getAttribute('aria-sort'),
  ).toBe('descending');

  await user.click(page().getByRole('radio', { name: 'Top' }));
  expect(names()).toEqual(['Champion 12']);
  await user.click(page().getByRole('radio', { name: 'All lanes' }));
  await user.click(page().getByRole('radio', { name: 'Ranked Flex' }));
  expect(names()).toEqual(['Champion 14']);
  // The filters ask nothing; the games of the other tab follow the same queue.
  expect(reads).toBe(1);
  await waitFor(() => expect(asked.at(-1)).toEqual({ queue: '440' }));
});

const axesAt = (value: number, over: Partial<typeof AXES> = {}) => ({
  score: value,
  axes: {
    fighting: value,
    farming: value,
    early: value,
    vision: value,
    objectives: value,
    ...over,
  },
});

async function openChampions(games: HistoryChampionGame[], sync: HistorySync = DONE) {
  const { data } = fakeData({
    '420:': { player: PLAYER, games: [game(1)], nextBefore: null, sync },
  });
  data.getRankedHistoryChampions = async () => ({
    ok: true,
    data: { player: PLAYER, games, masteries: null, sync },
  });
  renderPage(data);
  const user = userEvent.setup();
  await user.click(await page().findByRole('tab', { name: 'Champions' }));
  const table = await page().findByRole('table', { name: 'Champion stats' });
  return { user, table };
}

test('the impact profile and the average impact of each champion', async () => {
  const opponentImpact = axesAt(50);
  const { user, table } = await openChampions([
    ...[1, 2, 3].map((n) =>
      championGame(n, { impact: axesAt(60, { farming: 71, vision: 30 }), opponentImpact }),
    ),
    ...[4, 5].map((n) =>
      championGame(n, {
        win: false,
        impact: axesAt(40, { farming: 51, vision: 30 }),
        opponentImpact,
      }),
    ),
    championGame(6, { championId: 12, position: 'TOP', impact: axesAt(80), opponentImpact }),
    championGame(7, { championId: 13, position: 'TOP' }),
  ]);
  const profile = page().getByRole('region', { name: 'Impact profile' });
  // Six games: (3 × 60 + 2 × 40 + 80) / 6.
  expect(profile.textContent).toContain('Impact57over 6 gamesW 65 · L 40');
  expect(within(profile).getByRole('columnheader', { name: 'You' })).toBeTruthy();
  expect(within(profile).getByRole('columnheader', { name: 'Lane opponents' })).toBeTruthy();
  expect(profile.textContent).toContain('Strongest: Farming (+16). To work on: Vision (−12).');

  const names = () =>
    within(table)
      .getAllByRole('rowheader')
      .map((h) => /Champion \d\d/.exec(h.textContent ?? '')?.[0]);
  await user.click(within(table).getByRole('button', { name: 'Impact' }));
  // Champion 13 has no score: last either way.
  expect(names()).toEqual(['Champion 12', 'Champion 11', 'Champion 13']);
  const cell = (row: number) =>
    within(within(table).getAllByRole('row')[row] as HTMLElement).getAllByRole('cell')[3];
  expect(cell(1)?.textContent).toBe('80W 80');
  expect(cell(2)?.textContent).toBe('52W 60 · L 40');
  expect(cell(3)?.textContent).toBe('–');
  await user.click(within(table).getByRole('button', { name: 'Impact' }));
  expect(names()).toEqual(['Champion 11', 'Champion 12', 'Champion 13']);

  await user.click(
    within(table).getByRole('button', { name: 'Impact 52 on Champion 11: details' }),
  );
  const dialog = await page().findByRole('dialog', { name: 'Impact 52 over 5 games' });
  expect(within(dialog).getByRole('columnheader', { name: 'Champion 11' })).toBeTruthy();
  expect(within(dialog).getByRole('columnheader', { name: 'Lane opponents' })).toBeTruthy();
  await user.keyboard('{Escape}');

  // The profile follows the lane: one scored game left.
  await user.click(page().getByRole('radio', { name: 'Top' }));
  expect(page().queryByRole('region', { name: 'Impact profile' })).toBeNull();
  expect(page().getByText('Not enough scored games yet (1)')).toBeTruthy();
});

test('the profile waits for the scores while the games are being read', async () => {
  const { impact, opponentImpact, ...old } = championGame(1, {});
  const games = [old as HistoryChampionGame];
  await openChampions(games, { state: 'season', games: 1, seasonGames: 40 });
  expect(page().getByRole('progressbar', { name: 'Fetching the impact scores…' })).toBeTruthy();
  document.body.innerHTML = '';
  await openChampions(games);
  expect(page().getByText('Not enough scored games yet (0)')).toBeTruthy();
});

test('a host without champion stats has no Champions tab', async () => {
  const { data } = fakeData({
    '420:': { player: PLAYER, games: [game(1)], nextBefore: null, sync: DONE },
  });
  renderPage(data);
  await page().findByRole('list', { name: 'Games' });
  expect(page().queryByRole('tab', { name: 'Champions' })).toBeNull();
});

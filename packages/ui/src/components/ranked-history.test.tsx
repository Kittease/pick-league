import { expect, test } from 'bun:test';
import type {
  HistoryGame,
  HistoryParticipant,
  HistoryPlayer,
  HistoryQueryInput,
  HistoryRanksResponse,
  HistoryResponse,
} from '@pick-league/shared';
import { PickLeagueDataProvider } from '@pick-league/ui/components/data-provider';
import { RankedHistoryPage } from '@pick-league/ui/components/ranked-history';
import type { PickLeagueData } from '@pick-league/ui/lib/data';
import type { ApiResult } from '@pick-league/ui/lib/types';
import { page } from '@pick-league/ui/test/dom';
import { render, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

const PLAYER: HistoryPlayer = { platform: 'EUW1', gameName: 'Fake Me', tagLine: 'TEST' };

function participant(id: number, over: Partial<HistoryParticipant> = {}): HistoryParticipant {
  return {
    participantId: id,
    me: id === 1,
    gameName: id === 1 ? 'Fake Me' : `Fake Player ${id}`,
    tagLine: 'TEST',
    teamId: id <= 5 ? 100 : 200,
    win: id <= 5,
    championId: 10 + id,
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
    '420:': { player: PLAYER, games: first, nextBefore: 'EUW1_2' },
    '420:EUW1_2': {
      player: PLAYER,
      games: [
        game(3, {
          win: false,
          lp: { kind: 'combined', delta: 42, games: 3, before: null, after: null, promotion: null },
        }),
      ],
      nextBefore: null,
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
  expect(games.textContent).toContain('+42 LP over 3 games');
  expect(asked).toEqual([{ queue: '420' }, { queue: '420', before: 'EUW1_2' }]);
  expect(page().queryByRole('button', { name: 'Load more games' })).toBeNull();
});

test('the queue selector asks for that queue; an empty history says when games appear', async () => {
  const { data, asked } = fakeData({
    '420:': { player: PLAYER, games: [game(1)], nextBefore: null },
    '440:': { player: PLAYER, games: [], nextBefore: null },
  });
  renderPage(data);
  await page().findByRole('list', { name: 'Games' });

  const user = userEvent.setup();
  await user.click(page().getByRole('radio', { name: 'Ranked Flex' }));
  await page().findByText('Your ranked games appear here after your next game.');
  expect(asked.at(-1)).toEqual({ queue: '440' });
});

test('a game expands into one table per team, with the ranks at the time and vision', async () => {
  const { data } = fakeData({ '420:': { player: PLAYER, games: [game(1)], nextBefore: null } });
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

test('without a known account, it says how to get one', () => {
  const { data } = fakeData({});
  render(
    <PickLeagueDataProvider value={data}>
      <RankedHistoryPage player={null} lookup={null} dataKey="k" />
    </PickLeagueDataProvider>,
  );
  expect(page().getByText(/Open League of Legends once/)).toBeTruthy();
});

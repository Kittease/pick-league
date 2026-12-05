import { beforeEach, expect, test } from 'bun:test';
import type { HistoryGame, HistoryParticipant } from '@pick-league/shared';
import { page } from '@pick-league/ui/test/dom';
import { render, waitFor } from '@testing-library/react';
import type { AppState } from '../../../core/app-state.ts';
import { installFakeBridge } from '../test/fake-app';
import { PostGame, usePostGame } from './post-game';

const PLAYER = { platform: 'EUW1' as const, gameName: 'Fake Me', tagLine: 'TEST' };

function participant(id: number): HistoryParticipant {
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
    rankAtGame: null,
  };
}

function game(matchId: string): HistoryGame {
  const participants = Array.from({ length: 10 }, (_, i) => participant(i + 1));
  return {
    matchId,
    queueId: 420,
    startedAt: new Date().toISOString(),
    durationS: 1860,
    win: true,
    remake: false,
    lp: {
      kind: 'exact',
      delta: 21,
      games: 1,
      before: { tier: 'GOLD', division: 2, lp: 40 },
      after: { tier: 'GOLD', division: 2, lp: 61 },
      promotion: null,
    },
    me: participants[0] as HistoryParticipant,
    participants,
  };
}

/** A history whose first page gets the finished game from the `listedFrom`-th call on. */
function history(listedFrom: number) {
  const calls = { count: 0 };
  window.pickleague.getRankedHistory = async (_player, query) => {
    calls.count++;
    expect(query).toEqual({ queue: 'all' });
    const games =
      calls.count >= listedFrom ? [game('EUW1_42'), game('EUW1_41')] : [game('EUW1_41')];
    return { ok: true, data: { player: PLAYER, games, nextBefore: null, sync: DONE } };
  };
  return calls;
}

const DONE = { state: 'done', games: 2, seasonGames: 2 } as const;

function View({ lastGame }: { lastGame: AppState['lastGame'] }) {
  const found = usePostGame(lastGame, 20, 200);
  return found ? <PostGame game={found} lookup={null} /> : <p>nothing yet</p>;
}

beforeEach(() => {
  installFakeBridge({
    currentVersion: '0.0.1',
    status: 'idle',
    version: null,
    progress: null,
    message: null,
  });
});

test('the game just played shows, expanded with its LP, once the history lists it', async () => {
  const calls = history(3);
  render(<View lastGame={{ player: PLAYER, matchId: 'EUW1_42', endedAt: Date.now() }} />);
  const section = await page().findByRole('region', { name: 'Your last game' });
  expect(calls.count).toBe(3);
  expect(section.textContent).toContain('▲ 21 LP');
  expect(page().getByRole('table', { name: 'Victory (Blue Team)' })).toBeTruthy();
  await new Promise((r) => setTimeout(r, 80));
  expect(calls.count).toBe(3);
});

test('a game the history never lists shows nothing, and the asking stops', async () => {
  const calls = history(Number.POSITIVE_INFINITY);
  render(<View lastGame={{ player: PLAYER, matchId: 'EUW1_42', endedAt: Date.now() }} />);
  await waitFor(() => expect(calls.count).toBeGreaterThan(2));
  await new Promise((r) => setTimeout(r, 300));
  const asked = calls.count;
  await new Promise((r) => setTimeout(r, 100));
  expect(calls.count).toBe(asked);
  expect(page().queryByRole('region', { name: 'Your last game' })).toBeNull();
  expect(page().getByText('nothing yet')).toBeTruthy();
});

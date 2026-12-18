import { beforeEach, describe, expect, mock, test } from 'bun:test';
import { historyRanksRoute, historyRoute } from '@pick-league/shared';

// The actions read through `lib/api.ts`, which needs Next's request scope: the test answers in its
// place and records what would have been asked of the API.
const asked: { path: string; cache: { revalidate: number; tags: string[] } }[] = [];
mock.module('server-only', () => ({}));
mock.module('../lib/api.ts', () => ({
  apiGet: async (path: string, cache: { revalidate: number; tags: string[] }) => {
    asked.push({ path, cache });
    return { ok: true, data: { path } };
  },
  apiPost: async () => ({ ok: false, code: null, message: 'unused' }),
}));

const { getRankedHistory, getRankedHistoryRanks } = await import('./actions.ts');

const ME = { platform: 'EUW1', gameName: 'Fake Me', tagLine: 'TEST' } as const;

beforeEach(() => {
  asked.length = 0;
});

describe('ranked history actions', () => {
  test('read the history route of the Riot ID, with the query, cached a few seconds', async () => {
    expect(await getRankedHistory(ME, { queue: '420', before: 'EUW1_7' })).toMatchObject({
      ok: true,
    });
    expect(asked).toEqual([
      {
        path: `${historyRoute('EUW1', 'Fake Me', 'TEST')}?queue=420&limit=20&before=EUW1_7`,
        cache: { revalidate: 5, tags: ['api:history'] },
      },
    ]);
  });

  test('the query defaults to both queues, first page', async () => {
    await getRankedHistory({ platform: 'KR', gameName: '가짜', tagLine: 'KR1' });
    expect(asked[0]?.path).toBe(`${historyRoute('KR', '가짜', 'KR1')}?queue=all&limit=20`);
  });

  test('read the rank cards of the same route', async () => {
    await getRankedHistoryRanks({ platform: 'NA1', gameName: 'Fake-Player 7', tagLine: 'EUW' });
    expect(asked).toEqual([
      {
        path: historyRanksRoute('NA1', 'Fake-Player 7', 'EUW'),
        cache: { revalidate: 5, tags: ['api:history'] },
      },
    ]);
  });

  test('an invalid player or query never reaches the API', async () => {
    const invalid = [
      getRankedHistoryRanks({ platform: 'EUW', gameName: 'Fake Me', tagLine: 'TEST' }),
      getRankedHistoryRanks({ platform: 'EUW1', gameName: '', tagLine: 'TEST' }),
      getRankedHistoryRanks(null),
      getRankedHistory(ME, { queue: '450' }),
      getRankedHistory(ME, { before: '../../health' }),
      getRankedHistory(ME, { limit: 500 }),
    ];
    for (const result of await Promise.all(invalid)) {
      expect(result).toMatchObject({ ok: false, code: 'BAD_REQUEST' });
    }
    expect(asked).toEqual([]);
  });
});

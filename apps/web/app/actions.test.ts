import { beforeEach, describe, expect, mock, test } from 'bun:test';
import {
  historyChampionsRoute,
  historyRanksRoute,
  historyRoute,
  VISIT_ROUTE,
} from '@pick-league/shared';

// The actions read through `lib/api.ts`, which needs Next's request scope: the test answers in its
// place and records what would have been asked of the API.
const asked: { path: string; cache: { revalidate: number; tags: string[] } }[] = [];
const posted: { path: string; body: unknown }[] = [];
mock.module('server-only', () => ({}));
mock.module('../lib/api.ts', () => ({
  apiGet: async (path: string, cache: { revalidate: number; tags: string[] }) => {
    asked.push({ path, cache });
    return { ok: true, data: { path } };
  },
  apiPost: async (path: string, body: unknown) => {
    posted.push({ path, body });
    return { ok: false, code: 'INTERNAL', message: 'down' };
  },
}));

const { getRankedHistory, getRankedHistoryChampions, getRankedHistoryRanks, recordVisit } =
  await import('./actions.ts');

const ME = { platform: 'EUW1', gameName: 'Fake Me', tagLine: 'TEST' } as const;

beforeEach(() => {
  asked.length = 0;
  posted.length = 0;
});

describe('recordVisit', () => {
  test('posts the view name only; a failure is ignored', async () => {
    expect(await recordVisit('history')).toBeUndefined();
    expect(posted).toEqual([{ path: VISIT_ROUTE, body: { page: 'history' } }]);
  });

  test('anything but a view name never reaches the API', async () => {
    for (const page of ['/history/EUW1/Fake Me/TEST', 'admin', null, { page: 'draft' }]) {
      await recordVisit(page);
    }
    expect(posted).toEqual([]);
  });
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

  test('read the champion stats of the same route', async () => {
    await getRankedHistoryChampions(ME);
    expect(asked).toEqual([
      {
        path: historyChampionsRoute('EUW1', 'Fake Me', 'TEST'),
        cache: { revalidate: 5, tags: ['api:history'] },
      },
    ]);
  });

  test('an invalid player or query never reaches the API', async () => {
    const invalid = [
      getRankedHistoryRanks({ platform: 'EUW', gameName: 'Fake Me', tagLine: 'TEST' }),
      getRankedHistoryRanks({ platform: 'EUW1', gameName: '', tagLine: 'TEST' }),
      getRankedHistoryRanks(null),
      getRankedHistoryChampions(null),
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

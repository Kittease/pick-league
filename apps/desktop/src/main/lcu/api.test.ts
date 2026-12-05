import { describe, expect, test } from 'bun:test';
import { createLcuApi, LcuHttpError, type LcuTransport } from './api.ts';

/** A client answering each GET path from `routes` (404 for the others). */
function client(routes: Record<string, unknown | Error>): LcuTransport {
  return async (method, path) => {
    const answer = routes[path];
    if (answer instanceof Error) throw answer;
    if (answer === undefined) throw new LcuHttpError(method, path, 404, '');
    return answer;
  };
}

const CHAT = '/lol-chat/v1/me';
const PACKET = '/lol-platform-config/v1/namespaces/LoginDataPacket/platformId';

describe('getPlatformId', () => {
  test("reads the chat's platform id, upper-cased", async () => {
    const api = createLcuApi(client({ [CHAT]: { platformId: 'euw1' }, [PACKET]: 'KR' }));
    expect(await api.getPlatformId()).toBe('EUW1');
  });

  test('falls back to the login packet, then to null', async () => {
    expect(await createLcuApi(client({ [PACKET]: 'NA1' })).getPlatformId()).toBe('NA1');
    expect(
      await createLcuApi(client({ [CHAT]: { platformId: '' }, [PACKET]: 'VN2' })).getPlatformId(),
    ).toBe('VN2');
    expect(await createLcuApi(client({})).getPlatformId()).toBeNull();
    expect(
      await createLcuApi(
        client({ [CHAT]: new Error('socket hang up'), [PACKET]: { unexpected: true } }),
      ).getPlatformId(),
    ).toBeNull();
  });
});

describe('players of the game in progress', () => {
  const PUUID = 'fake-puuid-3';
  const SUMMONER = `/lol-summoner/v2/summoners/puuid/${PUUID}`;
  const RANKED = `/lol-ranked/v1/ranked-stats/${PUUID}`;
  const MASTERY = `/lol-champion-mastery/v1/${PUUID}/champion-mastery`;

  test("reads a player's summoner, ranked stats and mastery by puuid", async () => {
    const summoner = { gameName: 'Fake 3', tagLine: 'TEST', privacy: 'PUBLIC' };
    const ranked = { queueMap: { RANKED_SOLO_5x5: { tier: 'GOLD', division: 'I' } } };
    const mastery = [{ championId: 111, championLevel: 7, championPoints: 85_000 }];
    const api = createLcuApi(
      client({ [SUMMONER]: summoner, [RANKED]: ranked, [MASTERY]: mastery }),
    );
    expect(await api.getSummonerByPuuid(PUUID)).toEqual(summoner);
    expect(await api.getRankedStats(PUUID)).toEqual(ranked);
    expect(await api.getMasteryOf(PUUID)).toEqual(mastery);
  });

  test('a 404 is null, any other failure is thrown', async () => {
    const api = createLcuApi(client({ [RANKED]: new LcuHttpError('GET', RANKED, 500, '') }));
    expect(await api.getSummonerByPuuid(PUUID)).toBeNull();
    expect(await api.getMasteryOf(PUUID)).toBeNull();
    await expect(api.getRankedStats(PUUID)).rejects.toBeInstanceOf(LcuHttpError);
  });
});

describe('getRecentGames', () => {
  const HISTORY = '/lol-match-history/v1/products/lol/current-summoner/matches';
  const page = (from: number) => `${HISTORY}?begIndex=${from}&endIndex=${from + 19}`;
  const NOW = Date.UTC(2026, 10, 28);
  const DAY = 86_400_000;
  /** `n` games of the user (the only participant), one per hour from `start` going back. */
  const games = (n: number, start = NOW) => ({
    games: {
      games: Array.from({ length: n }, (_, i) => ({
        gameCreation: start - i * 3_600_000,
        queueId: 420,
        participants: [{ participantId: 1, championId: 89 }],
      })),
    },
  });

  test('reads full pages until a short one', async () => {
    const api = createLcuApi(
      client({ [page(0)]: games(20), [page(20)]: games(20), [page(40)]: games(7) }),
    );
    expect(await api.getRecentGames(null, NOW - 30 * DAY)).toHaveLength(47);
  });

  test('stops at the page holding a game older than the window', async () => {
    const reads: string[] = [];
    const routes: Record<string, unknown> = {
      [page(0)]: games(20),
      // Its oldest game is 40 days old: the next page is older still.
      [page(20)]: games(20, NOW - 40 * DAY + 19 * 3_600_000),
      [page(40)]: games(20),
    };
    const api = createLcuApi(async (method, path) => {
      reads.push(path);
      return client(routes)(method, path);
    });
    const read = await api.getRecentGames(null, NOW - 14 * DAY);
    expect(read).toHaveLength(40);
    expect(reads).toEqual([page(0), page(20)]);
  });

  test('reads five pages at most', async () => {
    const routes: Record<string, unknown> = {};
    for (let from = 0; from <= 100; from += 20) routes[page(from)] = games(20);
    expect(await createLcuApi(client(routes)).getRecentGames(null, 0)).toHaveLength(100);
  });

  test('the first page failing gives null, a later page failing keeps what was read', async () => {
    expect(await createLcuApi(client({})).getRecentGames(null, 0)).toBeNull();
    expect(
      await createLcuApi(client({ [page(0)]: new Error('socket hang up') })).getRecentGames(
        null,
        0,
      ),
    ).toBeNull();
    const api = createLcuApi(client({ [page(0)]: games(20), [page(20)]: new Error('timeout') }));
    expect(await api.getRecentGames(null, 0)).toHaveLength(20);
  });
});

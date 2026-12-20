import { describe, expect, test } from 'bun:test';
import { deriveChampSelect } from './champ-select.ts';
import {
  ALLY_PICKS,
  champSelectSession,
  clientQueue,
  clientRankedStats,
  ENEMY_PICKS,
  FAKE_SUMMONER,
  gameflowSession,
  LOCKED_CHAMPION,
  lobbySummoner,
} from './fixtures.ts';
import type { LcuGameflowSession } from './lcu-types.ts';
import {
  cellOf,
  lastGamePlayers,
  lobbyPlayers,
  parseClientRank,
  parseMasteryOn,
  parseSummoner,
  rankQueueOf,
  rankText,
  seasonText,
  serverRecord,
} from './lobby-info.ts';

describe('parseSummoner', () => {
  test("a public player's Riot ID", () => {
    expect(parseSummoner(lobbySummoner('fake-puuid-3'))).toEqual({
      gameName: 'Fake 3',
      tagLine: 'TEST',
    });
  });

  test('each hiding condition hides the player', () => {
    // No game name.
    expect(parseSummoner(lobbySummoner('fake-puuid-3', { gameName: '' }))).toBeNull();
    expect(parseSummoner(lobbySummoner('fake-puuid-3', { gameName: undefined }))).toBeNull();
    // A privacy other than public, or none at all.
    expect(parseSummoner(lobbySummoner('fake-puuid-3', { privacy: 'PRIVATE' }))).toBeNull();
    expect(parseSummoner(lobbySummoner('fake-puuid-3', { privacy: undefined }))).toBeNull();
  });

  test('anything else is no Riot ID', () => {
    for (const bad of [null, undefined, 'FakePlayer#TEST', [], 42]) {
      expect(parseSummoner(bad)).toBeNull();
    }
  });
});

describe('parseClientRank', () => {
  test("the queue's tier, division, LP and wins; losses unknown", () => {
    expect(parseClientRank(clientRankedStats(), 'solo')).toEqual({
      tier: 'GOLD',
      division: 1,
      lp: 71,
      wins: 73,
      losses: null,
    });
    expect(
      parseClientRank(clientRankedStats(undefined, clientQueue('SILVER', 'IV', 0, 2)), 'flex'),
    ).toMatchObject({ tier: 'SILVER', division: 4, lp: 0, wins: 2 });
  });

  test('unranked: empty tier, division NA, or no entry', () => {
    expect(parseClientRank(clientRankedStats(clientQueue('', 'NA', 0, 0)), 'solo')).toBeNull();
    expect(parseClientRank(clientRankedStats(clientQueue('GOLD', 'NA', 0, 4)), 'solo')).toBeNull();
    expect(parseClientRank({ queueMap: {} }, 'flex')).toBeNull();
  });

  test('apex tiers have no division', () => {
    for (const division of ['I', 'NA', '']) {
      expect(
        parseClientRank(clientRankedStats(clientQueue('MASTER', division, 312, 120)), 'solo'),
      ).toEqual({ tier: 'MASTER', division: null, lp: 312, wins: 120, losses: null });
    }
  });

  test('an answer that is not ranked stats says nothing', () => {
    for (const bad of [null, 'GOLD', { queueMap: null }, []]) {
      expect(parseClientRank(bad, 'solo')).toBeUndefined();
    }
  });
});

describe('parseMasteryOn', () => {
  const list = [
    { championId: 111, championLevel: 7, championPoints: 85_000 },
    { championId: 150, championLevel: 0, championPoints: 0 },
  ];

  test('mastery on the champion played, in a plain list or wrapped', () => {
    expect(parseMasteryOn(list, 111)).toEqual({ level: 7, points: 85_000 });
    expect(parseMasteryOn({ masteries: list }, 111)).toEqual({ level: 7, points: 85_000 });
  });

  test('missing or never played: null', () => {
    expect(parseMasteryOn(list, 19)).toBeNull();
    expect(parseMasteryOn(list, 150)).toBeNull();
    expect(parseMasteryOn(null, 111)).toBeNull();
    expect(parseMasteryOn([{ championId: 111, championLevel: 'seven' }], 111)).toBeNull();
  });
});

describe('rankQueueOf', () => {
  test('flex in a flex game, solo/duo otherwise', () => {
    expect(rankQueueOf(440)).toBe('flex');
    expect(rankQueueOf(420)).toBe('solo');
    expect(rankQueueOf(400)).toBe('solo');
    expect(rankQueueOf(null)).toBe('solo');
  });
});

describe('lobbyPlayers', () => {
  test('the ten players, teams relative to the user', () => {
    const players = lobbyPlayers(gameflowSession([14, 4]), FAKE_SUMMONER);
    expect(players).toHaveLength(10);
    expect(players?.filter((p) => p.team === 'ally').map((p) => p.championId)).toEqual([
      ...ALLY_PICKS,
      LOCKED_CHAMPION,
    ]);
    expect(players?.filter((p) => p.team === 'enemy').map((p) => p.championId)).toEqual(
      ENEMY_PICKS,
    );
    expect(players?.filter((p) => p.me).map((p) => p.championId)).toEqual([LOCKED_CHAMPION]);
    expect(players?.every((p) => !p.hidden)).toBe(true);
  });

  test('the user on the second team: that team is the allies', () => {
    const g = gameflowSession([14, 4]);
    const swapped: LcuGameflowSession = {
      ...g,
      gameData: { ...g.gameData, teamOne: g.gameData.teamTwo, teamTwo: g.gameData.teamOne },
    };
    const players = lobbyPlayers(swapped, FAKE_SUMMONER);
    expect(players?.find((p) => p.me)?.team).toBe('ally');
    expect(players?.find((p) => p.championId === ENEMY_PICKS[0])?.team).toBe('enemy');
  });

  test('a player without puuid is hidden', () => {
    const g = gameflowSession([14, 4]);
    const [first, ...rest] = g.gameData.teamTwo;
    const withHidden: LcuGameflowSession = {
      ...g,
      gameData: { ...g.gameData, teamTwo: [{ ...first, puuid: undefined } as never, ...rest] },
    };
    const hidden = lobbyPlayers(withHidden, FAKE_SUMMONER)?.filter((p) => p.hidden);
    expect(hidden).toEqual([
      {
        team: 'enemy',
        championId: ENEMY_PICKS[0] ?? 0,
        hidden: true,
        bot: false,
        puuid: null,
        me: false,
      },
    ]);
  });

  test('spectating (the user is not playing) or no teams: no lobby', () => {
    const stranger = { ...FAKE_SUMMONER, puuid: 'fake-puuid-stranger', summonerId: 999 };
    expect(lobbyPlayers(gameflowSession([14, 4]), stranger)).toBeNull();
    const g = gameflowSession([14, 4]);
    expect(
      lobbyPlayers({ ...g, gameData: { ...g.gameData, teamOne: [], teamTwo: [] } }, FAKE_SUMMONER),
    ).toBeNull();
    expect(lobbyPlayers(null, FAKE_SUMMONER)).toBeNull();
  });
});

describe('cellOf', () => {
  const view = deriveChampSelect(champSelectSession(), 'MIDDLE');

  test('matches a player to the row of the same team and champion', () => {
    expect(cellOf(view, { team: 'ally', championId: LOCKED_CHAMPION })).toBe(view.me.cellId);
    expect(cellOf(view, { team: 'ally', championId: ALLY_PICKS[1] ?? 0 })).toBe(1);
    expect(cellOf(view, { team: 'enemy', championId: ENEMY_PICKS[2] ?? 0 })).toBe(7);
  });

  test('the same champion on the other team is not that row', () => {
    expect(cellOf(view, { team: 'enemy', championId: LOCKED_CHAMPION })).toBeNull();
  });
});

describe('lastGamePlayers', () => {
  const view = deriveChampSelect(champSelectSession(), 'MIDDLE');
  const read = (players: ReturnType<typeof lobbyPlayers>) =>
    (players ?? []).map((p, i) => ({
      ...p,
      riotId: p.hidden ? ('hidden' as const) : { gameName: `Fake ${i}`, tagLine: 'TEST' },
    }));

  test('blue side first, our team in role order, Riot IDs only', () => {
    const players = lastGamePlayers(
      read(lobbyPlayers(gameflowSession([14, 4]), FAKE_SUMMONER)),
      view,
    );
    expect(players.map((p) => p.teamId)).toEqual([
      100, 100, 100, 100, 100, 200, 200, 200, 200, 200,
    ]);
    expect(players.map((p) => p.championId)).toEqual([
      ...ALLY_PICKS,
      LOCKED_CHAMPION,
      ...ENEMY_PICKS,
    ]);
    expect(players[0]).toEqual({
      key: expect.any(String),
      teamId: 100,
      championId: ALLY_PICKS[0] ?? 0,
      riotId: { gameName: 'Fake 0', tagLine: 'TEST' },
      hidden: false,
      me: false,
    });
    expect(new Set(players.map((p) => p.key)).size).toBe(10);
  });

  test('on the red side our team comes second; a hidden player has no Riot ID', () => {
    const g = gameflowSession([14, 4]);
    const [first, ...rest] = g.gameData.teamTwo;
    const swapped: LcuGameflowSession = {
      ...g,
      gameData: {
        ...g.gameData,
        teamOne: [{ ...first, puuid: undefined } as never, ...rest],
        teamTwo: g.gameData.teamOne,
      },
    };
    // Champion select did not say the side: the client's order does.
    const players = lastGamePlayers(read(lobbyPlayers(swapped, FAKE_SUMMONER)), {
      ...view,
      side: null,
    });
    expect(players.slice(0, 5).map((p) => p.championId)).toEqual(ENEMY_PICKS);
    expect(players.find((p) => p.me)?.teamId).toBe(200);
    expect(players[0]).toMatchObject({ hidden: true, riotId: null });
    // Champion select's side wins over the client's order.
    const red = lastGamePlayers(read(lobbyPlayers(swapped, FAKE_SUMMONER)), {
      ...view,
      side: 'red',
    });
    expect(red.find((p) => p.me)?.teamId).toBe(200);
  });
});

describe('texts', () => {
  test('rank: tier, division and LP; apex tiers without division; unranked', () => {
    expect(rankText({ tier: 'GOLD', division: 1, lp: 71, wins: 73, losses: null })).toBe(
      'Gold I · 71 LP',
    );
    expect(rankText({ tier: 'MASTER', division: null, lp: 312, wins: 9, losses: 3 })).toBe(
      'Master · 312 LP',
    );
    expect(rankText(null)).toBe('Unranked');
  });

  test('season record only once the losses are known', () => {
    expect(seasonText({ tier: 'GOLD', division: 1, lp: 71, wins: 73, losses: 61 })).toBe(
      '73W 61L · 54%',
    );
    expect(seasonText({ tier: 'GOLD', division: 1, lp: 71, wins: 73, losses: null })).toBeNull();
    expect(seasonText(null)).toBeNull();
  });

  test("the server's record carries its losses", () => {
    expect(
      serverRecord({ tier: 'IRON', division: 4, lp: 0, wins: 0, losses: 0, winRate: 0 }),
    ).toEqual({ tier: 'IRON', division: 4, lp: 0, wins: 0, losses: 0 });
    expect(serverRecord(null)).toBeNull();
  });
});

import { describe, expect, test } from 'bun:test';
import { ipHash, lobbyWorkerState, matchPlayer, requesterTeam, toQueueRank } from './lobby.ts';

const NOW = new Date('2026-12-05T12:00:00Z');

describe('lobby service', () => {
  test('the worker state of a platform comes from its status row', () => {
    const row = {
      platform: 'EUW1' as const,
      heartbeatAt: new Date(NOW.getTime() - 60_000),
      authRejectedSince: null,
      lastError: null,
      lastErrorAt: null,
    };
    expect(lobbyWorkerState([row], 'EUW1', NOW)).toBe('ok');
    expect(lobbyWorkerState([row], 'KR', NOW)).toBe('unsupported');
    expect(lobbyWorkerState([{ ...row, authRejectedSince: NOW }], 'EUW1', NOW)).toBe(
      'key_rejected',
    );
    const stale = { ...row, heartbeatAt: new Date(NOW.getTime() - 10 * 60_000) };
    expect(lobbyWorkerState([stale], 'EUW1', NOW)).toBe('stalled');
  });

  test('a requested player is the one champion of their side; ambiguity matches nobody', () => {
    const players = [
      { teamId: 100, championId: 1 },
      { teamId: 100, championId: 2 },
      { teamId: 200, championId: 2 },
    ];
    expect(matchPlayer({ championId: 2, team: 'ally' }, players, 100)).toBe(players[1] ?? null);
    expect(matchPlayer({ championId: 2, team: 'enemy' }, players, 100)).toBe(players[2] ?? null);
    expect(matchPlayer({ championId: 1, team: 'enemy' }, players, 100)).toBeNull();
    // The user's team unknown: either team, if only one player has the champion.
    expect(matchPlayer({ championId: 1, team: 'enemy' }, players, null)).toBe(players[0] ?? null);
    expect(matchPlayer({ championId: 2, team: 'ally' }, players, null)).toBeNull();
  });

  test('win rates, and 0 without games', () => {
    expect(toQueueRank(null)).toBeNull();
    const rank = { tier: 'GOLD' as const, division: 2, lp: 5, wins: 3, losses: 1 };
    expect(toQueueRank(rank)?.winRate).toBe(0.75);
    expect(toQueueRank({ ...rank, wins: 0, losses: 0 })?.winRate).toBe(0);
  });

  test('the IP hash is keyed and does not show the IP', () => {
    const h = ipHash('203.0.113.7', 'key-a');
    expect(h).toHaveLength(32);
    expect(h).not.toContain('203');
    expect(ipHash('203.0.113.7', 'key-a')).toBe(h);
    expect(ipHash('203.0.113.7', 'key-b')).not.toBe(h);
  });
});

describe('requesterTeam', () => {
  const players = [
    { puuid: 'fake-a', teamId: 100, gameName: 'Fake A', tagLine: 'TEST' },
    { puuid: 'fake-b', teamId: 200, gameName: null, tagLine: null },
  ];

  test("the request's own Riot ID first (any case), else the lookup's requester", () => {
    expect(requesterTeam(players, { gameName: 'fake a', tagLine: 'test' }, 'fake-b')).toBe(100);
    expect(requesterTeam(players, { gameName: 'Fake C', tagLine: 'TEST' }, 'fake-b')).toBe(200);
    expect(requesterTeam(players, { gameName: 'Fake C', tagLine: 'TEST' }, null)).toBeNull();
  });
});

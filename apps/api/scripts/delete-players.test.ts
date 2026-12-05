import { describe, expect, test } from 'bun:test';
import { formatResult, parseIdentifier, redactIdentifier } from './delete-players.ts';

describe('parseIdentifier', () => {
  test('a Riot ID is PLATFORM:GameName#TAG, the platform in any case', () => {
    expect(parseIdentifier(' euw1:Fake Player#TAG1 ')).toEqual({
      kind: 'riotId',
      riotId: { platform: 'EUW1', gameName: 'Fake Player', tagLine: 'TAG1' },
    });
  });

  test('anything else without blanks or # is a puuid', () => {
    expect(parseIdentifier('fake-puuid_0001')).toEqual({ kind: 'puuid', puuid: 'fake-puuid_0001' });
  });

  test('an unknown platform, a missing part or a blank is refused', () => {
    for (const raw of ['XX1:Fake#TAG', 'EUW1:#TAG', 'EUW1:Fake#', 'fake puuid', 'Fake#TAG', '']) {
      expect(parseIdentifier(raw)).toBeNull();
    }
  });
});

describe('redaction', () => {
  test('only the first characters are shown', () => {
    const puuid = parseIdentifier('fake-puuid-abcdefghijklmnop');
    const riotId = parseIdentifier('EUW1:Fake Player#TAG1');
    if (!puuid || !riotId) throw new Error('parse failed');
    expect(redactIdentifier(puuid)).toBe('fake-p…');
    expect(redactIdentifier(riotId)).toBe('EUW1:Fa…#T…');
  });

  test('the printed report holds counts and redacted inputs', () => {
    const text = formatResult({
      applied: false,
      players: [
        {
          inputs: ['fake-p…'],
          puuid: 'fake-p…',
          changes: [{ table: 'participants', action: 'anonymise', rows: 4 }],
          tierListRankMatches: 3,
        },
      ],
      unknown: ['EUW1:No…#N…'],
      ambiguous: [],
      invalid: [],
    });
    expect(text).toContain('participants');
    expect(text).toContain('not found: EUW1:No…#N…');
    expect(text).toContain('3 crawled matches');
    expect(text).toContain('Dry run: nothing changed');
  });
});

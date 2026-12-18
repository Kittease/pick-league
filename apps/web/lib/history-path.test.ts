import { describe, expect, test } from 'bun:test';
import type { HistoryPlayer } from '@pick-league/shared';
import {
  historyHref,
  historyTargetOf,
  parseHistoryPath,
  parseRiotIdInput,
  riotIdText,
} from './history-path.ts';

const ME: HistoryPlayer = { platform: 'EUW1', gameName: 'Fake Me', tagLine: 'TEST' };

describe('historyHref / parseHistoryPath', () => {
  test('a player page is the platform and the Riot ID, URL-encoded', () => {
    expect(historyHref(ME)).toBe('/history/euw1/Fake%20Me-TEST');
  });

  test('round trips names with spaces, dashes and non-Latin letters', () => {
    const players: HistoryPlayer[] = [
      ME,
      { platform: 'NA1', gameName: 'Fake-Player-7', tagLine: 'NA2' },
      { platform: 'KR', gameName: '가짜 플레이어', tagLine: 'KR1' },
      { platform: 'VN2', gameName: 'Ngưởi Chơi Giả', tagLine: 'VN22' },
      { platform: 'EUW1', gameName: 'Fäke Spieler 100%', tagLine: 'EUW' },
    ];
    for (const p of players) {
      const [, , platform, riotId] = historyHref(p).split('/');
      expect(parseHistoryPath(platform as string, riotId as string)).toEqual(p);
    }
  });

  test('splits on the last dash: a game name may hold one, a tag line never does', () => {
    expect(parseHistoryPath('EUW1', 'Fake-Me-TEST')).toEqual({
      platform: 'EUW1',
      gameName: 'Fake-Me',
      tagLine: 'TEST',
    });
  });

  test('takes the platform in any case and segments already decoded', () => {
    expect(parseHistoryPath('euw1', 'Fake Me-TEST')).toEqual(ME);
    expect(parseHistoryPath('Euw1', 'Fake%20Me-TEST')).toEqual(ME);
  });

  test('names no one for an unknown platform, a missing part or a malformed escape', () => {
    expect(parseHistoryPath('EUW', 'Fake%20Me-TEST')).toBeNull();
    expect(parseHistoryPath('EUW1', 'Fake%20Me')).toBeNull();
    expect(parseHistoryPath('EUW1', 'Fake%20Me-')).toBeNull();
    expect(parseHistoryPath('EUW1', '-TEST')).toBeNull();
    expect(parseHistoryPath('EUW1', `${'x'.repeat(65)}-TEST`)).toBeNull();
    expect(parseHistoryPath('EUW1', 'Fake%E0%A4%A-TEST')).toEqual({
      platform: 'EUW1',
      gameName: 'Fake%E0%A4%A',
      tagLine: 'TEST',
    });
  });
});

describe('historyTargetOf', () => {
  test('the search, a player or a URL naming no one', () => {
    expect(historyTargetOf('/history')).toEqual({ kind: 'search' });
    expect(historyTargetOf('/history/')).toEqual({ kind: 'search' });
    expect(historyTargetOf('/history/euw1/Fake%20Me-TEST')).toEqual({ kind: 'player', player: ME });
    expect(historyTargetOf('/history/euw1')).toEqual({ kind: 'invalid' });
    expect(historyTargetOf('/history/xx/Fake%20Me-TEST')).toEqual({ kind: 'invalid' });
    expect(historyTargetOf('/history/euw1/Fake%20Me-TEST/more')).toEqual({ kind: 'invalid' });
  });
});

describe('parseRiotIdInput', () => {
  test('reads Name#TAG, trimmed, with a full-width # too', () => {
    expect(parseRiotIdInput('  Fake Me # TEST ')).toEqual({
      ok: true,
      gameName: 'Fake Me',
      tagLine: 'TEST',
    });
    expect(parseRiotIdInput('가짜＃KR1')).toEqual({ ok: true, gameName: '가짜', tagLine: 'KR1' });
    expect(parseRiotIdInput('Fake-Player-7#EUW')).toEqual({
      ok: true,
      gameName: 'Fake-Player-7',
      tagLine: 'EUW',
    });
  });

  test('refuses a missing name or tag line, and a tag line Riot would not allow', () => {
    expect(parseRiotIdInput('Fake Me')).toMatchObject({ ok: false });
    expect(parseRiotIdInput('Fake Me#')).toMatchObject({ ok: false });
    expect(parseRiotIdInput('#TEST')).toMatchObject({ ok: false });
    expect(parseRiotIdInput('')).toMatchObject({ ok: false });
    expect(parseRiotIdInput('Fake Me#TE-ST')).toMatchObject({ ok: false });
    expect(parseRiotIdInput('Fake Me#TE ST')).toMatchObject({ ok: false });
    expect(parseRiotIdInput(`${'x'.repeat(65)}#TEST`)).toMatchObject({ ok: false });
    expect(parseRiotIdInput(`Fake Me#${'T'.repeat(17)}`)).toMatchObject({ ok: false });
  });

  test('a parsed input builds the page of that player', () => {
    const input = parseRiotIdInput(riotIdText(ME));
    if (!input.ok) throw new Error('expected a Riot ID');
    expect(historyHref({ platform: 'EUW1', ...input })).toBe(historyHref(ME));
  });
});

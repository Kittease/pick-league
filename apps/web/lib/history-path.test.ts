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

/** The segments of a built page, as the address bar holds them (still encoded). */
function segments(href: string): [string, string, string] {
  const [, history, platform, gameName, tagLine, ...rest] = href.split('/');
  expect(history).toBe('history');
  expect(rest).toEqual([]);
  return [platform as string, gameName as string, tagLine as string];
}

describe('historyHref / parseHistoryPath', () => {
  test("a player's page is the API's path: platform, game name, tag line, each URL-encoded", () => {
    expect(historyHref(ME)).toBe('/history/EUW1/Fake%20Me/TEST');
  });

  test('round trips names with spaces, -, /, #, %, non-Latin letters and a tag line with -', () => {
    const players: HistoryPlayer[] = [
      ME,
      { platform: 'NA1', gameName: 'Fake-Player-7', tagLine: 'NA2' },
      { platform: 'EUW1', gameName: 'Fake/Slash', tagLine: 'EUW' },
      { platform: 'EUW1', gameName: 'Fake #Hash', tagLine: 'EU#W' },
      { platform: 'EUW1', gameName: 'Fake 100%', tagLine: '%20' },
      { platform: 'KR', gameName: '가짜 플레이어', tagLine: 'KR1' },
      { platform: 'VN2', gameName: 'Người Chơi Giả', tagLine: 'VN22' },
      { platform: 'EUW1', gameName: 'Fake Me', tagLine: 'T-1' },
      { platform: 'EUW1', gameName: 'Fake-Me-', tagLine: '-T-' },
    ];
    for (const p of players) {
      const href = historyHref(p);
      expect(parseHistoryPath(...segments(href))).toEqual(p);
      expect(historyTargetOf(href)).toEqual({ kind: 'player', player: p });
    }
  });

  test('takes the platform in any case and segments already decoded', () => {
    expect(parseHistoryPath('euw1', 'Fake Me', 'TEST')).toEqual(ME);
    expect(parseHistoryPath('Euw1', 'Fake%20Me', 'TEST')).toEqual(ME);
  });

  test('names no one for an unknown platform, an empty or too long part', () => {
    expect(parseHistoryPath('EUW', 'Fake%20Me', 'TEST')).toBeNull();
    expect(parseHistoryPath('EUW1', '%20', 'TEST')).toBeNull();
    expect(parseHistoryPath('EUW1', 'Fake%20Me', '')).toBeNull();
    expect(parseHistoryPath('EUW1', 'x'.repeat(65), 'TEST')).toBeNull();
    expect(parseHistoryPath('EUW1', 'Fake', 'T'.repeat(17))).toBeNull();
  });

  test('keeps a malformed escape as typed', () => {
    expect(parseHistoryPath('EUW1', 'Fake%E0%A4%A', 'TEST')).toEqual({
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
    expect(historyTargetOf('/history/euw1/Fake%20Me/TEST')).toEqual({ kind: 'player', player: ME });
    expect(historyTargetOf('/history/euw1')).toEqual({ kind: 'invalid' });
    expect(historyTargetOf('/history/euw1/Fake%20Me-TEST')).toEqual({ kind: 'invalid' });
    expect(historyTargetOf('/history/xx/Fake%20Me/TEST')).toEqual({ kind: 'invalid' });
    expect(historyTargetOf('/history/euw1/Fake%20Me/TEST/more')).toEqual({ kind: 'invalid' });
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
    expect(parseRiotIdInput('Fake-Player-7#T-1')).toEqual({
      ok: true,
      gameName: 'Fake-Player-7',
      tagLine: 'T-1',
    });
  });

  test('refuses a missing name or tag line and parts the contract refuses', () => {
    expect(parseRiotIdInput('Fake Me')).toMatchObject({ ok: false });
    expect(parseRiotIdInput('Fake Me#')).toMatchObject({ ok: false });
    expect(parseRiotIdInput('#TEST')).toMatchObject({ ok: false });
    expect(parseRiotIdInput('')).toMatchObject({ ok: false });
    expect(parseRiotIdInput(`${'x'.repeat(65)}#TEST`)).toMatchObject({ ok: false });
    expect(parseRiotIdInput(`Fake Me#${'T'.repeat(17)}`)).toMatchObject({ ok: false });
  });

  test('a parsed input builds the page of that player', () => {
    const input = parseRiotIdInput(riotIdText(ME));
    if (!input.ok) throw new Error('expected a Riot ID');
    expect(historyHref({ platform: 'EUW1', ...input })).toBe(historyHref(ME));
  });
});

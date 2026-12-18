import { describe, expect, test } from 'bun:test';
import {
  CLIENT_HEADER,
  clientHeaderValue,
  compareVersions,
  parseClientHeader,
} from './client-version.ts';

describe('client header', () => {
  test('a desktop version reads back as it was written', () => {
    expect(CLIENT_HEADER).toBe('X-PickLeague-Client');
    expect(clientHeaderValue('desktop', '0.14.0')).toBe('desktop/0.14.0');
    expect(parseClientHeader(clientHeaderValue('desktop', '0.14.0'))).toEqual({
      kind: 'desktop',
      version: '0.14.0',
    });
    expect(parseClientHeader('desktop/10.200.3000')).toEqual({
      kind: 'desktop',
      version: '10.200.3000',
    });
  });

  test('a pre-release suffix is accepted', () => {
    expect(parseClientHeader('desktop/0.14.0-beta.1')).toEqual({
      kind: 'desktop',
      version: '0.14.0-beta.1',
    });
  });

  test('anything else is not a client', () => {
    for (const value of [
      null,
      undefined,
      '',
      'garbage',
      'desktop',
      'desktop/',
      'desktop/0.14',
      'desktop/0.14.0.1',
      'desktop/v0.14.0',
      'desktop/0.14.x',
      'desktop/0.14.0 ',
      'Desktop/0.14.0',
      'web/0.14.0',
      '/0.14.0',
      '0.14.0',
    ]) {
      expect(parseClientHeader(value)).toBeNull();
    }
  });
});

describe('compareVersions', () => {
  test('compares the three numbers, not the text', () => {
    expect(compareVersions('0.9.0', '0.10.0')).toBeLessThan(0);
    expect(compareVersions('0.10.0', '0.9.0')).toBeGreaterThan(0);
    expect(compareVersions('1.0.0', '0.99.9')).toBeGreaterThan(0);
    expect(compareVersions('0.13.3', '0.14.0')).toBeLessThan(0);
    expect(compareVersions('0.14.1', '0.14.0')).toBeGreaterThan(0);
  });

  test('equal versions, pre-release suffix ignored', () => {
    expect(compareVersions('0.14.0', '0.14.0')).toBe(0);
    expect(compareVersions('0.14.0-beta.1', '0.14.0')).toBe(0);
  });
});

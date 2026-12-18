import { describe, expect, test } from 'bun:test';
import {
  countryLabel,
  MAX_COUNTRY_LABELS,
  MAX_VERSION_LABELS,
  type RequestClient,
  requestClient,
  UsageToday,
  versionLabel,
} from './usage.ts';

const DAY = 86_400_000;
const desktop = (version: string, country = 'FR'): RequestClient => ({
  kind: 'desktop',
  version,
  country,
});
const web: RequestClient = { kind: 'web', version: null, country: 'FR' };

describe('requestClient', () => {
  const trusted = { trusted: true, hasVisitorIp: true, country: 'fr' };

  test('the desktop header names the version', () => {
    expect(requestClient({ ...trusted, header: 'desktop/0.14.0' })).toEqual({
      kind: 'desktop',
      version: '0.14.0',
      country: 'FR',
    });
    expect(requestClient({ ...trusted, header: 'desktop/0.14.0-beta.2' }).version).toBe('0.14.0');
  });

  test('a desktop without a readable header is a desktop of unknown version', () => {
    for (const header of [undefined, 'desktop/unknown', 'desktop/latest', 'nonsense']) {
      expect(requestClient({ ...trusted, header })).toMatchObject({
        kind: 'desktop',
        version: 'unknown',
      });
    }
  });

  test("the web app: its own header, or the gateway's shared reads (no visitor IP)", () => {
    expect(requestClient({ ...trusted, header: 'web' }).kind).toBe('web');
    expect(requestClient({ ...trusted, header: undefined, hasVisitorIp: false })).toEqual({
      kind: 'web',
      version: null,
      country: 'FR',
    });
  });

  test('without the gateway token, the headers are not believed', () => {
    expect(
      requestClient({
        trusted: false,
        header: 'desktop/0.14.0',
        hasVisitorIp: true,
        country: 'FR',
      }),
    ).toEqual({ kind: 'other', version: null, country: 'XX' });
  });

  test('labels: versions and countries are checked', () => {
    expect(versionLabel('0.14.0')).toBe('0.14.0');
    expect(versionLabel('00.014.1')).toBe('0.14.1');
    expect(versionLabel('1.2')).toBe('unknown');
    expect(versionLabel('1.2.3; rm -rf')).toBe('unknown');
    expect(versionLabel(undefined)).toBe('unknown');
    expect(countryLabel('fr')).toBe('FR');
    expect(countryLabel(' DE ')).toBe('DE');
    expect(countryLabel('France')).toBe('XX');
    expect(countryLabel(undefined)).toBe('XX');
  });
});

describe('UsageToday', () => {
  test('distinct visitors per client, version and country', () => {
    const u = new UsageToday(() => 0);
    u.visitor('a', desktop('0.14.0'));
    u.visitor('a', desktop('0.14.0'));
    u.visitor('b', desktop('0.13.3', 'DE'));
    u.visitor('c', web);
    const s = u.snapshot();
    expect(s.visitors).toEqual([
      { client: 'desktop', n: 2 },
      { client: 'web', n: 1 },
    ]);
    expect(s.desktopVersions).toEqual([
      { version: '0.14.0', n: 1 },
      { version: '0.13.3', n: 1 },
    ]);
    expect(s.countries).toEqual([
      { client: 'desktop', country: 'FR', n: 1 },
      { client: 'desktop', country: 'DE', n: 1 },
      { client: 'web', country: 'FR', n: 1 },
    ]);
    expect(s.capped).toBe(false);
  });

  test('everything is dropped when the UTC day changes', () => {
    let now = 10 * DAY + 23 * 3_600_000;
    const u = new UsageToday(() => now);
    u.visitor('a', web);
    u.riotAccount('EUW1', 'k1');
    expect(u.snapshot().visitors).toEqual([{ client: 'web', n: 1 }]);
    now += 3_600_000;
    const s = u.snapshot();
    expect(s.visitors).toEqual([]);
    expect(s.riotAccounts).toEqual([]);
    u.visitor('a', web);
    expect(u.snapshot().visitors).toEqual([{ client: 'web', n: 1 }]);
  });

  test('players are counted once per platform', () => {
    const u = new UsageToday(() => 0);
    for (const key of ['k1', 'k1', 'k1', 'k2']) u.riotAccount('EUW1', key);
    u.riotAccount('KR', 'k1');
    expect(u.snapshot().riotAccounts).toEqual([
      { platform: 'EUW1', n: 2 },
      { platform: 'KR', n: 1 },
    ]);
  });

  test('versions and countries beyond their caps count as other', () => {
    const u = new UsageToday(() => 0);
    for (let i = 0; i < MAX_VERSION_LABELS + 5; i++) u.visitor(`v${i}`, desktop(`0.${i}.0`));
    const versions = u.snapshot().desktopVersions;
    expect(versions).toHaveLength(MAX_VERSION_LABELS + 1);
    expect(versions.find((v) => v.version === 'other')?.n).toBe(5);

    const c = new UsageToday(() => 0);
    const code = (i: number) =>
      String.fromCharCode(65 + Math.floor(i / 26)) + String.fromCharCode(65 + (i % 26));
    for (let i = 0; i < MAX_COUNTRY_LABELS + 3; i++)
      c.visitor(`c${i}`, { ...web, country: code(i) });
    const countries = c.snapshot().countries;
    expect(new Set(countries.map((x) => x.country)).size).toBe(MAX_COUNTRY_LABELS + 1);
    expect(countries.find((x) => x.country === 'other')?.n).toBe(3);
  });

  test('a full set stops growing and says so', () => {
    const u = new UsageToday(() => 0, 3);
    for (const id of ['a', 'b', 'c', 'd', 'e']) u.visitor(id, web);
    const s = u.snapshot();
    expect(s.visitors).toEqual([{ client: 'web', n: 3 }]);
    expect(s.capped).toBe(true);
  });
});

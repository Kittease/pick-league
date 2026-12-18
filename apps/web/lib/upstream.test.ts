import { describe, expect, test } from 'bun:test';
import { countryFrom, gatewayClient, upstreamConfig, upstreamHeaders } from './upstream.ts';

describe('upstreamConfig', () => {
  test('reads and normalises the environment', () => {
    expect(upstreamConfig({ API_URL: ' https://api.example.test/ ', API_TOKEN: 'secret' })).toEqual(
      { url: 'https://api.example.test', token: 'secret' },
    );
    expect(upstreamConfig({ API_URL: 'http://localhost:3000' })).toEqual({
      url: 'http://localhost:3000',
      token: null,
    });
    expect(upstreamConfig({})).toBeNull();
  });
});

describe('upstreamHeaders', () => {
  const config = { url: 'https://api.example.test', token: 'secret' };

  test('sends the token and the visitor IP', () => {
    expect(upstreamHeaders(config, '203.0.113.7', true)).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer secret',
      'X-Client-IP': '203.0.113.7',
      'Content-Type': 'application/json',
    });
  });

  test('omits what is unknown', () => {
    expect(upstreamHeaders({ ...config, token: null }, null, false)).toEqual({
      Accept: 'application/json',
    });
  });
});

describe('the client the API is told about', () => {
  const config = { url: 'https://api.example.test', token: 'secret' };
  const from = (entries: Record<string, string>) => new Headers(entries);
  const forwarded = (entries: Record<string, string>) =>
    upstreamHeaders(config, '203.0.113.7', true, gatewayClient(from(entries)));

  test("a desktop's header is parsed and sent again, with the country", () => {
    expect(
      forwarded({ 'X-PickLeague-Client': 'desktop/0.14.0', 'x-vercel-ip-country': 'FR' }),
    ).toMatchObject({ 'X-PickLeague-Client': 'desktop/0.14.0', 'X-Client-Country': 'FR' });
    expect(forwarded({ 'X-PickLeague-Client': 'desktop/0.14.0-beta.1' })).toMatchObject({
      'X-PickLeague-Client': 'desktop/0.14.0-beta.1',
    });
  });

  test('a desktop without a readable header is desktop/unknown', () => {
    for (const value of [undefined, 'desktop/latest', 'web', 'desktop/1.2.3 extra']) {
      const headers = forwarded(value === undefined ? {} : { 'X-PickLeague-Client': value });
      expect(headers['X-PickLeague-Client']).toBe('desktop/unknown');
    }
  });

  test('a country only when it is two letters', () => {
    expect(countryFrom(from({ 'x-vercel-ip-country': 'de' }))).toBe('DE');
    for (const value of ['', 'DEU', 'D1', 'Germany']) {
      expect(countryFrom(from({ 'x-vercel-ip-country': value }))).toBeUndefined();
      expect(forwarded({ 'x-vercel-ip-country': value })).not.toHaveProperty('X-Client-Country');
    }
  });

  test("the web app's own calls say web", () => {
    expect(upstreamHeaders(config, '203.0.113.7', true, { kind: 'web', country: 'FR' })).toEqual({
      Accept: 'application/json',
      Authorization: 'Bearer secret',
      'X-Client-IP': '203.0.113.7',
      'Content-Type': 'application/json',
      'X-PickLeague-Client': 'web',
      'X-Client-Country': 'FR',
    });
  });

  test('without a client, no client header (the cached shared reads)', () => {
    const headers = upstreamHeaders(config, null, false);
    expect(headers).not.toHaveProperty('X-PickLeague-Client');
    expect(headers).not.toHaveProperty('X-Client-Country');
  });
});

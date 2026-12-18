import { describe, expect, test } from 'bun:test';
import { loadConfig } from './config.ts';

describe('DRAFT_MODEL_SCORING', () => {
  const env = (value?: string) => ({ DATABASE_URL: 'postgres://x', DRAFT_MODEL_SCORING: value });

  test('on by default', () => {
    expect(loadConfig(env()).draftModelScoring).toBe(true);
    expect(loadConfig(env('')).draftModelScoring).toBe(true);
    expect(loadConfig(env('on')).draftModelScoring).toBe(true);
  });

  test('off forces the statistics', () => {
    expect(loadConfig(env('off')).draftModelScoring).toBe(false);
    expect(loadConfig(env(' OFF ')).draftModelScoring).toBe(false);
    expect(loadConfig(env('0')).draftModelScoring).toBe(false);
    expect(loadConfig(env('false')).draftModelScoring).toBe(false);
  });
});

describe('API_TOKEN in production', () => {
  const base = { DATABASE_URL: 'postgres://x' };
  const prod = { ...base, NODE_ENV: 'production' };

  test.each([undefined, '', '   '])('production without a token (%p) refuses to start', (token) => {
    const load = () => loadConfig({ ...prod, API_TOKEN: token });
    expect(load).toThrow(/API_TOKEN is not set/);
    expect(load).toThrow(/API_ALLOW_NO_TOKEN=true/);
  });

  test('production with a token loads', () => {
    expect(loadConfig({ ...prod, API_TOKEN: ' secret ' }).apiToken).toBe('secret');
  });

  test('production without a token loads when asked to run open', () => {
    expect(loadConfig({ ...prod, API_ALLOW_NO_TOKEN: 'true' }).apiToken).toBeUndefined();
  });

  test('anything but "true" is no opt-out', () => {
    expect(() => loadConfig({ ...prod, API_ALLOW_NO_TOKEN: '1' })).toThrow(/API_TOKEN/);
  });

  test('outside production, no token means no auth', () => {
    expect(loadConfig(base).apiToken).toBeUndefined();
    expect(loadConfig({ ...base, NODE_ENV: 'development' }).apiToken).toBeUndefined();
  });
});

describe('GATEWAY_READS_PER_MINUTE', () => {
  const env = (value?: string) => ({
    DATABASE_URL: 'postgres://x',
    GATEWAY_READS_PER_MINUTE: value,
  });

  test('600 by default, 0 disables', () => {
    expect(loadConfig(env()).gatewayReadsPerMinute).toBe(600);
    expect(loadConfig(env('')).gatewayReadsPerMinute).toBe(600);
    expect(loadConfig(env('0')).gatewayReadsPerMinute).toBe(0);
    expect(loadConfig(env('1200')).gatewayReadsPerMinute).toBe(1200);
  });
});

describe('CACHE_MAX_MB', () => {
  const env = (value?: string) => ({ DATABASE_URL: 'postgres://x', CACHE_MAX_MB: value });

  test('128 MB by default, in bytes', () => {
    expect(loadConfig(env()).cacheMaxBytes).toBe(128 * 1024 * 1024);
    expect(loadConfig(env('')).cacheMaxBytes).toBe(128 * 1024 * 1024);
    expect(loadConfig(env('64')).cacheMaxBytes).toBe(64 * 1024 * 1024);
  });
});

describe('METRICS_PORT', () => {
  const env = (value?: string) => ({ DATABASE_URL: 'postgres://x', METRICS_PORT: value });

  test('no metrics listener by default', () => {
    expect(loadConfig(env()).metricsPort).toBe(0);
    expect(loadConfig(env('')).metricsPort).toBe(0);
    expect(loadConfig(env('9464')).metricsPort).toBe(9464);
    expect(() => loadConfig(env('nine'))).toThrow('METRICS_PORT');
  });
});

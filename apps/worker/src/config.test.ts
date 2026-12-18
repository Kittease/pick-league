import { describe, expect, test } from 'bun:test';
import { ConfigError, loadConfig } from './config.ts';

const VALID = {
  RIOT_API_KEY: 'RGAPI-00000000-0000-0000-0000-000000000000',
  DATABASE_URL: 'postgres://x',
};

describe('loadConfig: COLLECT_PREVIOUS_PATCH', () => {
  test('off when unset', () => {
    expect(loadConfig(VALID).collectPreviousPatch).toBe(false);
  });

  test.each(['true', '1', ' TRUE '])('on with %p', (value) => {
    expect(loadConfig({ ...VALID, COLLECT_PREVIOUS_PATCH: value }).collectPreviousPatch).toBe(true);
  });

  test.each(['false', '0', ''])('off with %p', (value) => {
    expect(loadConfig({ ...VALID, COLLECT_PREVIOUS_PATCH: value }).collectPreviousPatch).toBe(
      false,
    );
  });

  test('anything else is a configuration error', () => {
    const load = () => loadConfig({ ...VALID, COLLECT_PREVIOUS_PATCH: 'yes' });
    expect(load).toThrow(ConfigError);
    expect(load).toThrow(/COLLECT_PREVIOUS_PATCH/);
  });
});

describe('loadConfig: LISTING_SKIP', () => {
  test.each([undefined, '', 'off', ' OFF '])('off with %p', (value) => {
    expect(loadConfig({ ...VALID, LISTING_SKIP: value }).listingSkip).toBe('off');
  });

  test.each([
    ['shadow', 'shadow'],
    [' Shadow ', 'shadow'],
    ['on', 'on'],
  ] as const)('%p is %p', (value, mode) => {
    expect(loadConfig({ ...VALID, LISTING_SKIP: value }).listingSkip).toBe(mode);
  });

  test('anything else is a configuration error', () => {
    const load = () => loadConfig({ ...VALID, LISTING_SKIP: 'true' });
    expect(load).toThrow(ConfigError);
    expect(load).toThrow(/LISTING_SKIP/);
  });
});

describe('loadConfig: OUTSIDE_MASTER_CHECKS_PER_HOUR', () => {
  test.each([undefined, '', '1500'])('1,500 an hour with %p', (value) => {
    const config = loadConfig({ ...VALID, OUTSIDE_MASTER_CHECKS_PER_HOUR: value });
    expect(config.outsideMasterChecksPerHour).toBe(1500);
  });

  test.each([
    ['0', 0],
    [' 800 ', 800],
    ['3000', 3000],
  ])('%p is that many', (value, checks) => {
    const config = loadConfig({ ...VALID, OUTSIDE_MASTER_CHECKS_PER_HOUR: value });
    expect(config.outsideMasterChecksPerHour).toBe(checks);
  });

  test.each(['3001', '-1', '2.5', 'all', '10000'])('%p is a configuration error', (value) => {
    const load = () => loadConfig({ ...VALID, OUTSIDE_MASTER_CHECKS_PER_HOUR: value });
    expect(load).toThrow(ConfigError);
    expect(load).toThrow(/OUTSIDE_MASTER_CHECKS_PER_HOUR/);
  });
});

describe('loadConfig: MASTERY_REFRESH_DAYS', () => {
  test.each([undefined, '', '3'])('3 days with %p', (value) => {
    expect(loadConfig({ ...VALID, MASTERY_REFRESH_DAYS: value }).masteryRefreshDays).toBe(3);
  });

  test('a number of days', () => {
    expect(loadConfig({ ...VALID, MASTERY_REFRESH_DAYS: ' 1 ' }).masteryRefreshDays).toBe(1);
    expect(loadConfig({ ...VALID, MASTERY_REFRESH_DAYS: '7' }).masteryRefreshDays).toBe(7);
  });

  test.each(['0', '-1', '1.5', 'daily', '1000'])('%p is a configuration error', (value) => {
    const load = () => loadConfig({ ...VALID, MASTERY_REFRESH_DAYS: value });
    expect(load).toThrow(ConfigError);
    expect(load).toThrow(/MASTERY_REFRESH_DAYS/);
  });
});

describe('loadConfig: MASTERY_IDLE_REFRESH_DAYS', () => {
  test.each([undefined, '', '14'])('14 days with %p', (value) => {
    expect(loadConfig({ ...VALID, MASTERY_IDLE_REFRESH_DAYS: value }).masteryIdleRefreshDays).toBe(
      14,
    );
  });

  test('a number of days', () => {
    expect(loadConfig({ ...VALID, MASTERY_IDLE_REFRESH_DAYS: ' 30 ' }).masteryIdleRefreshDays).toBe(
      30,
    );
  });

  test.each(['0', '-1', '1.5', 'weekly', '1000'])('%p is a configuration error', (value) => {
    const load = () => loadConfig({ ...VALID, MASTERY_IDLE_REFRESH_DAYS: value });
    expect(load).toThrow(ConfigError);
    expect(load).toThrow(/MASTERY_IDLE_REFRESH_DAYS/);
  });

  test('it cannot be shorter than MASTERY_REFRESH_DAYS', () => {
    const load = () =>
      loadConfig({ ...VALID, MASTERY_REFRESH_DAYS: '7', MASTERY_IDLE_REFRESH_DAYS: '5' });
    expect(load).toThrow(ConfigError);
    expect(load).toThrow(/at least MASTERY_REFRESH_DAYS/);
  });
});

describe('loadConfig: the daily pass is gone', () => {
  test('its start hour, still set in an old .env, is ignored', () => {
    const config = loadConfig({ ...VALID, UNTRACKED_MASTER_LISTING_START_HOUR: 'whatever' });
    expect(config).not.toHaveProperty('untrackedMasterListingStartHour');
  });
});

describe('loadConfig: patch changes', () => {
  test('PATCH_CHANGES: on by default', () => {
    expect(loadConfig(VALID).patchChanges).toBe(true);
    expect(loadConfig({ ...VALID, PATCH_CHANGES: 'false' }).patchChanges).toBe(false);
    expect(() => loadConfig({ ...VALID, PATCH_CHANGES: 'maybe' })).toThrow('PATCH_CHANGES');
  });
});

describe('loadConfig: STATS_FROZEN_PATCHES', () => {
  test.each([undefined, '', '2'])('2 frozen patches with %p', (value) => {
    expect(loadConfig({ ...VALID, STATS_FROZEN_PATCHES: value }).statsFrozenPatches).toBe(2);
  });

  test('a number of patches', () => {
    expect(loadConfig({ ...VALID, STATS_FROZEN_PATCHES: ' 4 ' }).statsFrozenPatches).toBe(4);
  });

  test.each(['0', '6', 'x', '1.5', '-1'])('%p is a configuration error', (value) => {
    const load = () => loadConfig({ ...VALID, STATS_FROZEN_PATCHES: value });
    expect(load).toThrow(ConfigError);
    expect(load).toThrow(/STATS_FROZEN_PATCHES must be a whole number, 1 to 5/);
  });
});

describe('loadConfig: METRICS_PORT', () => {
  test.each([undefined, '', '0'])('no metrics listener with %p', (value) => {
    expect(loadConfig({ ...VALID, METRICS_PORT: value }).metricsPort).toBe(0);
  });

  test('a port', () => {
    expect(loadConfig({ ...VALID, METRICS_PORT: ' 9464 ' }).metricsPort).toBe(9464);
  });

  test.each(['65536', 'x', '-1', '94.64'])('%p is a configuration error', (value) => {
    const load = () => loadConfig({ ...VALID, METRICS_PORT: value });
    expect(load).toThrow(ConfigError);
    expect(load).toThrow(/METRICS_PORT must be a port number/);
  });
});

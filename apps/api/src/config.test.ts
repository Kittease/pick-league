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

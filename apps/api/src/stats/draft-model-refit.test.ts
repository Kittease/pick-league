import { describe, expect, test } from 'bun:test';
import { createLogger } from '../logger.ts';
import { DraftModelRefitter } from './draft-model-refit.ts';

describe('DraftModelRefitter time limit', () => {
  test('a child over its time limit is killed, logged, and the next refit still starts', async () => {
    const lines: Record<string, unknown>[] = [];
    let now = new Date('2026-12-01T00:00:00Z');
    const options = {
      intervalHours: 24,
      log: createLogger('info', (line) => lines.push(JSON.parse(line))),
      lastFittedAt: async () => null,
      command: ['sleep', '30'],
      timeoutMs: 200,
      now: () => now,
    };
    const refitter = new DraftModelRefitter(options);

    const started = performance.now();
    const outcome = await refitter.maybeRefit();
    expect(performance.now() - started).toBeLessThan(5_000);
    expect(outcome?.exitCode).not.toBe(0);
    const timedOut = lines.find((l) => l.msg === 'draft model refit timed out');
    expect(timedOut).toMatchObject({ level: 'error', timeoutMs: 200 });
    expect(lines.some((l) => l.msg === 'draft model refit failed')).toBe(false);

    // Not due yet: nothing starts.
    expect(await refitter.maybeRefit()).toBeNull();
    // An interval later, a new run starts and ends normally.
    now = new Date(now.getTime() + 24 * 3_600_000);
    options.command = ['true'];
    expect((await refitter.maybeRefit())?.exitCode).toBe(0);
    expect(lines.some((l) => l.msg === 'draft model refit done')).toBe(true);
    await refitter.stop();
  });
});

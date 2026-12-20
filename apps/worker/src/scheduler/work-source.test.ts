import { describe, expect, test } from 'bun:test';
import { WorkSource } from './work-source.ts';

/** A fetch whose rows the test hands over when it wants (the query is "running" until then). */
function controlledFetch() {
  const calls: { exclude: ReadonlySet<string>; resolve: (rows: string[]) => void }[] = [];
  const fetchBatch = (exclude: ReadonlySet<string>) =>
    new Promise<string[]>((resolve) => {
      calls.push({ exclude, resolve });
    });
  return { calls, fetchBatch };
}

describe('WorkSource', () => {
  test('hands out each item once, never one that is in flight', async () => {
    const batches = [['a', 'b'], ['a', 'b', 'c'], []];
    const source = new WorkSource<string>(
      async () => batches.shift() ?? [],
      (s) => s,
    );
    expect(await source.next()).toBe('a');
    expect(await source.next()).toBe('b');
    // Both still in flight: the next batch only gives the new one.
    expect(await source.next()).toBe('c');
    expect(source.active).toBe(3);
    source.release('a');
    expect(source.active).toBe(2);
    expect(await source.next()).toBeNull();
  });

  test('an item that finishes while the rows are read is not handed out again from those rows', async () => {
    const fetch = controlledFetch();
    // Like the sources that leave out the items in flight only once their query has returned.
    const source = new WorkSource<string>(
      async (exclude) => (await fetch.fetchBatch(exclude)).filter((p) => !exclude.has(p)),
      (s) => s,
    );
    const first = source.next();
    fetch.calls[0]?.resolve(['a']);
    expect(await first).toBe('a');

    // 'a' is in flight when the next read starts, and finishes before its rows arrive: the rows
    // still name it (they were read while its work was being done).
    const second = source.next();
    expect(fetch.calls).toHaveLength(2);
    source.release('a');
    fetch.calls[1]?.resolve(['a', 'b']);
    expect(await second).toBe('b');

    // If it still has work, the next read gives it again.
    const third = source.next();
    fetch.calls[2]?.resolve(['a', 'b']);
    expect(await third).toBe('a');
  });
});

import { describe, expect, test } from 'bun:test';
import { VisitorIds } from './visitor.ts';

const DAY = 86_400_000;

describe('VisitorIds', () => {
  const at = (start: number) => {
    let now = start;
    return { ids: new VisitorIds(() => now), set: (t: number) => (now = t) };
  };

  test('the same IP gets the same id within a UTC day', () => {
    const { ids, set } = at(Date.UTC(2026, 11, 18, 0, 0, 1));
    const id = ids.idOf('203.0.113.7');
    set(Date.UTC(2026, 11, 18, 23, 59, 59));
    expect(ids.idOf('203.0.113.7')).toBe(id);
  });

  test('another id the next UTC day', () => {
    const { ids, set } = at(Date.UTC(2026, 11, 18, 23, 59, 59));
    const id = ids.idOf('203.0.113.7');
    set(Date.UTC(2026, 11, 18, 23, 59, 59) + 2000);
    expect(ids.idOf('203.0.113.7')).not.toBe(id);
    // And it holds for that day.
    const next = ids.idOf('203.0.113.7');
    set(Date.UTC(2026, 11, 19, 12) + DAY / 4);
    expect(ids.idOf('203.0.113.7')).toBe(next);
  });

  test('different IPs get different ids', () => {
    const { ids } = at(Date.UTC(2026, 11, 18));
    expect(ids.idOf('203.0.113.7')).not.toBe(ids.idOf('203.0.113.8'));
  });

  test('12 hex characters that do not contain the IP', () => {
    const { ids } = at(Date.UTC(2026, 11, 18));
    for (const ip of ['203.0.113.7', '2001:db8::1', '198.51.100.23']) {
      const id = ids.idOf(ip);
      expect(id).toMatch(/^[0-9a-f]{12}$/);
      expect(id).not.toContain(ip);
    }
  });

  test("'unknown' stays 'unknown'", () => {
    expect(at(Date.UTC(2026, 11, 18)).ids.idOf('unknown')).toBe('unknown');
  });

  test('two processes (two keys) give unrelated ids', () => {
    const now = () => Date.UTC(2026, 11, 18);
    expect(new VisitorIds(now).idOf('203.0.113.7')).not.toBe(
      new VisitorIds(now).idOf('203.0.113.7'),
    );
  });
});

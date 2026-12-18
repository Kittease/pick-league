import { describe, expect, test } from 'bun:test';
import {
  escapeLabelValue,
  MAX_LABEL_VALUE_LENGTH,
  METRICS_CONTENT_TYPE,
  MetricsRegistry,
  metricsFetchHandler,
  sanitizeLabelValue,
} from './metrics.ts';

describe('MetricsRegistry', () => {
  test('a counter with labels, in the text format', async () => {
    const r = new MetricsRegistry();
    const c = r.counter('pickleague_test_total', 'Requests seen.', ['route', 'method']);
    c.inc({ route: '/patches', method: 'GET' });
    c.inc({ route: '/patches', method: 'GET' });
    c.inc({ route: '/lobby', method: 'POST' }, 3);
    expect(await r.render()).toBe(
      [
        '# HELP pickleague_test_total Requests seen.',
        '# TYPE pickleague_test_total counter',
        'pickleague_test_total{route="/lobby",method="POST"} 3',
        'pickleague_test_total{route="/patches",method="GET"} 2',
        '',
      ].join('\n'),
    );
  });

  test('a counter without labels shows 0 from the start; known label values can too', async () => {
    const r = new MetricsRegistry();
    r.counter('pickleague_plain_total', 'Plain.');
    r.counter('pickleague_known_total', 'Known.', ['k']).init({ k: 'a' });
    const text = await r.render();
    expect(text).toContain('pickleague_plain_total 0\n');
    expect(text).toContain('pickleague_known_total{k="a"} 0\n');
  });

  test('a counter never goes down', async () => {
    const r = new MetricsRegistry();
    const c = r.counter('pickleague_test_total', 'Test.');
    c.inc();
    c.inc(undefined, -5);
    expect(await r.render()).toContain('pickleague_test_total 1\n');
  });

  test('a gauge set by a collect callback at each rendering', async () => {
    const r = new MetricsRegistry();
    const g = r.gauge('pickleague_queue', 'Queue length.', ['platform']);
    let n = 4;
    r.onCollect(() => {
      g.reset();
      g.set(n, { platform: 'EUW1' });
    });
    expect(await r.render()).toContain('pickleague_queue{platform="EUW1"} 4\n');
    n = 7;
    expect(await r.render()).toContain('pickleague_queue{platform="EUW1"} 7\n');
  });

  test('a histogram: cumulative buckets, +Inf, sum and count', async () => {
    const r = new MetricsRegistry();
    const h = r.histogram('pickleague_duration_seconds', 'Durations.', [1, 0.5, 2], ['route']);
    for (const v of [0.25, 0.5, 0.5, 1.5, 4]) h.observe(v, { route: '/x' });
    expect(await r.render()).toBe(
      [
        '# HELP pickleague_duration_seconds Durations.',
        '# TYPE pickleague_duration_seconds histogram',
        'pickleague_duration_seconds_bucket{route="/x",le="0.5"} 3',
        'pickleague_duration_seconds_bucket{route="/x",le="1"} 3',
        'pickleague_duration_seconds_bucket{route="/x",le="2"} 4',
        'pickleague_duration_seconds_bucket{route="/x",le="+Inf"} 5',
        'pickleague_duration_seconds_sum{route="/x"} 6.75',
        'pickleague_duration_seconds_count{route="/x"} 5',
        '',
      ].join('\n'),
    );
  });

  test('label values are escaped: backslash, double quote, line feed', async () => {
    expect(escapeLabelValue('a\\b"c\nd')).toBe('a\\\\b\\"c\\nd');
    const r = new MetricsRegistry();
    r.gauge('pickleague_x', 'X.', ['v']).set(1, { v: 'C:\\dir "q"' });
    expect(await r.render()).toContain('pickleague_x{v="C:\\\\dir \\"q\\""} 1\n');
  });

  test('label values lose their control characters and are cut to 64 characters', async () => {
    expect(sanitizeLabelValue('a\nb\tc\u0000d')).toBe('abcd');
    expect(sanitizeLabelValue('x'.repeat(200))).toHaveLength(MAX_LABEL_VALUE_LENGTH);
    const r = new MetricsRegistry();
    r.gauge('pickleague_x', 'X.', ['v']).set(1, { v: 'one\ntwo' });
    const text = await r.render();
    // Every line is a comment or a sample: no value can start a line of its own.
    for (const line of text.trimEnd().split('\n')) expect(line).toMatch(/^(# |pickleague_x)/);
    expect(text).toContain('pickleague_x{v="onetwo"} 1\n');
  });

  test('the output does not depend on the order of the updates', async () => {
    const render = async (order: string[]) => {
      const r = new MetricsRegistry();
      const a = r.counter('pickleague_a_total', 'A.', ['k']);
      const b = r.gauge('pickleague_b', 'B.');
      for (const k of order) a.inc({ k });
      b.set(1);
      return r.render();
    };
    expect(await render(['z', 'a', 'm'])).toBe(await render(['m', 'z', 'a']));
  });

  test('a throwing collect callback leaves the other metrics rendered', async () => {
    const errors: unknown[] = [];
    const r = new MetricsRegistry((err) => errors.push(err));
    const kept = r.gauge('pickleague_kept', 'Kept.');
    const fresh = r.gauge('pickleague_fresh', 'Fresh.');
    kept.set(5);
    r.onCollect(() => {
      throw new Error('database down');
    });
    r.onCollect(async () => {
      throw new Error('async failure');
    });
    r.onCollect(() => fresh.set(2));
    const text = await r.render();
    expect(text).toContain('pickleague_kept 5\n');
    expect(text).toContain('pickleague_fresh 2\n');
    expect(errors).toHaveLength(2);
  });

  test('a metric name is registered once, and names are checked', () => {
    const r = new MetricsRegistry();
    r.counter('pickleague_once_total', 'Once.');
    expect(() => r.gauge('pickleague_once_total', 'Again.')).toThrow();
    expect(() => r.gauge('pickleague bad', 'Bad.')).toThrow();
    expect(() => r.gauge('pickleague_ok', 'Ok.', ['le'])).toThrow();
  });
});

describe('metricsFetchHandler', () => {
  test('serves GET /metrics and nothing else', async () => {
    const r = new MetricsRegistry();
    r.gauge('pickleague_up', 'Up.').set(1);
    const handle = metricsFetchHandler(r);
    const res = await handle(new Request('http://localhost:9464/metrics'));
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe(METRICS_CONTENT_TYPE);
    expect(await res.text()).toContain('pickleague_up 1\n');
    expect((await handle(new Request('http://localhost:9464/'))).status).toBe(404);
    expect((await handle(new Request('http://localhost:9464/health'))).status).toBe(404);
    expect(
      (await handle(new Request('http://localhost:9464/metrics', { method: 'POST' }))).status,
    ).toBe(404);
  });
});

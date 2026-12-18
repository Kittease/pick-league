/**
 * A small metrics registry rendered in the Prometheus text format (version 0.0.4): counters,
 * gauges and histograms with labels, plus "collect" callbacks run at each scrape for gauges read
 * from somewhere else. Dependency-free, used by the API and the worker.
 *
 * Label values are an open door for cardinality and for data that should not leave a process:
 * every value is cut to `MAX_LABEL_VALUE_LENGTH` characters and stripped of control characters,
 * and callers only pass values from bounded sets (a route pattern, a platform, a version).
 */

/** Content type of the text format. */
export const METRICS_CONTENT_TYPE = 'text/plain; version=0.0.4; charset=utf-8';

export const MAX_LABEL_VALUE_LENGTH = 64;

export type LabelValues = Readonly<Record<string, string | number | boolean>>;

type Kind = 'counter' | 'gauge' | 'histogram';

const NAME = /^[a-zA-Z_:][a-zA-Z0-9_:]*$/;
const LABEL_NAME = /^[a-zA-Z_][a-zA-Z0-9_]*$/;

/** A label value as it is kept: control characters removed, at most 64 characters. */
export function sanitizeLabelValue(value: string | number | boolean): string {
  let out = '';
  let length = 0;
  // By code point, so a cut never splits a character in two.
  for (const ch of String(value)) {
    const code = ch.codePointAt(0) ?? 0;
    // C0 and C1 control characters, DEL.
    if (code < 0x20 || (code >= 0x7f && code <= 0x9f)) continue;
    if (length++ === MAX_LABEL_VALUE_LENGTH) break;
    out += ch;
  }
  return out;
}

/** Escapes a label value for the text format (backslash, double quote, line feed). */
export function escapeLabelValue(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/"/g, '\\"').replace(/\n/g, '\\n');
}

function escapeHelp(help: string): string {
  return help.replace(/\\/g, '\\\\').replace(/\n/g, '\\n');
}

function formatValue(n: number): string {
  if (Number.isNaN(n)) return 'NaN';
  if (n === Number.POSITIVE_INFINITY) return '+Inf';
  if (n === Number.NEGATIVE_INFINITY) return '-Inf';
  return String(n);
}

abstract class Metric<S> {
  protected readonly series = new Map<string, { labels: string[]; state: S }>();

  constructor(
    readonly name: string,
    readonly help: string,
    readonly labelNames: readonly string[],
    readonly kind: Kind,
  ) {
    if (!NAME.test(name)) throw new Error(`Invalid metric name: ${name}`);
    for (const l of labelNames) {
      if (!LABEL_NAME.test(l) || l === 'le') throw new Error(`Invalid label name: ${l}`);
    }
  }

  protected abstract fresh(): S;

  /** The state of one series, created at its first use. */
  protected at(labels: LabelValues | undefined): S {
    const values = this.labelNames.map((l) => sanitizeLabelValue(labels?.[l] ?? ''));
    const key = JSON.stringify(values);
    let entry = this.series.get(key);
    if (!entry) {
      entry = { labels: values, state: this.fresh() };
      this.series.set(key, entry);
    }
    return entry.state;
  }

  /** Forgets every series (a gauge rebuilt from scratch at each scrape). */
  reset(): void {
    this.series.clear();
  }

  protected labelText(values: readonly string[], extra?: [string, string]): string {
    const pairs = this.labelNames.map((l, i) => `${l}="${escapeLabelValue(values[i] ?? '')}"`);
    if (extra) pairs.push(`${extra[0]}="${escapeLabelValue(extra[1])}"`);
    return pairs.length > 0 ? `{${pairs.join(',')}}` : '';
  }

  /** Series sorted by their label values: the output does not depend on the order of updates. */
  protected sorted(): { labels: string[]; state: S }[] {
    return [...this.series.entries()]
      .sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
      .map(([, v]) => v);
  }

  render(): string[] {
    const lines = [
      `# HELP ${this.name} ${escapeHelp(this.help)}`,
      `# TYPE ${this.name} ${this.kind}`,
    ];
    for (const { labels, state } of this.sorted()) lines.push(...this.lines(labels, state));
    return lines;
  }

  protected abstract lines(labels: string[], state: S): string[];
}

export class Counter extends Metric<{ value: number }> {
  constructor(name: string, help: string, labelNames: readonly string[] = []) {
    super(name, help, labelNames, 'counter');
    // A counter without labels exists from the start, at 0.
    if (labelNames.length === 0) this.init();
  }

  protected fresh() {
    return { value: 0 };
  }

  inc(labels?: LabelValues, by = 1): void {
    if (!(by >= 0)) return;
    this.at(labels).value += by;
  }

  /** Shows the series at 0 before its first increment (a known label value, or no labels). */
  init(labels?: LabelValues): void {
    this.at(labels);
  }

  /** A counter kept elsewhere (cumulative since the process started): its current total. */
  set(total: number, labels?: LabelValues): void {
    this.at(labels).value = total;
  }

  protected lines(labels: string[], state: { value: number }): string[] {
    return [`${this.name}${this.labelText(labels)} ${formatValue(state.value)}`];
  }
}

export class Gauge extends Metric<{ value: number }> {
  constructor(name: string, help: string, labelNames: readonly string[] = []) {
    super(name, help, labelNames, 'gauge');
  }

  protected fresh() {
    return { value: 0 };
  }

  set(value: number, labels?: LabelValues): void {
    this.at(labels).value = value;
  }

  protected lines(labels: string[], state: { value: number }): string[] {
    return [`${this.name}${this.labelText(labels)} ${formatValue(state.value)}`];
  }
}

interface HistogramState {
  counts: number[];
  sum: number;
  count: number;
}

export class Histogram extends Metric<HistogramState> {
  readonly buckets: readonly number[];

  constructor(
    name: string,
    help: string,
    buckets: readonly number[],
    labelNames: readonly string[] = [],
  ) {
    super(name, help, labelNames, 'histogram');
    this.buckets = [...new Set(buckets)].filter(Number.isFinite).sort((a, b) => a - b);
  }

  protected fresh(): HistogramState {
    return { counts: this.buckets.map(() => 0), sum: 0, count: 0 };
  }

  observe(value: number, labels?: LabelValues): void {
    if (!Number.isFinite(value)) return;
    const state = this.at(labels);
    // Each observation lands in its own bucket here; the rendering makes them cumulative.
    const i = this.buckets.findIndex((b) => value <= b);
    if (i >= 0) state.counts[i] = (state.counts[i] ?? 0) + 1;
    state.sum += value;
    state.count++;
  }

  protected lines(labels: string[], state: HistogramState): string[] {
    const out: string[] = [];
    let cumulative = 0;
    this.buckets.forEach((b, i) => {
      cumulative += state.counts[i] ?? 0;
      out.push(
        `${this.name}_bucket${this.labelText(labels, ['le', formatValue(b)])} ${cumulative}`,
      );
    });
    out.push(`${this.name}_bucket${this.labelText(labels, ['le', '+Inf'])} ${state.count}`);
    out.push(`${this.name}_sum${this.labelText(labels)} ${formatValue(state.sum)}`);
    out.push(`${this.name}_count${this.labelText(labels)} ${state.count}`);
    return out;
  }
}

export type CollectCallback = () => void | Promise<void>;

interface Rendered {
  readonly name: string;
  render(): string[];
}

export class MetricsRegistry {
  private readonly metrics = new Map<string, Rendered>();
  private readonly collectors: CollectCallback[] = [];

  /** `onCollectError`: told about a collect callback that threw (the scrape goes on). */
  constructor(private readonly onCollectError?: (err: unknown) => void) {}

  private add<M extends Rendered>(metric: M): M {
    if (this.metrics.has(metric.name)) throw new Error(`Metric registered twice: ${metric.name}`);
    this.metrics.set(metric.name, metric);
    return metric;
  }

  counter(name: string, help: string, labelNames: readonly string[] = []): Counter {
    return this.add(new Counter(name, help, labelNames));
  }

  gauge(name: string, help: string, labelNames: readonly string[] = []): Gauge {
    return this.add(new Gauge(name, help, labelNames));
  }

  histogram(
    name: string,
    help: string,
    buckets: readonly number[],
    labelNames: readonly string[] = [],
  ): Histogram {
    return this.add(new Histogram(name, help, buckets, labelNames));
  }

  /** Runs before every rendering: sets gauges from what they measure. */
  onCollect(callback: CollectCallback): void {
    this.collectors.push(callback);
  }

  /**
   * Runs the collect callbacks (a failing one leaves its metrics as they were), then renders
   * every metric in the order they were registered.
   */
  async render(): Promise<string> {
    await Promise.all(
      this.collectors.map(async (collect) => {
        try {
          await collect();
        } catch (err) {
          this.onCollectError?.(err);
        }
      }),
    );
    const lines: string[] = [];
    for (const metric of this.metrics.values()) lines.push(...metric.render());
    return `${lines.join('\n')}\n`;
  }
}

/**
 * The fetch handler of a metrics listener: `GET /metrics` renders the registry, any other path
 * is a 404.
 */
export function metricsFetchHandler(
  registry: MetricsRegistry,
): (request: Request) => Promise<Response> {
  return async (request) => {
    const path = new URL(request.url).pathname;
    if (path !== '/metrics' || (request.method !== 'GET' && request.method !== 'HEAD')) {
      return new Response('Not found\n', { status: 404 });
    }
    return new Response(await registry.render(), {
      headers: { 'Content-Type': METRICS_CONTENT_TYPE },
    });
  };
}

/**
 * Buffered work source: refills from the database in batches and never hands out an item that
 * is already being processed (claims don't hold row locks across our HTTP calls).
 */
export class WorkSource<T> {
  private buffer: T[] = [];
  private readonly inFlight = new Set<string>();
  private refilling: Promise<void> | null = null;

  constructor(
    private readonly fetchBatch: (exclude: ReadonlySet<string>) => Promise<T[]>,
    private readonly key: (item: T) => string,
  ) {}

  /** Next item, or null when there is nothing to do right now. */
  async next(): Promise<T | null> {
    if (this.buffer.length === 0) {
      if (!this.refilling) {
        this.refilling = this.refill().finally(() => {
          this.refilling = null;
        });
      }
      await this.refilling;
    }
    const item = this.buffer.shift();
    if (item === undefined) return null;
    this.inFlight.add(this.key(item));
    return item;
  }

  /** Call when an item handed out by `next` is finished (success or not). */
  release(item: T): void {
    this.inFlight.delete(this.key(item));
  }

  /**
   * Drops the buffered items so the next `next` reads the database again (better work arrived).
   * Items already handed out are not affected.
   */
  clear(): void {
    this.buffer = [];
  }

  get size(): number {
    return this.buffer.length;
  }

  get active(): number {
    return this.inFlight.size;
  }

  private async refill(): Promise<void> {
    // The rows may be stale by the time they arrive: an item in flight when the read started can
    // finish meanwhile and still be in them. It is left out of this batch; if it still has work,
    // the next refill reads it again (nothing is claimed for good by a read). Nothing is handed
    // out during a refill, so the items in flight now are a subset of these.
    const busy = new Set(this.inFlight);
    const batch = await this.fetchBatch(busy);
    this.buffer = batch.filter((item) => !busy.has(this.key(item)));
  }
}

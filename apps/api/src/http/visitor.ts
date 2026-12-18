/**
 * Daily visitor ids for the request log, in place of IPs. An id says "the same visitor" within
 * one UTC day (and one API process) and nothing else: it is an HMAC of the IP with a random key
 * that lives only in memory and is replaced when the UTC day changes, so once the key is gone an
 * id cannot be turned back into an IP, nor linked to the same visitor's id of another day.
 */
import { createHmac, randomBytes } from 'node:crypto';

const DAY_MS = 86_400_000;

export class VisitorIds {
  private key = randomBytes(32);
  private day: number;

  constructor(private readonly now: () => number = Date.now) {
    this.day = Math.floor(now() / DAY_MS);
  }

  idOf(ip: string): string {
    if (ip === 'unknown') return ip;
    return this.hash(ip);
  }

  /**
   * The same keyed hash for any other value counted for the day (a player's Riot ID): equal
   * values give equal hashes until the UTC day changes, and nothing can be read back from it.
   */
  hash(value: string): string {
    const day = Math.floor(this.now() / DAY_MS);
    if (day !== this.day) {
      this.key = randomBytes(32);
      this.day = day;
    }
    return createHmac('sha256', this.key).update(value).digest('hex').slice(0, 12);
  }
}

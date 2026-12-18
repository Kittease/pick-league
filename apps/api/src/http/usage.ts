/**
 * Who uses the API today, as aggregate counts only: distinct daily visitor ids per client, desktop
 * version and country, and distinct players (a keyed hash of their Riot ID) per platform. The
 * sets hold the daily ids of `VisitorIds`, never an IP or a name, and are all dropped when the UTC
 * day changes: nobody can be followed from one day to the next (docs/monitoring.md).
 */
import {
  type Platform,
  parseClientHeader,
  UNKNOWN_DESKTOP_HEADER_VALUE,
  WEB_CLIENT_HEADER_VALUE,
  type WebPage,
} from '@pick-league/shared';

const DAY_MS = 86_400_000;

/** Members kept per set: beyond, a member is not stored and the count under-reports. */
export const USAGE_SET_CAP = 100_000;
/** Distinct desktop versions and countries kept a day; the rest count as `other`. */
export const MAX_VERSION_LABELS = 30;
export const MAX_COUNTRY_LABELS = 250;

export const CLIENT_KINDS = ['desktop', 'web', 'other'] as const;
export type ClientKind = (typeof CLIENT_KINDS)[number];

/** Which client a request comes from, as the metrics label it. */
export interface RequestClient {
  kind: ClientKind;
  /** Desktop only: `major.minor.patch` or `unknown`. */
  version: string | null;
  /** Two capital letters, `XX` when unknown. */
  country: string;
}

/** `major.minor.patch` of a desktop version (a pre-release counts as its release), else `unknown`. */
export function versionLabel(version: string | undefined): string {
  const m = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})(?:-[0-9A-Za-z.-]+)?$/.exec(version ?? '');
  return m ? `${Number(m[1])}.${Number(m[2])}.${Number(m[3])}` : 'unknown';
}

/** Two capital letters, else `XX` (Vercel's own value for an unknown country). */
export function countryLabel(country: string | undefined): string {
  const c = country?.trim().toUpperCase() ?? '';
  return /^[A-Z]{2}$/.test(c) ? c : 'XX';
}

/**
 * The client of a request. The gateway's headers are believed only on a request that carries
 * the gateway token (`trusted`); without it (local development, or a refused request) the client
 * is `other`. Behind the gateway: its client header names a desktop version or the web app; a
 * request with a visitor IP and no readable header is a desktop that sends none (up to 0.13.3);
 * one without a visitor IP is a shared read of the web pages.
 */
export function requestClient(input: {
  trusted: boolean;
  header: string | undefined;
  hasVisitorIp: boolean;
  country: string | undefined;
}): RequestClient {
  if (!input.trusted) return { kind: 'other', version: null, country: 'XX' };
  const country = countryLabel(input.country);
  const header = input.header?.trim();
  if (header === WEB_CLIENT_HEADER_VALUE) return { kind: 'web', version: null, country };
  const desktop = parseClientHeader(header);
  if (desktop) return { kind: 'desktop', version: versionLabel(desktop.version), country };
  if (header === UNKNOWN_DESKTOP_HEADER_VALUE || input.hasVisitorIp) {
    return { kind: 'desktop', version: 'unknown', country };
  }
  return { kind: 'web', version: null, country };
}

/** What the HTTP layer reports, for the metrics (`apps/api/src/metrics.ts`). */
export interface UsageObserver {
  request(r: ObservedRequest): void;
  rateLimited(limiter: 'visitor' | 'gateway'): void;
  pageView(page: WebPage): void;
  /** `key`: the day's keyed hash of the player's platform and Riot ID. */
  riotAccount(platform: Platform, key: string): void;
}

export interface ObservedRequest {
  /** The matched route pattern, never the path. */
  route: string;
  method: string;
  status: number;
  seconds: number;
  client: RequestClient;
  /** The day's visitor id, null for a request without a visitor (the web pages' shared reads). */
  visitor: string | null;
  cache: 'hit' | 'miss' | undefined;
}

/** A set that stops growing at its cap (and remembers that it did). */
class CappedSet {
  private readonly members = new Set<string>();
  capped = false;

  constructor(private readonly cap: number) {}

  add(member: string): void {
    if (this.members.has(member)) return;
    if (this.members.size >= this.cap) {
      this.capped = true;
      return;
    }
    this.members.add(member);
  }

  get size(): number {
    return this.members.size;
  }
}

export interface UsageSnapshot {
  visitors: { client: ClientKind; n: number }[];
  desktopVersions: { version: string; n: number }[];
  countries: { client: ClientKind; country: string; n: number }[];
  riotAccounts: { platform: string; n: number }[];
  /** A set reached its cap today: the counts under-report. */
  capped: boolean;
}

/** Distinct counts since 00:00 UTC, all cleared when the day changes. */
export class UsageToday {
  private day: number;
  private visitors = new Map<ClientKind, CappedSet>();
  private versions = new Map<string, CappedSet>();
  /** Key `client|country`. */
  private countries = new Map<string, CappedSet>();
  private countryNames = new Set<string>();
  private accounts = new Map<string, CappedSet>();

  constructor(
    private readonly now: () => number = Date.now,
    private readonly cap = USAGE_SET_CAP,
  ) {
    this.day = Math.floor(now() / DAY_MS);
  }

  private rollover(): void {
    const day = Math.floor(this.now() / DAY_MS);
    if (day === this.day) return;
    this.day = day;
    this.visitors = new Map();
    this.versions = new Map();
    this.countries = new Map();
    this.countryNames = new Set();
    this.accounts = new Map();
  }

  private setOf<K>(map: Map<K, CappedSet>, key: K): CappedSet {
    let set = map.get(key);
    if (!set) {
      set = new CappedSet(this.cap);
      map.set(key, set);
    }
    return set;
  }

  visitor(id: string, client: RequestClient): void {
    this.rollover();
    this.setOf(this.visitors, client.kind).add(id);
    if (client.kind === 'desktop') {
      const v = client.version ?? 'unknown';
      const version = this.versions.has(v) || this.versions.size < MAX_VERSION_LABELS ? v : 'other';
      this.setOf(this.versions, version).add(id);
    }
    const known =
      this.countryNames.has(client.country) || this.countryNames.size < MAX_COUNTRY_LABELS;
    const country = known ? client.country : 'other';
    if (known) this.countryNames.add(country);
    this.setOf(this.countries, `${client.kind}|${country}`).add(id);
  }

  riotAccount(platform: string, key: string): void {
    this.rollover();
    this.setOf(this.accounts, platform).add(key);
  }

  snapshot(): UsageSnapshot {
    this.rollover();
    const all = [
      ...this.visitors.values(),
      ...this.versions.values(),
      ...this.countries.values(),
      ...this.accounts.values(),
    ];
    return {
      visitors: [...this.visitors].map(([client, s]) => ({ client, n: s.size })),
      desktopVersions: [...this.versions].map(([version, s]) => ({ version, n: s.size })),
      countries: [...this.countries].map(([key, s]) => {
        const [client, country] = key.split('|') as [ClientKind, string];
        return { client, country, n: s.size };
      }),
      riotAccounts: [...this.accounts].map(([platform, s]) => ({ platform, n: s.size })),
      capped: all.some((s) => s.capped),
    };
  }
}

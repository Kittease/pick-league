/**
 * Which client calls the API: the desktop app names itself and its version in a header, so the
 * public gateway can refuse versions too old for the server (`UPDATE_REQUIRED`).
 * Runtime-agnostic, like the rest of the contract.
 */

/** Request header carrying `<kind>/<version>`, e.g. `desktop/0.14.0`. */
export const CLIENT_HEADER = 'X-PickLeague-Client';

export type ClientKind = 'desktop';

export interface ClientInfo {
  kind: ClientKind;
  /** `major.minor.patch`, possibly with a pre-release suffix (`0.14.0-beta.1`). */
  version: string;
}

/** `major.minor.patch` of plain numbers, then an optional `-pre.release` suffix. */
const VERSION = /^(\d+)\.(\d+)\.(\d+)(?:-[0-9A-Za-z.-]+)?$/;

/** The three numbers of a version, or null when it is not one. */
function versionNumbers(version: string): [number, number, number] | null {
  const m = VERSION.exec(version);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

export function isClientVersion(version: string): boolean {
  return versionNumbers(version) !== null;
}

export function clientHeaderValue(kind: ClientKind, version: string): string {
  return `${kind}/${version}`;
}

/** The client a header names, or null for anything but `desktop/<major.minor.patch>`. */
export function parseClientHeader(value: string | null | undefined): ClientInfo | null {
  if (!value) return null;
  const slash = value.indexOf('/');
  const kind = value.slice(0, slash);
  const version = value.slice(slash + 1);
  if (slash < 0 || kind !== 'desktop' || !isClientVersion(version)) return null;
  return { kind, version };
}

/**
 * Orders two versions by their three numbers (negative: `a` is older); a pre-release suffix is
 * ignored. A string that is not a version sorts as 0.0.0.
 */
export function compareVersions(a: string, b: string): number {
  const x = versionNumbers(a) ?? [0, 0, 0];
  const y = versionNumbers(b) ?? [0, 0, 0];
  for (let i = 0; i < 3; i++) {
    const d = (x[i] as number) - (y[i] as number);
    if (d !== 0) return d;
  }
  return 0;
}

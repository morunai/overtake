// The Overtake release version. One value for the broker, the MCP server and the extension;
// package.json and extension/manifest.json carry the same (tests/unit/version.test.ts checks).
export const OVERTAKE_VERSION = '0.3.0';

/** Parses "1.2.3" (a release version, no prerelease or build suffix). */
export function parseVersion(v: unknown): [number, number, number] | null {
  if (typeof v !== 'string') return null;
  const m = /^(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})\.(0|[1-9]\d{0,5})$/.exec(v);
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** Negative, zero or positive as a is older than, equal to or newer than b. Unparseable sorts first. */
export function compareVersions(a: string, b: string): number {
  const x = parseVersion(a);
  const y = parseVersion(b);
  if (!x || !y) return (x ? 1 : 0) - (y ? 1 : 0);
  return x[0] - y[0] || x[1] - y[1] || x[2] - y[2];
}

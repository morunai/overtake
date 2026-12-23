// What a release is: where it comes from, what its tarball holds, and how its manifest is
// checked. Shared by scripts/build-release.mjs (which writes it) and the broker's updater
// (which checks it). The format is documented in docs/auto-update.md.

import { createHash } from 'node:crypto';
import { compareVersions, parseVersion } from '../shared/version.ts';
import { safeRelativePath } from './tar.ts';

/** The only source of updates. The numeric ids pin the repository and its owner, so a
 *  repository deleted and re-created under the same name does not match. */
export const RELEASE_SOURCE = {
  repo: 'morunai/overtake',
  repoId: '1467542766',
  ownerId: '69038704',
  workflow: '.github/workflows/release.yml',
} as const;

export const MANIFEST_NAME = 'manifest.json';
/** Files every release must contain, relative to the version folder. A release with the MCP
 *  launcher (its manifest has `session`) must also contain LAUNCHED_SERVER. */
export const REQUIRED_FILES = ['broker.mjs', 'mcp/server.mjs', 'mcp/run-worker.mjs', 'extension/manifest.json'] as const;
export const LAUNCHED_SERVER = 'mcp/server-main.mjs';

export const tarballName = (version: string) => `overtake-${version}.tar.gz`;
/** The Sigstore bundle of the tarball's build provenance attestation. */
export const bundleName = (version: string) => `${tarballName(version)}.sigstore.json`;
export const tagOf = (version: string) => `v${version}`;

export interface ReleaseManifest {
  name: 'overtake';
  version: string;
  /** Wire protocols the release's broker accepts (shared/protocol.ts). */
  protocol: { min: number; max: number };
  /** Sessions that started with an older MCP server than `min` need a new session for this
   *  release (MIN_SESSION_VERSION in shared/version.ts). Absent in releases before the launcher. */
  session?: { min: string };
  /** SHA-256 (hex) of every other file in the tarball, by path. */
  files: Record<string, string>;
}

export const sha256 = (b: Buffer | string) => createHash('sha256').update(b).digest('hex');

export function makeManifest(version: string, protocol: { min: number; max: number }, files: Map<string, Buffer>, minSession?: string): ReleaseManifest {
  const hashes: Record<string, string> = {};
  for (const p of [...files.keys()].sort()) hashes[p] = sha256(files.get(p)!);
  return { name: 'overtake', version, protocol, ...(minSession ? { session: { min: minSession } } : {}), files: hashes };
}

export class ManifestError extends Error {}

/** Checks the manifest against the files of an unpacked tarball and the version the release
 *  is tagged with. Returns the manifest; throws ManifestError on any mismatch. */
export function checkRelease(files: Map<string, Buffer>, expectedVersion: string): ReleaseManifest {
  const raw = files.get(MANIFEST_NAME);
  if (!raw) throw new ManifestError('the release has no manifest.json');
  let m: ReleaseManifest;
  try {
    m = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new ManifestError('manifest.json is not JSON');
  }
  if (!m || typeof m !== 'object' || m.name !== 'overtake') throw new ManifestError('manifest.json is not an Overtake manifest');
  if (!parseVersion(m.version)) throw new ManifestError('manifest.json has no valid version');
  if (m.version !== expectedVersion) throw new ManifestError(`manifest version ${m.version} does not match the release tag ${tagOf(expectedVersion)}`);
  const p = m.protocol;
  if (!p || !Number.isInteger(p.min) || !Number.isInteger(p.max) || p.min < 1 || p.max < p.min) throw new ManifestError('manifest.json has no valid protocol range');
  if (m.session !== undefined && (!parseVersion(m.session?.min) || compareVersions(m.session.min, m.version) > 0)) throw new ManifestError('manifest.json has no valid session.min');
  if (!m.files || typeof m.files !== 'object') throw new ManifestError('manifest.json lists no files');
  const listed = Object.keys(m.files);
  for (const path of listed) {
    if (!safeRelativePath(path) || path === MANIFEST_NAME) throw new ManifestError(`manifest.json lists an unsafe path: ${path}`);
    const data = files.get(path);
    if (!data) throw new ManifestError(`missing file ${path}`);
    if (sha256(data) !== m.files[path]) throw new ManifestError(`file ${path} does not match its hash`);
  }
  for (const path of files.keys()) {
    if (path !== MANIFEST_NAME && !Object.hasOwn(m.files, path)) throw new ManifestError(`file ${path} is not in manifest.json`);
  }
  for (const path of [...REQUIRED_FILES, ...(m.session ? [LAUNCHED_SERVER] : [])]) if (!files.has(path)) throw new ManifestError(`missing file ${path}`);
  let ext: { version?: unknown };
  try {
    ext = JSON.parse(files.get('extension/manifest.json')!.toString('utf8'));
  } catch {
    throw new ManifestError('extension/manifest.json is not JSON');
  }
  if (ext.version !== m.version) throw new ManifestError(`the extension in the release is version ${String(ext.version)}, not ${m.version}`);
  return m;
}

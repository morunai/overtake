// Release tarballs for tests: the real format (bridge/release.ts, bridge/tar.ts) with small files.
import { makeManifest, sha256, tarballName } from '../../bridge/release.ts';
import { writeTarGz } from '../../bridge/tar.ts';
import { FakeSigstore, OVERTAKE_IDENTITY, type Identity } from './fake-sigstore.ts';

export function releaseFiles(version: string, o: { manifestVersion?: string; extra?: [string, string]; recover?: string; minSession?: string } = {}) {
  const files = new Map<string, Buffer>([
    ['broker.mjs', Buffer.from(`// broker ${version}\n`)],
    ['mcp/server.mjs', Buffer.from(`// server ${version}\n`)],
    ['mcp/run-worker.mjs', Buffer.from('// worker\n')],
    ['extension/manifest.json', Buffer.from(JSON.stringify({ manifest_version: 3, version: o.manifestVersion ?? version }))],
    ['extension/background.js', Buffer.from(`// background ${version}\n`)],
  ]);
  if (o.minSession) files.set('mcp/server-main.mjs', Buffer.from(`// server ${version}\n`)); // behind the launcher
  if (o.recover !== undefined) files.set('bin/recover.mjs', Buffer.from(o.recover));
  const manifest = makeManifest(o.manifestVersion ?? version, { min: 1, max: 1 }, files, o.minSession);
  if (o.extra) files.set(o.extra[0], Buffer.from(o.extra[1]));
  files.set('manifest.json', Buffer.from(JSON.stringify(manifest)));
  return files;
}

/** A tarball for `version` and an attestation for it, signed as `identity` (by default this
 *  repository's release workflow on the version's tag). */
export function signedRelease(sigstore: FakeSigstore, version: string, o: { identity?: Identity; manifestVersion?: string; extra?: [string, string]; recover?: string; untrustedCa?: boolean; predicateType?: string } = {}) {
  const tarball = writeTarGz(releaseFiles(version, o));
  const bundle = sigstore.attest([{ name: tarballName(version), sha256: sha256(tarball) }], o.identity ?? OVERTAKE_IDENTITY(version), o);
  return { tarball, bundle };
}

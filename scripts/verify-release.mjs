#!/usr/bin/env node
// Checks a release tarball exactly as the broker's updater does before it unpacks one
// (docs/auto-update.md): the Sigstore attestation (this repository's release workflow, on the
// version's tag, for this tarball's SHA-256) and the manifest inside. Offline: the trust root
// is the one pinned in bridge/sigstore-trusted-root.json.
//
//   node scripts/verify-release.mjs <version> <overtake-X.Y.Z.tar.gz> <overtake-X.Y.Z.tar.gz.sigstore.json>

import { readFileSync } from 'node:fs';
import { verifyRelease } from '../bridge/update-verify.ts';
import { sha256 } from '../bridge/release.ts';

const [version, tarballPath, bundlePath] = process.argv.slice(2);
if (!version || !tarballPath || !bundlePath) {
  console.error('usage: node scripts/verify-release.mjs <version> <tarball> <sigstore bundle>');
  process.exit(2);
}
const tarball = readFileSync(tarballPath);
try {
  const { manifest } = await verifyRelease(version, tarball, JSON.parse(readFileSync(bundlePath, "utf8")));
  console.log(`ok  ${tarballPath}\n    sha256 ${sha256(tarball)}\n    version ${manifest.version}, protocol ${manifest.protocol.min}-${manifest.protocol.max}, ${Object.keys(manifest.files).length} files`);
} catch (e) {
  console.error(`FAILED  ${e.code ?? ''} ${e.message}`);
  process.exit(1);
}

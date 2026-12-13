// The update's trust decision (bridge/update-verify.ts): a release is accepted only with a valid
// Sigstore attestation from this repository's release workflow on the release's tag, for this
// exact tarball, whose manifest names the same version. Attestations come from a miniature
// Sigstore (fake-sigstore.ts) with its own trust root, and one recorded from a real GitHub
// release checks the pinned public-good trust root. No test touches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { verifyRelease, verifyAttestation, type AttestationError } from '../../bridge/update-verify.ts';
import { FakeSigstore, OVERTAKE_IDENTITY } from './fake-sigstore.ts';
import { signedRelease } from './release-fixture.ts';

const sigstore = new FakeSigstore();
const trustedRoot = sigstore.trustedRoot();
const V = '0.3.0';

const check = (e: AttestationError, code: string, message?: RegExp) => {
  assert.equal(e.name, 'AttestationError', String(e));
  assert.equal(e.code, code, e.message);
  if (message) assert.match(e.message, message);
  return true;
};
/** For the synchronous verifyAttestation. */
function rejects(fn: () => unknown, code: string, message?: RegExp) {
  assert.throws(fn, (e: AttestationError) => check(e, code, message));
}
/** For verifyRelease, which inflates the archive asynchronously. */
async function refuses(p: Promise<unknown>, code: string, message?: RegExp) {
  await assert.rejects(p, (e: AttestationError) => check(e, code, message));
}

test('a release attested by this repository\'s release workflow on its tag is accepted', async () => {
  const { tarball, bundle } = signedRelease(sigstore, V);
  const r = await verifyRelease(V, tarball, bundle, { trustedRoot });
  assert.equal(r.manifest.version, V);
  assert.equal(r.files.get('mcp/server.mjs')?.toString(), `// server ${V}\n`);
});

test('a tarball changed after it was attested is refused', async () => {
  const { tarball, bundle } = signedRelease(sigstore, V);
  const tampered = Buffer.from(tarball);
  tampered[tampered.length - 20] ^= 0xff;
  await refuses(verifyRelease(V, tampered, bundle, { trustedRoot }), 'DIGEST_MISMATCH');
  // Another, well-formed release swapped in under the same name: same refusal.
  const other = signedRelease(sigstore, V, { extra: ['extension/payload.js', 'evil()'] }).tarball;
  assert.notDeepEqual(other, tarball);
  await refuses(verifyRelease(V, other, bundle, { trustedRoot }), 'DIGEST_MISMATCH');
});

test('an attestation from another repository is refused, also one re-created under the same name', async () => {
  const { tarball, bundle } = signedRelease(sigstore, V, { identity: { ...OVERTAKE_IDENTITY(V), repo: 'someone/overtake' } });
  await refuses(verifyRelease(V, tarball, bundle, { trustedRoot }), 'WRONG_SIGNER', /someone\/overtake/);
  const recreated = signedRelease(sigstore, V, { identity: { ...OVERTAKE_IDENTITY(V), repoId: '999', ownerId: '998' } });
  await refuses(verifyRelease(V, recreated.tarball, recreated.bundle, { trustedRoot }), 'WRONG_SIGNER', /57264\.1\.15/);
});

test('an attestation from another workflow of this repository is refused', async () => {
  const { tarball, bundle } = signedRelease(sigstore, V, { identity: { ...OVERTAKE_IDENTITY(V), workflow: '.github/workflows/ci.yml' } });
  await refuses(verifyRelease(V, tarball, bundle, { trustedRoot }), 'WRONG_SIGNER', /ci\.yml/);
});

test('a build from a branch, or from the tag of another version, is refused', async () => {
  const branch = signedRelease(sigstore, V, { identity: { ...OVERTAKE_IDENTITY(V), ref: 'refs/heads/main' } });
  await refuses(verifyRelease(V, branch.tarball, branch.bundle, { trustedRoot }), 'WRONG_SIGNER', /refs\/heads\/main/);
  const otherTag = signedRelease(sigstore, V, { identity: { ...OVERTAKE_IDENTITY(V), ref: 'refs/tags/v0.2.9' } });
  await refuses(verifyRelease(V, otherTag.tarball, otherTag.bundle, { trustedRoot }), 'WRONG_SIGNER', /v0\.2\.9/);
});

test('the signer identity is compared literally: look-alike SANs that a pattern would match are refused', async () => {
  const real = `https://github.com/morunai/overtake/.github/workflows/release.yml@refs/tags/v${V}`;
  for (const san of [
    `https://github.com/morunai/overtake/.github/workflows/releaseXyml@refs/tags/v${V}`, // dots as wildcards
    `https://githubXcom/morunai/overtake/.github/workflows/release.yml@refs/tags/v${V}`,
    `https://evil.example/${real}`, // unanchored start
    `${real}/../other.yml`, // unanchored end
    `${real}.1`,
  ]) {
    // Every other certificate field is right: only the SAN differs.
    const { tarball, bundle } = signedRelease(sigstore, V, { identity: { ...OVERTAKE_IDENTITY(V), san } });
    await refuses(verifyRelease(V, tarball, bundle, { trustedRoot }), 'WRONG_SIGNER', undefined);
  }
});

test('a certificate from another OIDC issuer, or for a self-hosted runner, is refused', async () => {
  const issuer = signedRelease(sigstore, V, { identity: { ...OVERTAKE_IDENTITY(V), issuer: 'https://accounts.example.com' } });
  await refuses(verifyRelease(V, issuer.tarball, issuer.bundle, { trustedRoot }), 'WRONG_SIGNER', /issuer/);
  const runner = signedRelease(sigstore, V, { identity: { ...OVERTAKE_IDENTITY(V), runner: 'self-hosted' } });
  await refuses(verifyRelease(V, runner.tarball, runner.bundle, { trustedRoot }), 'WRONG_SIGNER', /57264\.1\.11/);
});

test('a manifest whose version differs from the release tag is refused', async () => {
  const { tarball, bundle } = signedRelease(sigstore, V, { manifestVersion: '0.2.9' });
  await refuses(verifyRelease(V, tarball, bundle, { trustedRoot }), 'BAD_MANIFEST', /0\.2\.9 does not match the release tag v0\.3\.0/);
});

test('a file the manifest does not list is refused', async () => {
  const { tarball, bundle } = signedRelease(sigstore, V, { extra: ['extension/extra.js', 'x'] });
  await refuses(verifyRelease(V, tarball, bundle, { trustedRoot }), 'BAD_MANIFEST', /extension\/extra\.js/);
});

test('a certificate that does not chain to the trust root is refused, and so is a broken signature', async () => {
  const rogue = signedRelease(sigstore, V, { untrustedCa: true });
  await refuses(verifyRelease(V, rogue.tarball, rogue.bundle, { trustedRoot }), 'SIGNATURE_INVALID');
  const { tarball, bundle } = signedRelease(sigstore, V);
  const sig = Buffer.from(bundle.dsseEnvelope.signatures[0].sig, 'base64');
  sig[sig.length - 1] ^= 1;
  const broken = structuredClone(bundle);
  broken.dsseEnvelope.signatures[0].sig = sig.toString('base64');
  await refuses(verifyRelease(V, tarball, broken, { trustedRoot }), 'SIGNATURE_INVALID');
  // The pinned public-good root does not trust the test CA either.
  await refuses(verifyRelease(V, tarball, bundle), 'SIGNATURE_INVALID');
});

test('only SLSA provenance statements count, and garbage is refused before it is parsed further', async () => {
  const other = signedRelease(sigstore, V, { predicateType: 'https://example.com/other/v1' });
  await refuses(verifyRelease(V, other.tarball, other.bundle, { trustedRoot }), 'BAD_STATEMENT');
  const { tarball } = signedRelease(sigstore, V);
  await refuses(verifyRelease(V, tarball, null, { trustedRoot }), 'BAD_BUNDLE');
  await refuses(verifyRelease(V, tarball, { mediaType: 'x' }, { trustedRoot }), 'BAD_BUNDLE');
  await refuses(verifyRelease('latest', tarball, {}, { trustedRoot }), 'BAD_VERSION');
});

// Recorded from GitHub (public data): the build provenance attestation of
// gh_2.107.0_linux_amd64.tar.gz, made by cli/cli's deployment workflow on its trunk branch.
const recorded = JSON.parse(readFileSync(join(import.meta.dirname, '..', 'fixtures', 'sigstore', 'gh-2.107.0-provenance.sigstore.json'), 'utf8'));
const ghPolicy = {
  repo: 'cli/cli', repoId: '212613049', ownerId: '59704711', workflow: '.github/workflows/deployment.yml', ref: 'refs/heads/trunk',
  subjectName: 'gh_2.107.0_linux_amd64.tar.gz', sha256: '3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270',
};

test('a real GitHub attestation verifies against the pinned public-good trust root', async () => {
  verifyAttestation(recorded, ghPolicy);
});

test('the same real attestation is refused for another digest, repository, workflow, or ref', async () => {
  for (const [change, code] of [
    [{ sha256: '0'.repeat(64) }, 'DIGEST_MISMATCH'],
    [{ subjectName: 'overtake-0.3.0.tar.gz' }, 'DIGEST_MISMATCH'],
    [{ repo: 'morunai/overtake', repoId: '1467542766', ownerId: '69038704' }, 'WRONG_SIGNER'],
    [{ workflow: '.github/workflows/release.yml' }, 'WRONG_SIGNER'],
    [{ ref: 'refs/tags/v2.107.0' }, 'WRONG_SIGNER'],
  ] as const) {
    rejects(() => verifyAttestation(recorded, { ...ghPolicy, ...change }), code);
  }
});

test('an archive that inflates past the limit is refused before it is parsed', async () => {
  const { tarball, bundle } = signedRelease(sigstore, V);
  await refuses(verifyRelease(V, tarball, bundle, { trustedRoot, maxUnpacked: 100 }), 'BAD_ARCHIVE', /too large/);
});

test('scripts/verify-release.mjs (the release workflow\'s check) exits 1 and names the reason', async () => {
  const { spawnSync } = await import('node:child_process');
  const { mkdtempSync, writeFileSync, rmSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const dir = mkdtempSync(join(tmpdir(), 'ot-verify-'));
  try {
    const { tarball } = signedRelease(sigstore, V);
    writeFileSync(join(dir, 't.tar.gz'), tarball);
    const r = spawnSync(process.execPath, [join(import.meta.dirname, '..', '..', 'scripts', 'verify-release.mjs'), V, join(dir, 't.tar.gz'),
      join(import.meta.dirname, '..', 'fixtures', 'sigstore', 'gh-2.107.0-provenance.sigstore.json')], { encoding: 'utf8' });
    assert.equal(r.status, 1);
    assert.match(r.stderr, /FAILED  WRONG_SIGNER .*cli\/cli/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

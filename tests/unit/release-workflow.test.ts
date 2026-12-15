// The release workflow keeps npm code away from the jobs that can sign or publish, checks the
// release before publishing it, and uses no dependency cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const yml = readFileSync(join(import.meta.dirname, '..', '..', '.github', 'workflows', 'release.yml'), 'utf8');
/** The text of each job, by name (two-space keys under `jobs:`). */
const jobs = Object.fromEntries(yml.split(/^jobs:\n/m)[1].split(/^(?=  [a-z-]+:\n)/m).map((b) => [b.match(/^  ([a-z-]+):/)![1], b]));

test('build, attest, verify and publish are separate jobs, in that order', () => {
  assert.deepEqual(Object.keys(jobs), ['build', 'attest', 'verify', 'publish']);
  assert.match(jobs.attest, /needs: build/);
  assert.match(jobs.verify, /needs: \[build, attest\]/);
  assert.match(jobs.publish, /needs: \[build, attest, verify\]/);
});

test('only attest can sign and only publish can write; neither runs npm, Node or a checkout', () => {
  for (const [name, job] of Object.entries(jobs)) {
    assert.equal(/id-token: write/.test(job), name === 'attest', `${name}: id-token`);
    assert.equal(/attestations: write/.test(job), name === 'attest', `${name}: attestations`);
    assert.equal(/contents: write/.test(job), name === 'publish', `${name}: contents`);
  }
  for (const name of ['attest', 'publish']) {
    assert.doesNotMatch(jobs[name], /\bnpm\b|\bnode\b|setup-node|actions\/checkout/, name);
  }
});

test('every npm install skips install scripts, and no dependency cache is used', () => {
  const installs = yml.match(/npm ci[^\n]*/g) ?? [];
  assert.ok(installs.length >= 2);
  for (const line of installs) assert.match(line, /--ignore-scripts/, line);
  const setups = yml.match(/uses: actions\/setup-node@[\s\S]*?(?=\n      - |\n\n|$)/g) ?? [];
  assert.ok(setups.length >= 2);
  for (const s of setups) assert.match(s, /package-manager-cache: false/);
  assert.doesNotMatch(yml, /cache: npm/);
});

test('the release is verified and loaded in Chrome before it is published', () => {
  assert.match(jobs.verify, /node scripts\/verify-release\.mjs/);
  assert.match(jobs.verify, /node scripts\/smoke-release\.mjs/);
  assert.match(jobs.publish, /gh release create/);
});

test('publish uploads only the files build made and attest signed, checked by digest', () => {
  // Artifacts are taken by name, never by pattern: an artifact that a job running the release or
  // npm code uploaded cannot be merged in.
  assert.doesNotMatch(yml, /pattern:|merge-multiple/);
  for (const name of ['verify', 'publish']) {
    assert.match(jobs[name], /name: release-tarball/, name);
    assert.match(jobs[name], /name: release-bundle/, name);
  }
  assert.match(jobs.build, /sha256: \$\{\{ steps\.digest\.outputs\.sha256 \}\}/);
  assert.match(jobs.attest, /bundle_sha256: \$\{\{ steps\.bundle\.outputs\.sha256 \}\}/);
  assert.match(jobs.publish, /TARBALL_SHA256: \$\{\{ needs\.build\.outputs\.sha256 \}\}/);
  assert.match(jobs.publish, /BUNDLE_SHA256: \$\{\{ needs\.attest\.outputs\.bundle_sha256 \}\}/);
  const check = jobs.publish.indexOf('sha256sum -c -');
  assert.ok(check > 0, 'publish checks the digests');
  assert.ok(check < jobs.publish.indexOf('gh release create'), 'before it publishes');
});

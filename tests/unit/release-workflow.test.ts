// The release workflow keeps npm code away from the jobs that can sign or publish, checks the
// release before publishing it, and uses no dependency cache.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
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

// The check that the tagged commit is on main: the step's own shell script is extracted from the
// workflow and run against a temporary local git remote.
const step = jobs.build.match(/- name: Check the tagged commit is on main\n[\s\S]*?run: \|\n((?: {10}.*\n|\n)+)/);
const script = step ? step[1].replace(/^ {10}/gm, '') : '';

test('the on-main check is the first step after checkout, before any install or build', () => {
  assert.ok(script.length > 0, 'step found');
  const check = jobs.build.indexOf('Check the tagged commit is on main');
  assert.ok(check > jobs.build.indexOf('actions/checkout'));
  assert.ok(check < jobs.build.indexOf('setup-node'));
  assert.ok(check < jobs.build.indexOf('npm ci'));
  assert.match(jobs.build, /fetch-depth: 0/);
  assert.match(jobs.build, /persist-credentials: false/);
  assert.match(jobs.build, /permissions:\n {6}contents: read\n/);
});

// No inherited GIT_* variable (GIT_DIR, GIT_CONFIG, GIT_WORK_TREE...) may point the fixture's git
// commands at a real repository or its configuration.
const quiet: NodeJS.ProcessEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
function git(cwd: string, ...args: string[]): string {
  return execFileSync('git', args, { cwd, encoding: 'utf8', env: quiet }).trim();
}

function setup() {
  const root = mkdtempSync(join(tmpdir(), 'ov-onmain-'));
  const remote = join(root, 'remote.git');
  const seed = join(root, 'seed');
  const clone = join(root, 'clone');
  git(root, 'init', '-q', '--bare', '-b', 'main', remote);
  git(root, 'init', '-q', '-b', 'main', seed);
  for (const [k, v] of [['user.name', 't'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false'], ['tag.gpgsign', 'false']]) git(seed, 'config', k, v);
  git(seed, 'remote', 'add', 'origin', remote);
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'one');
  const older = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'two');
  const head = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'push', '-q', 'origin', 'main');
  git(seed, 'checkout', '-q', '-b', 'side');
  git(seed, 'commit', '-q', '--allow-empty', '-m', 'off main');
  const off = git(seed, 'rev-parse', 'HEAD');
  git(seed, 'push', '-q', 'origin', 'side');
  git(seed, 'tag', '-a', '-m', 'annotated', 'v9.9.9', head);
  git(seed, 'tag', '-a', '-m', 'annotated off main', 'v9.9.8', off);
  git(root, 'clone', '-q', '--no-checkout', remote, clone);
  git(clone, 'fetch', '-q', 'origin', 'side');
  git(clone, 'checkout', '-q', '--detach', head);
  return { root, remote, clone, seed, older, head, off };
}

function run(clone: string, sha: string) {
  assert.ok(script.trim().length > 0, 'the on-main step script is missing or empty');
  return spawnSync('bash', ['-c', script], { cwd: clone, encoding: 'utf8', env: { ...quiet, SHA: sha } });
}

test('on-main check: main head and an older main commit pass; an off-main commit fails', () => {
  const t = setup();
  try {
    assert.equal(run(t.clone, t.head).status, 0);
    assert.equal(run(t.clone, t.older).status, 0);
    const bad = run(t.clone, t.off);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stdout + bad.stderr, /not on main/);
  } finally { rmSync(t.root, { recursive: true, force: true }); }
});

test('on-main check: an annotated tag object resolves to its commit; one on an off-main commit is rejected', () => {
  const t = setup();
  try {
    git(t.seed, 'push', '-q', 'origin', 'v9.9.9');
    git(t.clone, 'fetch', '-q', 'origin', 'tag', 'v9.9.9');
    const tagObject = git(t.clone, 'rev-parse', 'refs/tags/v9.9.9');
    assert.notEqual(tagObject, t.head);
    assert.equal(run(t.clone, tagObject).status, 0);
    git(t.seed, 'push', '-q', 'origin', 'v9.9.8');
    git(t.clone, 'fetch', '-q', 'origin', 'tag', 'v9.9.8');
    const offTagObject = git(t.clone, 'rev-parse', 'refs/tags/v9.9.8');
    assert.notEqual(offTagObject, t.off);
    const bad = run(t.clone, offTagObject);
    assert.notEqual(bad.status, 0);
    assert.match(bad.stdout + bad.stderr, /not on main/);
  } finally { rmSync(t.root, { recursive: true, force: true }); }
});

test('on-main check fails closed when main cannot be fetched or the sha is unknown', () => {
  const t = setup();
  try {
    assert.notEqual(run(t.clone, 'f'.repeat(40)).status, 0);
    git(t.clone, 'remote', 'set-url', 'origin', join(t.root, 'missing.git'));
    const r = run(t.clone, t.head);
    assert.notEqual(r.status, 0);
    assert.match(r.stdout + r.stderr, /cannot fetch/);
  } finally { rmSync(t.root, { recursive: true, force: true }); }
});

test('on-main check fails closed when the remote has no main', () => {
  const t = setup();
  try {
    git(t.seed, 'push', '-q', 'origin', 'side:other');
    git(t.remote, 'symbolic-ref', 'HEAD', 'refs/heads/other');
    git(t.remote, 'update-ref', '-d', 'refs/heads/main');
    assert.notEqual(run(t.clone, t.head).status, 0);
  } finally { rmSync(t.root, { recursive: true, force: true }); }
});

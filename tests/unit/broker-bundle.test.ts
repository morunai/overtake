// The broker bundled with the release's esbuild options (scripts/release-files.mjs nodeBundle,
// also used by the benchmark) starts: the sigstore libraries it includes are CommonJS and
// need a real require() for Node's built-in modules.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
// @ts-expect-error plain .mjs helper without type declarations
import { nodeBundle } from '../../scripts/release-files.mjs';

const root = join(import.meta.dirname, '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'ot-bundle-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('a broker bundled with the shared options starts and stops cleanly', async () => {
  const out = join(dir, 'broker.mjs');
  await build(nodeBundle(root, join(root, 'bridge', 'broker.ts'), out, 'test broker'));
  const home = join(dir, 'h');
  const r = spawnSync(process.execPath, [out], { input: '', encoding: 'utf8', timeout: 15_000, env: { ...process.env, OVERTAKE_HOME: home } });
  assert.doesNotMatch(r.stderr, /Dynamic require/);
  assert.equal(r.status, 0, r.stderr);
  assert.match(readFileSync(join(home, 'logs', 'broker.log'), 'utf8'), /listening on/);
});

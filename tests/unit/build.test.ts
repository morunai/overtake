// scripts/build.mjs clears only its own dist/extension; a folder given with --out must be new
// or empty, so a mistyped --out never deletes anything.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', '..');
const base = mkdtempSync(join(tmpdir(), 'overtake-build-'));
after(() => rmSync(base, { recursive: true, force: true }));
const build = (out: string) => spawnSync(process.execPath, [join(root, 'scripts', 'build.mjs'), '--out', out], { encoding: 'utf8', timeout: 60_000 });

test('--out refuses a folder that holds anything, and leaves it as it was', () => {
  const dir = join(base, 'work');
  mkdirSync(dir);
  writeFileSync(join(dir, 'precious.txt'), 'keep me');
  const r = build(dir);
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /not empty/);
  assert.ok(existsSync(join(dir, 'precious.txt')));
});

test('--out builds into a new folder', () => {
  const dir = join(base, 'new', 'extension');
  const r = build(dir);
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(dir, 'manifest.json')));
  assert.ok(existsSync(join(dir, 'background.js')));
});

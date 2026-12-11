// Runs the installer against a temporary home and Chrome user-data dir whose
// paths contain an apostrophe and a space, then checks that the generated
// broker launcher is valid shell and really starts the broker. It passes
// --skip-build so the checkout's dist/extension (which Chrome may run) is untouched.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, existsSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs helper without type declarations
import { shellQuote } from '../../scripts/shell-quote.mjs';

const root = join(import.meta.dirname, '..', '..');
const base = mkdtempSync(join(tmpdir(), "ot q's "));
after(() => rmSync(base, { recursive: true, force: true }));

test('shellQuote survives a round trip through sh', () => {
  for (const value of ["plain", "it's", "a b", "'", "''", "x'; echo pwned; '", '$HOME `id` "q"']) {
    const out = execFileSync('/bin/sh', ['-c', `printf %s ${shellQuote(value)}`], { encoding: 'utf8' });
    assert.equal(out, value);
  }
});

test('installer writes a working launcher when paths contain an apostrophe', () => {
  const home = join(base, "quote's home");
  const profile = join(base, "quote's profile");
  const dist = join(root, 'dist', 'extension', 'background.js');
  const before = existsSync(dist) ? statSync(dist).mtimeMs : null;
  execFileSync(process.execPath, [join(root, 'scripts', 'install.mjs'), '--user-data-dir', profile, '--home', home, '--skip-build'], {
    cwd: root, stdio: 'pipe',
  });
  assert.equal(existsSync(dist) ? statSync(dist).mtimeMs : null, before, 'the checkout build Chrome loads is left alone');

  const launcher = join(home, 'bin', 'overtake-broker');
  const syntax = spawnSync('/bin/sh', ['-n', launcher], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  assert.match(readFileSync(launcher, 'utf8'), /export OVERTAKE_HOME='.*quote'\\''s home'/);

  const manifest = JSON.parse(readFileSync(join(profile, 'NativeMessagingHosts', 'dev.overtake.broker.json'), 'utf8'));
  assert.equal(manifest.path, launcher);

  // The broker exits on stdin end. A broken quote would fail before node starts.
  const run = spawnSync(launcher, [], { input: '', encoding: 'utf8', timeout: 15000 });
  assert.equal(run.status, 0, `${run.stderr}\n${run.error ?? ''}`);
  assert.ok(existsSync(join(home, 'logs', 'broker.stderr.log')), 'stderr redirect resolved inside the quoted home');
});

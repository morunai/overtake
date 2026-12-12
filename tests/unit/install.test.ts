// Runs the installer against a temporary home and Chrome user-data dir whose
// paths contain an apostrophe and a space, then checks that the generated
// broker launcher is valid shell and really starts the broker. It passes
// --skip-build so the checkout's dist/extension (which Chrome may run) is untouched.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, existsSync, statSync, symlinkSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
// @ts-expect-error plain .mjs helper without type declarations
import { shellQuote } from '../../scripts/shell-quote.mjs';
import { nativeHostsDir } from '../../scripts/platform.mjs';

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

// A miniature checkout lets the real installer write .mcp.json and default browser
// registrations without touching the checkout or the person's browser directories.
function installFixture() {
  const fixture = mkdtempSync(join(base, 'checkout-'));
  for (const dir of ['scripts', 'keys']) mkdirSync(join(fixture, dir));
  for (const file of ['install.mjs', 'platform.mjs', 'shell-quote.mjs']) copyFileSync(join(root, 'scripts', file), join(fixture, 'scripts', file));
  copyFileSync(join(root, 'keys', 'extension-id.txt'), join(fixture, 'keys', 'extension-id.txt'));
  for (const dir of ['bridge', 'node_modules']) symlinkSync(join(root, dir), join(fixture, dir), 'dir');
  const userHome = join(fixture, 'user');
  const state = join(fixture, 'state');
  const env = { ...process.env, HOME: userHome, XDG_CONFIG_HOME: '', CHROME_CONFIG_HOME: '' };
  const run = (...args: string[]) => spawnSync(process.execPath, [join(fixture, 'scripts', 'install.mjs'), '--home', state, '--skip-build', ...args], { env, encoding: 'utf8' });
  return { fixture, userHome, state, run };
}

test('installer selects the browser default directory and preserves the manifest and Chrome output', () => {
  const { fixture, userHome, state, run } = installFixture();
  const id = readFileSync(join(root, 'keys', 'extension-id.txt'), 'utf8').trim();
  for (const browser of ['chrome', 'brave', 'edge', 'chromium']) {
    const result = run(...(browser === 'chrome' ? [] : ['--browser', browser]));
    assert.equal(result.status, 0, result.stderr);
    const manifest = join(nativeHostsDir(platform(), userHome, {}, browser), 'dev.overtake.broker.json');
    assert.deepEqual(JSON.parse(readFileSync(manifest, 'utf8')), {
      name: 'dev.overtake.broker', description: 'Overtake broker (agent bridge)',
      path: join(state, 'bin', 'overtake-broker'), type: 'stdio', allowed_origins: [`chrome-extension://${id}/`],
    });
    assert.ok(result.stdout.includes(`  native host  : ${manifest}`));
    assert.ok(result.stdout.includes('  1. chrome://extensions → Developer mode → "Load unpacked"'));
    const removed = run('--browser', browser, '--uninstall');
    assert.equal(removed.status, 0, removed.stderr);
    assert.equal(existsSync(manifest), false);
    assert.ok(existsSync(join(state, 'token')), '--uninstall keeps state');
  }
  assert.ok(existsSync(join(fixture, '.mcp.json')));
});

test('installer accepts an exact host directory and uses it for uninstall', () => {
  const { fixture, userHome, run } = installFixture();
  const hosts = join(fixture, "custom browser's hosts");
  const result = run('--browser', 'brave', '--host-dir', hosts);
  assert.equal(result.status, 0, result.stderr);
  const manifest = join(hosts, 'dev.overtake.broker.json');
  assert.ok(existsSync(manifest));
  assert.equal(existsSync(join(hosts, 'NativeMessagingHosts')), false, 'host-dir is used directly');
  assert.equal(existsSync(nativeHostsDir(platform(), userHome, {}, 'brave')), false);
  assert.equal(run('--host-dir', hosts, '--uninstall').status, 0);
  assert.equal(existsSync(manifest), false);
});

test('installer warns when another browser is registered, keeps both, and stops warning after uninstall', () => {
  const { userHome, run } = installFixture();
  const chrome = run();
  assert.equal(chrome.status, 0, chrome.stderr);
  assert.doesNotMatch(chrome.stdout, /warn  Overtake/);
  const brave = run('--browser', 'brave');
  assert.equal(brave.status, 0, brave.stderr);
  assert.match(brave.stdout, /warn  Overtake is registered with Google Chrome, Brave\. Only the first browser started serves agents/);
  for (const browser of ['chrome', 'brave']) {
    assert.match(brave.stdout, new RegExp(`node scripts/install.mjs --uninstall --browser ${browser}`));
    assert.ok(existsSync(join(nativeHostsDir(platform(), userHome, {}, browser), 'dev.overtake.broker.json')));
  }
  assert.equal(run('--uninstall').status, 0);
  const again = run('--browser', 'brave');
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /warn  Overtake/);
});

test('installer keeps user-data-dir and home independent of browser selection', () => {
  const { fixture, state, run } = installFixture();
  const profile = join(fixture, 'profile');
  const result = run('--browser', 'brave', '--user-data-dir', profile);
  assert.equal(result.status, 0, result.stderr);
  const manifest = JSON.parse(readFileSync(join(profile, 'NativeMessagingHosts', 'dev.overtake.broker.json'), 'utf8'));
  assert.equal(manifest.path, join(state, 'bin', 'overtake-broker'));
  assert.equal(existsSync(join(fixture, '.mcp.json')), false);
});

test('installer refuses invalid browser options before writing state', () => {
  const { state, run } = installFixture();
  for (const args of [['--browser', 'unknown'], ['--browser'], ['--host-dir'], ['--host-dir', '--uninstall'], ['--host-dir', '/unused', '--user-data-dir', '/unused']]) {
    const result = run(...args);
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /Unknown browser|requires a value|either --host-dir or --user-data-dir/);
    assert.equal(existsSync(state), false);
  }
});

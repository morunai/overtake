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
import { nativeHostsDir, userDataDirLaunch } from '../../scripts/platform.mjs';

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
  // No real browser of this machine counts: which are installed changes how a shared
  // manifest is named.
  const env = {
    ...process.env, HOME: userHome, XDG_CONFIG_HOME: '', CHROME_CONFIG_HOME: '',
    CHROME_PATH: join(fixture, 'no-chrome'), BRAVE_PATH: join(fixture, 'no-brave'), EDGE_PATH: join(fixture, 'no-edge'), CHROMIUM_PATH: join(fixture, 'no-chromium'),
  };
  // --dev: these tests are about browser registration, the same in both layouts; the release
  // layout has its own tests (install-release.test.ts) with a fuller checkout.
  const run = (...args: string[]) => spawnSync(process.execPath, [join(fixture, 'scripts', 'install.mjs'), '--home', state, '--skip-build', '--dev', ...args], { env, encoding: 'utf8' });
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
  // Edge has its own folder on both platforms (Brave shares Chrome's on macOS).
  const edge = run('--browser', 'edge');
  assert.equal(edge.status, 0, edge.stderr);
  assert.match(edge.stdout, /warn  Overtake is registered with Google Chrome, Microsoft Edge\. Only the first browser started serves agents/);
  for (const browser of ['chrome', 'edge']) {
    assert.match(edge.stdout, new RegExp(`node scripts/install.mjs --uninstall --browser ${browser}`));
    assert.ok(existsSync(join(nativeHostsDir(platform(), userHome, {}, browser), 'dev.overtake.broker.json')));
  }
  assert.equal(run('--uninstall').status, 0);
  const again = run('--browser', 'edge');
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /warn  Overtake/);
});

test('installer registers Brave where Brave looks: its own folder on Linux, Chrome\'s on macOS', () => {
  const { userHome, run } = installFixture();
  const brave = run('--browser', 'brave');
  assert.equal(brave.status, 0, brave.stderr);
  const own = join(userHome, '.config', 'BraveSoftware', 'Brave-Browser', 'NativeMessagingHosts', 'dev.overtake.broker.json');
  const chrome = join(nativeHostsDir(platform(), userHome, {}, 'chrome'), 'dev.overtake.broker.json');
  if (platform() === 'darwin') {
    assert.ok(existsSync(chrome));
    assert.match(brave.stdout, /Brave and Google Chrome read the same folder here, so this registers all of them/);
    // Registering Chrome as well writes the same manifest: nothing to warn about.
    const both = run();
    assert.equal(both.status, 0, both.stderr);
    assert.doesNotMatch(both.stdout, /warn  Overtake/);
    // Removing it for one browser removes it for the other, and the output says so.
    const removed = run('--uninstall', '--browser', 'brave');
    assert.equal(existsSync(chrome), false);
    assert.match(removed.stdout, /Brave and Google Chrome read the same manifest here, so this unregistered all of them/);
    assert.match(run('--uninstall').stdout, /Google Chrome and Brave read the same manifest here/);
    assert.doesNotMatch(run('--uninstall', '--browser', 'edge').stdout, /same manifest/);
  } else {
    assert.ok(existsSync(own));
    assert.equal(existsSync(chrome), false);
    assert.doesNotMatch(brave.stdout, /read the same folder/);
    run(); // Chrome's own registration stays when Brave's is removed.
    const removed = run('--uninstall', '--browser', 'brave');
    assert.equal(existsSync(own), false);
    assert.ok(existsSync(chrome));
    assert.doesNotMatch(removed.stdout, /same manifest/);
  }
});

test('installer keeps user-data-dir and home independent of browser selection', () => {
  const { fixture, state, run } = installFixture();
  const profile = join(fixture, "brave's profile");
  const result = run('--browser', 'brave', '--user-data-dir', profile, '--test-profile-without-keychain');
  assert.equal(result.status, 0, result.stderr);
  // Brave ignores --user-data-dir for native hosts: the manifest goes where the launch
  // environment from userDataDirLaunch makes it look, still inside the profile.
  const launch = userDataDirLaunch('brave', profile);
  assert.ok(launch.hostDir.startsWith(join(profile, 'NativeHostsHome')));
  assert.equal(existsSync(join(profile, 'NativeMessagingHosts')), false);
  const manifest = JSON.parse(readFileSync(join(launch.hostDir, 'dev.overtake.broker.json'), 'utf8'));
  assert.equal(manifest.path, join(state, 'bin', 'overtake-broker'));
  const [name, value] = Object.entries(launch.env)[0];
  assert.ok(result.stdout.includes(`  start with   : ${name}=${shellQuote(value)} <browser> --user-data-dir=${shellQuote(profile)}`), result.stdout);
  assert.equal(existsSync(join(fixture, '.mcp.json')), false);
  const removed = run('--browser', 'brave', '--user-data-dir', profile, '--uninstall');
  assert.equal(removed.status, 0, removed.stderr);
  assert.equal(existsSync(join(launch.hostDir, 'dev.overtake.broker.json')), false);
});

test('installer accepts --option=value, and refuses an unknown option before removing anything', () => {
  const { userHome, run } = installFixture();
  const manifest = (browser: string) => join(nativeHostsDir(platform(), userHome, {}, browser), 'dev.overtake.broker.json');
  assert.equal(run().status, 0);
  assert.equal(run('--browser=edge').status, 0);
  assert.ok(existsSync(manifest('edge')));
  // The = form used to be ignored, and the uninstall then removed Chrome's registration.
  assert.equal(run('--uninstall', '--browser=edge').status, 0);
  assert.equal(existsSync(manifest('edge')), false);
  assert.ok(existsSync(manifest('chrome')), "Chrome's registration stays");
  for (const args of [['--uninstall', '--browsers', 'edge'], ['--uninstall', 'edge'], ['--uninstall', '-b', 'edge']]) {
    const r = run(...args);
    assert.notEqual(r.status, 0, args.join(' '));
    assert.match(r.stderr, /Unknown option/);
    assert.ok(existsSync(manifest('chrome')), `${args.join(' ')} removed nothing`);
  }
});

test('installer counts only registrations that start the same broker', () => {
  const { fixture, run } = installFixture();
  assert.equal(run().status, 0);
  // Another broker home (isolated mode, tests) has its own socket: no conflict.
  const elsewhere = spawnSync(process.execPath, [join(fixture, 'scripts', 'install.mjs'), '--home', join(fixture, 'other home'), '--skip-build', '--dev', '--browser', 'edge'], {
    env: { ...process.env, HOME: join(fixture, 'user'), XDG_CONFIG_HOME: '', CHROME_CONFIG_HOME: '', CHROME_PATH: join(fixture, 'no'), BRAVE_PATH: join(fixture, 'no'), EDGE_PATH: join(fixture, 'no'), CHROMIUM_PATH: join(fixture, 'no') },
    encoding: 'utf8',
  });
  assert.equal(elsewhere.status, 0, elsewhere.stderr);
  assert.doesNotMatch(elsewhere.stdout, /warn  Overtake/);
  // The same broker home registered for two browsers does compete.
  const same = run('--browser', 'chromium');
  assert.match(same.stdout, /warn  Overtake is registered with/);
  assert.doesNotMatch(same.stdout, /Microsoft Edge/, 'the other home is not counted');
});

test('installer asks for an explicit opt-in before a launch that drops Keychain protection', { skip: platform() !== 'darwin' && 'the mock keychain is needed only for Brave on macOS' }, () => {
  const { fixture, run } = installFixture();
  const profile = join(fixture, 'test profile');
  const refused = run('--browser', 'brave', '--user-data-dir', profile);
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /cookies and saved passwords out of the Keychain.*--test-profile-without-keychain/);
  assert.equal(existsSync(profile), false, 'nothing was registered');
  const accepted = run('--browser', 'brave', '--user-data-dir', profile, '--test-profile-without-keychain');
  assert.equal(accepted.status, 0, accepted.stderr);
  assert.match(accepted.stdout, /--use-mock-keychain/);
  assert.equal(run('--browser', 'brave', '--user-data-dir', profile, '--uninstall').status, 0, 'uninstall needs no opt-in');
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

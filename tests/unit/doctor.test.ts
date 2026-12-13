// Run doctor against isolated registrations and a miniature checkout. Probe injection
// exercises the complete success path without opening a socket or launching a browser.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { nativeHostsDir } from '../../scripts/platform.mjs';

const root = join(import.meta.dirname, '..', '..');
const base = mkdtempSync(join(tmpdir(), 'overtake-doctor-'));
after(() => rmSync(base, { recursive: true, force: true }));

// Brave on macOS reads Google Chrome's folder, so tests that need two separate registrations
// use Chromium there, and tests of a Brave registration without Chrome run on Linux only.
const mac = platform() === 'darwin';
const second = mac ? { key: 'chromium', name: 'Chromium' } : { key: 'brave', name: 'Brave' };
const linuxOnly = { skip: mac && 'Brave registers in Google Chrome\'s folder on macOS' };

function fixture() {
  const home = mkdtempSync(join(base, 'home-'));
  const checkout = join(home, 'checkout');
  mkdirSync(join(checkout, 'scripts'), { recursive: true });
  for (const file of ['doctor.ts', 'platform.mjs', 'shell-quote.mjs']) copyFileSync(join(root, 'scripts', file), join(checkout, 'scripts', file));
  for (const dir of ['bridge', 'mcp', 'node_modules']) symlinkSync(join(root, dir), join(checkout, dir), 'dir');
  mkdirSync(join(checkout, 'dist', 'extension'), { recursive: true });
  writeFileSync(join(checkout, 'dist', 'extension', 'manifest.json'), '{}');
  const executable = join(home, 'browser');
  writeFileSync(executable, '#!/bin/sh\nprintf "Google Chrome 125.0.0.0\\n"\n');
  chmodSync(executable, 0o700);
  const env = {
    ...process.env, HOME: home, OVERTAKE_HOME: join(home, 'state'), XDG_CONFIG_HOME: '', CHROME_CONFIG_HOME: '',
    CHROME_PATH: join(home, 'missing-chrome'), BRAVE_PATH: join(home, 'missing-brave'),
    EDGE_PATH: join(home, 'missing-edge'), CHROMIUM_PATH: join(home, 'missing-chromium'),
  };
  const register = (browser: string, content = JSON.stringify({ path: executable })) => {
    const dir = nativeHostsDir(platform(), home, {}, browser);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'dev.overtake.broker.json'), content);
  };
  const doctor = join(checkout, 'scripts', 'doctor.ts');
  const run = () => {
    const result = spawnSync(process.execPath, [doctor], { env, encoding: 'utf8', timeout: 15_000 });
    assert.equal(result.status, 1, `${result.stderr}\n${result.error ?? ''}`);
    assert.match(result.stdout, /FAIL  access token/);
    return result.stdout;
  };
  const ready = () => {
    mkdirSync(env.OVERTAKE_HOME, { recursive: true });
    writeFileSync(join(env.OVERTAKE_HOME, 'token'), 'a'.repeat(64), { mode: 0o600 });
  };
  const probe = (browser = { key: 'brave', name: 'Brave' }, args: string[] = [], connected = true) => {
    const code = `import { runDoctor } from ${JSON.stringify(pathToFileURL(doctor).href)};
      process.exitCode = await runDoctor({ args: ${JSON.stringify(args)}, probe: async () => {
        console.log('probe called');
        return ${connected ? "{ ok: true, version: 'test'," : "{ ok: false, reason: 'Extension not ready',"} browser: ${JSON.stringify(browser)} };
      } });`;
    const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], { env, encoding: 'utf8', timeout: 15_000 });
    assert.equal(result.error, undefined, result.stderr);
    return result;
  };
  return { home, executable, env, register, run, ready, probe, doctor };
}

test('doctor reports missing executable and registration for each browser', () => {
  const { run } = fixture();
  const output = run();
  for (const name of ['Google Chrome', 'Brave', 'Microsoft Edge', 'Chromium']) {
    assert.ok(output.includes(`note  ${name} executable: not found`));
  }
  for (const name of ['Chrome', 'Brave', 'Microsoft Edge', 'Chromium']) {
    assert.ok(output.includes(`note  broker registered with ${name}: not installed`));
  }
  assert.match(output, /FAIL  Google Chrome/);
  assert.match(output, /FAIL  broker registered with Chrome/);
});

test('doctor accepts Brave registration and executable without requiring Chrome', () => {
  const { executable, env, register, run } = fixture();
  env.BRAVE_PATH = executable;
  register('brave');
  const output = run();
  assert.ok(output.includes(`ok    Brave executable: ${executable}`));
  assert.match(output, /ok    broker registered with Brave/);
  assert.doesNotMatch(output, /FAIL  (Google Chrome|broker registered)/);
});

test('doctor reports every installed browser and preserves the Chrome version check', () => {
  const { executable, env, register, run } = fixture();
  env.CHROME_PATH = env.BRAVE_PATH = env.EDGE_PATH = env.CHROMIUM_PATH = executable;
  for (const name of ['chrome', 'brave', 'edge', 'chromium']) register(name);
  const output = run();
  for (const name of ['Google Chrome', 'Brave', 'Microsoft Edge', 'Chromium']) {
    assert.ok(output.includes(`ok    ${name} executable: ${executable}`));
  }
  for (const name of ['Chrome', 'Brave', 'Microsoft Edge', 'Chromium']) {
    assert.ok(output.includes(`ok    broker registered with ${name}`));
  }
  assert.match(output, /ok    Google Chrome: 125\.0\.0\.0 \(CHROME_PATH:/);
});

test('doctor still rejects malformed manifests, missing launchers and old Chrome', () => {
  const { executable, env, register, run } = fixture();
  writeFileSync(executable, '#!/bin/sh\nprintf "Google Chrome 124.0.0.0\\n"\n');
  env.CHROME_PATH = executable;
  register('chrome', '{bad json');
  register(second.key, JSON.stringify({ path: join(base, 'missing-launcher') }));
  register('edge', JSON.stringify({ path: 42 }));
  const output = run();
  assert.match(output, /FAIL  Google Chrome 124\.0\.0\.0/);
  assert.match(output, /FAIL  broker registered with Chrome/);
  assert.match(output, new RegExp(`FAIL  broker registered with ${second.name}\n.*registered broker .*missing`));
  assert.match(output, /FAIL  broker registered with Microsoft Edge/);
  assert.match(output, new RegExp(`install:host -- --browser ${second.key}`));
});

test('doctor probes Brave when an installed but unregistered Chrome is old or unreadable', linuxOnly, () => {
  const { home, executable, env, register, ready, probe } = fixture();
  ready();
  env.BRAVE_PATH = executable;
  env.CHROME_PATH = join(home, 'old-chrome');
  register('brave');
  for (const output of ['Google Chrome 124.0.0.0', 'unreadable']) {
    writeFileSync(env.CHROME_PATH, `#!/bin/sh\nprintf '${output}\\n'\n`, { mode: 0o700 });
    const result = probe();
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.match(result.stdout, /note  Google Chrome: (124\.0\.0\.0|version unreadable); not registered/);
    assert.match(result.stdout, /probe called/);
    assert.match(result.stdout, /ok    served by: Brave \(brave\)/);
    assert.doesNotMatch(result.stdout, /FAIL/);
  }
});

test('doctor validates a browser reported by the broker even when it is not registered', linuxOnly, () => {
  const { home, executable, env, register, ready, probe } = fixture();
  ready();
  env.BRAVE_PATH = executable;
  env.CHROME_PATH = join(home, 'old-chrome');
  writeFileSync(env.CHROME_PATH, '#!/bin/sh\nprintf "Google Chrome 124.0.0.0\\n"\n', { mode: 0o700 });
  register('brave');
  const result = probe({ key: 'chrome', name: 'Google Chrome' });
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /ok    served by: Google Chrome \(chrome\)/);
  assert.match(result.stdout, /FAIL  Google Chrome 124\.0\.0\.0/);
});

test('doctor identifies the broker even when the extension is not ready', () => {
  const { executable, env, register, ready, probe } = fixture();
  ready();
  env.BRAVE_PATH = executable;
  register('brave');
  const result = probe({ key: 'brave', name: 'Brave' }, [], false);
  assert.equal(result.status, 1, result.stdout + result.stderr);
  assert.match(result.stdout, /FAIL  extension: Extension not ready/);
  assert.match(result.stdout, /ok    served by: Brave \(brave\)/);
});

test('doctor succeeds for Chrome alone with the existing labels and the served by line', () => {
  const { executable, env, register, ready, probe } = fixture();
  ready();
  env.CHROME_PATH = executable;
  register('chrome');
  const result = probe({ key: 'chrome', name: 'Google Chrome' });
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.ok(result.stdout.includes(`ok    Google Chrome: 125.0.0.0 (CHROME_PATH: ${executable})`));
  assert.match(result.stdout, /ok    broker registered with Chrome\nnote  broker registered with Brave: not installed/);
  assert.match(result.stdout, /ok    extension connected: version test\nok    served by: Google Chrome \(chrome\)/);
  assert.match(result.stdout, /\nAll set\. Register the MCP server/);
  assert.doesNotMatch(result.stdout, /FAIL|warn  Overtake|note  Google Chrome:/);
});

test('doctor warns about multiple registrations and validates every registered browser', () => {
  const { executable, env, register, ready, probe } = fixture();
  ready();
  env.CHROME_PATH = executable;
  if (mac) env.CHROMIUM_PATH = executable;
  else env.BRAVE_PATH = executable;
  register('chrome');
  register(second.key);
  const result = probe(second);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, new RegExp(`warn  Overtake is registered with Google Chrome, ${second.name}\\. Only the first browser started serves agents`));
  assert.match(result.stdout, /node scripts\/install.mjs --uninstall --browser chrome/);
  assert.match(result.stdout, new RegExp(`node scripts/install.mjs --uninstall --browser ${second.key}`));
  writeFileSync(executable, '#!/bin/sh\nprintf "124.0.0.0\\n"\n');
  const old = probe(second);
  assert.equal(old.status, 1, old.stdout + old.stderr);
  assert.match(old.stdout, new RegExp(`FAIL  ${second.name} 124\\.0\\.0\\.0`));
});

test('doctor on macOS treats Chrome\'s folder as Brave\'s registration too, without a warning', { skip: !mac && 'macOS only' }, () => {
  const { executable, env, register, ready, probe } = fixture();
  ready();
  env.CHROME_PATH = env.BRAVE_PATH = executable;
  register('brave');
  const result = probe();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ok    broker registered with Chrome\nok    broker registered with Brave/);
  assert.doesNotMatch(result.stdout, /warn  Overtake|FAIL/);
});

test('doctor host-dir accepts a custom manifest without any known browser executable', () => {
  const { home, executable, ready, probe } = fixture();
  ready();
  const hosts = join(home, "custom browser's hosts");
  mkdirSync(hosts);
  const manifest = join(hosts, 'dev.overtake.broker.json');
  writeFileSync(manifest, JSON.stringify({ path: executable }));
  const result = probe({ key: 'unknown', name: 'custom-browser' }, ['--host-dir', hosts]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout, /ok    broker registered with custom host directory/);
  assert.match(result.stdout, /ok    served by: custom-browser \(unknown\)/);
  assert.doesNotMatch(result.stdout, /FAIL/);
  for (const content of ['{bad json', JSON.stringify({ path: join(home, 'missing-launcher') })]) {
    writeFileSync(manifest, content);
    const bad = probe({ key: 'unknown', name: 'custom-browser' }, ['--host-dir', hosts]);
    assert.equal(bad.status, 1, bad.stdout + bad.stderr);
    assert.match(bad.stdout, /FAIL  broker registered with custom host directory/);
    assert.match(bad.stdout, /install:host -- --host-dir/);
  }
  rmSync(manifest);
  const missing = probe({ key: 'unknown', name: 'custom-browser' }, ['--host-dir', hosts]);
  assert.equal(missing.status, 1, missing.stdout + missing.stderr);
  assert.match(missing.stdout, /FAIL  broker registered in custom host directory/);
});

test('doctor reads --host-dir=DIR as --host-dir DIR, and refuses options it does not know', () => {
  const { home, executable, env, register, ready, probe } = fixture();
  ready();
  env.CHROME_PATH = executable;
  register('chrome'); // a working default registration must not stand in for the requested one
  const missing = join(home, 'missing hosts');
  for (const args of [['--host-dir', missing], [`--host-dir=${missing}`]]) {
    const r = probe({ key: 'chrome', name: 'Google Chrome' }, args);
    assert.equal(r.status, 1, args.join(' ') + r.stdout);
    assert.match(r.stdout, /FAIL  broker registered in custom host directory/);
  }
  for (const args of [['--hostdir', missing], ['--wait', 'soon'], ['extra']]) {
    const r = probe({ key: 'chrome', name: 'Google Chrome' }, args);
    assert.equal(r.status, 1, args.join(' '));
    assert.match(r.stderr, /Unknown option|--wait takes a number/);
    assert.doesNotMatch(r.stdout, /probe called/);
  }
  // A bare --wait keeps its old meaning, and with the extension connected it returns at once.
  const waited = probe({ key: 'chrome', name: 'Google Chrome' }, ['--wait']);
  assert.equal(waited.status, 0, waited.stdout + waited.stderr);
});

test('doctor rejects host-dir without a value', () => {
  const { doctor, env } = fixture();
  for (const args of [['--host-dir'], ['--host-dir', '--wait', '1']]) {
    const result = spawnSync(process.execPath, [doctor, ...args], { env, encoding: 'utf8', timeout: 15_000 });
    assert.equal(result.status, 1);
    assert.match(result.stderr, /--host-dir requires a value/);
  }
});

test('doctor goes by the launcher: a development install with a release left behind is a development install', () => {
  const { env, run } = fixture();
  const state = env.OVERTAKE_HOME;
  mkdirSync(join(state, 'versions', '0.2.0'), { recursive: true });
  symlinkSync(join('versions', '0.2.0'), join(state, 'current'));
  mkdirSync(join(state, 'bin'), { recursive: true });
  writeFileSync(join(state, 'bin', 'overtake-broker'), `#!/bin/sh\nexec node '${join(state, 'bin', 'broker.mjs')}' "$@"\n`);
  const output = run();
  assert.match(output, /ok    extension built/);
  assert.doesNotMatch(output, /installed release/);
});

test('doctor passes on what the updater last reported when an update failed', () => {
  const { env, run } = fixture();
  const state = env.OVERTAKE_HOME;
  mkdirSync(join(state, 'versions', '0.2.0'), { recursive: true });
  symlinkSync(join('versions', '0.2.0'), join(state, 'current'));
  mkdirSync(join(state, 'extension'), { recursive: true });
  writeFileSync(join(state, 'extension', 'manifest.json'), '{}');
  mkdirSync(join(state, 'bin'), { recursive: true });
  writeFileSync(join(state, 'bin', 'overtake-broker'), `#!/bin/sh\nexec node '${join(state, 'current', 'broker.mjs')}' "$@"\n`);
  writeFileSync(join(state, 'update.json'), JSON.stringify({ status: 'failed', message: 'Update failed verification: certificate chain' }));
  const output = run();
  assert.match(output, /note  updates: Update failed verification: certificate chain\. If verification keeps failing, update by hand/);
});

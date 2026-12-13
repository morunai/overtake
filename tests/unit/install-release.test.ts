// The installer's release layout (docs/auto-update.md), from a copy of this checkout into a
// temporary home and user directory: versions/<v>, current, the stable extension folder, the
// launcher and .mcp.json, owner-only, and the bundled broker and MCP server start.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { OVERTAKE_VERSION } from '../../shared/version.ts';

const root = join(import.meta.dirname, '..', '..');
// Short names: the broker's socket path must fit macOS's 104-byte limit under the runner's tmpdir.
const base = mkdtempSync(join(tmpdir(), 'o r-'));
after(() => rmSync(base, { recursive: true, force: true }));

function checkout() {
  // The installer names the checkout by its real path (macOS: /private/var/...).
  const fixture = realpathSync(mkdtempSync(join(base, 'c-')));
  for (const dir of ['scripts', 'keys']) mkdirSync(join(fixture, dir));
  for (const file of ['install.mjs', 'platform.mjs', 'shell-quote.mjs', 'release-files.mjs', 'build.mjs']) copyFileSync(join(root, 'scripts', file), join(fixture, 'scripts', file));
  copyFileSync(join(root, 'keys', 'extension-id.txt'), join(fixture, 'keys', 'extension-id.txt'));
  copyFileSync(join(root, 'package.json'), join(fixture, 'package.json'));
  for (const dir of ['bridge', 'mcp', 'shared', 'extension', 'node_modules']) symlinkSync(join(root, dir), join(fixture, dir), 'dir');
  const env = {
    ...process.env, HOME: join(fixture, 'user'), XDG_CONFIG_HOME: '', CHROME_CONFIG_HOME: '',
    CHROME_PATH: join(fixture, 'no-chrome'), BRAVE_PATH: join(fixture, 'no-brave'), EDGE_PATH: join(fixture, 'no-edge'), CHROMIUM_PATH: join(fixture, 'no-chromium'),
  };
  const home = join(fixture, 's');
  const run = (...args: string[]) => spawnSync(process.execPath, [join(fixture, 'scripts', 'install.mjs'), '--home', home, ...args], { env, encoding: 'utf8', timeout: 120_000 });
  return { fixture, home, run };
}

const mode = (p: string) => statSync(p).mode & 0o777;

test('the default install builds this checkout as a release under versions/, owner-only, and switches to it', async () => {
  const { fixture, home, run } = checkout();
  // An install from before 0.2.0 left the broker in bin/.
  mkdirSync(join(home, 'bin'), { recursive: true });
  writeFileSync(join(home, 'bin', 'broker.mjs'), '// 0.1.0');

  const first = run();
  assert.equal(first.status, 0, first.stderr);
  const v = OVERTAKE_VERSION;
  assert.equal(readlinkSync(join(home, 'current')), join('versions', v));
  for (const f of ['broker.mjs', 'mcp/server.mjs', 'mcp/run-worker.mjs', 'mcp/recording-player.html', 'extension/manifest.json', 'manifest.json']) {
    assert.ok(existsSync(join(home, 'versions', v, f)), f);
    assert.equal(mode(join(home, 'versions', v, f)), 0o600, f);
  }
  for (const d of ['', 'versions', `versions/${v}`, `versions/${v}/mcp`, 'extension']) assert.equal(mode(join(home, d)), 0o700, d || 'home');
  assert.equal(JSON.parse(readFileSync(join(home, 'extension', 'manifest.json'), 'utf8')).version, v);
  assert.deepEqual(JSON.parse(readFileSync(join(home, 'extension', 'release.json'), 'utf8')), { version: v });
  assert.equal(mode(join(home, 'extension', 'background.js')), 0o600);
  assert.equal(existsSync(join(home, 'bin', 'broker.mjs')), false, 'the old broker is gone');

  const launcher = readFileSync(join(home, 'bin', 'overtake-broker'), 'utf8');
  assert.ok(launcher.includes(join(home, 'current', 'broker.mjs')), launcher);
  const mcp = JSON.parse(readFileSync(join(fixture, '.mcp.json'), 'utf8')).mcpServers.overtake;
  assert.deepEqual(mcp.args, [join(home, 'current', 'mcp', 'server.mjs')]);
  assert.deepEqual(mcp.env, { OVERTAKE_HOME: home });

  assert.match(first.stdout, new RegExp(`Overtake ${v.replaceAll('.', '\\.')} installed`));
  assert.ok(first.stdout.includes(`  extension dir: ${join(home, 'extension')}`), first.stdout);
  assert.match(first.stdout, /One-time step for this layout/);
  assert.match(first.stdout, /auto-update  : on/);
  assert.ok(first.stdout.includes('  1. chrome://extensions → Developer mode → "Load unpacked"'));
  assert.equal(existsSync(join(fixture, 'dist')), false, 'the checkout build is left alone');

  // The installed broker starts from current/ and knows it is an installed release.
  const broker = spawnSync(join(home, 'bin', 'overtake-broker'), [], { input: '', encoding: 'utf8', timeout: 15_000 });
  assert.equal(broker.status, 0, `${broker.stderr}\n${readFileSync(join(home, 'logs', 'broker.stderr.log'), 'utf8')}`);
  assert.match(readFileSync(join(home, 'logs', 'broker.log'), 'utf8'), new RegExp(`version ${v.replaceAll('.', '\\.')} updates auto`));
  // The bundled MCP server loads and exits with its client.
  const server = spawnSync(process.execPath, [join(home, 'current', 'mcp', 'server.mjs')], { input: '', encoding: 'utf8', timeout: 15_000, env: { ...process.env, OVERTAKE_HOME: home } });
  assert.equal(server.status, 0, server.stderr);

  // Again, while an update switch is waiting for confirmation: the install supersedes it, so
  // its watchdog stands down. The same layout, no migration note, and the off switch is reported.
  const { saveState, loadState } = await import('../../bridge/updater.ts');
  saveState(home, { lastCheck: null, bad: [], pending: null, status: 'switching', message: null, switch: { from: '0.0.1', to: v, at: Date.now(), phase: 'switched' } });
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ autoUpdate: false }));
  const again = run();
  assert.equal(loadState(home).switch?.phase, 'superseded');
  assert.equal(again.status, 0, again.stderr);
  assert.doesNotMatch(again.stdout, /One-time step/);
  assert.match(again.stdout, /auto-update  : off/);
  assert.equal(readlinkSync(join(home, 'current')), join('versions', v));
});

test('--dev keeps the development layout: the broker in bin/, the checkout\'s extension and MCP server', () => {
  const { fixture, home, run } = checkout();
  const r = run('--dev', '--skip-build');
  assert.equal(r.status, 0, r.stderr);
  assert.equal(existsSync(join(home, 'current')), false);
  assert.ok(existsSync(join(home, 'bin', 'broker.mjs')));
  assert.ok(readFileSync(join(home, 'bin', 'overtake-broker'), 'utf8').includes(join(home, 'bin', 'broker.mjs')));
  assert.deepEqual(JSON.parse(readFileSync(join(fixture, '.mcp.json'), 'utf8')).mcpServers.overtake.args, [join(fixture, 'mcp', 'server.ts')]);
  assert.ok(r.stdout.includes(`  extension dir: ${join(fixture, 'dist', 'extension')}`));
  const broker = spawnSync(join(home, 'bin', 'overtake-broker'), [], { input: '', encoding: 'utf8', timeout: 15_000 });
  assert.equal(broker.status, 0, broker.stderr);
  assert.match(readFileSync(join(home, 'logs', 'broker.log'), 'utf8'), /updates dev/);
});

test('the installed broker confirms an update when the new extension connects, and its watchdog rolls a failed one back', async () => {
  const { home, run } = checkout();
  // Off: these brokers must make no request at all.
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ autoUpdate: false, gnomeFocusGuard: false }));
  const r = run();
  assert.equal(r.status, 0, r.stderr);
  const v = OVERTAKE_VERSION;
  const { writeVersion, activate } = await import('../../bridge/layout.ts');
  const { releaseFiles } = await import('./release-fixture.ts');
  const { loadState, saveState } = await import('../../bridge/updater.ts');
  const { NativeReader, encodeNative } = await import('../../bridge/native-io.ts');

  // The real broker of this release, started by the launcher as Chrome would, right after a
  // switch to it: the extension of the same version connects, so the update is confirmed.
  saveState(home, { lastCheck: null, bad: [], pending: null, status: 'switching', message: null, switch: { from: '0.0.1', to: v, at: Date.now(), phase: 'switched' } });
  const { spawn } = await import('node:child_process');
  const broker = spawn(join(home, 'bin', 'overtake-broker'), ['chrome-extension://test/'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const messages: { t: string; state?: { mode: string; status: string } }[] = [];
  const reader = new NativeReader((m) => messages.push(m as never));
  broker.stdout!.on('data', (c: Buffer) => reader.push(c));
  for (let i = 0; i < 100 && !existsSync(join(home, 'run', 'broker.sock')); i++) await new Promise((res) => setTimeout(res, 50));
  broker.stdin!.write(encodeNative({ t: 'ready', extensionVersion: v, protocol: 1, layout: 'release' }));
  for (let i = 0; i < 100 && loadState(home).switch?.phase !== 'applied'; i++) await new Promise((res) => setTimeout(res, 50));
  assert.equal(loadState(home).switch?.phase, 'applied');
  assert.equal(loadState(home).status, 'updated');
  const update = messages.find((m) => m.t === 'update');
  assert.equal(update?.state?.mode, 'off', 'the installed broker knows it is a release; settings turn checks off');
  broker.stdin!.end();
  await new Promise((res) => broker.once('exit', res));

  // A switch to a version that never comes up: the watchdog, run from this version's own
  // broker.mjs (as the updater starts it), switches back after the time limit.
  writeVersion(home, '99.0.0', releaseFiles('99.0.0'));
  activate(home, '99.0.0');
  assert.equal(readlinkSync(join(home, 'current')), join('versions', '99.0.0'));
  saveState(home, { lastCheck: null, bad: [], pending: null, status: 'switching', message: null, switch: { from: v, to: '99.0.0', at: Date.now() - 61_000, phase: 'switched' } });
  // Started the way the updater starts it: detached, and only trusted once it says it runs.
  const { spawnWatchdog } = await import('../../bridge/updater.ts');
  await spawnWatchdog(home, join(home, 'versions', v, 'broker.mjs'));
  for (let i = 0; i < 100 && !/watchdog done/.test(readFileSync(join(home, 'logs', 'broker.log'), 'utf8')); i++) await new Promise((res) => setTimeout(res, 50));
  assert.equal(readlinkSync(join(home, 'current')), join('versions', v));
  assert.equal(JSON.parse(readFileSync(join(home, 'extension', 'manifest.json'), 'utf8')).version, v);
  assert.deepEqual(loadState(home).bad, ['99.0.0']);
  assert.equal(existsSync(join(home, 'versions', '99.0.0')), false);
  assert.match(readFileSync(join(home, 'logs', 'broker.log'), 'utf8'), /watchdog done: rolled-back/);
});

test('an install into a home that holds folders Overtake did not make is refused, and they stay', () => {
  const { home, run } = checkout();
  // Say --home "$PWD" from a checkout: its extension/ source folder must survive.
  mkdirSync(join(home, 'extension'), { recursive: true });
  writeFileSync(join(home, 'extension', 'manifest.json'), '{"source": true}');
  const r = run();
  assert.notEqual(r.status, 0);
  assert.match(r.stderr, /Refusing to replace .*extension: Overtake did not create it/);
  assert.equal(readFileSync(join(home, 'extension', 'manifest.json'), 'utf8'), '{"source": true}');
  assert.equal(existsSync(join(home, 'versions')), false);
});

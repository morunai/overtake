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
import { PROTOCOL_VERSION } from '../../shared/protocol.ts';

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
  // Runs the installer as if by another Node version.
  const runOn = (version: string, ...args: string[]) => {
    const fake = `data:text/javascript,${encodeURIComponent(`Object.defineProperty(process, 'versions', { value: { ...process.versions, node: '${version}' } })`)}`;
    return spawnSync(process.execPath, ['--import', fake, join(fixture, 'scripts', 'install.mjs'), '--home', home, ...args], { env, encoding: 'utf8', timeout: 120_000 });
  };
  return { fixture, home, run, runOn };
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
  for (const f of ['broker.mjs', 'mcp/server.mjs', 'mcp/server-main.mjs', 'mcp/run-worker.mjs', 'mcp/recording-player.html', 'bin/recover.mjs', 'extension/manifest.json', 'manifest.json']) {
    assert.ok(existsSync(join(home, 'versions', v, f)), f);
    assert.equal(mode(join(home, 'versions', v, f)), 0o600, f);
  }
  const shipped = readFileSync(new URL('../../bridge/recover.mjs', import.meta.url));
  assert.ok(readFileSync(join(home, 'versions', v, 'bin', 'recover.mjs')).equals(shipped), 'the release carries bridge/recover.mjs byte for byte');
  assert.ok(readFileSync(join(home, 'bin', 'recover.mjs')).equals(shipped), 'the installed script is bridge/recover.mjs byte for byte');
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
  // Files under a version number that was confirmed before are not confirmed by that.
  saveState(home, { lastCheck: null, bad: [], failures: {}, highestSeen: null, declines: 0, retryAt: null, pending: null, status: 'switching', message: null, confirmed: v, switch: { from: '0.0.1', to: v, at: Date.now(), phase: 'switched' } });
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ autoUpdate: false }));
  const again = run();
  assert.equal(loadState(home).switch?.phase, 'superseded');
  assert.equal(loadState(home).confirmed, null);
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
  saveState(home, { lastCheck: null, bad: [], failures: {}, highestSeen: null, declines: 0, retryAt: null, pending: null, status: 'switching', message: null, switch: { from: '0.0.1', to: v, at: Date.now(), phase: 'switched' } });
  const { spawn } = await import('node:child_process');
  const broker = spawn(join(home, 'bin', 'overtake-broker'), ['chrome-extension://test/'], { stdio: ['pipe', 'pipe', 'inherit'] });
  const messages: { t: string; state?: { mode: string; status: string } }[] = [];
  const reader = new NativeReader((m) => messages.push(m as never));
  broker.stdout!.on('data', (c: Buffer) => reader.push(c));
  for (let i = 0; i < 100 && !existsSync(join(home, 'run', 'broker.sock')); i++) await new Promise((res) => setTimeout(res, 50));
  broker.stdin!.write(encodeNative({ t: 'ready', extensionVersion: v, protocol: PROTOCOL_VERSION, layout: 'release' }));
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
  saveState(home, { lastCheck: null, bad: [], failures: {}, highestSeen: null, declines: 0, retryAt: null, pending: null, status: 'switching', message: null, switch: { from: v, to: '99.0.0', at: Date.now() - 61_000, phase: 'switched' } });
  // Started the way the updater starts it: detached, and only trusted once it says it runs.
  const { spawnWatchdog } = await import('../../bridge/updater.ts');
  await spawnWatchdog(home, join(home, 'versions', v, 'broker.mjs'));
  for (let i = 0; i < 100 && !/watchdog done/.test(readFileSync(join(home, 'logs', 'broker.log'), 'utf8')); i++) await new Promise((res) => setTimeout(res, 50));
  assert.equal(readlinkSync(join(home, 'current')), join('versions', v));
  assert.equal(JSON.parse(readFileSync(join(home, 'extension', 'manifest.json'), 'utf8')).version, v);
  assert.deepEqual(loadState(home).failures, { '99.0.0': 1 });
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

test('the launcher undoes a switch that was never confirmed once its window is long over, before it starts a broker', async () => {
  const { home, run } = checkout();
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ autoUpdate: false, gnomeFocusGuard: false }));
  assert.equal(run().status, 0);
  const v = OVERTAKE_VERSION;
  const { writeVersion, activate } = await import('../../bridge/layout.ts');
  const { releaseFiles } = await import('./release-fixture.ts');
  const { loadState, saveState } = await import('../../bridge/updater.ts');
  writeVersion(home, '99.0.0', releaseFiles('99.0.0'));
  activate(home, '99.0.0');
  const record = (at: number) => saveState(home, { ...loadState(home), status: 'switching', switch: { from: v, to: '99.0.0', at, phase: 'switched' } });
  // Within the window: left to the watchdog, the launcher changes nothing.
  record(Date.now() - 30_000);
  spawnSync(join(home, 'bin', 'overtake-broker'), [], { input: '', encoding: 'utf8', timeout: 20_000 });
  assert.equal(readlinkSync(join(home, 'current')), join('versions', '99.0.0'));
  // Long over and no watchdog left (it died, the machine slept): the launcher rolls back first.
  record(Date.now() - 300_000);
  const r = spawnSync(join(home, 'bin', 'overtake-broker'), [], { input: '', encoding: 'utf8', timeout: 40_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readlinkSync(join(home, 'current')), join('versions', v));
  assert.equal(JSON.parse(readFileSync(join(home, 'extension', 'manifest.json'), 'utf8')).version, v);
  assert.equal(loadState(home).switch?.phase, 'rolled-back');
  assert.deepEqual(loadState(home).failures, { '99.0.0': 1 });
});

test('right after a switch the new broker waits for the old one to free the socket, and honours its manifest\'s protocol minimum', async () => {
  const { home, run } = checkout();
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ autoUpdate: false, gnomeFocusGuard: false }));
  assert.equal(run().status, 0);
  const v = OVERTAKE_VERSION;
  const { loadState, saveState } = await import('../../bridge/updater.ts');
  const net = await import('node:net');
  const { spawn } = await import('node:child_process');
  // The manifest raises the lowest protocol above the broker's own default (as a security
  // release could). The default already drops the one before, so only a minimum above the
  // current protocol shows that the manifest is read.
  const raised = PROTOCOL_VERSION + 1;
  const manifestPath = join(home, 'versions', v, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
  writeFileSync(manifestPath, JSON.stringify({ ...manifest, protocol: { min: raised, max: raised } }));
  saveState(home, { ...loadState(home), status: 'switching', switch: { from: '0.0.1', to: v, at: Date.now(), phase: 'switched' } });
  // The old broker still holds the socket for a moment.
  mkdirSync(join(home, 'run'), { recursive: true });
  const sock = join(home, 'run', 'broker.sock');
  const old = net.createServer((c) => c.destroy());
  await new Promise<void>((r) => old.listen(sock, () => r()));
  const broker = spawn(join(home, 'bin', 'overtake-broker'), [], { stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    await new Promise((r) => setTimeout(r, 1500));
    await new Promise<void>((r) => old.close(() => r()));
    const log = () => { try { return readFileSync(join(home, 'logs', 'broker.log'), 'utf8'); } catch { return ''; } };
    // Generous: the unit suite runs files in parallel, and a loaded machine starts Node slowly.
    for (let i = 0; i < 300 && !/listening on|another broker/.test(log()); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(log(), /listening on/);
    assert.doesNotMatch(log(), /another broker already owns/);
    // A client speaking the current protocol is refused.
    const token = readFileSync(join(home, 'token'), 'utf8').trim();
    const s = net.connect(sock);
    await new Promise((r) => s.on('connect', r));
    s.write(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, token, agentKey: 'proto_cur_x', agentName: 'p' }) + '\n');
    const reply = JSON.parse(await new Promise<string>((r) => s.once('data', (d) => r(String(d)))));
    s.destroy();
    assert.equal(reply.t, 'bye');
    assert.match(reply.error.message, new RegExp(`Protocol ${PROTOCOL_VERSION} unsupported`));
  } finally {
    broker.stdin!.end();
    await new Promise((r) => broker.once('exit', r));
  }
});

test('a new broker that cannot get the socket still confirms the switch when the new extension connects', async () => {
  const { home, run } = checkout();
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ autoUpdate: false, gnomeFocusGuard: false }));
  assert.equal(run().status, 0);
  const v = OVERTAKE_VERSION;
  const { loadState, saveState } = await import('../../bridge/updater.ts');
  const { encodeNative } = await import('../../bridge/native-io.ts');
  const net = await import('node:net');
  const { spawn } = await import('node:child_process');
  saveState(home, { ...loadState(home), status: 'switching', switch: { from: '0.0.1', to: v, at: Date.now(), phase: 'switched' } });
  mkdirSync(join(home, 'run'), { recursive: true });
  const other = net.createServer((c) => c.destroy());
  await new Promise<void>((r) => other.listen(join(home, 'run', 'broker.sock'), () => r()));
  const broker = spawn(join(home, 'bin', 'overtake-broker'), [], { stdio: ['pipe', 'ignore', 'ignore'] });
  try {
    const log = () => { try { return readFileSync(join(home, 'logs', 'broker.log'), 'utf8'); } catch { return ''; } };
    for (let i = 0; i < 200 && !/another broker already owns/.test(log()); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(log(), /another broker already owns/);
    broker.stdin!.write(encodeNative({ t: 'ready', extensionVersion: v, protocol: PROTOCOL_VERSION, layout: 'release' }));
    for (let i = 0; i < 100 && loadState(home).switch?.phase !== 'applied'; i++) await new Promise((r) => setTimeout(r, 50));
    assert.equal(loadState(home).switch?.phase, 'applied');
  } finally {
    broker.stdin!.end();
    await new Promise((r) => broker.once('exit', r));
    await new Promise<void>((r) => other.close(() => r()));
  }
});

test('after a crash mid-switch, the launcher and the broker put the extension folder back, and a polite kill stops a watchdog only between switches', async () => {
  const { home, run } = checkout();
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ autoUpdate: false, gnomeFocusGuard: false }));
  assert.equal(run().status, 0);
  const v = OVERTAKE_VERSION;
  const { renameSync } = await import('node:fs');
  const ext = join(home, 'extension');
  const crash = () => renameSync(ext, join(home, 'extension.tmp-abcdefabcdef'));
  // The launcher's recovery script. Also there: a newer copy of the same version whose removal
  // was cut short (markers kept, background.js gone), which must not be the one put back.
  crash();
  const { utimesSync } = await import('node:fs');
  const partial = join(home, 'extension.tmp-000000000000');
  mkdirSync(partial);
  writeFileSync(join(partial, 'manifest.json'), readFileSync(join(home, 'extension.tmp-abcdefabcdef', 'manifest.json')));
  writeFileSync(join(partial, 'release.json'), JSON.stringify({ version: v }) + '\n');
  const later = new Date(Date.now() + 3600_000);
  utimesSync(partial, later, later);
  let r = spawnSync(join(home, 'bin', 'overtake-broker'), [], { input: '', encoding: 'utf8', timeout: 20_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(JSON.parse(readFileSync(join(ext, 'release.json'), 'utf8')).version, v);
  assert.ok(existsSync(join(ext, 'background.js')), 'the complete copy was put back');
  rmSync(partial, { recursive: true, force: true });
  const brokerLog = () => { try { return readFileSync(join(home, 'logs', 'broker.log'), 'utf8'); } catch { return ''; } };
  assert.doesNotMatch(brokerLog(), /restored the extension folder/, 'bin/recover.mjs did it, before the broker');
  // The broker itself, started without the launcher.
  crash();
  r = spawnSync(process.execPath, [join(home, 'current', 'broker.mjs')], { input: '', encoding: 'utf8', timeout: 20_000, env: { ...process.env, OVERTAKE_HOME: home } });
  assert.equal(r.status, 0, r.stderr);
  assert.ok(existsSync(join(ext, 'manifest.json')));
  assert.match(readFileSync(join(home, 'logs', 'broker.log'), 'utf8'), /restored the extension folder/);

  // A watchdog that gets SIGTERM while it waits (as recover.mjs's spawnSync timeout sends):
  // its own handler ends it, so the signal can only take effect between event-loop turns, never
  // inside a switch; nothing is half done, and the launcher is not held up.
  const { writeVersion, activate } = await import('../../bridge/layout.ts');
  const { releaseFiles } = await import('./release-fixture.ts');
  const { loadState, saveState } = await import('../../bridge/updater.ts');
  const { spawn } = await import('node:child_process');
  writeVersion(home, '99.0.0', releaseFiles('99.0.0'));
  activate(home, '99.0.0');
  saveState(home, { ...loadState(home), status: 'switching', switch: { from: v, to: '99.0.0', at: Date.now() - 50_000, phase: 'switched' } });
  const w = spawn(process.execPath, [join(home, 'versions', v, 'broker.mjs'), '--update-watchdog'], { stdio: 'ignore', env: { ...process.env, OVERTAKE_HOME: home } });
  await new Promise((res) => setTimeout(res, 500));
  w.kill('SIGTERM');
  const [code, signal] = await new Promise<[number | null, string | null]>((res) => w.once('exit', (c, s) => res([c, s])));
  assert.deepEqual([code, signal], [1, null], 'ended by its own handler, not by the signal\'s default action');
  assert.equal(readlinkSync(join(home, 'current')), join('versions', '99.0.0'), 'not rolled back yet');
  assert.equal(JSON.parse(readFileSync(join(ext, 'release.json'), 'utf8')).version, '99.0.0', 'the extension folder is whole');
  assert.equal(loadState(home).switch?.phase, 'switched', 'the switch record stays, for the next start');
  // The next start (the record is now overdue) finishes the rollback.
  saveState(home, { ...loadState(home), switch: { from: v, to: '99.0.0', at: Date.now() - 300_000, phase: 'switched' } });
  r = spawnSync(join(home, 'bin', 'overtake-broker'), [], { input: '', encoding: 'utf8', timeout: 30_000 });
  assert.equal(r.status, 0, r.stderr);
  assert.equal(readlinkSync(join(home, 'current')), join('versions', v), 'the rollback finished');
  assert.equal(JSON.parse(readFileSync(join(ext, 'release.json'), 'utf8')).version, v);
});

test('the release\'s own broker.mjs bundle verifies a real recorded attestation with its bundled verifier', () => {
  const { home, run } = checkout();
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ autoUpdate: false }));
  assert.equal(run().status, 0);
  const broker = join(home, 'versions', OVERTAKE_VERSION, 'broker.mjs');
  const fixture = join(root, 'tests', 'fixtures', 'sigstore', 'gh-2.107.0-provenance.sigstore.json');
  const policy = (o: Record<string, string> = {}) => {
    const p = join(home, `policy-${Object.keys(o).join('-') || 'ok'}.json`);
    writeFileSync(p, JSON.stringify({
      repo: 'cli/cli', repoId: '212613049', ownerId: '59704711', workflow: '.github/workflows/deployment.yml', ref: 'refs/heads/trunk',
      subjectName: 'gh_2.107.0_linux_amd64.tar.gz', sha256: '3ff57ee1d323cf8ccb836f8fa4e59b9490aec0ebf596478e90f2ddd796bbb270', ...o,
    }));
    return p;
  };
  const ok = spawnSync(process.execPath, [broker, '--verify-attestation', fixture, policy()], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(ok.status, 0, ok.stderr);
  assert.equal(ok.stdout, 'ok\n');
  const wrong = spawnSync(process.execPath, [broker, '--verify-attestation', fixture, policy({ repo: 'morunai/overtake' })], { encoding: 'utf8', timeout: 20_000 });
  assert.equal(wrong.status, 1);
  assert.match(wrong.stderr, /FAILED WRONG_SIGNER/);
});

test('an unsupported Node: the installer stops before it changes anything, and an existing install keeps its Node', () => {
  const { fixture, home, run, runOn } = checkout();
  const refused = runOn('22.22.0');
  assert.equal(refused.status, 1, refused.stdout);
  assert.match(refused.stderr, /needs Node\.js 24 \(24\.15 or later\).*this is Node\.js 22\.22\.0/);
  assert.match(refused.stderr, /Nothing was installed or changed/);
  assert.equal(existsSync(home), false, 'no state folder');
  assert.equal(existsSync(join(fixture, 'user')), false, 'no browser registration');
  assert.equal(existsSync(join(fixture, '.mcp.json')), false, 'no MCP registration');

  assert.equal(run().status, 0);
  const launcher = join(home, 'bin', 'overtake-broker');
  writeFileSync(launcher, '#!/bin/sh\n# the good one');
  assert.equal(runOn('22.22.0').status, 1);
  assert.equal(readFileSync(launcher, 'utf8'), '#!/bin/sh\n# the good one');
  assert.equal(runOn('22.22.0', '--uninstall').status, 0, 'uninstalling still works');
});

test('an unsupported Node with --dev is only a warning', () => {
  const { home, runOn } = checkout();
  const r = runOn('22.22.0', '--dev', '--skip-build');
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stderr, /Warning: Overtake needs Node\.js 24/);
  assert.ok(existsSync(join(home, 'bin', 'overtake-broker')));
});

#!/usr/bin/env node
// Smoke test of a release tarball before it is published (.github/workflows/release.yml):
// unpacks it, starts its MCP server the way agent clients do, registers its broker.mjs as the native host of a throwaway Chrome profile, loads
// its extension in headless Chrome and waits until the extension's service worker has started
// and reported ready to that broker. Exits 0 only then.
//
//   node scripts/smoke-release.mjs <overtake-X.Y.Z.tar.gz> [--headful]
//
// Needs Google Chrome (CHROME_PATH overrides the standard location). No npm packages: the
// release's broker is self-contained.

import { spawn, spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readTarGz } from '../bridge/tar.ts';
import { chromePath, userDataDirLaunch } from './platform.mjs';
import { shellQuote } from './shell-quote.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const tarball = process.argv[2];
if (!tarball) {
  console.error('usage: node scripts/smoke-release.mjs <tarball> [--headful]');
  process.exit(2);
}
const headful = process.argv.includes('--headful');
const deadlineMs = Number(process.env.SMOKE_TIMEOUT_MS ?? 60_000);

const work = mkdtempSync(join(tmpdir(), 'ot-smoke-'));
let chrome = null;
const fail = (why) => {
  console.error(`FAILED  ${why}`);
  let log = '';
  try {
    log = readFileSync(join(work, 'home', 'logs', 'broker.log'), 'utf8');
  } catch { /* none */ }
  if (log) console.error(`broker.log:\n${log}`);
  cleanup();
  process.exit(1);
};
function cleanup() {
  try {
    chrome?.kill('SIGKILL');
  } catch { /* gone */ }
  rmSync(work, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
}

// 1. The release, as the updater would unpack it.
const files = readTarGz(readFileSync(tarball));
const release = join(work, 'release');
for (const [path, data] of files) {
  mkdirSync(dirname(join(release, path)), { recursive: true });
  writeFileSync(join(release, path), data);
}
const manifest = JSON.parse(files.get('manifest.json').toString('utf8'));
if (!files.has('bin/recover.mjs') || !manifest.files['bin/recover.mjs']) fail('the release does not carry bin/recover.mjs');
if (!files.get('bin/recover.mjs').equals(readFileSync(join(root, 'bridge', 'recover.mjs')))) fail('bin/recover.mjs in the release is not bridge/recover.mjs');
const recoverCheck = spawnSync(process.execPath, ['--check', join(release, 'bin', 'recover.mjs')]);
if (recoverCheck.status !== 0) fail(`bin/recover.mjs does not parse: ${recoverCheck.stderr}`);
const extensionId = readFileSync(join(root, 'keys', 'extension-id.txt'), 'utf8').trim();

// The MCP server, through the launcher that agent clients start: nothing rolls a release back
// when only this part is broken.
const greeting = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'smoke', version: '1' } } };
const mcp = spawn(process.execPath, [join(release, 'mcp', 'server.mjs')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, OVERTAKE_HOME: join(work, 'mcp-home') } });
const answer = await new Promise((resolve) => {
  let out = '';
  const timer = setTimeout(() => resolve(out), 15_000);
  const done = () => { clearTimeout(timer); resolve(out); };
  mcp.on('error', done).on('exit', done);
  mcp.stdout.setEncoding('utf8').on('data', (d) => { out += d; if (out.includes('\n')) done(); });
  mcp.stdin.on('error', () => {});
  mcp.stdin.write(JSON.stringify(greeting) + '\n');
});
mcp.stdin.end();
if (!answer.includes(`"serverInfo":{"name":"overtake","version":"${manifest.version}"}`)) fail(`mcp/server.mjs did not start the MCP server: ${answer.slice(0, 500) || 'no answer'}`);

// 2. Its broker as the native host of a throwaway profile, with a throwaway home.
const profile = join(work, 'profile');
const home = join(work, 'home');
mkdirSync(home, { recursive: true, mode: 0o700 });
writeFileSync(join(home, 'settings.json'), JSON.stringify({ autoUpdate: false, gnomeFocusGuard: false }));
const launcher = join(work, 'host.sh');
writeFileSync(launcher, `#!/bin/sh\nexport OVERTAKE_HOME=${shellQuote(home)}\nexec ${shellQuote(process.execPath)} ${shellQuote(join(release, 'broker.mjs'))} "$@" 2>>${shellQuote(join(work, 'broker.stderr.log'))}\n`);
chmodSync(launcher, 0o700);
const launch = userDataDirLaunch('chrome', profile);
mkdirSync(launch.hostDir, { recursive: true });
writeFileSync(join(launch.hostDir, 'dev.overtake.broker.json'), JSON.stringify({
  name: 'dev.overtake.broker', description: 'Overtake release smoke test', path: launcher, type: 'stdio', allowed_origins: [`chrome-extension://${extensionId}/`],
}));

// 3. Chrome, then the extension through CDP.
const exe = chromePath();
if (!exe || !existsSync(exe)) fail(`Google Chrome not found (${exe ?? 'no standard location'}; CHROME_PATH overrides it)`);
const args = [`--user-data-dir=${profile}`, '--remote-debugging-port=0', '--enable-unsafe-extension-debugging', '--no-first-run', '--no-default-browser-check', '--disable-search-engine-choice-screen', 'about:blank', ...launch.args];
if (!headful) args.unshift('--headless=new');
chrome = spawn(exe, args, { stdio: 'ignore', env: { ...process.env, ...launch.env } });
chrome.on('error', (e) => fail(`Chrome did not start: ${e.message}`));
const until = Date.now() + deadlineMs;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let wsUrl = null;
while (!wsUrl && Date.now() < until) {
  try {
    const [port, path] = readFileSync(join(profile, 'DevToolsActivePort'), 'utf8').split('\n');
    if (port && path) wsUrl = `ws://127.0.0.1:${port.trim()}${path.trim()}`;
  } catch { /* not yet */ }
  if (!wsUrl) await sleep(100);
}
if (!wsUrl) fail('Chrome did not open its DevTools port');
const ws = new WebSocket(wsUrl);
await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = () => reject(new Error('DevTools connection failed')); }).catch((e) => fail(e.message));
let nextId = 1;
const waiting = new Map();
ws.onmessage = (ev) => {
  const msg = JSON.parse(String(ev.data));
  const w = waiting.get(msg.id);
  if (w) { waiting.delete(msg.id); msg.error ? w.reject(new Error(msg.error.message)) : w.resolve(msg.result); }
};
const send = (method, params = {}) => new Promise((resolve, reject) => {
  const id = nextId++;
  waiting.set(id, { resolve, reject });
  ws.send(JSON.stringify({ id, method, params }));
});
const loaded = await send('Extensions.loadUnpacked', { path: join(release, 'extension') }).catch((e) => fail(`the extension did not load: ${e.message}`));
if (loaded.id !== extensionId) fail(`the extension loaded with id ${loaded.id}, not ${extensionId}`);

// 4. The worker runs and has reported ready to the release's broker.
let worker = false;
let ready = false;
while (Date.now() < until && !(worker && ready)) {
  const { targetInfos } = await send('Target.getTargets');
  worker = targetInfos.some((t) => t.type === 'service_worker' && t.url === `chrome-extension://${extensionId}/background.js`);
  try {
    ready = readFileSync(join(home, 'logs', 'broker.log'), 'utf8').includes(`extension ready ${manifest.version}`);
  } catch { /* the broker has not started */ }
  if (!(worker && ready)) await sleep(250);
}
if (!worker) fail('the extension\'s service worker is not running');
if (!ready) fail(`the extension did not report ready ${manifest.version} to the release's broker`);
ws.close();
console.log(`ok  ${tarball}: the extension's worker started and reported ready ${manifest.version} to the release's broker`);
cleanup();
process.exit(0);

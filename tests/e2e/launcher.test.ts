// The MCP launcher with a real browser: a session moves to a newer installed version only while
// its agent holds no Space and no script, recording or report is open, and what was finished
// before is still there after. The install is a throwaway home; "installing" a version writes it
// and records it as confirmed, as the broker does. tests/unit/launcher*.test.ts cover the rest
// (trial, rollback, protocol, a server that does not start, a client that goes away).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { activate, versionsInUse, writeVersion } from '../../bridge/layout.ts';
import { makeManifest } from '../../bridge/release.ts';
import { loadState, saveState } from '../../bridge/updater.ts';
import { PROTOCOL_VERSION } from '../../shared/protocol.ts';
import { OVERTAKE_VERSION } from '../../shared/version.ts';
// @ts-expect-error plain .mjs helper without type declarations
import { releaseFiles } from '../../scripts/release-files.mjs';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let built: Map<string, Buffer>;
let A: Agent;
let ext: string;
let current = OVERTAKE_VERSION;
let patch = 0;

before(async () => {
  await h.start();
  built = (await releaseFiles(join(import.meta.dirname, '..', '..'))).files;
  install(OVERTAKE_VERSION);
  A = await h.agent('launched', h.home, {}, join(h.home, 'current', 'mcp', 'server.mjs'));
  ext = await h.extensionPage('overview.html');
});
after(() => h.stop());

/** Installs this build under `version`, active and confirmed. */
function install(version: string) {
  const files = new Map(built);
  for (const f of ['mcp/server-main.mjs', 'mcp/server.mjs']) {
    const text = files.get(f)!.toString('utf8');
    assert.ok(text.includes(`OVERTAKE_VERSION = "${OVERTAKE_VERSION}"`));
    files.set(f, Buffer.from(text.replace(`OVERTAKE_VERSION = "${OVERTAKE_VERSION}"`, `OVERTAKE_VERSION = "${version}"`)));
  }
  files.delete('manifest.json');
  files.set('manifest.json', Buffer.from(JSON.stringify(makeManifest(version, { min: PROTOCOL_VERSION, max: PROTOCOL_VERSION }, files))));
  writeVersion(h.home, version, files);
  activate(h.home, version);
  saveState(h.home, { ...loadState(h.home), confirmed: version });
}
/** A newer version than any before; returns the one the session runs now. */
function update() {
  const before = current;
  current = `99.0.${++patch}`;
  install(current);
  return before;
}
const running = () => [...versionsInUse(h.home)];
const me = async () => (await A.call('spaces_list')).you as string;

async function stays(version: string, why: RegExp) {
  const r = await A.callRaw('spaces_list');
  assert.match(r.content.at(-1).text, why);
  assert.deepEqual(running(), [version]);
}
async function moves() {
  await A.call('spaces_list');
  assert.deepEqual(running(), [current]);
}

test('a Space that the agent holds, hands off or lost to the person keeps the session; closing it lets it move', async () => {
  const s = await A.call('spaces_create', { name: 'Held', url: `${SITE}/` });
  const you = await me();
  const was = update();
  await stays(was, /this agent holds a Space/);
  await A.call('browser_click', { tabId: s.tabId, target: '1,1' });
  await A.call('space_handoff', { spaceId: s.spaceId, reason: 'test' });
  assert.equal(await me(), you);
  await A.call('space_resume', { spaceId: s.spaceId });
  await h.humanAction(ext, 'takeover', s.spaceId);
  assert.equal(await me(), you);
  assert.deepEqual(running(), [was]);
  await h.humanAction(ext, 'giveback', s.spaceId);
  assert.equal((await A.call('spaces_close', { spaceId: s.spaceId })).closed, true);
  await moves();
  assert.notEqual(await me(), you);
  // The new server drives the browser.
  const n = await A.call('spaces_create', { name: 'After', url: `${SITE}/` });
  assert.match(await A.call('browser_snapshot', { tabId: n.tabId }), /button/);
  await A.call('spaces_close', { spaceId: n.spaceId });
});

test('a script that is running is not cut off, and runs once', async () => {
  const s = await A.call('spaces_create', { name: 'Script', url: `${SITE}/` });
  const run = A.call('browser_run', { tabId: s.tabId, script: `await evaluate('window.runs = (window.runs || 0) + 1'); await sleep(1500); return await evaluate('window.runs');` });
  await sleep(500);
  const was = update();
  await A.call('spaces_list');
  assert.deepEqual(running(), [was]);
  assert.equal((await run).result, 1);
  await A.call('spaces_close', { spaceId: s.spaceId });
  await moves();
});

test('a report keeps the session until it is exported; a recording that ended with the release can still be exported after', async () => {
  const s = await A.call('spaces_create', { name: 'Evidence', url: `${SITE}/` });
  await A.call('browser_report', { action: 'start', tabId: s.tabId, title: 'A bug' });
  await A.call('browser_report', { action: 'step', tabId: s.tabId, step: 'Look at the page' });
  await A.call('browser_record', { action: 'start', tabId: s.tabId });
  for (let i = 0; i < 100 && !(await A.call('browser_record', { action: 'status', tabId: s.tabId })).frames; i++) await sleep(100);
  await A.call('space_release', { spaceId: s.spaceId });
  const was = update();
  await stays(was, /a report is not exported yet/);
  const { recording, stoppedBy } = await A.call('browser_record', { action: 'stop', tabId: s.tabId });
  assert.equal(stoppedBy, 'the release of the Space');
  const report = await A.call('browser_report', { action: 'export', tabId: s.tabId });
  assert.ok(existsSync(join(report.dir, 'report.md')));
  await moves();
  const { file } = await A.call('browser_record', { action: 'export', recording });
  assert.ok(existsSync(file));
  await h.humanAction(ext, 'close', s.spaceId);
});

test('after a reload of the extension the Space is still kept for this session, so it stays and can claim it', async () => {
  const s = await A.call('spaces_create', { name: 'Reloaded', url: `${SITE}/` });
  const was = update();
  const saved = () => h.eval<any>(ext, `chrome.storage.local.get('spaceCheckpoint').then(v => v.spaceCheckpoint)`);
  for (let i = 0; i < 100 && !(await saved()).spaces.some((x: any) => x.id === s.spaceId && x.tabs[0]?.url.startsWith(SITE)); i++) await sleep(100);
  // Loading the unpacked extension again reloads it in place (chrome.runtime.reload() unloads one
  // that was loaded through DevTools).
  await h.browser.send('Extensions.loadUnpacked', { path: join(import.meta.dirname, '..', '..', 'dist', 'extension') });
  let spaces: any[] = [];
  for (let i = 0; i < 150 && spaces.find((x) => x.spaceId === s.spaceId)?.owner !== null; i++) {
    await sleep(100);
    spaces = (await A.call('spaces_list').catch(() => ({ spaces: [] }))).spaces;
  }
  assert.equal(spaces.find((x) => x.spaceId === s.spaceId)?.owner, null, 'released by the reload');
  assert.deepEqual(running(), [was]);
  assert.equal((await A.call('space_claim', { spaceId: s.spaceId })).control, 'AGENT_CONTROL');
  await A.call('spaces_close', { spaceId: s.spaceId });
  await moves();
});

/** Chrome starts again, the bridge is back, and the overview lists the saved Space `spaceId`. */
async function restarted(spaceId: number) {
  await h.launchChrome();
  ext = await h.extensionPage('overview.html');
  let ui: any;
  for (let i = 0; i < 150 && !(ui?.brokerConnected && ui.saved.length); i++) {
    await sleep(100);
    ui = await h.eval(ext, `chrome.runtime.sendMessage({ type: 'overtake:ui:get' })`);
  }
  assert.deepEqual(ui.saved.map((x: any) => x.spaceId), [spaceId]);
}

test('after Chrome quits and starts, a Space that is saved for this session keeps it, though its window was seen closing', async () => {
  const s = await A.call('spaces_create', { name: 'Saved', url: `${SITE}/` });
  const was = update();
  await h.quitChrome();
  await restarted(s.spaceId);
  await stays(was, /is still kept for it \(space_claim it/);
  assert.equal((await A.call('space_claim', { spaceId: s.spaceId })).control, 'AGENT_CONTROL');
  await A.call('spaces_close', { spaceId: s.spaceId });
  await moves();
});

test('a saved Space that the person forgets while the session is away does not keep it', async () => {
  const s = await A.call('spaces_create', { name: 'Forgotten', url: `${SITE}/` });
  const was = update();
  const saved = () => h.eval<any>(ext, `chrome.storage.local.get('spaceCheckpoint').then(v => v.spaceCheckpoint)`);
  for (let i = 0; i < 100 && !(await saved()).spaces.some((x: any) => x.id === s.spaceId && x.tabs[0]?.url.startsWith(SITE)); i++) await sleep(100);
  // A crash: the session does not see the window close.
  const gone = new Promise((r) => h.chrome.once('exit', r));
  h.chrome.kill('SIGKILL');
  await gone;
  await restarted(s.spaceId);
  assert.deepEqual(running(), [was]);
  assert.equal((await h.humanAction(ext, 'forget', s.spaceId)).ok, true);
  await moves();
});

test('when the client goes away no server is left', async () => {
  await A.close();
  for (let i = 0; i < 50 && running().length; i++) await sleep(100);
  assert.deepEqual(running(), []);
});

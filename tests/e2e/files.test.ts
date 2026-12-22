// File upload (direct input and intercepted chooser), downloads attributed to the Space,
// and popups opened by agent clicks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import type { Server } from 'node:http';
import { Harness, envPort, sleep, startSite, type Agent } from './harness.ts';

// Own server on its own port (E2E_FILES_PORT): the shared one may be an older process reused
// by another run, and this test needs the current routes (/download).
const PORT = envPort('E2E_FILES_PORT', 8766);
const SITE = `http://127.0.0.1:${PORT}`;
let server: Server;

const h = new Harness();
let A: Agent;
let spaceId: number;
let tabId: number;
let dir: string;
let fakeHome: string;

before(async () => {
  server = await startSite(PORT, 'E2E_FILES_PORT');
  await h.start();
  // Not under the Overtake home: files there are the state folder, which agents cannot read or write.
  dir = mkdtempSync(join(tmpdir(), 'overtake-files-'));
  fakeHome = mkdtempSync(join(tmpdir(), 'overtake-fakehome-'));
  mkdirSync(join(fakeHome, '.config'), { recursive: true });
  writeFileSync(join(fakeHome, '.config', 'secret'), 's');
  mkdirSync(join(dir, 'dl'), { recursive: true });
  writeFileSync(join(dir, 'a.txt'), 'alpha\n');
  writeFileSync(join(dir, 'b.txt'), 'bravo\n');
  // The harness plays the user's browser settings: downloads go to a throwaway folder,
  // never the real ~/Downloads. (Agents cannot change this; the policy denies it.)
  await h.browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: join(dir, 'dl') });
  // HOME is a throwaway folder, so the host path rules see a home with a dot-folder in it.
  A = await h.agent('files', h.home, { HOME: fakeHome });
  ({ spaceId, tabId } = await A.call('spaces_create', { name: 'files', url: `${SITE}/files.html` }));
  await A.call('browser_wait', { tabId, selector: '#choose' });
});
after(async () => {
  // First, and whatever before() got to: a server left open keeps this file running for good.
  server?.close();
  await h.stop();
  for (const d of [dir, fakeHome]) if (d) rmSync(d, { recursive: true, force: true });
});

test('upload into a visible file input', async () => {
  const r = await A.call('browser_upload', { tabId, target: '#direct', files: [join(dir, 'a.txt')] });
  assert.equal(r.via, 'input');
  await A.call('browser_wait', { tabId, text: 'a.txt:alpha' });
});

test('upload through a button that opens the file chooser (multiple files)', async () => {
  const r = await A.call('browser_upload', { tabId, target: '#choose', files: [join(dir, 'a.txt'), join(dir, 'b.txt')] });
  assert.equal(r.via, 'chooser');
  assert.equal(r.mode, 'selectMultiple');
  await A.call('browser_wait', { tabId, text: 'a.txt:alpha | b.txt:bravo' });
});

test('upload rejects relative and missing paths', async () => {
  await assert.rejects(A.call('browser_upload', { tabId, target: '#direct', files: ['a.txt'] }), /absolute/);
  await assert.rejects(A.call('browser_upload', { tabId, target: '#direct', files: [join(dir, 'nope.txt')] }), /Not a readable file/);
});

test('a download started by an agent click is listed, awaited and saved', async () => {
  const since = Date.now();
  const click = await A.call('browser_click', { tabId, target: '#download' });
  assert.equal(click.navigated, false, 'a download is not a navigation');
  const w = await A.call('browser_downloads', { spaceId, action: 'wait', sinceMs: since, timeoutMs: 15000 });
  assert.equal(w.download.state, 'complete');
  assert.match(w.download.filename, /overtake-report.*\.txt$/);
  const out = join(dir, 'saved', 'report.txt');
  const s = await A.call('browser_downloads', { spaceId, action: 'save', downloadId: w.download.downloadId, path: out });
  assert.equal(s.saved, out);
  assert.equal(readFileSync(out, 'utf8'), 'report generated for agent\n');
  const l = await A.call('browser_downloads', { spaceId, action: 'list' });
  assert.ok(l.downloads.some((d: { downloadId: number }) => d.downloadId === w.download.downloadId));
});

test('a tab opened only for a download says it closed itself, not that the user closed it', async () => {
  const sinceMs = Date.now();
  // The server answers late (an export it builds first), so the new tab is listed before
  // Chrome closes it for the download.
  const click = await A.call('browser_click', { tabId, target: '#download-tab' });
  assert.equal(click.popups?.length, 1, JSON.stringify(click));
  const popup = click.popups[0].tabId;
  const w = await A.call('browser_downloads', { spaceId, action: 'wait', sinceMs, timeoutMs: 15000 });
  assert.match(w.download.url, /\/download\?name=tab/);
  assert.equal(w.download.state, 'complete');
  const deadline = Date.now() + 5000;
  const open = async () => (await A.call('browser_tabs', { action: 'list', spaceId })).tabs.some((t: { tabId: number }) => t.tabId === popup);
  while ((await open()) && Date.now() < deadline) await sleep(50);
  await assert.rejects(A.call('browser_wait', { tabId: popup, load: true, timeoutMs: 1000 }), (e: Error & { code?: string }) => {
    assert.equal(e.code, 'TAB_CLOSED', e.message);
    assert.match(e.message, /closed itself after its page started a download/);
    assert.match(e.message, /browser_downloads/);
    return true;
  });
});

test('a tab that showed a page and was closed by the user is not blamed on a download of the same URL', async () => {
  await A.call('browser_evaluate', { tabId, expression: `(() => {
    for (const id of ['show-tab', 'save-shown']) document.getElementById(id)?.remove();
    const show = Object.assign(document.createElement('a'), { id: 'show-tab', href: '/files.html?shown=1', target: '_blank', textContent: 'Show' });
    const save = Object.assign(document.createElement('a'), { id: 'save-shown', href: '/files.html?shown=1', download: 'shown.html', textContent: 'Save' });
    document.body.prepend(show, ' ', save);
    return 1;
  })()` });
  const shown = (await A.call('browser_click', { tabId, target: '#show-tab' })).popups[0].tabId;
  await A.call('browser_wait', { tabId: shown, selector: '#choose', timeoutMs: 10000 });
  const sinceMs = Date.now();
  await A.call('browser_click', { tabId, target: '#save-shown' });
  const w = await A.call('browser_downloads', { spaceId, action: 'wait', sinceMs, timeoutMs: 15000 });
  assert.match(w.download.url, /files\.html\?shown=1$/);
  // The user closes the tab that shows that same URL, right after the download.
  const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
  await h.browser.send('Target.closeTarget', { targetId: targetInfos.find((x) => x.url.endsWith('files.html?shown=1'))!.targetId });
  const deadline = Date.now() + 5000;
  const open = async () => (await A.call('browser_tabs', { action: 'list', spaceId })).tabs.some((t: { tabId: number }) => t.tabId === shown);
  while ((await open()) && Date.now() < deadline) await sleep(50);
  await assert.rejects(A.call('browser_wait', { tabId: shown, load: true, timeoutMs: 1000 }), (e: Error & { code?: string }) => {
    assert.equal(e.code, 'TAB_CLOSED', e.message);
    assert.match(e.message, /user closed tab/);
    assert.doesNotMatch(e.message, /closed itself/);
    return true;
  });
});

test('a target=_blank click reports the popup and the new tab belongs to the agent', async () => {
  const r = await A.call('browser_click', { tabId, target: '#popup' });
  assert.equal(r.popups?.length, 1, JSON.stringify(r));
  const popup = r.popups[0];
  assert.equal(popup.managed, true);
  await A.call('browser_wait', { tabId: popup.tabId, urlIncludes: 'popup=1', load: true });
  const v = await A.call('browser_evaluate', { tabId: popup.tabId, expression: 'location.search' });
  assert.equal(v.value, '?popup=1');
});

test('host path rules: saves, uploads, raw CDP file commands and report export refuse protected places', async () => {
  const since = Date.now();
  await A.call('browser_click', { tabId, target: '#download' });
  const w = await A.call('browser_downloads', { spaceId, action: 'wait', sinceMs: since, timeoutMs: 15000 });
  const id = w.download.downloadId;
  // Saves: a home dot-file is refused; an existing file is kept unless overwrite is true.
  await assert.rejects(A.call('browser_downloads', { spaceId, action: 'save', downloadId: id, path: join(fakeHome, '.bashrc') }), /not allowed/);
  assert.equal(existsSync(join(fakeHome, '.bashrc')), false);
  const keep = join(dir, 'keep.txt');
  writeFileSync(keep, 'mine\n');
  await assert.rejects(A.call('browser_downloads', { spaceId, action: 'save', downloadId: id, path: keep }), /already exists/);
  assert.equal(readFileSync(keep, 'utf8'), 'mine\n');
  await A.call('browser_downloads', { spaceId, action: 'save', downloadId: id, path: keep, overwrite: true });
  assert.equal(readFileSync(keep, 'utf8'), 'report generated for agent\n');
  // Uploads and raw CDP file commands cannot read the token or home dot-folders.
  const token = join(h.home, 'token');
  await assert.rejects(A.call('browser_upload', { tabId, target: '#direct', files: [token] }), /not allowed/);
  await assert.rejects(A.call('browser_upload', { tabId, target: '#direct', files: [join(fakeHome, '.config', 'secret')] }), /not allowed/);
  await assert.rejects(A.call('browser_cdp', { tabId, method: 'DOM.setFileInputFiles', params: { files: [token], backendNodeId: 1 } }), /not allowed/);
  await assert.rejects(A.call('browser_cdp', { tabId, method: 'Input.dispatchDragEvent', params: { type: 'drop', x: 1, y: 1, data: { items: [], files: [token], dragOperationsMask: 1 } } }), /not allowed/);
  // A folder gives the page every file below it: not one that holds the home or the state folder.
  await assert.rejects(A.call('browser_cdp', { tabId, method: 'DOM.setFileInputFiles', params: { files: [fakeHome], backendNodeId: 1 } }), /holds the home folder/);
  await assert.rejects(A.call('browser_cdp', { tabId, method: 'Input.dispatchDragEvent', params: { type: 'drop', x: 1, y: 1, data: { items: [], files: [dirname(h.home)], dragOperationsMask: 1 } } }), /holds the Overtake state folder/);
  // Report export into a dot-folder is refused.
  await A.call('browser_report', { tabId, action: 'start', title: 'guard' });
  await assert.rejects(A.call('browser_report', { tabId, action: 'export', dir: join(fakeHome, '.config') }), /not allowed/);
  await assert.rejects(A.call('browser_screenshot', { tabId, path: join(h.home, 'token') }), /not allowed/);
});

test('browser tools refuse to open a local file as a page', async () => {
  const secret = `file://${join(fakeHome, '.config', 'secret')}`;
  const plain = `file://${join(dir, 'a.txt')}`;
  const tabs = async () => (await A.call('browser_tabs', { action: 'list', spaceId })).tabs.length;
  const before = await tabs();
  for (const url of [secret, plain, `FILE://${join(dir, 'a.txt')}`, `view-source:${plain}`]) {
    await assert.rejects(A.call('browser_navigate', { tabId, url }), /not allowed/, url);
    await assert.rejects(A.call('browser_cdp', { tabId, method: 'Page.navigate', params: { url } }), /not allowed/, url);
    await assert.rejects(A.call('browser_tabs', { action: 'new', spaceId, url }), /not allowed/, url);
    await assert.rejects(A.call('spaces_create', { name: 'file page', url }), /not allowed/, url);
  }
  assert.equal(await tabs(), before);
  // Script on a web page cannot go there either (Chrome refuses it).
  await A.call('browser_evaluate', { tabId, expression: `location.href = ${JSON.stringify(secret)}; 1` }).catch(() => {});
  await sleep(500);
  assert.equal((await A.call('browser_evaluate', { tabId, expression: 'location.protocol' })).value, 'http:');
});

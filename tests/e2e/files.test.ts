// File upload (direct input and intercepted chooser), downloads attributed to the Space,
// and popups opened by agent clicks.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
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

before(async () => {
  server = await startSite(PORT, 'E2E_FILES_PORT');
  await h.start();
  dir = join(h.home, 'files');
  mkdirSync(join(dir, 'dl'), { recursive: true });
  writeFileSync(join(dir, 'a.txt'), 'alpha\n');
  writeFileSync(join(dir, 'b.txt'), 'bravo\n');
  // The harness plays the user's browser settings: downloads go to a throwaway folder,
  // never the real ~/Downloads. (Agents cannot change this; the policy denies it.)
  await h.browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: join(dir, 'dl') });
  A = await h.agent('files');
  ({ spaceId, tabId } = await A.call('spaces_create', { name: 'files', url: `${SITE}/files.html` }));
  await A.call('browser_wait', { tabId, selector: '#choose' });
});
after(async () => {
  await h.stop();
  server?.close();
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

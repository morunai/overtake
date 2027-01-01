// Saving the download a click started (saveTo), several downloads in one call, and removing the
// original. The page is test-site/downloads.html.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { Server } from 'node:http';
import { Harness, envPort, sleep, startSite, type Agent } from './harness.ts';

const PORT = envPort('E2E_FILES_PORT', 8766);
const SITE = `http://127.0.0.1:${PORT}`;
let server: Server;

const h = new Harness();
let A: Agent;
let spaceId: number;
let tabId: number;
let dir: string;
let dl: string;

const body = (name: string) => `report generated for ${name}\n`;
const click = (target: string, o: object = {}, tab = tabId) => A.call('browser_click', { tabId: tab, target, ...o });
const list = async () => (await A.call('browser_downloads', { spaceId })).downloads as { downloadId: number; url: string; state: string; filename: string }[];
/** The download of ?name=, finished. */
async function done(name: string) {
  for (let i = 0; i < 100; i++) {
    const d = (await list()).findLast((x) => x.url.includes(`name=${name}&`) && x.state === 'complete');
    if (d) return d;
    await sleep(100);
  }
  throw new Error(`no finished download ${name}`);
}

before(async () => {
  server = await startSite(PORT, 'E2E_FILES_PORT');
  await h.start();
  dir = mkdtempSync(join(tmpdir(), 'overtake-save-'));
  dl = join(dir, 'dl');
  mkdirSync(dl);
  // Never the real ~/Downloads (see files.test.ts).
  await h.browser.send('Browser.setDownloadBehavior', { behavior: 'allow', downloadPath: dl });
  A = await h.agent('save');
  ({ spaceId, tabId } = await A.call('spaces_create', { name: 'save', url: `${SITE}/downloads.html` }));
  await A.call('browser_wait', { tabId, selector: '#in-frame' });
});
after(async () => {
  server?.close();
  await h.stop();
  if (dir) rmSync(dir, { recursive: true, force: true });
});

test('saveTo a file, and into a folder under the download\'s own name', async () => {
  const file = join(dir, 'new', 'report.txt');
  const r = await click('#plain', { saveTo: file });
  assert.equal(r.clicked, '#plain');
  assert.deepEqual(r.download, { downloadId: (await done('plain')).downloadId, saved: file, bytes: body('plain').length });
  assert.equal(readFileSync(file, 'utf8'), body('plain'));
  assert.ok(existsSync(join(dl, 'plain.txt')), 'the original is kept by default');
  const folder = await click('#fast', { saveTo: `${join(dir, 'later')}/` });
  assert.equal(folder.download.saved, join(dir, 'later', 'fast.txt'));
  const there = await click('#moved', { saveTo: join(dir, 'later') });
  assert.equal(readFileSync(there.download.saved, 'utf8'), body('moved'));
});

test('a download started from a script, an iframe or a new tab is the click\'s own', async () => {
  const to = `${join(dir, 'ways')}/`;
  for (const [id, file, name] of [['blob', 'blob.txt', 'blob'], ['in-frame', 'frame.txt', 'frame'], ['tab', 'tab.txt', 'tab'], ['tab-now', 'now.txt', 'now'], ['tab-moved', 'tabmoved.txt', 'tabmoved']]) {
    const r = await click(`#${id}`, { saveTo: to });
    assert.equal(r.download.saved, join(dir, 'ways', file!), JSON.stringify(r));
    assert.equal(readFileSync(r.download.saved, 'utf8'), body(name!));
  }
});

test('two downloads close together are each saved by their own click', async () => {
  const other = (await A.call('browser_tabs', { action: 'new', spaceId, url: `${SITE}/downloads.html` })).tabId;
  await A.call('browser_wait', { tabId: other, selector: '#fast' });
  // Two tabs: the slow one began first and ends last.
  const slow = click('#slow', { saveTo: join(dir, 'two', 'slow.txt') });
  const fast = click('#fast', { saveTo: join(dir, 'two', 'fast.txt') }, other);
  await Promise.all([slow, fast]);
  assert.equal(readFileSync(join(dir, 'two', 'slow.txt'), 'utf8'), body('slow'));
  assert.equal(readFileSync(join(dir, 'two', 'fast.txt'), 'utf8'), body('fast'));
  // One address in both tabs at once: two downloads, each claimed once.
  const same = await Promise.all([click('#slow', { saveTo: join(dir, 'two', 'a.txt') }), click('#slow', { saveTo: join(dir, 'two', 'b.txt') }, other)]);
  assert.notEqual(same[0].download.downloadId, same[1].download.downloadId, JSON.stringify(same));
  await A.call('browser_tabs', { action: 'close', tabId: other });
  // One tab: a download of an earlier click begins while the next click waits for its own.
  await click('#slow');
  const r = await click('#slower', { saveTo: join(dir, 'two', 'slower.txt') });
  assert.equal(readFileSync(join(dir, 'two', 'slower.txt'), 'utf8'), body('slower'), JSON.stringify(r));
});

test('what cannot be told apart is said, not guessed', async () => {
  const both = await click('#both', { saveTo: join(dir, 'guess.txt') });
  assert.match(both.download.error, /The action ran.*started 2 downloads \(\d+, \d+\)/);
  // The same link twice: the first download begins after the second click.
  await click('#slow');
  const again = await click('#slow', { saveTo: join(dir, 'guess.txt') });
  assert.match(again.download.error, /The action ran.*can be from this click or from an earlier one/);
  assert.equal(existsSync(join(dir, 'guess.txt')), false);
  await sleep(1000); // the other one
});

test('a click without a download, a broken one and a late one: the click ran, and says so', async () => {
  const to = join(dir, 'none.txt');
  const none = await click('#nothing', { saveTo: to, downloadTimeoutMs: 400 });
  assert.equal(none.clicked, '#nothing');
  assert.match(none.download.error, /^The action ran, but its download was not saved: no download of this click started within .*Do not repeat the click/);
  const broken = await click('#broken', { saveTo: to });
  assert.equal(typeof broken.download.downloadId, 'number');
  assert.match(broken.download.error, /The action ran.*failed \(/);
  // In a script it is an error that can be caught.
  const run = await A.call('browser_run', { tabId, script: `
    try { await click('#nothing', { saveTo: ${JSON.stringify(to)}, downloadTimeoutMs: 300 }); } catch (e) { log(e.code, e.message); }
    return (await click('#fast', { saveTo: ${JSON.stringify(join(dir, 'run.txt'))} })).download.saved;` });
  assert.match(run.logs[0], /^TIMEOUT The action ran/);
  assert.equal(readFileSync(run.result, 'utf8'), body('fast'));
  assert.equal(existsSync(to), false);
});

test('a path that cannot be written is refused before the click', async () => {
  const keep = join(dir, 'keep.txt');
  writeFileSync(keep, 'mine\n');
  const before = (await list()).length;
  await assert.rejects(click('#fast', { saveTo: keep }), /already exists/);
  await assert.rejects(click('#fast', { saveTo: 'keep.txt' }), /absolute/);
  await assert.rejects(click('#fast', { saveTo: join(h.home, 'x.txt') }), /not allowed/);
  await sleep(300);
  assert.equal((await list()).length, before, 'nothing was clicked');
  assert.equal(readFileSync(keep, 'utf8'), 'mine\n');
  await click('#fast', { saveTo: keep, overwrite: true });
  assert.equal(readFileSync(keep, 'utf8'), body('fast'));
});

test('a file name with path characters stays in the folder', async () => {
  mkdirSync(join(dir, 'odd'));
  const r = await click('#odd', { saveTo: join(dir, 'odd') });
  const [name, ...more] = readdirSync(join(dir, 'odd'));
  assert.deepEqual(more, []);
  assert.equal(r.download.saved, join(dir, 'odd', name!));
  assert.doesNotMatch(name!, /^\.|[\\/\u0007\u202e]/);
});

test('several saves in one call, each with its own result; the original goes only when asked', async () => {
  const r = await click('#plain');
  assert.match(r.download.file, /^plain.*\.txt$/, 'the click says which download it started');
  await click('#fast');
  const [plain, fast] = [await done('plain'), await done('fast')];
  assert.equal(r.download.downloadId, plain.downloadId);
  const to = (n: string) => join(dir, 'batch', n);
  const s = await A.call('browser_downloads', { spaceId, action: 'save', saves: [
    { downloadId: plain.downloadId, path: to('plain.txt') }, { downloadId: 999999, path: to('no.txt') }, { downloadId: fast.downloadId, path: to('plain.txt') }, { downloadId: fast.downloadId, path: `${to('sub')}/` },
  ] });
  assert.deepEqual(s.saves[0], { downloadId: plain.downloadId, saved: to('plain.txt'), bytes: body('plain').length });
  assert.match(s.saves[1].error, /not one of this Space's/);
  assert.match(s.saves[2].error, /just written/);
  assert.equal(readFileSync(s.saves[3].saved, 'utf8'), body('fast'));
  assert.ok(existsSync(plain.filename) && existsSync(fast.filename), 'kept by default');

  const gone = await A.call('browser_downloads', { spaceId, action: 'save', downloadId: plain.downloadId, path: to('gone.txt'), removeOriginal: true });
  assert.equal(gone.removedOriginal, true, JSON.stringify(gone));
  assert.equal(existsSync(plain.filename), false);
  assert.equal(readFileSync(to('gone.txt'), 'utf8'), body('plain'));
  // Changed since it was downloaded: copied, and left where it is.
  writeFileSync(fast.filename, 'edited by the user\n');
  const edited = await A.call('browser_downloads', { spaceId, action: 'save', downloadId: fast.downloadId, path: to('edited.txt'), removeOriginal: true });
  assert.ok(edited.originalKept, JSON.stringify(edited));
  assert.ok(existsSync(fast.filename));

  const c = await click('#tab', { saveTo: to('tab.txt'), removeOriginal: true });
  assert.equal(c.download.removedOriginal, true, JSON.stringify(c));
  assert.equal(readFileSync(to('tab.txt'), 'utf8'), body('tab'));
  assert.equal(existsSync(join(dl, 'tab.txt')), false);
});

test('wait names the other recent downloads it could have meant', async () => {
  const sinceMs = Date.now();
  const both = await click('#both');
  await done('two');
  const w = await A.call('browser_downloads', { spaceId, action: 'wait', sinceMs });
  assert.equal(w.others.length, 1, JSON.stringify({ both, w }));
  assert.notEqual(w.others[0].downloadId, w.download.downloadId);
});

test('a download that begins long after the click, when the page has changed its address, is still found', async () => {
  const r = await click('#late', { saveTo: join(dir, 'late.txt') });
  assert.equal(r.download.saved, join(dir, 'late.txt'), JSON.stringify(r));
  assert.equal(readFileSync(join(dir, 'late.txt'), 'utf8'), body('late'));
});

test('a take-over ends the wait: the click ran, and nothing is saved', async () => {
  const waiting = click('#slower', { saveTo: join(dir, 'taken.txt') }).then(() => null, (e: Error & { code?: string }) => e);
  await sleep(1200);
  await h.humanAction(await h.extensionPage('overview.html'), 'takeover', spaceId);
  const e = await waiting;
  assert.equal(e?.code, 'USER_IN_CONTROL', String(e));
  assert.match(e!.message, /The click ran before that; its download was not saved/);
  await sleep(2500);
  assert.equal(existsSync(join(dir, 'taken.txt')), false);
});

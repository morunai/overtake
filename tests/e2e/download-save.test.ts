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
  assert.deepEqual(r.download, { downloadId: (await done('plain')).downloadId, file: 'plain.txt', saved: file, bytes: body('plain').length });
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

test('a late download that a script starts is not taken for the next click\'s', async () => {
  const to = (n: string) => join(dir, 'late-script', n);
  // By a timer: nothing says which click it is from.
  await click('#timer-a');
  const b = await click('#timer-b', { saveTo: to('b.txt') });
  assert.match(b.download.error, /\(timer-a\.txt\) can be from this click or from an earlier one/, JSON.stringify(b));
  await done('timer-b');
  // After a request: the earlier click's was still open at this click.
  await click('#export-a');
  const c = await click('#export-b', { saveTo: to('c.txt') });
  assert.match(c.download.error, /\(export-a\.txt\) can be from/, JSON.stringify(c));
  assert.equal(existsSync(to('b.txt')) || existsSync(to('c.txt')), false);
  await sleep(1800); // the other one
  // An earlier click that started nothing does not get in the way.
  await click('#menu');
  const d = await click('#export-a', { saveTo: to('d.txt') });
  assert.equal(d.download.file, 'export-a.txt', JSON.stringify(d));
  assert.equal(readFileSync(to('d.txt'), 'utf8'), body('export-a'));
});

test('a download that an iframe of another site starts is not saved as the click\'s', async () => {
  const r = await click('#raced', { saveTo: join(dir, 'raced.txt') });
  assert.match(r.download.error, /\(theirs\.txt\) can be from/, JSON.stringify(r));
  assert.equal(existsSync(join(dir, 'raced.txt')), false);
  await done('ours');
});

test('in a folder the server cannot choose which file is replaced', async () => {
  const folder = join(dir, 'project');
  mkdirSync(folder);
  writeFileSync(join(folder, 'fast.txt'), 'mine\n');
  const r = await click('#fast', { saveTo: folder, overwrite: true });
  assert.match(r.download.error, /fast\.txt already exists; to replace it, give the path of the file/, JSON.stringify(r));
  assert.equal(readFileSync(join(folder, 'fast.txt'), 'utf8'), 'mine\n');
});

test('a click that starts a second download a moment later names both', async () => {
  const r = await click('#pair', { saveTo: join(dir, 'pair.txt') });
  assert.match(r.download.error, /started 2 downloads/, JSON.stringify(r));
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

test('a download the person clicked, which begins after they gave control back, is never removed', async () => {
  const ui = await h.extensionPage('overview.html');
  const session = await h.humanSession('/downloads.html');
  const at = (await A.call('browser_evaluate', { tabId, expression: `(() => { const e = document.getElementById('slower'); e.scrollIntoView(); const b = e.getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()` })).value;
  const known = new Set((await list()).map((d) => d.downloadId));
  await h.humanAction(ui, 'takeover', spaceId);
  await h.humanClick(session, at[0], at[1]);
  await sleep(300);
  await h.humanAction(ui, 'giveback', spaceId);
  await click('#menu');
  let his: { downloadId: number; filename: string } | undefined;
  for (let i = 0; i < 60 && !his; i++) {
    his = (await list()).find((d) => !known.has(d.downloadId) && d.url.includes('name=slower') && d.state === 'complete');
    if (!his) await sleep(100);
  }
  assert.ok(his, 'the person\'s download is in the list');
  const s = await A.call('browser_downloads', { spaceId, action: 'save', downloadId: his.downloadId, path: join(dir, 'his.txt'), removeOriginal: true });
  assert.match(s.originalKept, /not certain that the agent started/, JSON.stringify(s));
  assert.ok(existsSync(his.filename));
  // The agent's own, right after that, still goes.
  const own = await click('#fast', { saveTo: join(dir, 'own.txt'), removeOriginal: true });
  assert.equal(own.download.removedOriginal, true, JSON.stringify(own));
});

test('nothing is deleted while the person has control or paused the agent', async () => {
  const ui = await h.extensionPage('overview.html');
  await click('#plain');
  const d = await done('plain');
  for (const [hold, back] of [['pause', 'resume'], ['takeover', 'giveback']] as const) {
    await h.humanAction(ui, hold, spaceId);
    const s = await A.call('browser_downloads', { spaceId, action: 'save', downloadId: d.downloadId, path: join(dir, `${hold}.txt`), removeOriginal: true });
    assert.match(s.originalKept, /the user has control or paused/, JSON.stringify(s));
    assert.ok(existsSync(d.filename));
    await h.humanAction(ui, back, spaceId);
  }
});

test('a claimed Space: what was clicked there before is not taken for the agent\'s', async () => {
  const C = await h.agent('before');
  const s = await C.call('spaces_create', { name: 'claimed', url: `${SITE}/downloads.html?claimed` });
  await C.call('browser_wait', { tabId: s.tabId, selector: '#in-frame' });
  const at = (await C.call('browser_evaluate', { tabId: s.tabId, expression: `(() => { const b = document.getElementById('slower').getBoundingClientRect(); return [b.x + b.width / 2, b.y + b.height / 2]; })()` })).value;
  await C.call('space_release', { spaceId: s.spaceId });
  await h.humanClick(await h.humanSession('downloads.html?claimed'), at[0], at[1]);
  await sleep(200);
  // An agent that knows nothing of the Space from before.
  const B = await h.agent('after');
  await B.call('space_claim', { spaceId: s.spaceId });
  const r = await B.call('browser_click', { tabId: s.tabId, target: '#menu', saveTo: join(dir, 'claimed.txt'), removeOriginal: true });
  assert.match(r.download.error, /can be from this click or from|no download of this click/, JSON.stringify(r));
  assert.equal(existsSync(join(dir, 'claimed.txt')), false);
  assert.ok(readdirSync(dl).includes('slower.txt'));
  await B.call('spaces_close', { spaceId: s.spaceId });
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

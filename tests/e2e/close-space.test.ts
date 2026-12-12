// Closing a Space must not report success while its window is still open: a page can ask
// "Leave site?", and Brave asks before closing a window with several tabs.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let ext: string;

before(async () => {
  await h.start();
  A = await h.agent('closer');
  ext = await h.extensionPage('overview.html');
});
after(() => h.stop());

const windowOf = (tabId: number) => h.eval<number>(ext, `chrome.tabs.get(${tabId}).then((t) => t.windowId)`);
const tabsOf = (windowId: number) => h.eval<number[] | null>(ext, `chrome.windows.get(${windowId}, { populate: true }).then((w) => w.tabs.map((t) => t.id), () => null)`);
const listed = async (spaceId: number) => (await A.call('spaces_list')).spaces.some((s: { spaceId: number }) => s.spaceId === spaceId);

async function space(name: string, tabs = 1) {
  const s = await A.call('spaces_create', { name, url: `${SITE}/` });
  const ids: number[] = [s.tabId];
  for (let i = 1; i < tabs; i++) ids.push((await A.call('browser_tabs', { action: 'new', spaceId: s.spaceId, url: `${SITE}/?tab=${i}` })).tabId);
  for (const tabId of ids) await A.call('browser_wait', { tabId, selector: 'h1' });
  return { spaceId: s.spaceId as number, ids, windowId: await windowOf(s.tabId) };
}

/** Unsaved work: a beforeunload handler, and the click a browser wants before it asks. */
async function makeUnsaved(tabId: number) {
  await A.call('browser_evaluate', { tabId, expression: `addEventListener('beforeunload', (e) => { e.preventDefault(); e.returnValue = 'x'; }); document.body.insertAdjacentHTML('afterbegin', '<button id="dirty">Edit</button>'); true` });
  await A.call('browser_click', { tabId, target: '#dirty' });
}

test('a Space with several agent tabs closes, window included', async () => {
  const s = await space('several', 3);
  assert.deepEqual(await A.call('spaces_close', { spaceId: s.spaceId }), { closed: true });
  assert.equal(await tabsOf(s.windowId), null, 'the window is gone when the agent is told so');
  assert.equal(await listed(s.spaceId), false);
  for (const tabId of s.ids) {
    await assert.rejects(A.call('browser_snapshot', { tabId }), (e: Error & { code?: string }) => e.code === 'SPACE_CLOSED' && /closed by its agent/.test(e.message));
  }
});

test('a Space whose pages ask "Leave site?" closes, window included', async () => {
  const s = await space('unsaved', 2);
  for (const id of s.ids) await makeUnsaved(id);
  assert.deepEqual(await A.call('spaces_close', { spaceId: s.spaceId }), { closed: true });
  assert.equal(await tabsOf(s.windowId), null, 'the window is gone when the agent is told so');
  assert.equal(await listed(s.spaceId), false);
});

test('a tab the person opens while the Space closes is kept, and the agent is told', async () => {
  const s = await space('late tab');
  await makeUnsaved(s.ids[0]);
  const closing = A.call('spaces_close', { spaceId: s.spaceId });
  await sleep(300); // the page is asking "Leave site?"
  const mine = await h.eval<number>(ext, `chrome.tabs.create({ windowId: ${s.windowId}, url: '${SITE}/?person', active: false }).then((t) => t.id)`);
  const r = await closing;
  assert.equal(r.closed, false, JSON.stringify(r));
  assert.equal(r.released, true);
  assert.deepEqual(r.keptUserTabs, [mine]);
  await sleep(1500);
  assert.ok((await tabsOf(s.windowId))?.includes(mine), 'the tab of the person is still open');
});

test('after a take-over, unsaved work in the Space is not thrown away by the agent', async () => {
  const s = await space('taken over');
  await makeUnsaved(s.ids[0]);
  await h.eval(ext, `chrome.runtime.sendMessage({ type: 'overtake:human', action: 'takeover', spaceId: ${s.spaceId} })`);
  const r = await A.call('spaces_close', { spaceId: s.spaceId });
  assert.equal(r.closed, false, JSON.stringify(r));
  assert.deepEqual(r.openTabs, s.ids);
  assert.match(r.note, /still open/);
  assert.deepEqual(await tabsOf(s.windowId), s.ids);
  assert.equal(await listed(s.spaceId), true, 'the Space is still listed');
});

test('the person closes a Space with several tabs, theirs included', async () => {
  const s = await space('person closes', 2);
  const theirs = await h.eval<number>(ext, `chrome.tabs.create({ windowId: ${s.windowId}, url: '${SITE}/?theirs', active: false }).then((t) => t.id)`);
  await sleep(300);
  const r = await h.eval(ext, `chrome.runtime.sendMessage({ type: 'overtake:human', action: 'close', spaceId: ${s.spaceId} })`);
  assert.deepEqual(r, { ok: true, result: { closed: true } });
  assert.equal(await tabsOf(s.windowId), null, 'the window is gone');
  assert.equal(await h.eval(ext, `chrome.tabs.get(${theirs}).then(() => 'open', () => 'gone')`), 'gone');
  assert.equal(await listed(s.spaceId), false);
});

test('when the person closes a Space and its page asks "Leave site?", the question is theirs and the agent is stopped', async () => {
  const s = await space('closed by the person', 2);
  await makeUnsaved(s.ids[0]);
  const r = await h.eval(ext, `chrome.runtime.sendMessage({ type: 'overtake:human', action: 'close', spaceId: ${s.spaceId} })`);
  assert.equal(r.ok, false, JSON.stringify(r));
  assert.match(r.error.message, /still open/);
  await assert.rejects(A.call('spaces_close', { spaceId: s.spaceId }), (e: Error & { code?: string }) => e.code === 'STOPPED');
  assert.ok((await tabsOf(s.windowId))?.includes(s.ids[0]), 'the page with unsaved work is still open');
});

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

test('after a hand-off, unsaved work in the Space is not thrown away by the agent, even on retry; after a take-over nothing closes', async () => {
  const s = await space('handed off', 2);
  const [dirty, clean] = s.ids;
  await makeUnsaved(dirty);
  await h.humanAction(ext, 'takeover', s.spaceId);
  await assert.rejects(A.call('spaces_close', { spaceId: s.spaceId }), (e: Error & { code?: string }) => e.code === 'USER_IN_CONTROL');
  assert.deepEqual(await tabsOf(s.windowId), [dirty, clean]);
  await h.humanAction(ext, 'giveback', s.spaceId);
  await A.call('space_handoff', { spaceId: s.spaceId, reason: 'test' });
  const r = await A.call('spaces_close', { spaceId: s.spaceId });
  assert.equal(r.closed, false, JSON.stringify(r));
  assert.deepEqual(r.openTabs, [dirty]);
  assert.match(r.note, /still open/);
  assert.deepEqual(await tabsOf(s.windowId), [dirty]);
  assert.equal(await listed(s.spaceId), true, 'the Space is still listed');
  // The clean tab went, but the Space did not: its reason says so.
  await assert.rejects(A.call('browser_snapshot', { tabId: clean }), (e: Error & { code?: string }) => e.code === 'TAB_CLOSED' && /Space stayed open/.test(e.message));
  // While "Leave site?" is still up, a second close must not answer it for the person.
  const again = await A.call('spaces_close', { spaceId: s.spaceId });
  assert.equal(again.closed, false, JSON.stringify(again));
  await sleep(1500);
  assert.deepEqual(await tabsOf(s.windowId), [dirty], 'the page with unsaved work is still open');
});

test('when the person closes a Space while its agent is closing it, the agent does not answer "Leave site?"', async () => {
  const s = await space('both close');
  await makeUnsaved(s.ids[0]);
  const agentClose = A.call('spaces_close', { spaceId: s.spaceId }).then((r: unknown) => r, (e: Error) => e);
  await sleep(300); // the agent's close is waiting on the page's question
  const person = await h.eval(ext, `chrome.runtime.sendMessage({ type: 'overtake:human', action: 'close', spaceId: ${s.spaceId} })`);
  const agent = await agentClose;
  assert.equal(person.ok, false, JSON.stringify(person));
  assert.match(person.error.message, /still open/);
  assert.notDeepEqual(agent, { closed: true }, 'the agent did not close it either');
  await sleep(1500);
  assert.deepEqual(await tabsOf(s.windowId), s.ids, 'the page with unsaved work is still open');
  await assert.rejects(A.call('browser_snapshot', { tabId: s.ids[0] }), (e: Error & { code?: string }) => e.code === 'STOPPED');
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

test('after the agent closed a tab that asks "Leave site?", the person closing the Space does not answer it', async () => {
  const s = await space('tab asked', 2);
  const [dirty, clean] = s.ids;
  await makeUnsaved(dirty);
  // The page now asks "Leave site?" and the agent's call waits on it.
  const agentClose = A.call('browser_tabs', { action: 'close', tabId: dirty }).then((r: unknown) => r, (e: Error) => e);
  await sleep(500);
  const person = await h.eval(ext, `chrome.runtime.sendMessage({ type: 'overtake:human', action: 'close', spaceId: ${s.spaceId} })`);
  assert.equal(person.ok, false, JSON.stringify(person));
  await sleep(1500);
  const open = await tabsOf(s.windowId);
  assert.ok(open?.includes(dirty), 'the page with unsaved work is still open');
  assert.ok(!open?.includes(clean), 'the clean tab was closed');
  void agentClose;
});

test('when the person answers "Leave site?" with Leave after closing the Space, the agent still learns the tab closed', async () => {
  const s = await space('leave later', 2);
  const [dirty] = s.ids;
  await A.call('browser_navigate', { tabId: dirty, url: `${SITE}/?leave-later=1` });
  await makeUnsaved(dirty);
  await A.call('browser_report', { tabId: dirty, action: 'start', title: 'Left later' });
  await A.call('browser_report', { tabId: dirty, action: 'step', step: 'Edit something' });
  // Answer the page's question from here, as the person would in the browser.
  const page = await h.humanSession('?leave-later=1');
  await h.browser.send('Page.enable', {}, page);
  const person = await h.eval(ext, `chrome.runtime.sendMessage({ type: 'overtake:human', action: 'close', spaceId: ${s.spaceId} })`);
  assert.equal(person.ok, false, JSON.stringify(person)); // returned while the page asks
  await h.browser.send('Page.handleJavaScriptDialog', { accept: true }, page); // Leave
  let r = await A.callRaw('browser_report', { tabId: dirty, action: 'step', step: 'Too late' });
  for (let i = 0; i < 30 && !(r.isError && /export still writes it/.test(r.content[0].text)); i++) {
    await sleep(100);
    r = await A.callRaw('browser_report', { tabId: dirty, action: 'step', step: 'Too late' });
  }
  assert.ok(r.isError && /export still writes it/.test(r.content[0].text), JSON.stringify(r.content));
});

test('the agent of a Space the person closes still learns its tabs closed, so its report ends', async () => {
  const s = await space('report then close');
  await A.call('browser_report', { tabId: s.ids[0], action: 'start', title: 'Closed by the person' });
  await A.call('browser_report', { tabId: s.ids[0], action: 'step', step: 'Look at the page' });
  const person = await h.eval(ext, `chrome.runtime.sendMessage({ type: 'overtake:human', action: 'close', spaceId: ${s.spaceId} })`);
  assert.deepEqual(person, { ok: true, result: { closed: true } });
  let r = await A.callRaw('browser_report', { tabId: s.ids[0], action: 'step', step: 'Too late' });
  for (let i = 0; i < 20 && !(r.isError && /export still writes it/.test(r.content[0].text)); i++) {
    await sleep(100);
    r = await A.callRaw('browser_report', { tabId: s.ids[0], action: 'step', step: 'Too late' });
  }
  assert.ok(r.isError && /export still writes it/.test(r.content[0].text), JSON.stringify(r.content));
});

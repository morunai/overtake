// An empty tab the person opens in a Space while its agent works says so, and leads to the
// person's own window.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let ext: string;
before(async () => { await h.start(); A = await h.agent('new tabs'); ext = await h.extensionPage('overview.html'); });
after(() => h.stop());

type Tab = { id: number; windowId: number; url: string; active: boolean };
const tabs = async () => (await h.eval<Tab[]>(ext, 'chrome.tabs.query({}).then((l) => l.map((t) => ({ id: t.id, windowId: t.windowId, url: t.pendingUrl || t.url, active: t.active })))'));
const notice = () => `chrome-extension://${h.extensionId}/newtab.html`;
const urlOf = async (id: number) => (await tabs()).find((t) => t.id === id)?.url;
const until = async (what: string, f: () => Promise<boolean>) => { for (let i = 0; i < 60; i++) { if (await f()) return; await sleep(100); } assert.fail(what); };
async function space(name: string) {
  const { tabId, spaceId } = await A.call('spaces_create', { name, url: `${SITE}/index.html` });
  return { tabId, spaceId, windowId: (await tabs()).find((t) => t.id === tabId)!.windowId };
}
const open = (windowId: number, url?: string) => h.eval<number>(ext, `chrome.tabs.create(${JSON.stringify({ windowId, url })}).then((t) => t.id)`);
async function press(id: 'move' | 'stay') {
  const page = await h.humanSession('/newtab.html');
  await until('the page names the Space', () => h.eval(page, `!document.documentElement.classList.contains('theme-pending') && document.getElementById('space').textContent.startsWith('Space: ')`));
  if (process.env.SHOTS) for (const theme of ['dark', 'light']) { await sleep(400); await h.eval(page, `document.documentElement.dataset.theme = '${theme}'`); await h.screenshot(page, join(process.env.SHOTS, `new-tab-${theme}.png`)); }
  const [x, y] = await h.eval<number[]>(page, `(() => { const r = document.getElementById('${id}').getBoundingClientRect(); return [r.x + r.width / 2, r.y + r.height / 2]; })()`);
  await h.humanClick(page, x!, y!);
}

test('the notice opens a tab in the window of the person, and leaves the agent alone', async () => {
  const s = await space('Moves');
  const id = await open(s.windowId);
  await until('the notice shows', async () => (await urlOf(id)) === notice());
  const before = await tabs();
  await press('move');
  await until('the tab leaves the Space', async () => (await urlOf(id)) === undefined);
  const added = (await tabs()).filter((t) => !before.some((b) => b.id === t.id));
  assert.equal(added.length, 1);
  const home = before.find((t) => t.url.endsWith('/overview.html'))!.windowId;
  assert.deepEqual([added[0]!.windowId, added[0]!.active, added[0]!.url], [home, true, 'chrome://newtab/']);
  assert.equal((await A.call('browser_evaluate', { tabId: s.tabId, expression: '1 + 1' })).value, 2, 'the agent goes on');
});

test('to stay gives the usual new tab, and the Space does not ask again', async () => {
  const s = await space('Stays');
  const id = await open(s.windowId);
  await until('the notice shows', async () => (await urlOf(id)) === notice());
  await press('stay');
  await until('the usual page is back', async () => (await urlOf(id)) === 'chrome://newtab/');
  const next = await open(s.windowId);
  await sleep(700);
  assert.equal(await urlOf(next), 'chrome://newtab/');
});

test('the page goes once no agent works in the window, and outside of a Space', async () => {
  const s = await space('Ends');
  const id = await open(s.windowId);
  await until('the notice shows', async () => (await urlOf(id)) === notice());
  const page = await h.humanSession('/newtab.html');
  await until('the page names the Space', () => h.eval(page, `document.getElementById('space').textContent === 'Space: Ends'`));
  await h.humanAction(ext, 'takeover', s.spaceId);
  await until('the usual page is back', async () => (await urlOf(id)) === 'chrome://newtab/');
  const own = (await tabs()).find((t) => t.url.endsWith('/overview.html'))!.windowId;
  const other = await open(own, notice());
  await until('also in the window of the person', async () => (await urlOf(other)) === 'chrome://newtab/');
});

test('a double click opens one tab', async () => {
  const s = await space('Twice');
  const id = await open(s.windowId);
  await until('the notice shows', async () => (await urlOf(id)) === notice());
  const page = await h.humanSession('/newtab.html');
  await until('the page is ready', () => h.eval(page, `document.getElementById('space').textContent !== ''`));
  const count = (await tabs()).length;
  await h.eval(page, `(() => { const b = document.getElementById('move'); b.click(); b.click(); })()`);
  await until('the tab leaves the Space', async () => (await urlOf(id)) === undefined);
  await sleep(500);
  assert.equal((await tabs()).length, count);
});

test('no notice for a tab with an address, a tab of the agent, other windows, or while the person has control', async () => {
  const s = await space('Quiet');
  const own = (await tabs()).find((t) => t.url.endsWith('/overview.html'))!.windowId;
  const ids = [await open(s.windowId, `${SITE}/index.html?mine`), (await A.call('browser_tabs', { action: 'new', spaceId: s.spaceId })).tabId, (await A.call('browser_tabs', { action: 'new', spaceId: s.spaceId, url: 'chrome://newtab/' })).tabId, await open(own)];
  await h.humanAction(ext, 'takeover', s.spaceId);
  ids.push(await open(s.windowId));
  await sleep(700);
  for (const id of ids) assert.notEqual(await urlOf(id), notice());
});

test('a tab of the person next to the agent\'s works as anywhere, until the agent adopts it; it outlives the Space', async () => {
  const s = await space('Beside');
  const id = await open(s.windowId, `${SITE}/index.html?beside`);
  await until('it loads', async () => (await urlOf(id)) === `${SITE}/index.html?beside`);
  await sleep(500);
  const mine = await h.humanSession('index.html?beside');
  await h.eval(mine, `document.body.insertAdjacentHTML('beforeend', '<button style="position:fixed;left:200px;top:200px;width:200px;height:200px" onclick="window.clicks = (window.clicks || 0) + 1">mine</button>')`);
  const presses = async () => { await h.humanClick(mine, 300, 300); await sleep(300); return h.eval<number>(mine, 'window.clicks || 0'); };
  const dock = () => h.overlayElement(mine, (n) => n.localName === 'button');
  assert.equal(await presses(), 1, 'not shielded');
  assert.equal(await dock(), null, 'no controls');
  await h.humanAction(ext, 'takeover', s.spaceId);
  await h.humanAction(ext, 'giveback', s.spaceId);
  assert.equal(await presses(), 2, 'nor after a take-over and back');
  await assert.rejects(A.call('browser_evaluate', { tabId: id, expression: '1' }), /TAB_NOT_MANAGED|not managed/i);
  const seen = async () => JSON.stringify([await A.call('browser_tabs', { action: 'list', spaceId: s.spaceId }), await A.call('spaces_list')]);
  assert.match(await seen(), new RegExp(`"tabId":${id}`));
  assert.doesNotMatch(await seen(), /beside/, 'the agent sees the tab, not what is in it');

  await A.call('browser_tabs', { action: 'adopt', tabId: id });
  await until('the controls show', async () => (await dock()) !== null);
  assert.equal(await presses(), 2, 'shielded once the agent has it');
  assert.match(await seen(), /beside/, 'and sees its address');

  const other = await open(s.windowId, `${SITE}/index.html?kept`);
  await until('it loads', async () => (await urlOf(other)) === `${SITE}/index.html?kept`);
  await A.call('spaces_close', { spaceId: s.spaceId });
  await until('the tab of the agent goes', async () => (await urlOf(s.tabId)) === undefined);
  assert.equal(await urlOf(other), `${SITE}/index.html?kept`);
  assert.equal(await urlOf(id), `${SITE}/index.html?beside`, 'adopting does not make it the agent\'s to close');
});

test('a Space the person hands to an agent has the shield and the controls at once', async () => {
  const { result } = await h.humanAction(ext, 'create', undefined, { name: 'Given', url: `${SITE}/index.html?given` });
  const id = result.tabs[0].tabId;
  await until('it loads', async () => (await urlOf(id)) === `${SITE}/index.html?given`);
  await sleep(700);
  const page = await h.humanSession('index.html?given');
  await h.eval(page, `document.body.insertAdjacentHTML('beforeend', '<button style="position:fixed;left:200px;top:200px;width:200px;height:200px" onclick="window.clicks = (window.clicks || 0) + 1">mine</button>')`);
  const key = (await A.call('spaces_list')).you;
  assert.equal((await h.humanAction(ext, 'assign', result.id ?? result.spaceId, { agentKey: key })).ok, true);
  await sleep(700);
  await h.humanClick(page, 300, 300);
  await sleep(300);
  assert.equal(await h.eval(page, 'window.clicks || 0'), 0, 'shielded');
  assert.ok(await h.overlayElement(page, (n) => n.localName === 'button'), 'with the controls');
});

test('a page that comes back from the back/forward cache of an adopted tab is shielded', async (t) => {
  const s = await space('Back');
  const id = await open(s.windowId, `${SITE}/index.html?first`);
  await until('it loads', async () => (await urlOf(id)) === `${SITE}/index.html?first`);
  await sleep(500);
  const page = await h.humanSession('index.html?first');
  await h.eval(page, `addEventListener('pageshow', (e) => { window.cached = e.persisted; })`);
  await h.eval(page, `document.body.insertAdjacentHTML('beforeend', '<button style="position:fixed;left:200px;top:200px;width:200px;height:200px" onclick="window.clicks = (window.clicks || 0) + 1">mine</button>')`);
  await h.eval<void>(ext, `chrome.tabs.update(${id}, { url: ${JSON.stringify(`${SITE}/index.html?second`)} }).then(() => {})`);
  await until('the next page loads', async () => (await urlOf(id)) === `${SITE}/index.html?second`);
  await sleep(500);
  await A.call('browser_tabs', { action: 'adopt', tabId: id });
  await A.call('browser_evaluate', { tabId: id, expression: 'setTimeout(() => history.back(), 0); 1' });
  await until('the first page is back', async () => (await urlOf(id)) === `${SITE}/index.html?first`);
  await sleep(700);
  const back = await h.humanSession('index.html?first');
  if (await h.eval(back, 'window.cached') !== true) return t.skip('Chrome loaded the page again');
  await h.humanClick(back, 300, 300);
  await sleep(300);
  assert.equal(await h.eval(back, 'window.clicks || 0'), 0);
});

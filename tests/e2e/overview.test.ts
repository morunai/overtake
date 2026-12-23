// Regression: while an agent works, the overview used to rebuild every card on each update.
// Cards flashed (the entrance animation replayed) and clicks were lost when a card was
// replaced between mousedown and mouseup, so users had to click 2-3 times to open a Space.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, sleep, type Agent } from './harness.ts';
import { OVERTAKE_VERSION } from '../../shared/version.ts';

const h = new Harness();
let A: Agent;
let spaceId: number;
let ext: string;

before(async () => {
  await h.start();
  A = await h.agent('overview-churn');
  ({ spaceId } = await A.call('spaces_create', { name: 'Churn', url: `${SITE}/` }));
  ext = await h.extensionPage('overview.html');
  await h.browser.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false }, ext);
  await sleep(800);
  // Record card replacements and entrance animations, and every human action the page sends.
  await h.eval(ext, `(() => {
    window.__removed = 0; window.__enters = 0; window.__sent = [];
    new MutationObserver((ms) => { for (const m of ms) for (const n of m.removedNodes) if (n.classList?.contains('card')) window.__removed++; })
      .observe(document.getElementById('grid'), { childList: true });
    document.addEventListener('animationstart', (e) => { if (e.animationName === 'enter' && e.target.classList?.contains('card')) window.__enters++; }, true);
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = (m, ...rest) => { window.__sent.push(m.action); return send(m, ...rest); };
    return 1;
  })()`);
});
after(() => h.stop());

async function churn(ms: number) {
  const end = Date.now() + ms;
  let i = 0;
  while (Date.now() < end) await A.call('space_status', { spaceId, text: `Working step ${i++}` });
}

test('agent status updates patch the card in place (no rebuild, no flash)', async () => {
  await churn(2500);
  await sleep(300);
  const r = await h.eval(ext, `({ removed: window.__removed, enters: window.__enters, what: document.querySelector('.card .status')?.textContent })`);
  assert.equal(r.removed, 0, 'no card element was replaced');
  assert.equal(r.enters, 0, 'no entrance animation replayed');
  assert.match(r.what, /Working step \d+/, 'the status line still shows the latest status');
});

test('one click on a card opens its Space, even while updates stream in', async () => {
  const box = await h.eval(ext, `(() => { const r = document.querySelector('.card[data-space="${spaceId}"] .shot').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height * 0.75 }; })()`);
  const churning = churn(1500);
  await sleep(200);
  // A slow human click: updates arrive between press and release.
  await h.browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: box.x, y: box.y, button: 'none' }, ext);
  await h.browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 }, ext);
  await sleep(250);
  await h.browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 }, ext);
  await churning;
  await sleep(700); // the open animation runs before the window switch
  const sent: string[] = await h.eval(ext, 'window.__sent');
  assert.deepEqual(sent.filter((a) => a === 'switch'), ['switch'], `one click, one switch (sent: ${sent.join(',')})`);
  assert.equal(await h.eval(ext, `document.querySelector('.card[data-space="${spaceId}"]').classList.contains('sel')`), true);
});

test('an overview tab inside a Space window does not keep its agent from closing the Space', async () => {
  const { spaceId: sid, tabId } = await A.call('spaces_create', { name: 'Closable', url: `${SITE}/` });
  const extra: number = await h.eval(ext, `chrome.tabs.get(${tabId}).then((t) => chrome.tabs.create({ windowId: t.windowId, url: chrome.runtime.getURL('overview.html'), active: false })).then((t) => t.id)`);
  await sleep(500);
  const listed = (await A.call('spaces_list')).spaces.find((s: { spaceId: number }) => s.spaceId === sid);
  assert.ok(listed.tabs.some((t: { tabId: number; openedBy: string }) => t.tabId === extra && t.openedBy === 'user'), 'the overview tab counts as opened by the user');
  const r = await A.call('spaces_close', { spaceId: sid });
  assert.equal(r.closed, true, JSON.stringify(r));
  await sleep(300);
  assert.equal(await h.eval(ext, `chrome.tabs.get(${extra}).then(() => 'open', () => 'gone')`), 'gone');
});

test('a user tab navigating away from the overview is kept when its agent closes the Space', async () => {
  const { spaceId: sid, tabId } = await A.call('spaces_create', { name: 'Leaving', url: `${SITE}/` });
  const extra: number = await h.eval(ext, `chrome.tabs.get(${tabId}).then((t) => chrome.tabs.create({ windowId: t.windowId, url: chrome.runtime.getURL('overview.html'), active: false })).then((t) => t.id)`);
  await sleep(500);
  // The destination answers late, so the tab still shows the overview with the site pending.
  await h.eval(ext, `chrome.tabs.update(${extra}, { url: '${SITE}/api/data?delay=3000' }).then(() => true)`);
  await sleep(300);
  const r = await A.call('spaces_close', { spaceId: sid });
  assert.equal(r.closed, false, JSON.stringify(r));
  assert.deepEqual(r.keptUserTabs, [extra]);
  assert.equal(await h.eval(ext, `chrome.tabs.get(${extra}).then(() => 'open', () => 'gone')`), 'open');
  await h.eval(ext, `chrome.tabs.remove(${extra}).then(() => true)`);
});

test('an old Node that keeps updates off is said above the Spaces, not only in the details', async () => {
  // The harness runs a development install, so the page is given an installed broker's state.
  const page = await h.extensionPage('overview.html');
  assert.equal(await h.eval(page, `document.getElementById('oldNode').hidden`), true, 'no warning without a reason');
  await h.browser.send('Page.enable', {}, page);
  await h.browser.send('Page.addScriptToEvaluateOnNewDocument', { source: `{
    const connect = chrome.runtime.connect.bind(chrome.runtime);
    chrome.runtime.connect = (...args) => {
      const port = connect(...args);
      const add = port.onMessage.addListener.bind(port.onMessage);
      port.onMessage.addListener = (f) => add((m) => f(m.type === 'overtake:spaces' ? { ...m, update: { ...m.update, mode: 'off', controls: false, oldNode: '22.22.0' } } : m));
      return port;
    };
  }` }, page);
  await h.browser.send('Page.reload', {}, page);
  await sleep(800);
  const seen = await h.eval(page, `(() => { const e = document.getElementById('oldNode'); const r = e.getBoundingClientRect(); return { hidden: e.hidden, text: e.innerText, visible: r.height > 0 && r.top >= 0 && r.bottom <= innerHeight, above: r.bottom <= document.getElementById('grid').getBoundingClientRect().top }; })()`);
  assert.equal(seen.hidden, false);
  assert.match(seen.text, /Overtake cannot update itself[\s\S]*Node\.js 22\.22\.0[\s\S]*npm run install:host/);
  assert.ok(seen.visible && seen.above, JSON.stringify(seen));
});

test('the details show the version, and that a development install does not update itself', async () => {
  await h.eval(ext, `document.getElementById('agents').click()`);
  await sleep(300);
  const rows: string[] = await h.eval(ext, `[...document.querySelectorAll('#panel dt')].map((dt) => dt.textContent + '=' + dt.nextElementSibling?.textContent)`);
  await h.eval(ext, `document.getElementById('agents').click()`);
  assert.ok(rows.includes(`version=${OVERTAKE_VERSION}`), rows.join(' | '));
  // The harness installs the development layout (--user-data-dir): the broker says so.
  assert.ok(rows.includes('updates=off: development install'), rows.join(' | '));
});

test('the version in the header opens the details at the updates, and fits at every width', async () => {
  const page = await h.extensionPage('overview.html');
  const size = (width: number, height: number) => h.browser.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false }, page);
  await size(1280, 420);
  await sleep(500);
  assert.equal(await h.eval(page, `document.getElementById('version').innerText.trim()`), `v${OVERTAKE_VERSION}`);
  await h.eval(page, `document.getElementById('version').click()`);
  await sleep(500);
  const r = await h.eval(page, `(() => { const p = document.getElementById('panel'), b = p.getBoundingClientRect(), u = document.getElementById('updateState').getBoundingClientRect(); return { open: p.classList.contains('open'), seen: u.top >= b.top + 56 && u.bottom <= b.bottom }; })()`);
  assert.deepEqual(r, { open: true, seen: true });
  for (const tone of ['', 'has-update', 'warn']) for (const width of [1280, 1081, 1080, 901, 900, 801, 800, 720, 500]) {
    await size(width, 800);
    const over = await h.eval(page, `(() => { const v = document.getElementById('version'); v.className = 'chip ${tone}'; v.querySelector('span').textContent = 'v10.10.10 · updates off'; document.getElementById('agentText').textContent = 'No agents connected'; const bar = document.querySelector('.bar'), brand = document.querySelector('.brand').getBoundingClientRect(), right = document.querySelector('.right').getBoundingClientRect(); return { height: v.offsetHeight, gap: right.left - brand.right, scroll: bar.scrollWidth - bar.clientWidth }; })()`);
    assert.ok(over.gap >= 0 && over.scroll <= 0 && over.height <= 36, `${tone || 'plain'} at ${width}: ${JSON.stringify(over)}`);
  }
});

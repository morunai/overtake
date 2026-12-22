// The moment the page goes to the person (Take over, Stop, hand-off, disconnect): nothing the agent
// started goes on in it, and their own input works at once. And input meant for one document never
// lands in the one that replaced it.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BrokerClient } from '../../mcp/broker-client.ts';
import { Harness, REMOTE_SITE, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let sw: string; // harness session on the extension's service worker
let ext: string; // harness session on the overview page
let n = 0;

const code = (e: unknown) => (e as { code?: string })?.code;
const outcome = <T>(p: Promise<T>) => p.then((value) => ({ value, error: undefined }), (error: Error) => ({ value: undefined, error }));

before(async () => {
  await h.start();
  A = await h.agent('hand-over');
  const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
  const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  assert.ok(worker);
  ({ sessionId: sw } = await h.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: worker.targetId, flatten: true }));
  ext = await h.extensionPage('overview.html', { background: true });
});
after(async () => {
  await h.stop();
});
afterEach(async () => { await h.eval(sw, 'globalThis.unhook?.()'); });

/** The page's trusted events, from the start of every document it shows. */
const RECORD = `(() => { window.seen = []; for (const t of ['pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'touchstart', 'touchend', 'wheel', 'keydown', 'input']) addEventListener(t, (e) => { if (e.isTrusted && !String(e.target?.localName).startsWith('overtake')) window.seen.push(t); }, true); })()`;
const BUTTON = `document.body.innerHTML = '<button id="b" style="position:fixed;left:100px;top:200px;width:300px;height:200px">Go</button><div style="height:9000px"></div>'`;
const AT = { x: 250, y: 300 };

/** A raw client's Space on a page with one big button, and the person's session on it. */
async function open(owner: 'raw' | 'mcp' = 'raw') {
  const mark = `hand-over-${++n}`;
  const url = `${SITE}/?${mark}`;
  const raw = new BrokerClient({ agentName: mark, socketPath: join(h.home, 'run', 'broker.sock'), token: readFileSync(join(h.home, 'token'), 'utf8').trim() });
  const made = owner === 'raw'
    ? await raw.request<{ spaceId: number; tabs: { tabId: number }[] }>('spaces.create', { name: mark, url })
    : await A.call('spaces_create', { name: mark, url });
  const tabId: number = made.tabs[0].tabId;
  let page = '';
  for (let i = 0; i < 100 && !page; i++) page = await h.humanSession(mark).catch(() => sleep(50).then(() => ''));
  for (let i = 0; i < 100 && await h.eval(page, 'document.readyState') !== 'complete'; i++) await sleep(50);
  await h.browser.send('Page.enable', {}, page);
  await h.browser.send('Page.addScriptToEvaluateOnNewDocument', { source: RECORD }, page);
  await h.eval(page, `${RECORD}; ${BUTTON}`);
  // Chrome drops input for a page that has not painted yet.
  await h.eval(page, `new Promise((r) => { requestAnimationFrame(() => requestAnimationFrame(() => r(1))); setTimeout(r, 2000, 0); })`);
  return { raw, spaceId: made.spaceId, tabId, page, cdp: <T = any>(method: string, params: object = {}) => raw.request<T>('cdp', { tabId, method, params }) };
}
/** Adds a cross-site iframe to the page, over its button with `over`: the harness's session on it. */
async function addFrame(page: string, over = false) {
  const mark = `inner-${n}`;
  await h.eval(page, `document.body.insertAdjacentHTML('beforeend', '<iframe src="${REMOTE_SITE}/?${mark}" style="position:fixed;left:${over ? 100 : 600}px;top:200px;width:300px;height:200px"></iframe>')`);
  let frame = '';
  await until('the frame', async () => {
    const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
    const target = targetInfos.find((t) => t.url.includes(mark));
    if (target) ({ sessionId: frame } = await h.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: target.targetId, flatten: true }));
    return frame;
  });
  await until('the frame to load', () => h.eval(frame, `document.readyState === 'complete'`));
  return frame;
}
const seen = (page: string, type: string) => h.eval<number>(page, `window.seen.filter((t) => t === '${type}').length`);
async function until(what: string, ok: () => Promise<unknown>, ms = 5000) {
  const end = Date.now() + ms;
  while (!(await ok())) {
    assert.ok(Date.now() < end, `waited ${ms} ms for ${what}`);
    await sleep(20);
  }
}

/** Wrap the worker's chrome.debugger.sendCommand. `body` sees `method`, `params` and `go()`, which
 *  sends the command; every command of the tab is kept in `sent`. */
async function hook(tabId: number, body = 'return go();') {
  await h.eval(sw, `(() => {
    const send = chrome.debugger.sendCommand;
    globalThis.sent = [];
    globalThis.unhook = () => { chrome.debugger.sendCommand = send; globalThis.unhook = null; };
    chrome.debugger.sendCommand = async (...args) => {
      const [target, method, params] = args;
      const go = () => send.apply(chrome.debugger, args);
      if (target.tabId !== ${tabId}) return go();
      sent.push(method === 'Input.setIgnoreInputEvents' ? method + ' ' + params.ignore : method);
      ${body}
    };
  })()`);
}

for (const action of ['takeover', 'stop']) {
  test(`no tap of a synthesized gesture reaches the page after the person has it (${action})`, async () => {
    const taps = await open();
    const tapping = outcome(taps.cdp('Input.synthesizeTapGesture', { ...AT, tapCount: 8, duration: 400, gestureSourceType: 'touch' }));
    await until('the first tap', () => seen(taps.page, 'click'));
    await h.humanAction(ext, action, taps.spaceId);
    const clicks = await seen(taps.page, 'click');
    const downs = await seen(taps.page, 'pointerdown');
    await sleep(1500);
    assert.equal(await seen(taps.page, 'click'), clicks, 'no click after the person has the page');
    assert.equal(await seen(taps.page, 'pointerdown'), downs);
    assert.equal(code((await tapping).error), action === 'takeover' ? 'USER_IN_CONTROL' : 'STOPPED', String((await tapping).error));
  });

  test(`a synthesized scroll does not go on after the person has the page (${action})`, async () => {
    const scrolls = await open();
    const scrolling = outcome(scrolls.cdp('Input.synthesizeScrollGesture', { ...AT, yDistance: -400, speed: 100, repeatCount: 5 }));
    await until('the first wheel event', () => seen(scrolls.page, 'wheel'));
    await h.humanAction(ext, action, scrolls.spaceId);
    await sleep(400); // the one running gesture, which Chrome ends by itself
    const y = await h.eval(scrolls.page, 'scrollY');
    assert.ok((await scrolling).error);
    await sleep(1000);
    assert.equal(await h.eval(scrolls.page, 'scrollY'), y, 'the scroll does not go on');
  });
}

test('a tap gesture still clicks, and a double tap is one', async () => {
  const { cdp, page } = await open();
  await h.eval(page, `window.double = 0; addEventListener('dblclick', () => window.double++)`);
  await cdp('Input.synthesizeTapGesture', { ...AT, tapCount: 2, gestureSourceType: 'touch' });
  await until('two clicks', async () => await seen(page, 'click') === 2);
  await cdp('Input.synthesizeTapGesture', { ...AT, tapCount: 2, gestureSourceType: 'mouse' });
  await until('two more clicks', async () => await seen(page, 'click') === 4);
  assert.equal(await h.eval(page, 'window.double'), 2);
});

for (const [name, target] of [['same site', `${SITE}/?replaced`], ['another site', `${REMOTE_SITE}/?replaced`]]) {
  test(`a click never lands in a document that replaced its page (${name})`, async () => {
    const { tabId, page } = await open('mcp');
    // The page leaves on the pointer's move, and the press comes only once the other one is there.
    await hook(tabId, `if (method === 'Input.dispatchMouseEvent' && params.type === 'mouseMoved') {
      const there = new Promise((r) => { const on = (d) => { if (d.tabId === target.tabId && d.frameId === 0) { chrome.webNavigation.onCompleted.removeListener(on); r(); } }; chrome.webNavigation.onCompleted.addListener(on); });
      const r = await go(); await there; return r;
    } return go();`);
    await h.eval(page, `addEventListener('pointermove', () => location.assign(${JSON.stringify(target)}), { once: true })`);
    const { error } = await outcome(A.call('browser_click', { tabId, target: '#b' }));
    assert.match(String(error), /Another document replaced the page/);
    assert.match(await h.eval(page, 'location.href'), /replaced/);
    assert.deepEqual(await h.eval(page, 'window.seen'), [], 'the new page got no input');
  });
}

test('input aimed at a document that is gone before it starts is refused, and works in the current one', async () => {
  const { raw, cdp, tabId, page } = await open();
  const loader = async () => (await cdp('Page.getFrameTree')).frameTree.frame.loaderId as string;
  const first = await loader();
  await cdp('Page.navigate', { url: `${SITE}/?next-${n}` });
  await until('the next page', () => h.eval(page, `location.search.startsWith('?next') && document.readyState === 'complete'`));
  await h.eval(page, BUTTON);
  const steps = ['mousePressed', 'mouseReleased'].map((type) => ({ method: 'Input.dispatchMouseEvent', params: { type, ...AT, button: 'left', clickCount: 1 } }));
  const { error } = await outcome(raw.request('input.batch', { tabId, steps, loaderId: first }));
  assert.equal(code(error), 'PAGE_NAVIGATED');
  assert.deepEqual(await h.eval(page, 'window.seen'), []);
  await raw.request('input.batch', { tabId, steps, loaderId: await loader() });
  assert.equal(await seen(page, 'click'), 1);
});

/** The person clicks, and how long it took until the page got the click. */
async function personClicks(page: string, since: number) {
  while (!(await seen(page, 'click'))) {
    assert.ok(Date.now() - since < 1000, 'the page did not get the click of the person within 1 s');
    await h.humanClick(page, AT.x, AT.y);
  }
}

test("the person's click works at once after Stop, also when a capture was lost", async () => {
  const { raw, spaceId, tabId, page, cdp } = await open();
  await hook(tabId, `return method === 'Page.captureScreenshot' && sent.filter((m) => m === method).length === 1 ? new Promise(() => {}) : go();`);
  const capture = outcome(cdp('Page.captureScreenshot'));
  await until('the capture', () => h.eval(sw, `sent.includes('Page.captureScreenshot')`));
  await h.eval(page, `location.assign('/?after-capture-${n}')`);
  assert.equal(code((await capture).error), 'PAGE_NAVIGATED');
  await until('the next page', () => h.eval(page, `location.search.startsWith('?after') && document.readyState === 'complete'`));
  await h.eval(page, BUTTON);
  void outcome(raw.request('input.batch', { tabId, steps: [
    { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 20, y: 600 } },
    { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 30, y: 600 }, delayMs: 2000 },
  ] }));
  await until('the first move', () => h.eval(sw, `sent.includes('Input.dispatchMouseEvent')`));
  await sleep(200);
  // Not awaited: Stop is answered only after the detach, which waits for the capture.
  const at = Date.now();
  const stopped = h.humanAction(ext, 'stop', spaceId);
  await personClicks(page, at);
  await stopped;
});

for (const how of ['takeover', 'stop', 'handoff', 'disconnect']) {
  test(`the person's click works at once while a burst waits for its next step (${how})`, async () => {
    const { raw, spaceId, tabId, page } = await open();
    await hook(tabId);
    const waiting = outcome(raw.request('input.batch', { tabId, steps: [
      { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 20, y: 600 } },
      { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 30, y: 600 }, delayMs: 2000 },
    ] }));
    await until('the first move', () => h.eval(sw, `sent.includes('Input.dispatchMouseEvent')`));
    await sleep(200);
    const moves = await h.eval(sw, 'sent.length');
    const at = Date.now();
    if (how === 'handoff') await raw.request('space.handoff', { spaceId, reason: 'Sign in' });
    else if (how === 'disconnect') raw.close();
    else await h.humanAction(ext, how, spaceId);
    await personClicks(page, at);
    await waiting;
    await sleep(2000);
    const later = (await h.eval<string[]>(sw, 'sent')).slice(moves);
    assert.ok(!later.includes('Input.dispatchMouseEvent'), 'the burst does not go on');
    assert.ok(!later.includes('Input.setIgnoreInputEvents true'), 'the gate stays open');
  });
}

for (const [name, pressed, busy] of [
  ['', false, false],
  [', also while a cross-site frame is busy', false, true],
  [', but not once the person pressed the button: their own press goes on', true, false],
] as const) {
  test(`after a take-over the agent's press is let go${name}`, async () => {
    const { raw, spaceId, tabId, page } = await open();
    const frame = busy ? await addFrame(page) : '';
    await hook(tabId, `const r = await go(); if (method === 'Input.dispatchMouseEvent' && params.type === 'mousePressed') await new Promise((f) => { globalThis.answerPress = f; }); return r;`);
    const click = outcome(raw.request('input.batch', { tabId, steps: ['mousePressed', 'mouseReleased'].map((type) => ({ method: 'Input.dispatchMouseEvent', params: { type, ...AT, button: 'left', clickCount: 1 } })) }));
    await until('the press', () => h.eval(sw, `typeof globalThis.answerPress === 'function'`));
    if (busy) await h.eval(frame, `setTimeout(() => { const end = Date.now() + 2500; while (Date.now() < end); })`);
    await h.humanAction(ext, 'takeover', spaceId);
    const mouse = (type: string) => h.browser.send('Input.dispatchMouseEvent', { type, ...AT, button: 'left', clickCount: 1 }, page);
    if (pressed) {
      // Until the page hears that it is the person's, it takes a press for the agent's: some
      // milliseconds, less than a hand needs.
      await until('the shield to go', async () => !await h.overlayElement(page, (n) => (n.attributes || []).some((a: string, i: number, all: string[]) => a === 'class' && all[i + 1]?.startsWith('wrap on agent'))));
      await mouse('mousePressed');
    }
    await h.eval(sw, 'answerPress(); globalThis.answerPress = undefined');
    assert.equal(code((await click).error), 'USER_IN_CONTROL');
    assert.equal(await seen(page, 'pointerup'), pressed ? 0 : 1);
    if (pressed) await mouse('mouseReleased');
    assert.equal(await seen(page, 'pointerup'), 1);
  });
}

for (const action of ['takeover', 'stop']) {
  test(`a navigation of the agent that has not come up yet, and its hold on the file chooser, end with the agent (${action})`, async () => {
    const { spaceId, tabId, page, cdp } = await open();
    await cdp('Page.setInterceptFileChooserDialog', { enabled: true });
    await hook(tabId);
    const going = outcome(cdp('Page.navigate', { url: `${SITE}/api/data?delay=2500` }));
    await until('the navigation', () => h.eval(sw, `sent.includes('Page.navigate')`));
    await sleep(200);
    await h.humanAction(ext, action, spaceId);
    assert.ok((await going).error, 'the agent is not told that it went there');
    await sleep(3000);
    assert.match(await h.eval(page, 'location.href'), /hand-over-/, 'the page stays');
    assert.ok(await h.eval(sw, `sent.includes('Page.setInterceptFileChooserDialog')`));
  });
}

for (const action of ['takeover', 'stop']) for (const method of ['Page.navigate', 'Page.reload', 'Page.navigateToHistoryEntry']) {
  test(`a navigation of the agent that a busy page has not let begin yet ends with the agent (${method}, ${action})`, async () => {
    const { spaceId, tabId, page, cdp } = await open();
    if (method === 'Page.navigateToHistoryEntry') await cdp('Page.navigate', { url: `${SITE}/?second` });
    // Chrome refuses it for a moment while the new page takes over from the old one.
    let history: any;
    await until('the history', async () => history = (await outcome(cdp('Page.getNavigationHistory'))).value);
    const { currentIndex, entries } = history;
    const params = { 'Page.navigate': { url: `${SITE}/?replaced` }, 'Page.reload': {}, 'Page.navigateToHistoryEntry': { entryId: entries[currentIndex - 1]?.id } }[method]!;
    await hook(tabId);
    // Chrome asks the page's handler first, and the page answers only once it is free.
    let busy = false;
    const heard = (m: any) => { if (m.method === 'Runtime.consoleAPICalled' && m.sessionId === page && m.params.args[0]?.value === 'busy') busy = true; };
    h.browser.listeners.add(heard);
    await h.browser.send('Runtime.enable', {}, page);
    await h.eval(page, `window.same = true; addEventListener('beforeunload', () => {}); setTimeout(() => { console.log('busy'); const end = Date.now() + 2500; while (Date.now() < end); }, 50); void 0`);
    await until('the page to be busy', async () => busy);
    h.browser.listeners.delete(heard);
    const going = outcome(cdp(method, params));
    await until('the navigation', () => h.eval(sw, `sent.includes('${method}')`));
    await sleep(200);
    await h.humanAction(ext, action, spaceId);
    if (method === 'Page.navigate') assert.ok((await going).error, 'the agent is not told that it went there');
    await sleep(3500);
    assert.equal(await h.eval(page, 'window.same'), true, 'the page stays');
  });
}

test('a navigation that went on after a hand-off still ends when the person takes the page from the agent', async () => {
  const { raw, spaceId, page, cdp } = await open();
  await cdp('Runtime.evaluate', { expression: `location.assign('/api/data?delay=2500')` });
  await sleep(200);
  await raw.request('space.handoff', { spaceId, reason: 'Sign in' });
  await raw.request('space.resume', { spaceId });
  await h.humanAction(ext, 'takeover', spaceId);
  await sleep(3500);
  assert.match(await h.eval(page, 'location.href'), /hand-over-/);
});

for (const action of ['takeover', 'stop']) test(`a navigation that begins while the agent is paused ends with the agent (${action})`, async () => {
  const { spaceId, page, cdp } = await open();
  await cdp('Runtime.evaluate', { expression: `setTimeout(() => location.assign('/api/data?delay=2500'), 600); 0` });
  await h.humanAction(ext, 'pause', spaceId);
  await sleep(1000);
  await h.humanAction(ext, action, spaceId);
  await sleep(3500);
  assert.match(await h.eval(page, 'location.href'), /hand-over-/);
});

for (const action of ['takeover', 'pause']) test(`a tab the agent is closing stays open when the person steps in first (${action})`, async () => {
  const { raw, spaceId, tabId, page, cdp } = await open();
  await cdp('Emulation.setDeviceMetricsOverride', { width: 500, height: 400, deviceScaleFactor: 1, mobile: false });
  // The close first lifts the emulation, which a slow page holds up.
  await hook(tabId, `if (method === 'Emulation.clearDeviceMetricsOverride') await new Promise((r) => setTimeout(r, 700)); return go();`);
  const closing = outcome(raw.request('tabs.close', { tabId }));
  await until('the close to begin', () => h.eval(sw, `sent.includes('Emulation.clearDeviceMetricsOverride')`));
  await h.humanAction(ext, action, spaceId);
  assert.equal(code((await closing).error), 'USER_IN_CONTROL', String((await closing).error));
  await sleep(300);
  assert.match(await h.eval(page, 'location.href'), /hand-over-/, 'the tab is still there');
});

for (const action of ['takeover', 'stop', 'handoff']) {
  test(`a navigation that a click of the agent began ${action === 'handoff' ? 'goes on after a hand-off' : `ends with the agent (${action})`}`, async () => {
    const { raw, spaceId, tabId, page } = await open();
    await h.eval(page, `document.getElementById('b').onclick = () => location.assign('/api/data?delay=1500')`);
    await raw.request('input.batch', { tabId, steps: ['mousePressed', 'mouseReleased'].map((type) => ({ method: 'Input.dispatchMouseEvent', params: { type, ...AT, button: 'left', clickCount: 1 } })) });
    await sleep(200); // the page answers nothing while it waits for the other one
    if (action === 'handoff') await raw.request('space.handoff', { spaceId, reason: 'Sign in' });
    else await h.humanAction(ext, action, spaceId);
    await sleep(2500);
    assert.match(await h.eval(page, 'location.href'), action === 'handoff' ? /api\/data/ : /hand-over-/);
  });
}

for (const action of ['takeover', 'stop']) test(`a navigation that begins in the same moment is stopped too (${action})`, async () => {
  const { spaceId, tabId, page, cdp } = await open();
  await cdp('Runtime.evaluate', { expression: '1' });
  // Sent with what gives the page to the person, so the worker hears of it only afterwards.
  await hook(tabId, `if (method === 'Page.setInterceptFileChooserDialog') void send.call(chrome.debugger, target, 'Runtime.evaluate', { expression: "location.assign('/api/data?delay=1500')" }); return go();`);
  await h.humanAction(ext, action, spaceId);
  await sleep(2500);
  assert.match(await h.eval(page, 'location.href'), /hand-over-/);
});

test('a navigation that begins in the same moment is stopped too when Stop has already ended the session', async () => {
  const { spaceId, tabId, page, cdp } = await open();
  await cdp('Runtime.evaluate', { expression: '1' });
  await hook(tabId, `if (method === 'Page.setInterceptFileChooserDialog') void send.call(chrome.debugger, target, 'Runtime.evaluate', { expression: "{ const end = Date.now() + 30; while (Date.now() < end); location.assign('/api/data?delay=1500'); }" }); return go();`);
  // (No timer in the page: Chrome holds those of a covered window back for up to a second.)
  // As on a slow machine: the session ends before Chrome tells of the navigation.
  await h.eval(sw, `globalThis.timer = setTimeout; globalThis.setTimeout = (f, ms, ...a) => timer(f, ms === 100 ? 0 : ms, ...a); void 0`);
  try { await h.humanAction(ext, 'stop', spaceId); } finally { await h.eval(sw, `globalThis.setTimeout = timer; void 0`); }
  await sleep(2500);
  assert.match(await h.eval(page, 'location.href'), /hand-over-/);
});

for (const [name, step] of [
  ['a navigation Chrome refused', async (cdp) => assert.ok((await outcome(cdp('Page.navigate', { url: 'http://exa mple.invalid:99999/' }))).error)],
  ['a step in the history inside the document', async (cdp, page) => {
    await h.eval(page, `history.pushState({}, '', location.search + '&step')`);
    const { currentIndex, entries } = await cdp('Page.getNavigationHistory');
    await cdp('Page.navigateToHistoryEntry', { entryId: entries[currentIndex - 1].id });
    await until('the step', () => h.eval(page, `!location.search.endsWith('step')`));
  }],
] as [string, (cdp: Awaited<ReturnType<typeof open>>['cdp'], page: string) => Promise<unknown>][]) {
  test(`${name} leaves nothing to stop: the page's own requests go on after a take-over`, async () => {
    const { spaceId, tabId, page, cdp } = await open();
    await step(cdp, page);
    await hook(tabId);
    await h.eval(page, `fetch('/api/data?delay=1000').then((r) => r.text()).then(() => { window.got = 'data'; }, (e) => { window.got = String(e); }); void 0`);
    await sleep(200);
    await h.humanAction(ext, 'takeover', spaceId);
    await until('the answer to the page', () => h.eval(page, '!!window.got'));
    assert.equal(await h.eval(page, 'window.got'), 'data');
    assert.ok(!(await h.eval<string[]>(sw, 'sent')).includes('Page.stopLoading'));
  });
}

test('a page that already came up goes on loading after a take-over', async () => {
  const { spaceId, page, cdp } = await open();
  await cdp('Page.navigate', { url: `${SITE}/?came-up-${n}` });
  await h.eval(page, `document.head.append(Object.assign(document.createElement('link'), { rel: 'stylesheet', href: '/slow.css?delay=1000', onload: () => { window.styled = true; } }))`);
  await h.humanAction(ext, 'takeover', spaceId);
  await until('the stylesheet', () => h.eval(page, 'window.styled === true'));
});

for (const inFrame of [false, true]) test(`a dialog${inFrame ? ' of a cross-site frame' : ''} that outlives the debugger session is reported at once, and is over when the person answers it`, async () => {
  const { spaceId, tabId, page } = await open('mcp');
  const asker = inFrame ? await addFrame(page, true) : page;
  if (inFrame) await h.eval(asker, `document.body.innerHTML = '<button id="ask" style="position:fixed;inset:0">Ask</button>'`);
  await h.eval(asker, `document.querySelector('#ask, #b').onclick = () => { window.answer = confirm('Delete it?'); }`);
  assert.match(JSON.stringify(await A.call('browser_click', { tabId, target: inFrame ? '#ask' : '#b' })), /Delete it/);
  await h.humanAction(ext, 'stop', spaceId);
  await A.call('space_claim', { spaceId });
  const at = Date.now();
  for (const [tool, args] of [['browser_evaluate', { expression: '1' }], ['browser_dialog', { accept: true }], ['browser_click', { target: '#b' }]] as const) {
    const { error } = await outcome(A.call(tool, { tabId, ...args }));
    assert.match(String(error), /DIALOG_OPEN[\s\S]*Delete it\?[\s\S]*space_handoff/, tool);
  }
  assert.ok(Date.now() - at < 10_000, `answered after ${Date.now() - at} ms`);
  await h.browser.send('Page.handleJavaScriptDialog', { accept: true }, page);
  await until('the answer', () => h.eval(asker, 'window.answer === true'));
  assert.equal((await A.call('browser_evaluate', { tabId, expression: '1' })).value, 1);
});

test('an agent can leave a page held by a dialog that outlived the debugger session', async () => {
  const { spaceId, tabId, page } = await open('mcp');
  await h.eval(page, `document.getElementById('b').onclick = () => { alert('Stay'); }`);
  assert.ok((await A.call('browser_click', { tabId, target: '#b' })).dialog);
  await h.humanAction(ext, 'stop', spaceId);
  await A.call('space_claim', { spaceId });
  const at = Date.now();
  await A.call('browser_navigate', { tabId, url: `${SITE}/?left-${n}` });
  assert.ok(Date.now() - at < 15_000, `left after ${Date.now() - at} ms`);
  assert.match((await A.call('browser_evaluate', { tabId, expression: 'location.search' })).value, /left-/);
});

test('javascript: URLs are refused wherever an agent navigates', async () => {
  const { raw, spaceId, cdp, page } = await open();
  const url = ' java\nscript:document.title="ran"';
  for (const [name, act] of [
    ['Page.navigate', () => cdp('Page.navigate', { url })],
    ['tabs.create', () => raw.request('tabs.create', { spaceId, url })],
    ['spaces.create', () => raw.request('spaces.create', { name: `js ${n}`, url })],
  ] as const) {
    const { error } = await outcome<unknown>(act());
    assert.equal(code(error), 'BAD_REQUEST', name);
    assert.match(String(error), /javascript: URLs are not allowed/, name);
  }
  assert.notEqual(await h.eval(page, 'document.title'), 'ran');
});

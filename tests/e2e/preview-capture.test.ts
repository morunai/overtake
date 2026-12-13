// While an overview page is open, the extension captures each Space's page every few seconds for
// its card, beside whatever the agent does. A CDP capture (Page.captureScreenshot) changes how
// Chrome treats the page while it runs: with an emulated device, input coordinates are divided by
// its pixel ratio, and the emulation in force at the start is put back at the end. A preview
// captured that way made an agent click land elsewhere (and its typing go nowhere), and undid a
// reset of the emulation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let tabId: number;
let sw: string; // harness session on the extension's service worker
let ext: string; // harness session on the overview page

before(async () => {
  await h.start();
  A = await h.agent('preview-capture');
  ({ tabId } = await A.call('spaces_create', { name: 'captured' }));
  const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
  const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  assert.ok(worker);
  ({ sessionId: sw } = await h.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: worker.targetId, flatten: true }));
  // Note each preview capture, by either API, as it starts, and the input and emulation
  // commands sent for the tab while a CDP capture runs.
  await h.eval(sw, `(() => {
    globalThis.shots = { running: 0, beside: [], tabs: new Set([${tabId}]) };
    globalThis.LATE_COPY = 'data:image/jpeg;base64,late-copy-from-the-test';
    const send = chrome.debugger.sendCommand;
    chrome.debugger.sendCommand = async (...args) => {
      const [target, method] = args;
      if (shots.tabs.has(target.tabId) && method === 'Page.captureScreenshot') {
        shots.running++; shots.onStart?.(); (shots.cdp ??= []).push(target.tabId);
        try { return await send.apply(chrome.debugger, args); } finally { shots.running--; }
      }
      if (shots.tabs.has(target.tabId) && shots.running && /^(Input|Emulation)\\./.test(method)) shots.beside.push(method);
      return send.apply(chrome.debugger, args);
    };
    const copy = chrome.tabs.captureVisibleTab;
    // shots.slow: windows whose first copy takes 3 s, as on a fresh macOS machine.
    shots.slow = new Set();
    // shots.never: windows Chrome gives no copy of at all, as one it has never drawn.
    shots.never = new Set();
    // shots.noAttach: tabs the debugger may not attach to, so no capture can stand in for a copy.
    shots.noAttach = new Set();
    const attach = chrome.debugger.attach;
    chrome.debugger.attach = (...args) => shots.noAttach.has(args[0].tabId) ? Promise.reject(new Error('attach held by the test')) : attach.apply(chrome.debugger, args);
    shots.copies = {};
    chrome.tabs.captureVisibleTab = (...args) => {
      shots.onStart?.();
      // shots.stub: windows whose copies the test makes up: the first answers after 3 s with
      // a known image, later ones never. No real copy of such a window is asked for.
      if (shots.stub?.has(args[0])) {
        shots.copies[args[0]] = (shots.copies[args[0]] ?? 0) + 1;
        if (shots.copies[args[0]] > 1) return new Promise(() => {});
        return new Promise((resolve) => setTimeout(() => { (shots.slowDone ??= []).push(args[0]); resolve(LATE_COPY); }, 3000));
      }
      shots.copies[args[0]] = (shots.copies[args[0]] ?? 0) + 1;
      const copied = copy.apply(chrome.tabs, args);
      if (shots.never.has(args[0])) return new Promise(() => {});
      if (!shots.slow.delete(args[0])) return copied;
      return copied.then((url) => new Promise((resolve) => setTimeout(() => { (shots.slowDone ??= []).push(args[0]); resolve(url); }, 3000)));
    };
  })()`);
  ext = await h.extensionPage('overview.html', { background: true });
});
after(() => h.stop());

/** Wait until the next preview capture has just started. */
async function captureStarts() {
  // A copy that never answers can make the loop skip a tick. Wake on either capture API.
  // Bound a stalled loop by the in-flight capture, the per-Space pause and one more tick.
  const started = await h.eval<boolean>(sw, `new Promise((resolve) => {
    const finish = (started) => {
      clearTimeout(timer);
      delete shots.onStart;
      resolve(started);
    };
    const timer = setTimeout(() => finish(false), 2500 + 500 + 2500);
    shots.onStart = () => finish(true);
  })`);
  assert.ok(started, 'the overview captured no preview');
}

const evaluate = (expression: string) => A.call('browser_evaluate', { tabId, expression }).then((r: { value: unknown }) => r.value);

test('resetting an emulated device while a preview is captured sticks', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/?reset=1` });
  await A.call('browser_emulate', { tabId, device: 'iPhone 15' });
  assert.deepEqual(await evaluate('[innerWidth, devicePixelRatio]'), [393, 3]);
  await captureStarts();
  await A.call('browser_emulate', { tabId, reset: true });
  await sleep(500);
  await A.call('browser_navigate', { tabId, url: `${SITE}/?reset=2` });
  const [width, ratio] = (await evaluate('[innerWidth, devicePixelRatio]')) as number[];
  assert.ok(width > 393 && ratio !== 3, `still emulated: ${width} px wide at ratio ${ratio}`);
  assert.deepEqual(await h.eval(sw, 'shots.beside'), [], 'no command ran beside a capture');
  // The overview still shows the Space's page.
  assert.match(await h.eval<string>(ext, `document.querySelector('.card .shot img')?.src ?? ''`), /^data:image\/jpeg;base64,/);
});

test('typing and clicking on an emulated device land while previews are captured', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/?phone=1` });
  await A.call('browser_emulate', { tabId, device: 'iPhone 15' });
  for (let i = 1; i <= 3; i++) {
    await captureStarts();
    await A.call('browser_click', { tabId, target: '#btn' });
    assert.equal(await evaluate(`document.getElementById('count').dataset.count`), String(i));
  }
  await captureStarts();
  assert.equal((await A.call('browser_type', { tabId, target: '#name', text: 'hello', slowly: true })).value, 'hello');
  assert.deepEqual(await h.eval(sw, 'shots.beside'), [], 'no command ran beside a capture');
  await A.call('browser_emulate', { tabId, reset: true });
});

test('browser_type says so when the field it clicked did not take the focus', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/?no-focus=1` });
  await evaluate(`(() => { document.getElementById('name').addEventListener('focus', (e) => e.target.blur()); window.keys = ''; addEventListener('keydown', (e) => { keys += e.key; }); })()`);
  for (const slowly of [true, false]) {
    await assert.rejects(A.call('browser_type', { tabId, target: '#name', text: 'hello', slowly }), (e: Error & { code?: string }) => {
      assert.equal(e.code, 'ELEMENT_NOT_ACTIONABLE', e.message);
      assert.match(e.message, /did not take the focus, so nothing was typed/);
      return true;
    });
  }
  assert.equal(await evaluate('keys'), '');
  // A target that is not a text field may leave the focus anywhere: the keys still go out.
  assert.equal((await A.call('browser_type', { tabId, target: '#title', text: 'ab', slowly: true })).value, null);
  assert.equal(await evaluate('keys'), 'ab');
});

test('a new Space\'s first preview shows even when the copy is slow, and its card is not rebuilt', async () => {
  // Record card replacements in the overview, then open a Space whose first copy takes 3 s.
  await h.eval(ext, `(() => {
    window.__removed = 0;
    new MutationObserver((ms) => { for (const m of ms) for (const n of m.removedNodes) if (n.classList?.contains('card')) window.__removed++; })
      .observe(document.getElementById('grid'), { childList: true });
  })()`);
  // Mark the window before createSpace can publish it to the preview loop.
  await h.eval(sw, `(() => {
    shots.beside.length = 0;
    shots.createWindow = chrome.windows.create;
    chrome.windows.create = async (opts) => {
      const win = await shots.createWindow.call(chrome.windows, opts);
      if (opts.url?.includes('slow-copy=1')) {
        shots.slow.add(win.id);
        shots.tabs.add(win.tabs[0].id);
      }
      return win;
    };
  })()`);
  const s = await A.call('spaces_create', { name: 'slow copy', url: `${SITE}/?slow-copy=1` })
    .finally(() => h.eval(sw, 'chrome.windows.create = shots.createWindow; delete shots.createWindow'));
  try {
    const windowId = await h.eval<number>(sw, `chrome.tabs.get(${s.tabId}).then((t) => t.windowId)`);
    const start = Date.now();
    const card = `document.querySelector('.card[data-space="${s.spaceId}"]')`;
    for (let i = 0; i < 100 && !(await h.eval(ext, `!!${card}`)); i++) await sleep(50);
    let shown = 0;
    let source = '';
    for (let i = 0; i < 200 && !shown; i++) {
      // Where the first image can come from: the slow copy itself, or, where Chrome gives no copy
      // of a window it has not drawn (openbox), the one CDP capture made for it.
      source = await h.eval<string>(sw, `(shots.slowDone ?? []).includes(${windowId}) && (shots.copies[${windowId}] ?? 0) === 1 ? 'slow copy' : (shots.cdp ?? []).includes(${s.tabId}) ? 'capture' : ''`);
      if (await h.eval(ext, `!!${card}?.querySelector('.view img')`)) shown = Date.now() - start;
      else await sleep(50);
    }
    assert.ok(shown > 0, 'the first preview was shown');
    assert.ok(source, `the first preview came from the slow first copy (not dropped for a later one) or from the capture for a window with no copy, after ${shown} ms`);
    assert.deepEqual(await h.eval(sw, 'shots.beside'), [], 'no command ran beside a capture');
    assert.equal(await h.eval(ext, 'window.__removed'), 0, 'the card was patched in place, not rebuilt');
  } finally {
    await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
  }
});

test('a Space window that gives no copy at all still gets a first preview, taken between agent commands', async () => {
  const s = await A.call('spaces_create', { name: 'no copy', url: `${SITE}/?no-copy=1` });
  try {
    const windowId = await h.eval<number>(sw, `chrome.tabs.get(${s.tabId}).then((t) => t.windowId)`);
    await h.eval(sw, `shots.never.add(${windowId}); shots.tabs.add(${s.tabId}); shots.beside.length = 0`);
    await A.call('browser_wait', { tabId: s.tabId, selector: '#btn' });
    const card = `document.querySelector('.card[data-space="${s.spaceId}"]')`;
    // The agent keeps clicking meanwhile: the capture must come between its commands.
    let shown = false;
    for (const end = Date.now() + 15_000; Date.now() < end && !shown;) {
      await A.call('browser_click', { tabId: s.tabId, target: '#btn' });
      shown = await h.eval<boolean>(ext, `!!${card}?.querySelector('.view img')`);
    }
    assert.ok(shown, 'the first preview was shown');
    assert.deepEqual(await h.eval(sw, 'shots.beside'), [], 'no command ran beside the capture');
  } finally {
    await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
  }
});

test('a new Space whose window gives no copy gets a first preview before the agent acts in it', async () => {
  // As under openbox, where a Space window opened behind another one is never drawn.
  await h.eval(sw, `chrome.windows.onCreated.addListener(globalThis.neverCopy = (w) => shots.never.add(w.id))`);
  const s = await A.call('spaces_create', { name: 'not drawn', url: `${SITE}/?not-drawn=1` });
  try {
    await h.eval(sw, `chrome.windows.onCreated.removeListener(neverCopy)`);
    const card = `document.querySelector('.card[data-space="${s.spaceId}"]')`;
    let shown = false;
    for (let i = 0; i < 300 && !shown; i++) {
      shown = await h.eval<boolean>(ext, `!!${card}?.querySelector('.view img')`);
      if (!shown) await sleep(50);
    }
    assert.ok(shown, 'the first preview was shown');
  } finally {
    await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
  }
});

test('a window copy that comes after the loop moved on is still shown, and the card is not rebuilt', async () => {
  // The first copy answers after 3 s, past the loop's 2.5 s wait, and nothing else can give a
  // preview: the copies are made up by the test (a real copy may never come, as under openbox),
  // later ones never answer, the debugger cannot attach to the new Space's tab for a capture,
  // and the agent does not act in it.
  await h.eval(ext, `(() => {
    window.__lateRemoved = [];
    new MutationObserver((ms) => { for (const m of ms) for (const n of m.removedNodes) if (n.classList?.contains('card')) window.__lateRemoved.push(Number(n.dataset.space)); })
      .observe(document.getElementById('grid'), { childList: true });
  })()`);
  await h.eval(sw, `(() => {
    shots.stub = new Set();
    chrome.windows.onCreated.addListener(globalThis.slowCopy = (w) => shots.stub.add(w.id));
    chrome.tabs.onCreated.addListener(globalThis.noAttach = (t) => shots.noAttach.add(t.id));
  })()`);
  const s = await A.call('spaces_create', { name: 'late copy', url: `${SITE}/?late-copy=1` });
  try {
    await h.eval(sw, `chrome.windows.onCreated.removeListener(slowCopy); chrome.tabs.onCreated.removeListener(noAttach)`);
    const windowId = await h.eval<number>(sw, `chrome.tabs.get(${s.tabId}).then((t) => t.windowId)`);
    const card = `document.querySelector('.card[data-space="${s.spaceId}"]')`;
    let shown = '';
    for (let i = 0; i < 200 && !shown; i++) {
      shown = await h.eval<string>(ext, `${card}?.querySelector('.view img')?.getAttribute('src') ?? ''`);
      if (!shown) await sleep(50);
    }
    assert.equal(shown, await h.eval<string>(sw, 'LATE_COPY'), 'the late first copy was shown');
    assert.ok((await h.eval<number[]>(sw, 'shots.slowDone ?? []')).includes(windowId), 'the late copy came in');
    assert.ok(!(await h.eval<number[]>(sw, 'shots.cdp ?? []')).includes(s.tabId), 'no capture stood in for it');
    assert.ok(!(await h.eval<number[]>(ext, 'window.__lateRemoved')).includes(s.spaceId), 'the card was patched in place, not rebuilt');
  } finally {
    await h.eval(sw, 'shots.noAttach.clear()');
    await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
  }
});

// Device emulation (browser_emulate) belongs to the agent's work: it must not stay on the page
// while the human has control, other commands must not disturb or half-undo it, and a capture
// that is cut short must not leave the page at the size Chrome gave it for the capture.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, REMOTE_SITE, SITE, pngSize, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let ext: string; // harness session on the overview page (the human's buttons)
let sw: string; // harness session on the extension's service worker

interface Seen { w: number; h: number; dpr: number; touchPoints: number; coarse: boolean; phoneUa: boolean; y: number }
const SEEN = `({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio, touchPoints: navigator.maxTouchPoints, coarse: matchMedia('(pointer: coarse)').matches, phoneUa: /iPhone|Android/.test(navigator.userAgent), y: Math.round(scrollY) })`;

/** A Space on its own page, the human's session on that page, and what the page reports unemulated. */
async function open(name: string) {
  const space = await A.call('spaces_create', { name, url: `${SITE}/?emu=${name}` });
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `document.body.style.minHeight = '5000px'` });
  const human = await h.humanSession(`emu=${name}`);
  // The "debugging this browser" bar slides in after the first command and changes the height.
  let real = await h.eval<Seen>(human, SEEN);
  for (let i = 0; i < 20; i++) {
    await sleep(150);
    const now = await h.eval<Seen>(human, SEEN);
    if (now.h === real.h) break;
    real = now;
  }
  const seen = () => h.eval<Seen>(human, SEEN);
  return { ...(space as { spaceId: number; tabId: number }), human, real, seen };
}

before(async () => {
  await h.start();
  A = await h.agent('emulation');
  ext = await h.extensionPage('overview.html', { background: true });
  const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
  const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  assert.ok(worker);
  ({ sessionId: sw } = await h.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: worker.targetId, flatten: true }));
});
after(() => h.stop());

test('an emulated device is lifted while the human has control and is back when the agent resumes', async () => {
  const s = await open('handoff');
  await A.call('browser_emulate', { tabId: s.tabId, device: 'iPhone 15' });
  assert.equal((await s.seen()).w, 393);
  // Screenshots first, as an agent checking a mobile layout takes them.
  await A.call('browser_screenshot', { tabId: s.tabId, fullPage: true });
  await A.call('browser_screenshot', { tabId: s.tabId, target: '#btn' });

  const human = async (how: string) => {
    await sleep(500);
    const now = await s.seen();
    assert.deepEqual({ w: now.w, h: now.h, dpr: now.dpr, touchPoints: now.touchPoints, coarse: now.coarse, phoneUa: now.phoneUa },
      { w: s.real.w, h: s.real.h, dpr: s.real.dpr, touchPoints: s.real.touchPoints, coarse: s.real.coarse, phoneUa: false }, `the page the human gets after ${how}`);
  };
  const agent = async (how: string) => {
    const w = await A.call('browser_evaluate', { tabId: s.tabId, expression: '[innerWidth, devicePixelRatio, navigator.maxTouchPoints]' });
    assert.deepEqual(w.value, [393, 3, 5], `the emulation the agent set is back after ${how}`);
  };

  await A.call('space_handoff', { spaceId: s.spaceId, reason: 'Please sign in' });
  await human('space_handoff');
  await A.call('space_resume', { spaceId: s.spaceId });
  await agent('space_resume');

  await h.humanAction(ext, 'takeover', s.spaceId);
  await human('Take over');
  await h.humanAction(ext, 'giveback', s.spaceId);
  await agent('Give back');

  // A pause leaves the page as it is: the human's input stays blocked, and a command the pause
  // held runs on the emulated page at Resume (not on the real one, before a re-apply).
  await h.humanAction(ext, 'pause', s.spaceId);
  const held = A.call('browser_evaluate', { tabId: s.tabId, expression: '[innerWidth, devicePixelRatio, navigator.maxTouchPoints]' });
  await sleep(800);
  const paused = await s.seen();
  assert.deepEqual([paused.w, paused.dpr, paused.touchPoints], [393, 3, 5], 'the page while paused');
  await h.humanAction(ext, 'resume', s.spaceId);
  assert.deepEqual((await held).value, [393, 3, 5], 'a command held by the pause');
  await agent('Resume');

  // A reset is not undone when the agent comes back. The re-apply a resume queues runs before the
  // agent's next command, so that command sees it; the page takes a few frames to show it.
  await A.call('browser_emulate', { tabId: s.tabId, reset: true });
  await A.call('space_handoff', { spaceId: s.spaceId, reason: 'Check the page' });
  await A.call('space_resume', { spaceId: s.spaceId });
  assert.equal((await A.call('browser_evaluate', { tabId: s.tabId, expression: 'innerWidth' })).value, s.real.w, 'the reset stays (agent)');
  await sleep(500);
  assert.equal((await s.seen()).w, s.real.w, 'the reset stays (page)');
  await A.call('spaces_close', { spaceId: s.spaceId });
});

test('an emulation Chrome refuses does not replace the one on the page', async () => {
  const s = await open('refused');
  await A.call('browser_emulate', { tabId: s.tabId, device: 'iPhone 15' });
  const r = await A.callRaw('browser_emulate', { tabId: s.tabId, width: -1, height: 800 });
  assert.ok(r.isError, 'Chrome refuses a negative width');
  await A.call('space_handoff', { spaceId: s.spaceId, reason: 'Check the page' });
  await A.call('space_resume', { spaceId: s.spaceId });
  const w = await A.call('browser_evaluate', { tabId: s.tabId, expression: '[innerWidth, devicePixelRatio, navigator.maxTouchPoints]' });
  assert.deepEqual(w.value, [393, 3, 5], 'the iPhone is back after the hand-off');
  await A.call('spaces_close', { spaceId: s.spaceId });
});

test('a reset after fullPage and element screenshots stays reset', async () => {
  const s = await open('reset');
  await A.call('browser_emulate', { tabId: s.tabId, device: 'iPhone 15' });
  await A.call('browser_screenshot', { tabId: s.tabId, fullPage: true });
  await A.call('browser_screenshot', { tabId: s.tabId, target: '#btn' });
  await A.call('browser_emulate', { tabId: s.tabId, reset: true });
  await A.call('browser_screenshot', { tabId: s.tabId, fullPage: true });
  await sleep(500);
  const now = await s.seen();
  assert.deepEqual([now.w, now.h, now.dpr, now.touchPoints], [s.real.w, s.real.h, s.real.dpr, s.real.touchPoints]);
  await A.call('spaces_close', { spaceId: s.spaceId });
});

test('probing capabilities leaves an emulated device as it is and does not flash another size', async () => {
  const s = await open('probe');
  await A.call('browser_emulate', { tabId: s.tabId, device: 'iPhone 15' });
  // The page gets its resize event for the emulation a few frames later: let it pass first.
  await h.eval(s.human, 'new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)))');
  await sleep(300);
  await h.eval(s.human, `(() => { window.sizes = []; addEventListener('resize', () => sizes.push(innerWidth + 'x' + innerHeight)); })()`);
  await A.call('browser_capabilities', { tabId: s.tabId });
  await sleep(300);
  const now = await s.seen();
  assert.deepEqual([now.w, now.h, now.dpr], [393, 852, 3], 'still the emulated device');
  assert.deepEqual(await h.eval(s.human, 'sizes'), [], 'the page was not resized');
  await A.call('spaces_close', { spaceId: s.spaceId });
});

test('the probe does not resize a page that is not emulated either', async () => {
  const s = await open('probe-plain');
  await h.eval(s.human, `(() => { window.sizes = []; addEventListener('resize', () => sizes.push(innerWidth + 'x' + innerHeight)); })()`);
  await A.call('browser_capabilities', { tabId: s.tabId });
  await sleep(300);
  assert.deepEqual(await h.eval(s.human, 'sizes'), [], 'the page was not resized');
  await A.call('spaces_close', { spaceId: s.spaceId });
});

test('switching from a phone to a plain size or a desktop preset drops touch and the phone user agent, and the wheel scrolls', async () => {
  const s = await open('switch');
  const scrolls = async (what: string) => {
    await h.eval(s.human, 'scrollTo(0, 0)');
    const r = await A.call('browser_scroll', { tabId: s.tabId, dy: 600 });
    assert.ok(r.scroll.y > 300, `${what}: the wheel scrolled to ${r.scroll.y}`);
  };
  await A.call('browser_emulate', { tabId: s.tabId, device: 'iPhone 15' });
  await scrolls('iPhone 15');
  await A.call('browser_emulate', { tabId: s.tabId, device: 'Pixel 8' });
  await A.call('browser_emulate', { tabId: s.tabId, device: 'iPad' });
  await scrolls('iPad after two phones');

  await A.call('browser_emulate', { tabId: s.tabId, device: 'iPhone 15' });
  await A.call('browser_emulate', { tabId: s.tabId, width: 1280, height: 800 });
  let now = await s.seen();
  assert.deepEqual([now.w, now.h, now.dpr], [1280, 800, 1]);
  assert.deepEqual({ touchPoints: now.touchPoints, coarse: now.coarse }, { touchPoints: 0, coarse: false }, 'a plain size after a phone has no touch');
  await scrolls('1280x800 after iPhone 15');

  await A.call('browser_emulate', { tabId: s.tabId, device: 'iPhone 15' });
  await A.call('browser_emulate', { tabId: s.tabId, device: 'Desktop 1440' });
  now = await s.seen();
  assert.deepEqual({ w: now.w, touchPoints: now.touchPoints, phoneUa: now.phoneUa }, { w: 1440, touchPoints: 0, phoneUa: false }, 'a desktop preset after a phone is a desktop');
  await scrolls('Desktop 1440 after iPhone 15');

  await A.call('browser_emulate', { tabId: s.tabId, reset: true });
  await scrolls('after reset');
  await A.call('spaces_close', { spaceId: s.spaceId });
});

// Each tick of a scroll is one wheel step with its own route: the document under its point gets
// the permit. Chrome can answer a wheel before the page handled it, and scrolls for it only then.
// So the next step must wait for it: found by hit-testing a page not yet scrolled, its route would
// point into another document than the one the wheel lands in, whose shield cancels the wheel,
// and Chrome drops a scroll that comes while it ignores input again. A slow page (CPU throttled)
// and a cross-site frame the point moves into and out of make each of these happen: of the three
// ticks of 200 pixels, the first and the third go to the page, the second to the frame.
test('every wheel tick scrolls when the point crosses an iframe on a slow page', async () => {
  const s = await open('wheel');
  const frame = `http://localhost:${new URL(SITE).port}/frame.html`;
  await A.call('browser_evaluate', { tabId: s.tabId, expression: `new Promise((loaded) => {
    const at = Math.round(document.documentElement.clientHeight / 2);
    document.body.style.margin = document.body.style.padding = '0';
    document.body.innerHTML = '<div style="height:' + (at + 100) + 'px"></div><iframe style="display:block;width:100%;height:200px;border:0"></iframe><div style="height:5000px"></div>';
    const f = document.querySelector('iframe');
    f.onload = loaded;
    f.src = ${JSON.stringify(frame)};
  })` });
  await h.eval(s.human, `(() => { window.wheels = []; addEventListener('wheel', (e) => wheels.push(Math.round(scrollY)), { passive: true }); })()`);
  await A.call('browser_cdp', { tabId: s.tabId, method: 'Emulation.setCPUThrottlingRate', params: { rate: 4 } });
  try {
    for (let i = 1; i <= 3; i++) {
      await h.eval(s.human, 'scrollTo(0, 0); wheels.length = 0');
      await A.call('browser_scroll', { tabId: s.tabId, dy: 600 });
      let y = 0;
      for (let k = 0; k < 20 && y < 600; k++) (await sleep(100), y = await h.eval<number>(s.human, 'Math.round(scrollY)'));
      assert.equal(y, 600, `scroll ${i}: the page scrolled by every wheel tick`);
      assert.deepEqual(await h.eval(s.human, 'wheels'), [0, 400], `scroll ${i}: the page got the first and the third tick (the frame the second)`);
    }
  } finally {
    await A.call('browser_cdp', { tabId: s.tabId, method: 'Emulation.setCPUThrottlingRate', params: { rate: 1 } }).catch(() => {});
    await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
  }
});

/** Fails with a message naming `what` when `work` does not settle within `ms`, so a missed event
 *  fails the test at once instead of holding the job until its timeout. */
function within<T>(work: Promise<T>, what: string, ms = 30_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const late = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`timed out after ${ms} ms waiting for ${what}`)), ms); });
  return Promise.race([work, late]).finally(() => clearTimeout(timer));
}

/**
 * Watches the extension's captures of a tab from its service worker: `capture.started` resolves
 * once Chrome has got one of the tab's own PNG captures (also when it got it before the call: the
 * event is kept; the overview's JPEG preview of the tab is not the capture a test acts on), and `capture.seen` lists, in order, each human action the worker received
 * and each device metrics override it sent for the tab, with whether a capture was still running
 * then ("during") or not ("after"). That tells whether a test met the race it is about. With
 * `slowClear`, a clear of the device metrics reaches Chrome 300 ms late, as on a busy page.
 */
async function watchCaptures(tabId: number, { slowClear = false } = {}) {
  await h.eval(sw, `(() => {
    const send = chrome.debugger.sendCommand;
    const note = (what) => capture.seen.push(what + (capture.pending ? ' during' : ' after'));
    const human = (msg) => { if (msg?.type === 'overtake:human') note(msg.action); };
    let started;
    const began = new Promise((resolve) => { started = () => resolve('began'); });
    globalThis.capture = { pending: 0, seen: [], began, started, restore: () => { chrome.debugger.sendCommand = send; chrome.runtime.onMessage.removeListener(human); } };
    chrome.runtime.onMessage.addListener(human);
    chrome.debugger.sendCommand = (...args) => {
      const own = args[0].tabId === ${tabId} && !args[0].sessionId;
      if (own && args[1] === 'Emulation.setDeviceMetricsOverride') note('metrics');
      if (own && args[1] === 'Emulation.clearDeviceMetricsOverride') {
        note('clear');
        if (${slowClear}) return new Promise((r) => setTimeout(r, 300)).then(() => send.apply(chrome.debugger, args));
      }
      const sent = send.apply(chrome.debugger, args);
      if (own && args[1] === 'Page.captureScreenshot' && (args[2]?.format ?? 'png') === 'png') {
        capture.pending++;
        capture.started();
        sent.finally(() => capture.pending--).catch(() => {});
      }
      return sent;
    };
  })()`);
  return {
    // A missing watcher or a failed evaluation answers with something else than the sentinel.
    started: async (ms?: number) => {
      const got = await within(h.eval(sw, 'capture.began'), 'the extension to send Page.captureScreenshot', ms);
      assert.equal(got, 'began', 'the capture watcher reported a capture');
    },
    seen: () => within(h.eval<string[]>(sw, 'capture.seen'), 'the list of what the extension received'),
    // Runs in a finally: it must not replace the failure that got the test there.
    restore: () => h.eval(sw, 'capture.restore(); delete globalThis.capture').then(() => {}, () => {}),
  };
}

// Chrome can get the capture before the test asks for it: the wait must not depend on the order.
test('watchCaptures reports a capture that began before started() was called', async () => {
  const s = await open('began');
  const capture = await watchCaptures(s.tabId);
  try {
    await A.call('browser_screenshot', { tabId: s.tabId });
    await capture.started();
  } finally {
    await capture.restore();
    await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
  }
});

// The overview's JPEG preview of the tab is not the capture a test acts on.
test('watchCaptures does not take another kind of capture for the one it waits for', async () => {
  const s = await open('other');
  const capture = await watchCaptures(s.tabId);
  try {
    await A.call('browser_cdp', { tabId: s.tabId, method: 'Page.captureScreenshot', params: { format: 'jpeg', quality: 10 } });
    await assert.rejects(capture.started(1500), /timed out after 1500 ms waiting for the extension to send Page.captureScreenshot/);
    assert.equal(await h.eval(sw, 'capture.pending'), 0);
  } finally {
    await capture.restore();
    await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
  }
});

// A request to the browser that is never answered fails with the method named.
test('a DevTools request without an answer fails after its deadline', async () => {
  await assert.rejects(
    h.browser.send('Runtime.evaluate', { expression: 'new Promise(() => {})', awaitPromise: true }, sw, 300),
    /no answer to Runtime.evaluate within 300 ms/);
});

/** A raw capture of the emulated iPhone, big enough to still run while the test acts. */
const BIG_CAPTURE = { format: 'png', captureBeyondViewport: true, clip: { x: 0, y: 0, width: 393, height: 5000, scale: 1 } };

// For a capture with a clip, or of an emulated device, Chrome resizes the page's view for the
// capture and puts the size back when the capture ends. When the debugger detaches first (the
// human presses Stop), nothing puts it back: the page stays at the capture's size, in a corner
// of the window, with no emulation and no debugger left to explain it.
test('Stop while a screenshot is being captured leaves the page at its real size', async () => {
  const s = await open('stop');
  await A.call('browser_emulate', { tabId: s.tabId, device: 'iPhone 15' });
  const capture = await watchCaptures(s.tabId);
  try {
    const started = capture.started();
    const shot = A.call('browser_screenshot', { tabId: s.tabId, fullPage: true }).then(() => 'captured', (e: Error) => e.message);
    await started;
    await within(h.humanAction(ext, 'stop', s.spaceId), 'the extension to handle Stop');
    const outcome = await within(shot, 'the screenshot to settle after Stop');
    assert.equal((await capture.seen())[0], 'stop during', 'Stop reached the extension while the capture ran');
    await sleep(800);
    const now = await s.seen();
    assert.deepEqual([now.w, now.h, now.dpr], [s.real.w, s.real.h, s.real.dpr], `the page after Stop (the screenshot: ${outcome})`);
  } finally {
    await capture.restore();
    await h.humanAction(ext, 'close', s.spaceId).catch(() => {});
  }
});

// The same holds for a capture sent through browser_cdp (and the recorder's first frame): when the
// human takes over while it runs, the emulation Chrome puts back at its end is lifted again.
test('Take over while a raw CDP capture runs leaves the human the real page', async () => {
  const s = await open('rawshot');
  await A.call('browser_emulate', { tabId: s.tabId, device: 'iPhone 15' });
  const capture = await watchCaptures(s.tabId);
  try {
    const started = capture.started();
    const shot = A.call('browser_cdp', { tabId: s.tabId, method: 'Page.captureScreenshot', params: BIG_CAPTURE })
      .then(() => 'captured', (e: Error) => e.message);
    await started;
    await within(h.humanAction(ext, 'takeover', s.spaceId), 'the extension to handle Take over');
    const outcome = await within(shot, 'the capture to settle after Take over');
    assert.equal((await capture.seen())[0], 'takeover during', 'Take over reached the extension while the capture ran');
    await sleep(800);
    const now = await s.seen();
    assert.deepEqual([now.w, now.h, now.dpr, now.touchPoints], [s.real.w, s.real.h, s.real.dpr, s.real.touchPoints], `the page after Take over (the capture: ${outcome})`);
  } finally {
    await capture.restore();
    await h.humanAction(ext, 'close', s.spaceId).catch(() => {});
  }
});

// Take over waits for a capture in flight before it lifts the emulation. When the human gives
// control back meanwhile (the shortcut pressed twice), the engine applies its emulation again:
// the late lift must not undo it. The lift's clear is slowed so that, if it were sent, it would
// land after the engine's metrics rather than just before them.
test('Take over then Give back while a capture runs leaves the agent its emulated device', async () => {
  const s = await open('backforth');
  await A.call('browser_emulate', { tabId: s.tabId, device: 'iPhone 15' });
  const capture = await watchCaptures(s.tabId, { slowClear: true });
  try {
    const started = capture.started();
    const shot = A.call('browser_cdp', { tabId: s.tabId, method: 'Page.captureScreenshot', params: BIG_CAPTURE })
      .then(() => 'captured', (e: Error) => e.message);
    await started;
    const message = (action: string) => `chrome.runtime.sendMessage(${JSON.stringify({ type: 'overtake:human', action, spaceId: s.spaceId })})`;
    await within(h.eval(ext, `Promise.all([${message('takeover')}, ${message('giveback')}])`), 'the extension to handle Take over and Give back');
    const outcome = await within(shot, 'the capture to settle after Take over and Give back');
    await sleep(800);
    const w = await A.call('browser_evaluate', { tabId: s.tabId, expression: '[innerWidth, devicePixelRatio, navigator.maxTouchPoints, /iPhone/.test(navigator.userAgent)]' });
    assert.deepEqual(w.value, [393, 3, 5, true], 'the emulation the agent set');
    // The device's metrics wait for the capture in the extension's queue, as Take over's lift does;
    // the lift then finds the agent in control and clears nothing.
    assert.deepEqual(await capture.seen(), ['takeover during', 'giveback during', 'metrics after'],
      `control came back while the capture ran, and the engine applied the device again (the capture: ${outcome})`);
  } finally {
    await capture.restore();
    await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
  }
});

// Emulation the agent sets or clears through browser_cdp counts like browser_emulate's: a raw clear
// is not undone after a hand-off, and raw metrics come back like the others.
test('device metrics cleared or set through browser_cdp stay so across a hand-off', async () => {
  const s = await open('rawemu');
  // The page takes a few frames to report a new size.
  const agent = async () => (await sleep(500), (await A.call('browser_evaluate', { tabId: s.tabId, expression: '[innerWidth, devicePixelRatio]' })).value);
  await A.call('browser_emulate', { tabId: s.tabId, device: 'iPhone 15' });
  await A.call('browser_cdp', { tabId: s.tabId, method: 'Emulation.clearDeviceMetricsOverride', params: {} });
  await A.call('space_handoff', { spaceId: s.spaceId, reason: 'Check the page' });
  await A.call('space_resume', { spaceId: s.spaceId });
  assert.deepEqual(await agent(), [s.real.w, s.real.dpr], 'the raw clear stays');

  await A.call('browser_cdp', { tabId: s.tabId, method: 'Emulation.setDeviceMetricsOverride', params: { width: 500, height: 700, deviceScaleFactor: 2, mobile: false } });
  await A.call('space_handoff', { spaceId: s.spaceId, reason: 'Check the page' });
  await sleep(500);
  const human = await s.seen();
  assert.deepEqual([human.w, human.dpr], [s.real.w, s.real.dpr], 'the human gets the real page');
  await A.call('space_resume', { spaceId: s.spaceId });
  assert.deepEqual(await agent(), [500, 2], 'the raw metrics are back');
  await A.call('spaces_close', { spaceId: s.spaceId });
});

test('a time zone, extra headers and the like, also in a cross-site iframe, are lifted for the human and come back', async () => {
  const s = await open('overrides');
  const cdp = (method: string, params: object, sessionId?: string) => A.call('browser_cdp', { tabId: s.tabId, method, params, ...(sessionId ? { sessionId } : {}) });
  // What the page tells of itself, and what one of its requests does. The echo says the header it got.
  const ZONE = 'Intl.DateTimeFormat().resolvedOptions().timeZone';
  const LANG = 'Intl.NumberFormat().resolvedOptions().locale';
  const PAGE = `(async () => ({ zone: ${ZONE}, lang: ${LANG},
    header: await fetch('/api/echo-header').then((r) => r.text()),
    blocked: await fetch('/api/data?blocked-url=1').then(() => false, () => true) }))()`;
  await A.call('browser_evaluate', { tabId: s.tabId, expression: `new Promise((r) => {
    const f = document.createElement('iframe'); f.src = '${REMOTE_SITE}/?emu-frame=1'; f.onload = () => r(1); document.body.prepend(f); })` });
  let frame: { targetId: string } | undefined;
  for (let i = 0; i < 100 && !frame; i++, await sleep(50)) {
    const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
    frame = targetInfos.find((t) => t.url.includes('emu-frame=1'));
  }
  assert.ok(frame, 'the frame has a process of its own');
  const { sessionId: inFrame } = await h.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: frame.targetId, flatten: true });
  const { frames } = await A.call('browser_frames', { tabId: s.tabId }) as { frames: { url: string; sessionId?: string }[] };
  const child = frames.find((f) => f.url.includes('emu-frame=1'))?.sessionId;
  assert.ok(child, JSON.stringify(frames));
  const look = async () => ({ page: await h.eval(s.human, PAGE), frame: await h.eval(inFrame, ZONE) });
  const real = await look();
  assert.deepEqual([real.page.header, real.page.blocked], ['', false]);

  await cdp('Network.enable', {});
  await cdp('Emulation.setTimezoneOverride', { timezoneId: 'Pacific/Kiritimati' });
  await cdp('Emulation.setLocaleOverride', { locale: 'de-DE' });
  await cdp('Network.setExtraHTTPHeaders', { headers: { 'x-from-agent': 'yes' } });
  await cdp('Network.setBlockedURLs', { urls: ['*blocked-url*'] });
  await cdp('Emulation.setTimezoneOverride', { timezoneId: 'Asia/Tokyo' }, child);
  const set = { page: { zone: 'Pacific/Kiritimati', lang: 'de-DE', header: 'yes', blocked: true }, frame: 'Asia/Tokyo' };
  assert.deepEqual(await look(), set, 'the agent has its overrides');

  await A.call('space_handoff', { spaceId: s.spaceId, reason: 'Check the page' });
  await sleep(500);
  assert.deepEqual(await look(), real, 'the human gets the real page');
  await A.call('space_resume', { spaceId: s.spaceId });
  await A.call('browser_evaluate', { tabId: s.tabId, expression: '1' });
  assert.deepEqual(await look(), set, 'they are back with the agent');
  // Resetting the emulated device takes only what browser_emulate sets.
  await A.call('browser_emulate', { tabId: s.tabId, reset: true });
  await h.humanAction(ext, 'takeover', s.spaceId);
  await sleep(500);
  assert.deepEqual(await look(), real, 'the human gets the real page after Take over');
  await h.humanAction(ext, 'close', s.spaceId);
});

/** Ends the extension's debugger session on the tab, as Chrome does when the page goes to one it
 *  may not debug, and brings the page back to `url`. */
async function dropDebugger(tabId: number, url: string) {
  await h.eval(sw, `(async () => {
    const detached = new Promise((resolve) => chrome.debugger.onDetach.addListener(function seen(source) {
      if (source.tabId === ${tabId}) { chrome.debugger.onDetach.removeListener(seen); resolve(); }
    }));
    await chrome.tabs.update(${tabId}, { url: 'chrome://version/' });
    await detached;
    const loaded = new Promise((resolve) => chrome.tabs.onUpdated.addListener(function seen(id, info, tab) {
      if (id === ${tabId} && info.status === 'complete' && tab.url === ${JSON.stringify(url)}) { chrome.tabs.onUpdated.removeListener(seen); resolve(); }
    }));
    await chrome.tabs.update(${tabId}, { url: ${JSON.stringify(url)} });
    await loaded;
  })()`);
}

// The extension lifts only the tabs it saw emulation commands for. An emulation command that
// waits for the debugger to attach when the human takes over must not go on to apply it then.
test('an emulation command still attaching when the human takes over is not applied', async () => {
  const s = await open('attach');
  await h.eval(sw, `(() => {
    const attach = chrome.debugger.attach;
    globalThis.slowAttach = { restore: () => { chrome.debugger.attach = attach; } };
    chrome.debugger.attach = (...args) => args[0].tabId === ${s.tabId}
      ? new Promise((resolve) => { slowAttach.release = resolve; }).then(() => attach.apply(chrome.debugger, args))
      : attach.apply(chrome.debugger, args);
  })()`);
  try {
    await dropDebugger(s.tabId, `${SITE}/?emu=attach`);
    const touch = A.call('browser_cdp', { tabId: s.tabId, method: 'Emulation.setTouchEmulationEnabled', params: { enabled: true, maxTouchPoints: 5 } })
      .then(() => 'applied', (e: Error & { code: string }) => e.code);
    for (let i = 0; i < 100 && !await h.eval(sw, '!!slowAttach.release'); i++) await sleep(20);
    assert.ok(await h.eval(sw, '!!slowAttach.release'), 'the debugger was attaching');
    await sleep(300);
    await h.humanAction(ext, 'takeover', s.spaceId);
    await h.eval(sw, 'slowAttach.release()');
    const outcome = await touch;
    await sleep(500);
    const human = await h.humanSession('emu=attach');
    assert.equal(await h.eval(human, 'navigator.maxTouchPoints'), s.real.touchPoints, `the human page has no touch screen (the command: ${outcome})`);
    assert.equal(outcome, 'USER_IN_CONTROL', 'the command was refused');
  } finally {
    await h.eval(sw, 'slowAttach.restore(); slowAttach.release?.(); delete globalThis.slowAttach');
    await h.humanAction(ext, 'close', s.spaceId).catch(() => {});
  }
});

// A new debugger session starts without the emulation. When it starts during a pause (Chrome
// dropped the old one and the extension attached again), the device comes back at Resume.
test('a debugger session that starts during a pause gets the emulation at Resume', async () => {
  const s = await open('pause-attach');
  await A.call('browser_emulate', { tabId: s.tabId, device: 'iPhone 15' });
  await h.humanAction(ext, 'pause', s.spaceId);
  await dropDebugger(s.tabId, `${SITE}/?emu=pause-attach`);
  // Commands that unblock the queue head run during a pause: this one attaches the debugger again.
  await A.call('browser_cdp', { tabId: s.tabId, method: 'Debugger.resume', params: {} }).catch(() => {});
  await h.humanAction(ext, 'resume', s.spaceId);
  await sleep(300);
  const w = await A.call('browser_evaluate', { tabId: s.tabId, expression: '[innerWidth, devicePixelRatio, navigator.maxTouchPoints]' });
  assert.deepEqual(w.value, [393, 3, 5], 'the iPhone is back after Resume');
  await A.call('spaces_close', { spaceId: s.spaceId });
});

// Network.setUserAgentOverride sets the same user agent as Emulation.setUserAgentOverride: the
// one the agent set last is the one that comes back after a hand-off.
test('a user agent set through Network.setUserAgentOverride is the one applied again', async () => {
  const s = await open('netua');
  await A.call('browser_emulate', { tabId: s.tabId, device: 'iPhone 15' });
  await A.call('browser_cdp', { tabId: s.tabId, method: 'Network.setUserAgentOverride', params: { userAgent: 'OvertakeTest/1' } });
  await A.call('space_handoff', { spaceId: s.spaceId, reason: 'Check the page' });
  await sleep(500);
  assert.doesNotMatch(await h.eval(s.human, 'navigator.userAgent'), /OvertakeTest|iPhone/, 'the human gets the browser\'s user agent');
  await A.call('space_resume', { spaceId: s.spaceId });
  const ua = await A.call('browser_evaluate', { tabId: s.tabId, expression: 'navigator.userAgent' });
  assert.equal(ua.value, 'OvertakeTest/1');
  await A.call('spaces_close', { spaceId: s.spaceId });
});

// At a browser zoom below 100% the page's pixels are smaller than CSS pixels: the image is
// scaled up to CSS pixels, the units clicks take.
test('a viewport screenshot at 80% browser zoom is in CSS pixels', async () => {
  const s = await open('zoom');
  await h.eval(sw, `chrome.tabs.setZoomSettings(${s.tabId}, { scope: 'per-tab' }).then(() => chrome.tabs.setZoom(${s.tabId}, 0.8))`);
  try {
    await sleep(500);
    const [w, ht, dpr] = (await A.call('browser_evaluate', { tabId: s.tabId, expression: '[innerWidth, innerHeight, devicePixelRatio]' })).value;
    assert.ok(Math.abs(dpr - 0.8) < 0.001, `devicePixelRatio ${dpr}`);
    const r = await A.callRaw('browser_screenshot', { tabId: s.tabId });
    const size = pngSize(r.content.find((c: { type: string }) => c.type === 'image').data);
    const meta = JSON.parse(r.content.find((c: { type: string }) => c.type === 'text').text);
    assert.deepEqual([size.width, size.height, meta.scale], [w, ht, 1]);
  } finally {
    await h.eval(sw, `chrome.tabs.setZoom(${s.tabId}, 0)`).catch(() => {});
    await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
  }
});

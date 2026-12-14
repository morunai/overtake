// Device emulation (browser_emulate) belongs to the agent's work: it must not stay on the page
// while the human has control, other commands must not disturb or half-undo it, and a capture
// that is cut short must not leave the page at the size Chrome gave it for the capture.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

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

  // A reset made while the human had control is not undone when the agent comes back.
  await A.call('browser_emulate', { tabId: s.tabId, reset: true });
  await A.call('space_handoff', { spaceId: s.spaceId, reason: 'Check the page' });
  await A.call('space_resume', { spaceId: s.spaceId });
  assert.equal((await s.seen()).w, s.real.w);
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

/**
 * Watches the extension's captures of a tab from its service worker: `capture.started` resolves
 * when Chrome gets one, and `capture.seen` lists, in order, each human action the worker received
 * and each device metrics override it sent for the tab, with whether a capture was still running
 * then ("during") or not ("after"). That tells whether a test met the race it is about. With
 * `slowClear`, a clear of the device metrics reaches Chrome 300 ms late, as on a busy page.
 */
async function watchCaptures(tabId: number, { slowClear = false } = {}) {
  await h.eval(sw, `(() => {
    const send = chrome.debugger.sendCommand;
    const note = (what) => capture.seen.push(what + (capture.pending ? ' during' : ' after'));
    const human = (msg) => { if (msg?.type === 'overtake:human') note(msg.action); };
    globalThis.capture = { pending: 0, seen: [], restore: () => { chrome.debugger.sendCommand = send; chrome.runtime.onMessage.removeListener(human); } };
    chrome.runtime.onMessage.addListener(human);
    chrome.debugger.sendCommand = (...args) => {
      const own = args[0].tabId === ${tabId} && !args[0].sessionId;
      if (own && args[1] === 'Emulation.setDeviceMetricsOverride') note('metrics');
      if (own && args[1] === 'Emulation.clearDeviceMetricsOverride') {
        note('clear');
        if (${slowClear}) return new Promise((r) => setTimeout(r, 300)).then(() => send.apply(chrome.debugger, args));
      }
      const sent = send.apply(chrome.debugger, args);
      if (own && args[1] === 'Page.captureScreenshot') {
        capture.pending++;
        capture.started?.();
        sent.finally(() => capture.pending--).catch(() => {});
      }
      return sent;
    };
  })()`);
  return {
    started: () => h.eval(sw, 'new Promise((resolve) => { capture.started = resolve; })'),
    seen: () => h.eval<string[]>(sw, 'capture.seen'),
    restore: () => h.eval(sw, 'capture.restore(); delete globalThis.capture'),
  };
}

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
    await h.humanAction(ext, 'stop', s.spaceId);
    const outcome = await shot;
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
    await h.humanAction(ext, 'takeover', s.spaceId);
    const outcome = await shot;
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
    await h.eval(ext, `Promise.all([${message('takeover')}, ${message('giveback')}])`);
    const outcome = await shot;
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

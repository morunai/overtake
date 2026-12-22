// Apps whose feature UI lives in iframes (cloud consoles): selectors, typing, waits and
// snapshots reach into same-origin and cross-site iframes; results stay small.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { Harness, REMOTE_SITE, SITE, envPort, pngSize, reEscape, sleep, startSite, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let tabId: number;

const code = (e: unknown) => (e as { code?: string }).code;
const inFeature = async (expr: string) => (await A.call('browser_evaluate', { tabId, expression: `document.getElementById('feature').contentWindow.${expr}` })).value;
const remoteFrame = async () => (await A.call('browser_frames', { tabId })).frames.find((f: { outOfProcess: boolean; sessionId?: string }) => f.outOfProcess && f.sessionId);
const inRemote = async (expr: string) => (await A.call('browser_evaluate', { tabId, frameId: (await remoteFrame()).frameId, expression: expr })).value;

// A second origin on the same site (127.0.0.1, another port): its frames share the page's
// process, but the page's script cannot reach into them. E2E_ALT_PORT and E2E_ALT2_PORT move them.
const ALT_PORT = envPort('E2E_ALT_PORT', 8767);
const ALT2_PORT = envPort('E2E_ALT2_PORT', 8768);
let alt: Server;
let alt2: Server;

before(async () => {
  alt = await startSite(ALT_PORT, 'E2E_ALT_PORT');
  alt2 = await startSite(ALT2_PORT, 'E2E_ALT2_PORT');
  await h.start();
  A = await h.agent('iframes');
  ({ tabId } = await A.call('spaces_create', { name: 'iframes' }));
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html` });
});
after(async () => {
  await h.stop();
  alt?.close();
  alt2?.close();
});

test('waits find selectors and text inside same-origin and cross-site iframes', async () => {
  await A.call('browser_wait', { tabId, selector: '#run' });
  await A.call('browser_wait', { tabId, selector: 'text=Run remote query', timeoutMs: 15_000 });
  await A.call('browser_wait', { tabId, text: 'Select up to 50 log groups' });
  await A.call('browser_wait', { tabId, text: 'Run remote query' });
  await A.call('browser_wait', { tabId, selector: 'text=Nope not here', state: 'hidden' });
  await assert.rejects(A.call('browser_wait', { tabId, selector: 'text=Nope not here', timeoutMs: 300 }), (e: Error) => code(e) === 'TIMEOUT');
  await assert.rejects(A.call('browser_wait', { tabId, selector: 'xpath=//[', timeoutMs: 300 }), (e: Error) => code(e) === 'BAD_REQUEST');
  // Checked before the clock starts: even a timeout too short for any probe reports the syntax.
  await assert.rejects(A.call('browser_wait', { tabId, selector: 'xpath=//[', timeoutMs: 1 }), (e: Error) => code(e) === 'BAD_REQUEST');
  await assert.rejects(A.call('browser_wait', { tabId, selector: 'div[', timeoutMs: 1 }), (e: Error) => code(e) === 'BAD_REQUEST');
});

test('actions resolve selectors in iframes: the top document first, then same-origin, then cross-site', async () => {
  const r = await A.call('browser_click', { tabId, target: 'text=Run query', waitForText: 'row 1 for all' });
  assert.equal(r.appeared, 'row 1 for all');
  assert.equal(await inFeature('runs'), 1);
  // The top document wins when it has the match.
  await A.call('browser_click', { tabId, target: 'text=Top button' });
  // Cross-site iframe: clicked at the right place, and the result says where it matched.
  const x = await A.call('browser_click', { tabId, target: 'text=Run remote query' });
  assert.match(x.clicked, new RegExp(`in cross-site iframe ${reEscape(REMOTE_SITE)}/iframe-app-inner\\.html\\?remote=…`));
  assert.equal(await inRemote('runs'), 1);
  // Several matches across frames are ambiguous, as in one document.
  const many = await A.call('browser_click', { tabId, target: 'td' }).then(() => null, (e: Error) => e);
  assert.equal(code(many), 'ELEMENT_AMBIGUOUS');
  // The matches in the frame are listed with refs the next click accepts.
  assert.match((many as Error).message, /Matches \(names are page text, quoted[^)]*\): @\d+ cell;/);
  const ref = /@(\d+) /.exec((many as Error).message.split('Matches')[1])![1];
  await A.call('browser_click', { tabId, target: `@${ref}` });
  await assert.rejects(A.call('browser_click', { tabId, target: 'text=Nowhere at all' }), (e: Error) => code(e) === 'ELEMENT_NOT_FOUND');
});

test('browser_type clears and reports the focused field inside iframes, with small values', async () => {
  let r = await A.call('browser_type', { tabId, target: '#search', text: 'member-prd' });
  assert.equal(r.value, 'member-prd');
  // No target: focus is still in the iframe's input, and clear empties it first.
  r = await A.call('browser_type', { tabId, text: '/member-prd/ecs', clear: true });
  assert.equal(r.value, '/member-prd/ecs');
  assert.equal(await inFeature(`document.getElementById('search').value`), '/member-prd/ecs');
  // contenteditable in an iframe.
  r = await A.call('browser_type', { tabId, target: '#editor', text: 'fields @timestamp', clear: true });
  assert.equal(r.value, 'fields @timestamp');
  // Long values are cut; passwords report only their length.
  r = await A.call('browser_type', { tabId, target: '#search', text: 'x'.repeat(500), clear: true });
  assert.equal(r.value, 'x'.repeat(200) + '…(+300 chars)');
  r = await A.call('browser_type', { tabId, target: '#pw', text: 'hunter2' });
  assert.equal(r.value, '(password, 7 chars)');
  // Focus on something that is not a text field: no value (not the page's whole text).
  await A.call('browser_click', { tabId, target: '#top' });
  r = await A.call('browser_type', { tabId, text: 'q' });
  assert.equal(r.value, null);
  // A cross-site iframe's field.
  r = await A.call('browser_type', { tabId, target: 'text=Remote search', text: 'abc' });
  assert.equal(r.value, 'abc');
  r = await A.call('browser_type', { tabId, text: '/x', clear: true });
  assert.equal(r.value, '/x');
  assert.equal(await inRemote(`document.getElementById('search').value`), '/x');
});

test('snapshots include table rows inside iframes, in the viewport scope too', async () => {
  // Run our own query so rows from the selector test cannot satisfy the wait.
  await inFeature(`document.getElementById('search').value = 'snapshot'`);
  await inFeature(`document.getElementById('run').click()`);
  await A.call('browser_wait', { tabId, text: 'row 1 for snapshot' });
  for (const scope of ['viewport', 'full_page']) {
    const s = await A.call('browser_snapshot', { tabId, scope });
    assert.match(s, /row 1 for snapshot/, `${scope}:\n${s}`);
    assert.match(s, /Run remote query/, `${scope}:\n${s}`);
  }
});

test('snapshots follow nested iframes, and their refs click in the right place', async () => {
  const s = await A.call('browser_snapshot', { tabId, scope: 'full_page' });
  const refs = [...s.matchAll(/iframe "Nested frame" @\d+(?: \[origin=\S+\])?\n\s+- button "Inner frame button" (@\d+)/g)].map((m) => m[1]);
  assert.equal(refs.length, 2, s); // one in the same-origin frame, one in the cross-site frame
  await A.call('browser_click', { tabId, target: refs[0] });
  assert.equal(await inFeature(`document.getElementById('nested').contentDocument.getElementById('innerOut').textContent`), 'inner: 1');
  await A.call('browser_click', { tabId, target: refs[1] });
  assert.equal(await inRemote(`document.getElementById('nested').contentDocument.getElementById('innerOut').textContent`), 'inner: 1');
  // Selectors reach nested same-origin frames too. The page's own frames come first: the
  // cross-site frame's copy is searched only when the page has none.
  await A.call('browser_click', { tabId, target: '#inner' });
  assert.equal(await inFeature(`document.getElementById('nested').contentDocument.getElementById('innerOut').textContent`), 'inner: 2');
  assert.equal(await inRemote(`document.getElementById('nested').contentDocument.getElementById('innerOut').textContent`), 'inner: 1');
});

test('browser_evaluate awaits a returned Promise (async IIFE)', async () => {
  const ev = (expression: string, extra: Record<string, unknown> = {}) => A.call('browser_evaluate', { tabId, expression, ...extra });
  assert.equal((await ev('(async () => { await new Promise((r) => setTimeout(r, 50)); return 1; })()')).value, 1);
  assert.deepEqual((await ev('(async () => ({ a: [1, 2] }))()')).value, { a: [1, 2] });
  assert.deepEqual((await ev('Promise.resolve({ b: 2 })')).value, { b: 2 });
  assert.equal((await ev('await new Promise((r) => setTimeout(r, 20)); 7')).value, 7);
  const rej = await ev('(async () => { throw new Error("nope") })()');
  assert.equal(rej.ok, false);
  assert.match(rej.exception, /nope/);
  assert.deepEqual((await ev('({ c: 3 })')).value, { c: 3 });
  assert.equal((await ev('NaN')).value, 'NaN');
  const cyc = await ev('(() => { const o = {}; o.o = o; return o; })()');
  assert.equal(cyc.ok, true);
  assert.equal(cyc.value, 'Object');
  assert.match(String((await ev('(async () => 1)()', { awaitPromise: false })).value), /Promise/);
  // browser_run's evaluate(fn) with an async function.
  const run = await A.call('browser_run', { tabId, script: 'return await evaluate(async () => { await new Promise((r) => setTimeout(r, 20)); return 5; });' });
  assert.equal(run.result, 5);
});

test('action results repeat the url only when it changed, and cut long ones', async () => {
  let r = await A.call('browser_click', { tabId, target: '#top' });
  assert.equal(r.url, undefined, JSON.stringify(r));
  assert.equal(r.title, undefined);
  await A.call('browser_evaluate', { tabId, expression: `history.pushState({}, '', '?q=' + 'y'.repeat(600))` });
  r = await A.call('browser_click', { tabId, target: '#top' });
  assert.match(r.url, new RegExp(`^${reEscape(SITE)}/iframe-app\\.html\\?q=y+…\\(\\+\\d+ chars\\)$`));
  assert.ok(r.url.length < 330);
  assert.equal(r.title, 'Iframe App');
  r = await A.call('browser_press', { tabId, keys: 'Shift' });
  assert.equal(r.url, undefined);
});

test('screenshots are in CSS pixels by default on a HiDPI page; hiDpi gives device pixels', async () => {
  await A.call('browser_cdp', { tabId, method: 'Emulation.setDeviceMetricsOverride', params: { width: 800, height: 600, deviceScaleFactor: 2, mobile: false } });
  try {
    const shot = async (extra: Record<string, unknown> = {}) => {
      const r = await A.callRaw('browser_screenshot', { tabId, ...extra });
      return { size: pngSize(r.content.find((c) => c.type === 'image').data), meta: JSON.parse(r.content.find((c) => c.type === 'text').text) };
    };
    const css = await shot();
    // The whole view, with its scrollbars (meta.viewport leaves out classic ones), as clip says.
    const view = (await A.call('browser_evaluate', { tabId, expression: '[innerWidth, innerHeight]' })).value;
    assert.deepEqual([css.size.width, css.size.height], view);
    assert.deepEqual([css.meta.clip.width, css.meta.clip.height], view);
    assert.equal(css.meta.scale, 1);
    const dev = await shot({ hiDpi: true });
    assert.equal(dev.meta.scale, 2);
    assert.ok(Math.abs(dev.size.width - 2 * dev.meta.viewport.width) <= 40, `${dev.size.width} vs ${dev.meta.viewport.width}`);
    const el = await shot({ target: '#top' });
    const box = await A.call('browser_evaluate', { tabId, expression: `(() => { const r = document.getElementById('top').getBoundingClientRect(); return [r.width, r.height]; })()` });
    assert.ok(Math.abs(el.size.width - box.value[0]) <= 2, `${el.size.width} vs ${box.value[0]}`);
  } finally {
    await A.call('browser_cdp', { tabId, method: 'Emulation.clearDeviceMetricsOverride', params: {} });
  }
});

test('frames of another origin on the same site, and a scaled cross-site frame', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?alt=${ALT_PORT}&scaled=1` });
  await A.call('browser_wait', { tabId, selector: 'text=Run alt query' });
  await A.call('browser_wait', { tabId, text: 'Run alt query' });
  const altFrame = (await A.call('browser_frames', { tabId })).frames.find((f: { url: string }) => f.url.includes(`:${ALT_PORT}/`));
  const inAlt = async (expr: string) => (await A.call('browser_evaluate', { tabId, frameId: altFrame.frameId, expression: expr })).value;
  await A.call('browser_click', { tabId, target: 'text=Run alt query' });
  assert.equal(await inAlt('runs'), 1);
  let r = await A.call('browser_type', { tabId, target: 'text=Alt search', text: 'abc' });
  assert.equal(r.value, 'abc');
  r = await A.call('browser_type', { tabId, text: 'XYZ', clear: true });
  assert.equal(r.value, 'XYZ');
  assert.equal(await inAlt(`document.getElementById('search').value`), 'XYZ');
  // A visible element is not "hidden", even while the page is too busy to answer.
  await assert.rejects(A.call('browser_wait', { tabId, selector: 'text=Run alt query', state: 'hidden', timeoutMs: 300 }), (e: Error) => code(e) === 'TIMEOUT');
  await A.call('browser_evaluate', { tabId, expression: 'setTimeout(() => { const end = Date.now() + 1200; while (Date.now() < end) {} }, 0); 1' });
  await assert.rejects(A.call('browser_wait', { tabId, selector: '#top', state: 'hidden', timeoutMs: 400 }), (e: Error) => code(e) === 'TIMEOUT');
  // The cross-site frame is drawn at half size: clicks and element screenshots map through that.
  await A.call('browser_wait', { tabId, selector: 'text=Run remote query', timeoutMs: 15_000 });
  const before = await inRemote('runs');
  await A.call('browser_click', { tabId, target: 'text=Run remote query' });
  assert.equal(await inRemote('runs'), before + 1);
  const shot = await A.callRaw('browser_screenshot', { tabId, target: 'text=Run remote query' });
  const clip = JSON.parse(shot.content.find((c) => c.type === 'text').text).clip;
  const box = (await A.call('browser_evaluate', { tabId, expression: `(() => { const r = document.getElementById('remote').getBoundingClientRect(); return [r.x, r.y, r.right, r.bottom]; })()` })).value;
  assert.ok(clip.x >= box[0] && clip.y >= box[1] && clip.x + clip.width <= box[2] + 1 && clip.y + clip.height <= box[3] + 1, `${JSON.stringify(clip)} in ${box}`);
});

test('a busy frame cannot prove absence; once it answers, waits go on', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html` });
  await A.call('browser_wait', { tabId, selector: 'text=Run remote query', timeoutMs: 15_000 });
  const f = await remoteFrame();
  await A.call('browser_evaluate', { tabId, frameId: f.frameId, expression: 'setTimeout(() => { const end = Date.now() + 1500; while (Date.now() < end) {} }, 0); 1' });
  // The busy frame does not answer in time: "hidden" is not proven from its silence.
  await assert.rejects(A.call('browser_wait', { tabId, selector: 'text=Nope not here', state: 'hidden', timeoutMs: 400 }), (e: Error) => code(e) === 'TIMEOUT');
  // Calls to a tab run in order, so the next ones wait for the frame, then succeed.
  await A.call('browser_wait', { tabId, selector: '#top', timeoutMs: 5000 });
  await A.call('browser_wait', { tabId, selector: 'text=Nope not here', state: 'hidden', timeoutMs: 5000 });
});

test('a frame of another origin inside a cross-site frame is searched, typed into and waited on', async (t) => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?remotealt=${ALT_PORT}` });
  await A.call('browser_wait', { tabId, selector: 'text=Run alt query', state: 'attached', timeoutMs: 15_000 });
  await A.call('browser_wait', { tabId, text: 'Run alt query' });
  // Chrome sizes a frame nested in a cross-site frame only when the window paints; the test
  // browser's window may be covered on screen and not painting. Then its elements are found but
  // have no size, and clicking or typing there is checked only when it does paint.
  const shown = await A.call('browser_wait', { tabId, selector: 'text=Run alt query', timeoutMs: 3000 }).then(() => true, () => false);
  if (!shown) {
    t.diagnostic('the nested frame has no size (window not painting); click and type not checked');
    return;
  }
  await A.call('browser_click', { tabId, target: 'text=Run alt query' });
  await A.call('browser_wait', { tabId, text: 'row 1 for all' });
  let r = await A.call('browser_type', { tabId, target: 'text=Alt search', text: 'abc' });
  assert.equal(r.value, 'abc');
  r = await A.call('browser_type', { tabId, text: 'XYZ', clear: true });
  assert.equal(r.value, 'XYZ');
});

test('a frame the page cannot reach and its nested frame are each searched once', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?alt=${ALT_PORT}&only=alt` });
  await A.call('browser_wait', { tabId, selector: '#inner' });
  await A.call('browser_click', { tabId, target: '#inner' });
  await A.call('browser_wait', { tabId, text: 'inner: 1' });
});

test('element screenshots stay inside the frame, and a pinch-zoomed viewport capture keeps the zoom', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?wide=1` });
  await A.call('browser_wait', { tabId, selector: '#wide' });
  const shot = await A.callRaw('browser_screenshot', { tabId, target: '#wide' });
  const clip = JSON.parse(shot.content.find((c) => c.type === 'text').text).clip;
  const box = (await A.call('browser_evaluate', { tabId, expression: `(() => { const r = document.getElementById('feature').getBoundingClientRect(); return [r.x, r.y, r.right, r.bottom]; })()` })).value;
  assert.ok(clip.x >= box[0] - 1 && clip.y >= box[1] - 1 && clip.x + clip.width <= box[2] + 1 && clip.y + clip.height <= box[3] + 1, `${JSON.stringify(clip)} in ${box}`);
  await A.call('browser_cdp', { tabId, method: 'Emulation.setPageScaleFactor', params: { pageScaleFactor: 2 } });
  try {
    const r = await A.callRaw('browser_screenshot', { tabId });
    const meta = JSON.parse(r.content.find((c) => c.type === 'text').text);
    const size = pngSize(r.content.find((c) => c.type === 'image').data);
    // Left as it is (a clip would reset the zoom); scale says how to convert.
    assert.equal(meta.scale, 2);
    assert.ok(Math.abs(size.width - 2 * meta.viewport.width) <= 30, `${JSON.stringify(size)} vs ${JSON.stringify(meta.viewport)}`);
    assert.equal((await A.call('browser_evaluate', { tabId, expression: 'visualViewport.scale' })).value, 2);
  } finally {
    await A.call('browser_cdp', { tabId, method: 'Emulation.setPageScaleFactor', params: { pageScaleFactor: 1 } });
  }
});

test('hidden or covered iframes are not clicked through, and nested-frame screenshots stay inside', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?traps=1` });
  await A.call('browser_wait', { tabId, selector: '#big', state: 'attached' });
  // An element in a visibility:hidden iframe is hidden, and clicking it would hit the page.
  await A.call('browser_wait', { tabId, selector: '#ghost', state: 'hidden' });
  await assert.rejects(A.call('browser_wait', { tabId, selector: '#ghost', timeoutMs: 300 }), (e: Error) => code(e) === 'TIMEOUT');
  await assert.rejects(A.call('browser_click', { tabId, target: '#ghost' }), (e: Error) => code(e) === 'ELEMENT_NOT_ACTIONABLE' && /iframe it is in is hidden/.test(e.message));
  assert.equal((await A.call('browser_evaluate', { tabId, expression: 'underClicks' })).value, 0);
  // Page elements drawn over a same-origin and a cross-site frame.
  await assert.rejects(A.call('browser_click', { tabId, target: 'text=Run query' }), (e: Error) => code(e) === 'ELEMENT_NOT_ACTIONABLE' && /covered by div\.cover/.test(e.message));
  await A.call('browser_wait', { tabId, selector: 'text=Run remote query', timeoutMs: 15_000 });
  await assert.rejects(A.call('browser_click', { tabId, target: 'text=Run remote query' }), (e: Error) => code(e) === 'ELEMENT_NOT_ACTIONABLE' && /covered by div/.test(e.message));
  // A large element in a frame nested in a small frame: cut to the outer frame.
  const shot = await A.callRaw('browser_screenshot', { tabId, target: '#big' });
  const clip = JSON.parse(shot.content.find((c) => c.type === 'text').text).clip;
  const box = (await A.call('browser_evaluate', { tabId, expression: `(() => { const r = document.getElementById('outer').getBoundingClientRect(); return [r.x + scrollX, r.y + scrollY, r.right + scrollX, r.bottom + scrollY]; })()` })).value;
  assert.ok(clip.x >= box[0] - 1 && clip.y >= box[1] - 1 && clip.x + clip.width <= box[2] + 1 && clip.y + clip.height <= box[3] + 1, `${JSON.stringify(clip)} in ${box}`);
  // hiDpi with a clip under pinch zoom: scale matches the image.
  await A.call('browser_cdp', { tabId, method: 'Emulation.setPageScaleFactor', params: { pageScaleFactor: 2 } });
  try {
    const r = await A.callRaw('browser_screenshot', { tabId, fullPage: true, hiDpi: true });
    const meta = JSON.parse(r.content.find((c) => c.type === 'text').text);
    const size = pngSize(r.content.find((c) => c.type === 'image').data);
    assert.ok(Math.abs(size.width - meta.scale * meta.clip.width) <= 2, `${size.width} vs ${meta.scale} * ${meta.clip.width}`);
  } finally {
    await A.call('browser_cdp', { tabId, method: 'Emulation.setPageScaleFactor', params: { pageScaleFactor: 1 } });
  }
});

test('clicks are checked against the page itself across origin boundaries; screenshots too', async () => {
  // A same-site frame of another origin, covered by the page: the cover must not get the click.
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?alt=${ALT_PORT}&traps=1` });
  await A.call('browser_wait', { tabId, selector: 'text=Run alt query' });
  await assert.rejects(A.call('browser_click', { tabId, target: 'text=Run alt query' }), (e: Error) => code(e) === 'ELEMENT_NOT_ACTIONABLE' && /covered by div\.cover/.test(e.message));
  // A large element in a cross-origin frame nested in a small same-origin frame: cut to the
  // small frame.
  await A.call('browser_wait', { tabId, selector: '#wide', state: 'attached' });
  const shot = await A.callRaw('browser_screenshot', { tabId, target: '#wide' });
  const clip = JSON.parse(shot.content.find((c) => c.type === 'text').text).clip;
  const box = (await A.call('browser_evaluate', { tabId, expression: `(() => { const r = document.getElementById('outer').getBoundingClientRect(); return [r.x + scrollX, r.y + scrollY, r.right + scrollX, r.bottom + scrollY]; })()` })).value;
  assert.ok(clip.x >= box[0] - 1 && clip.y >= box[1] - 1 && clip.x + clip.width <= box[2] + 1 && clip.y + clip.height <= box[3] + 1, `${JSON.stringify(clip)} in ${box}`);
  // The same frame hidden: its elements are hidden and not clicked.
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?alt=${ALT_PORT}&althidden=1` });
  await A.call('browser_wait', { tabId, selector: 'text=Run alt query', state: 'attached' });
  await A.call('browser_wait', { tabId, selector: 'text=Run alt query', state: 'hidden' });
  await assert.rejects(A.call('browser_wait', { tabId, selector: 'text=Run alt query', timeoutMs: 400 }), (e: Error) => code(e) === 'TIMEOUT');
  await assert.rejects(A.call('browser_click', { tabId, target: 'text=Run alt query' }), (e: Error) => code(e) === 'ELEMENT_NOT_ACTIONABLE');
  // A cross-site frame inside a same-origin frame that the page covers.
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?deepremote=1&traps=1` });
  await A.call('browser_wait', { tabId, selector: 'text=Run deep query', state: 'attached', timeoutMs: 15_000 });
  await assert.rejects(A.call('browser_click', { tabId, target: 'text=Run deep query' }), (e: Error) => code(e) === 'ELEMENT_NOT_ACTIONABLE' && /covered by div\.cover/.test(e.message));
  // A cross-site frame inside a shadow root, not covered: clicked.
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?shadow=1` });
  await A.call('browser_wait', { tabId, selector: 'text=Run shadow query', timeoutMs: 15_000 });
  await A.call('browser_click', { tabId, target: 'text=Run shadow query' });
  await A.call('browser_wait', { tabId, text: 'row 1 for all' });
});

test('every frame level is checked, scaled frames map per axis, and top-page matches resolve fast', async () => {
  // Three same-site origins nested; the middle document covers the innermost frame.
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?alt=${ALT_PORT}&altnest=${ALT2_PORT}&covernest=1` });
  await A.call('browser_wait', { tabId, selector: 'text=Run deep query', timeoutMs: 15_000 });
  await assert.rejects(A.call('browser_click', { tabId, target: 'text=Run deep query' }), (e: Error) => code(e) === 'ELEMENT_NOT_ACTIONABLE' && /covered by div\.nestcover/.test(e.message));
  // Without the cover, the same click goes through.
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?alt=${ALT_PORT}&altnest=${ALT2_PORT}` });
  await A.call('browser_wait', { tabId, selector: 'text=Run deep query', timeoutMs: 15_000 });
  await A.call('browser_click', { tabId, target: 'text=Run deep query' });
  // A frame squashed vertically only.
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?squash=1` });
  await A.call('browser_wait', { tabId, selector: '#run' });
  await A.call('browser_click', { tabId, target: 'text=Run query' });
  assert.equal(await inFeature('runs'), 1);
  // Many matches inside a frame do not slow down a match in the top document: a match there
  // ends the search before any frame is scanned. Counted, not timed, so a slow machine does not
  // fail it: the text search reads a document's elements with querySelectorAll('body *').
  await A.call('browser_evaluate', { tabId, expression: `(() => {
    const d = document.getElementById('feature').contentDocument;
    for (let i = 0; i < 3000; i++) { const b = d.createElement('button'); b.textContent = 'Top button'; d.body.append(b); }
    window.__frameScans = 0;
    const all = d.querySelectorAll.bind(d);
    d.querySelectorAll = (sel) => { if (sel === 'body *') window.__frameScans++; return all(sel); };
    return 1;
  })()` });
  await A.call('browser_click', { tabId, target: 'text=Top button' });
  const scans = await A.call('browser_evaluate', { tabId, expression: 'window.__frameScans' });
  assert.equal(scans.value, 0, 'the frame with 3000 matches was not searched');
});

test('rotated frames are not clicked unchecked; hidden copies do not get in the way', async () => {
  for (const id of ['feature', 'remote', 'alt']) {
    await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?alt=${ALT_PORT}&rotate=${id}` });
    const label = id === 'feature' ? 'Run query' : id === 'remote' ? 'Run remote query' : 'Run alt query';
    await A.call('browser_wait', { tabId, selector: `text=${label}`, timeoutMs: 15_000 });
    await assert.rejects(A.call('browser_click', { tabId, target: `text=${label}` }), (e: Error) => code(e) === 'ELEMENT_NOT_ACTIONABLE' && /rotated or skewed/.test(e.message), id);
    await A.call('browser_click', { tabId, target: `text=${label}`, force: true });
  }
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?alt=${ALT_PORT}&dupes=1` });
  await A.call('browser_wait', { tabId, selector: 'text=Run alt query' });
  await A.call('browser_click', { tabId, target: 'text=Run query' });
  assert.equal(await inFeature('runs'), 1);
  await A.call('browser_click', { tabId, target: 'text=Run alt query' });
});

test('visibility:hidden copies are hidden, and text in a hidden frame does not satisfy a wait', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?vishidden=1` });
  await A.call('browser_wait', { tabId, selector: 'text=Run remote query', timeoutMs: 15_000 });
  const before = await inRemote('runs');
  await A.call('browser_click', { tabId, target: 'text=Run remote query' });
  assert.equal(await inRemote('runs'), before + 1);
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?remotehidden=1` });
  await A.call('browser_wait', { tabId, selector: 'text=Run remote query', state: 'attached', timeoutMs: 15_000 });
  await assert.rejects(A.call('browser_wait', { tabId, text: 'Run remote query', timeoutMs: 500 }), (e: Error) => code(e) === 'TIMEOUT');
  await A.call('browser_wait', { tabId, text: 'Run query' });
});

test('a button in a closed shadow root inside a frame is clicked by its ref', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?closed=1` });
  await A.call('browser_wait', { tabId, selector: '#host' });
  const snap = await A.call('browser_snapshot', { tabId });
  const ref = /button "Closed button" (@\d+)/.exec(snap)?.[1];
  assert.ok(ref, snap);
  await A.call('browser_click', { tabId, target: ref });
  assert.equal(await inFeature('closedClicks'), 1);
});

test('frame controls work in a Space opened on a loaded page, and in an iframe inside a closed shadow root', async () => {
  // Opened with its URL: no navigation event announces the main frame.
  const fresh = await A.call('spaces_create', { name: 'iframes fresh', url: `${SITE}/iframe-app.html?closedframe=1` });
  try {
    await A.call('browser_wait', { tabId: fresh.tabId, selector: 'text=Run deep query' });
    const snap = await A.call('browser_snapshot', { tabId: fresh.tabId });
    const run = /button "Run query" (@\d+)/.exec(snap)?.[1];
    const deep = /button "Run deep query" (@\d+)/.exec(snap)?.[1];
    assert.ok(run && deep, snap);
    await A.call('browser_click', { tabId: fresh.tabId, target: run });
    await A.call('browser_click', { tabId: fresh.tabId, target: deep });
    const runs = await A.call('browser_evaluate', { tabId: fresh.tabId, expression: `document.getElementById('feature').contentWindow.runs` });
    assert.equal(runs.value, 1);
  } finally {
    await A.call('spaces_close', { spaceId: fresh.spaceId });
  }
});

test('clear replaces text in a field of an iframe inside a closed shadow root', async () => {
  const fresh = await A.call('spaces_create', { name: 'iframes closed type', url: `${SITE}/iframe-app.html?closedframe=1` });
  try {
    await A.call('browser_wait', { tabId: fresh.tabId, selector: 'text=Run deep query' });
    const snap = await A.call('browser_snapshot', { tabId: fresh.tabId });
    const box = [...snap.matchAll(/textbox "Search log groups" (@\d+)/g)].map((m) => m[1]);
    // The closed-shadow frame comes first in the page.
    let r = await A.call('browser_type', { tabId: fresh.tabId, target: box[0], text: 'old' });
    assert.equal(r.value, 'old');
    r = await A.call('browser_type', { tabId: fresh.tabId, text: 'new', clear: true });
    assert.equal(r.value, 'new');
  } finally {
    await A.call('spaces_close', { spaceId: fresh.spaceId });
  }
});

test('browser_frames keeps refs a snapshot made for iframes', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?alt=${ALT_PORT}&only=alt` });
  await A.call('browser_wait', { tabId, selector: '#inner' });
  const snap = await A.call('browser_snapshot', { tabId, scope: 'full_page' });
  const ref = /iframe "Nested frame" (@\d+)/.exec(snap)![1];
  await A.call('browser_click', { tabId, target: ref });
  const fr = await A.call('browser_frames', { tabId });
  assert.ok(fr.frames.some((f: { owner?: string }) => f.owner === ref), 'the same ref');
  await A.call('browser_click', { tabId, target: ref });
});

test('a nested frame alone admits the trusted input at its translated point', async () => {
  const setup = (expression: string, frameId?: string) => A.call('browser_evaluate', { tabId, frameId, expression });
  const frames = async () => (await A.call('browser_frames', { tabId })).frames as { url: string; frameId: string; outOfProcess: boolean; sessionId?: string }[];
  const frame = async (name: string) => {
    for (let i = 0; i < 100; i++) {
      for (const candidate of await frames()) {
        const url = candidate.url || (candidate.sessionId && (await setup('location.href', candidate.frameId).catch(() => null))?.value);
        if (typeof url === 'string' && url.endsWith(`?permit=${name}`)) return candidate;
      }
      await sleep(20);
    }
    assert.fail(`frame ${name} missing: ${JSON.stringify(await frames())}`);
  };
  const { targetInfos } = await h.browser.send('Target.getTargets');
  const worker = targetInfos.find((t: { url: string; type: string }) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  assert.ok(worker);
  const { sessionId: sw } = await h.browser.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  try {
    for (const remote of [false, true]) {
      await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?permit=top` });
      await setup(`document.body.innerHTML = \`
        <iframe src="http://127.0.0.1:${ALT_PORT}/frame.html?permit=parent"
                style="position:fixed;left:80px;top:120px;width:400px;height:230px;border:5px solid;transform:scale(.8,.7);transform-origin:0 0"></iframe>
        <iframe src="http://127.0.0.1:${ALT2_PORT}/frame.html?permit=sibling"
                style="position:fixed;left:500px;top:120px;width:300px;height:200px;border:0"></iframe>\`;`);
      const parent = await frame('parent');
      await setup(`document.body.innerHTML = \`
        <iframe src="http://${remote ? 'localhost' : '127.0.0.1'}:${ALT2_PORT}/frame.html?permit=leaf"
                style="position:fixed;left:35px;top:40px;width:240px;height:120px;border:4px solid;transform:scale(.75,1.25);transform-origin:0 0"></iframe>\`;`, parent.frameId);
      const leaf = await frame('leaf');
      const sibling = await frame('sibling');
      assert.equal(leaf.outOfProcess, remote);
      const log = `window.permitEvents = [];
        for (const type of ['mousedown', 'mouseup', 'click', 'keydown', 'wheel']) {
          window.addEventListener(type, e => { if (e.isTrusted) permitEvents.push(e.type); }, true);
        }`;
      for (const f of [parent, leaf, sibling]) await setup(log, f.frameId);
      await setup(log);

      const root = await h.humanSession('iframe-app.html?permit=top');
      const at = (x: number, y: number) => ({
        x: 80 + .8 * (5 + 35 + .75 * (4 + x)),
        y: 120 + .7 * (5 + 40 + 1.25 * (4 + y)),
      });
      const target = at(30, 18);
      const miss = at(180, 88);
      // Hold the real dispatch after the permit is acknowledged and the browser gate opens.
      // The second CDP connection can now send trusted competing input deterministically.
      assert.equal(await h.eval(sw, `(() => {
        const send = chrome.debugger.sendCommand;
        globalThis.permitTest = { restore: () => { chrome.debugger.sendCommand = send; } };
        chrome.debugger.sendCommand = async (...args) => {
          if (args[1] === 'Input.dispatchMouseEvent' && args[2].type === 'mousePressed' && !permitTest.resume) {
            await new Promise(resolve => { permitTest.resume = resolve; });
          }
          return send.apply(chrome.debugger, args);
        };
        return true;
      })()`), true);
      const agent = A.call('browser_click', { tabId, target: `${target.x},${target.y}` });
      void agent.catch(() => {});
      try {
        for (let i = 0; i < 100 && !await h.eval(sw, '!!permitTest.resume'); i++) await sleep(10);
        assert.ok(await h.eval(sw, '!!permitTest.resume'), 'the agent armed a permit and opened the gate');
        await h.humanClick(root, 530, 138);
        await h.humanClick(root, miss.x, miss.y);
        await h.browser.send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...target, deltaX: 0, deltaY: 8 }, root);
        await h.humanClick(root, 102, 142); // inside the outer frame, outside its child
        await h.humanClick(root, 30, 220);
      } finally {
        await h.eval(sw, 'permitTest.restore(); permitTest.resume?.(); delete globalThis.permitTest');
        await agent;
      }
      for (const f of [parent, sibling, undefined]) {
        assert.deepEqual((await setup('permitEvents', f?.frameId)).value, [], f?.url ?? 'top');
      }
      assert.deepEqual((await setup('permitEvents', leaf.frameId)).value, ['mousedown', 'mouseup', 'click']);
      assert.equal((await setup('document.querySelector("#innerOut").textContent', leaf.frameId)).value, 'inner: 1');

      await A.call('browser_cdp', { tabId, method: 'Input.dispatchMouseEvent',
        params: { type: 'mouseWheel', ...target, deltaX: 0, deltaY: 8 } });
      assert.deepEqual((await setup('permitEvents.slice(-1)', leaf.frameId)).value, ['wheel']);
      // Focus following uses the same destination rule and keeps keyboard-generated clicks.
      await A.call('browser_press', { tabId, keys: 'Enter' });
      assert.equal((await setup('document.querySelector("#innerOut").textContent', leaf.frameId)).value, 'inner: 2');
      if (leaf.sessionId) {
        for (const type of ['mousePressed', 'mouseReleased']) {
          await A.call('browser_cdp', { tabId, sessionId: leaf.sessionId, method: 'Input.dispatchMouseEvent', params: { type, x: 30, y: 18, button: 'left', clickCount: 1 } });
        }
        assert.equal((await setup('document.querySelector("#innerOut").textContent', leaf.frameId)).value, 'inner: 3');
      }
    }
  } finally {
    await h.browser.send('Target.detachFromTarget', { sessionId: sw });
  }
});

test('captured pointer drag releases in the cross-site frame after leaving its bounds', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?capture=1` });
  await A.call('browser_wait', { tabId, selector: 'text=Run remote query' });
  await A.call('browser_evaluate', { tabId, expression: `
    document.getElementById('feature').remove();
    document.getElementById('remote').style.cssText = 'position:fixed;left:180px;top:90px;width:350px;height:260px;border:0';
  ` });
  await inRemote(`document.body.innerHTML = '<div style="position:fixed;left:10px;top:10px;width:240px;height:200px;background:green">drag</div>';
    window.captureLog = [];
    window.addEventListener('pointerdown', e => e.target.setPointerCapture(e.pointerId));
    window.addEventListener('pointerup', e => captureLog.push([e.clientX, e.clientY]));`);
  const result = await A.call('browser_drag', { tabId, from: '250,150', to: '60,210' });
  assert.equal(result.kind, 'pointer');
  assert.deepEqual(await inRemote('captureLog'), [[-120, 120]]);

  // Raw press and release may come through separate input bursts.
  for (const pointerType of ['mouse', 'pen']) {
    const raw = (params: Record<string, unknown>) => A.call('browser_cdp', {
      tabId, method: 'Input.dispatchMouseEvent', params: { ...params, pointerType },
    });
    await raw({ type: 'mousePressed', x: 250, y: 150, button: 'left', buttons: 1, clickCount: 1 });
    await raw({ type: 'mouseMoved', x: 240, y: 155, button: 'left', buttons: 1 });
    await raw({ type: 'mouseMoved', x: 60, y: 210, button: 'left', buttons: 1 });
    await raw({ type: 'mouseReleased', x: 60, y: 210, button: 'left', clickCount: 1 });
  }
  assert.deepEqual(await inRemote('captureLog'), [[-120, 120], [-120, 120], [-120, 120]]);
});

test('HTML5 dragstart stays in its press document when the first move crosses an iframe edge', async () => {
  const origin = SITE;
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?drag-edge=1` });
  await A.call('browser_evaluate', { tabId, expression: `
    document.body.innerHTML = '<iframe id="dragFrame" src="${origin}/frame.html?drag-source=1" style="position:fixed;left:180px;top:90px;width:200px;height:200px;border:0"></iframe><div id="topSource" draggable="true" style="position:fixed;left:380px;top:90px;width:170px;height:200px;background:green">Source</div><div id="topDrop" style="position:fixed;left:550px;top:90px;width:200px;height:200px;background:orange">Drop</div>';
    window.dragDrops = [];
    topSource.addEventListener('dragstart', e => e.dataTransfer.setData('text/plain', 'from-top'));
    topDrop.addEventListener('dragover', e => e.preventDefault());
    topDrop.addEventListener('drop', e => { e.preventDefault(); dragDrops.push(e.dataTransfer.getData('text/plain')); });
  ` });
  await A.call('browser_wait', { tabId, selector: '#inner' });
  const frame = (await A.call('browser_frames', { tabId })).frames.find((f: { url: string }) => f.url === `${origin}/frame.html?drag-source=1`);
  assert.ok(frame);
  assert.equal(frame.outOfProcess, false);
  const inSource = async (expression: string) => (await A.call('browser_evaluate', { tabId, frameId: frame.frameId, expression })).value;
  await inSource(`
    document.body.innerHTML = '<div id="sourceBox" draggable="true" style="position:fixed;inset:0;background:green">Source and drop</div>';
    window.dragStarts = 0; window.dragDrops = [];
    sourceBox.addEventListener('dragstart', e => { dragStarts++; e.dataTransfer.setData('text/plain', 'from-frame'); });
    sourceBox.addEventListener('dragover', e => e.preventDefault());
    sourceBox.addEventListener('drop', e => { e.preventDefault(); dragDrops.push(e.dataTransfer.getData('text/plain')); });
  `);
  const outward = await A.call('browser_drag', { tabId, from: '379,150', to: '600,150' });
  assert.equal(outward.kind, 'html5', origin);
  assert.equal(await inSource('dragStarts'), 1);
  assert.deepEqual((await A.call('browser_evaluate', { tabId, expression: 'dragDrops' })).value, ['from-frame'], origin);
  const inward = await A.call('browser_drag', { tabId, from: '381,250', to: '250,250' });
  assert.equal(inward.kind, 'html5', origin);
  assert.deepEqual(await inSource('dragDrops'), ['from-top']);
});

test('raw touch sequences and synthesized gestures stay in the initial cross-origin frame', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?alt=${ALT_PORT}&only=alt&touch=1` });
  await A.call('browser_wait', { tabId, selector: 'text=Run alt query' });
  await A.call('browser_evaluate', { tabId, expression: `
    document.getElementById('alt').style.cssText = 'position:fixed;left:60px;top:120px;width:300px;height:260px;border:0';
  ` });
  const f = (await A.call('browser_frames', { tabId })).frames.find((frame: { name?: string }) => frame.name === 'alt');
  assert.ok(f);
  const inAlt = async (expression: string) => (await A.call('browser_evaluate', { tabId, frameId: f.frameId, expression })).value;
  // Use a touch surface that consumes the gesture instead of letting Chrome handle scrolling.
  await inAlt(`document.documentElement.style.touchAction = 'none';
    document.body.innerHTML = '<div style="position:fixed;inset:0;touch-action:none;">touch</div>';
    window.touchLog = [];
    for (const type of ['touchstart', 'touchmove', 'touchend']) {
      document.body.firstElementChild.addEventListener(type, e => {
        e.preventDefault();
        touchLog.push([e.type, e.changedTouches[0].clientX, e.changedTouches[0].clientY]);
      }, { passive: false });
    }`);
  const raw = (method: string, params: Record<string, unknown>) => A.call('browser_cdp', { tabId, method, params });
  await raw('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: 100, y: 160 }] });
  await raw('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x: 430, y: 160 }] });
  await raw('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  assert.deepEqual(await inAlt('touchLog'), [['touchstart', 40, 40], ['touchmove', 370, 40], ['touchend', 370, 40]]);

  await inAlt('touchLog.length = 0');
  await raw('Input.synthesizeScrollGesture', {
    gestureSourceType: 'touch', x: 150, y: 270, yDistance: -100, speed: 60,
  });
  const scroll = await inAlt('touchLog') as [string, number, number][];
  assert.deepEqual(scroll[0], ['touchstart', 90, 150]);
  assert.ok(scroll.some(([type, x, y]) => type === 'touchmove' && x === 90 && y < 140), JSON.stringify(scroll));
  assert.equal(scroll.at(-1)?.[0], 'touchend', JSON.stringify(scroll));

  await inAlt('touchLog.length = 0');
  await raw('Input.synthesizePinchGesture', { gestureSourceType: 'touch', x: 150, y: 245, scaleFactor: 1.15 });
  const pinch = await inAlt('touchLog') as [string, number, number][];
  assert.equal(pinch.filter(([type]) => type === 'touchstart').length, 2, JSON.stringify(pinch));
  assert.ok(pinch.some(([type]) => type === 'touchmove'), JSON.stringify(pinch));
  assert.equal(pinch.filter(([type]) => type === 'touchend').length, 2, JSON.stringify(pinch));

  await inAlt('touchLog.length = 0');
  await raw('Input.synthesizeTapGesture', { gestureSourceType: 'touch', x: 150, y: 270 });
  assert.deepEqual(await inAlt('touchLog'), [['touchstart', 90, 150], ['touchend', 90, 150]]);

  await inAlt(`window.legacyLog = [];
    for (const type of ['pointerdown', 'pointerup']) {
      window.addEventListener(type, e => legacyLog.push([e.type, e.clientX, e.clientY]));
    }`);
  for (const type of ['mousePressed', 'mouseReleased']) {
    await raw('Input.emulateTouchFromMouseEvent', { type, x: 150, y: 270, button: 'left', clickCount: 1 });
  }
  assert.deepEqual(await inAlt('legacyLog'), [['pointerdown', 90, 150], ['pointerup', 90, 150]]);

  await inAlt(`window.captureLog = [];
    window.addEventListener('pointerdown', e => e.target.setPointerCapture(e.pointerId));
    window.addEventListener('pointerup', e => captureLog.push([e.clientX, e.clientY]));`);
  await raw('Input.dispatchMouseEvent', { type: 'mousePressed', x: 100, y: 160, button: 'left', buttons: 1, clickCount: 1 });
  await raw('Input.dispatchMouseEvent', { type: 'mouseMoved', x: 105, y: 165, button: 'left', buttons: 1 });
  await A.call('browser_evaluate', { tabId, expression: "document.getElementById('alt').style.left = '500px'" });
  await raw('Input.dispatchMouseEvent', { type: 'mouseReleased', x: 100, y: 160, button: 'left', clickCount: 1 });
  assert.deepEqual(await inAlt('captureLog'), [[-400, 40]]);

});

test('iframe permits work on an insecure HTTP page', async () => {
  const origin = 'http://overtake-frame.test:8765';
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?insecure-test=1` });
  const root = await h.humanSession('?insecure-test=1');
  const fulfill = (event: any) => {
    if (event.sessionId !== root || event.method !== 'Fetch.requestPaused') return;
    const child = new URL(event.params.request.url).pathname === '/child';
    const html = child
      ? `<!doctype html><button id="child" onclick="this.textContent = 'clicked'">Child</button>`
      : '<!doctype html><iframe id="frame" src="/child"></iframe>';
    void h.browser.send('Fetch.fulfillRequest', {
      requestId: event.params.requestId, responseCode: 200,
      responseHeaders: [{ name: 'Content-Type', value: 'text/html' }],
      body: Buffer.from(html).toString('base64'),
    }, root).catch(() => {});
  };
  h.browser.listeners.add(fulfill);
  try {
    await h.browser.send('Fetch.enable', { patterns: [{ urlPattern: `${origin}/*` }] }, root);
    await A.call('browser_navigate', { tabId, url: origin });
    assert.equal(await h.eval(root, 'isSecureContext'), false);
    await A.call('browser_click', { tabId, target: '#child' });
    assert.equal(await h.eval(root, 'document.querySelector("#frame").contentDocument.querySelector("#child").textContent'), 'clicked');
  } finally {
    await h.browser.send('Fetch.disable', {}, root);
    h.browser.listeners.delete(fulfill);
  }
});

test('transferring and adopting a tab discards its previous touch route', async () => {
  const url = `${SITE}/iframe-app.html?alt=${ALT_PORT}&only=alt&transfer=1`;
  const source = await A.call('spaces_create', { name: 'touch route source', url });
  const next = await h.agent('touch route destination');
  const dest = await next.call('spaces_create', { name: 'touch route destination' });
  const ext = await h.extensionPage('overview.html');
  try {
    await A.call('spaces_switch', { spaceId: source.spaceId });
    await A.call('browser_tabs', { action: 'select', tabId: source.tabId });
    await A.call('browser_wait', { tabId: source.tabId, selector: 'text=Run alt query', function: "document.visibilityState === 'visible'" });
    await A.call('browser_evaluate', { tabId: source.tabId, expression: `
      document.getElementById('alt').style.cssText = 'position:fixed;left:60px;top:120px;width:300px;height:260px;border:0';
      window.transferredTouches = 0;
      window.addEventListener('touchstart', () => transferredTouches++);
    ` });
    const start = (agent: Agent, x: number, y: number) => agent.call('browser_cdp', {
      tabId: source.tabId, method: 'Input.dispatchTouchEvent', params: { type: 'touchStart', touchPoints: [{ x, y }] },
    });
    await start(A, 100, 160);
    // End Chromium's physical sequence through the same debugger attachment while
    // leaving the worker's remembered route intact until tab detachment.
    await h.eval(ext, `chrome.debugger.sendCommand({tabId:${source.tabId}}, 'Input.dispatchTouchEvent', {type:'touchCancel',touchPoints:[]})`);
    await h.eval(ext, `chrome.tabs.get(${dest.tabId}).then(({windowId}) => chrome.tabs.move(${source.tabId}, {windowId, index:-1}))`);
    for (let i = 0; i < 100; i++) {
      const tabs = await next.call('browser_tabs', { action: 'list', spaceId: dest.spaceId });
      if (tabs.tabs.some((tab: { tabId: number }) => tab.tabId === source.tabId)) break;
      await sleep(20);
    }
    await next.call('browser_tabs', { action: 'adopt', tabId: source.tabId });
    // Moving and adopting the tab does not select it in Chrome.
    await next.call('spaces_switch', { spaceId: dest.spaceId });
    await next.call('browser_tabs', { action: 'select', tabId: source.tabId });
    await next.call('browser_wait', { tabId: source.tabId, function: "document.visibilityState === 'visible'" });
    await start(next, 30, 440);
    await next.call('browser_cdp', {
      tabId: source.tabId, method: 'Input.dispatchTouchEvent', params: { type: 'touchEnd', touchPoints: [] },
    });
    const touched = await next.call('browser_evaluate', { tabId: source.tabId, expression: 'transferredTouches' });
    assert.equal(touched.value, 1);
  } finally {
    await next.call('spaces_close', { spaceId: dest.spaceId }).catch(() => {});
    await A.call('spaces_close', { spaceId: source.spaceId }).catch(() => {});
    await h.browser.send('Target.detachFromTarget', { sessionId: ext });
  }
});

test('browser_intercept rules apply inside a cross-site iframe, and are lifted there while the human drives', async () => {
  const s = await A.call('spaces_create', { name: 'iframes intercept', url: `${SITE}/iframe-app.html` });
  const ext = await h.extensionPage('overview.html', { background: true });
  const frameId = async () => {
    await A.call('browser_wait', { tabId: s.tabId, selector: 'text=Run remote query', timeoutMs: 15_000 });
    return (await A.call('browser_frames', { tabId: s.tabId })).frames.find((f: { outOfProcess: boolean; sessionId?: string }) => f.outOfProcess && f.sessionId).frameId;
  };
  const fetchIn = async (fid: string) => (await A.call('browser_evaluate', { tabId: s.tabId, frameId: fid, expression: `fetch('/api/data?oopif=1').then((r) => r.text())` })).value;
  const mocked = JSON.stringify({ message: 'mocked in the cross-site frame' });
  try {
    // A rule added while the frame's session exists.
    let fid = await frameId();
    await A.call('browser_intercept', { tabId: s.tabId, action: 'add', urlPattern: '*/api/data?oopif=*', body: mocked });
    assert.equal(await fetchIn(fid), mocked);
    // A frame that attaches after the rule was added.
    await A.call('browser_navigate', { tabId: s.tabId, url: `${SITE}/iframe-app.html?again=1` });
    fid = await frameId();
    assert.equal(await fetchIn(fid), mocked);
    const listed = await A.call('browser_intercept', { tabId: s.tabId, action: 'list' });
    assert.ok(listed.rules[0].hits >= 2, JSON.stringify(listed));
    // A new frame that makes its request as soon as it starts (a widget loading its config):
    // the rule must be on it before then.
    await A.call('browser_evaluate', { tabId: s.tabId, expression: `(() => { window.earlies = {}; addEventListener('message', (e) => { if (e.data && 'early' in e.data) earlies[e.data.n] = e.data.early; }); })()` });
    for (let i = 0; i < 3; i++) {
      await A.call('browser_evaluate', { tabId: s.tabId, expression: `(() => { const f = document.createElement('iframe'); f.src = '${REMOTE_SITE}/iframe-app-inner.html?remote=1&earlyfetch=1&n=${i}'; document.body.append(f); })()` });
      let early: unknown = null;
      for (let j = 0; j < 50 && early === null; j++) {
        early = (await A.call('browser_evaluate', { tabId: s.tabId, expression: `window.earlies[${i}] ?? null` })).value;
        if (early === null) await sleep(100);
      }
      assert.equal(early, mocked, `frame ${i}`);
    }

    // While the human has control, a request in the frame goes to the server instead of
    // hanging on a rule the agent may not answer.
    await h.humanAction(ext, 'takeover', s.spaceId);
    const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
    // The frame of this Space (an out-of-process frame's id is its target id), not a frame with
    // the same page in another tab.
    const frame = targetInfos.find((x) => x.type === 'iframe' && x.targetId === fid);
    assert.ok(frame, JSON.stringify(targetInfos.map((x) => [x.type, x.url])));
    const { sessionId } = await h.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: frame!.targetId, flatten: true });
    try {
      const got = await h.eval<string>(sessionId, `Promise.race([fetch('/api/data?oopif=1').then((r) => r.text()), new Promise((r) => setTimeout(() => r('hung'), 3000))])`);
      assert.match(got, /hello from api/);
    } finally {
      await h.browser.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }

    // Given back: the rules are on the frame again; clear lifts them there too.
    await h.humanAction(ext, 'giveback', s.spaceId);
    let again = '';
    for (let i = 0; i < 30 && again !== mocked; i++) {
      again = await fetchIn(fid);
      if (again !== mocked) await sleep(100);
    }
    assert.equal(again, mocked);
    await A.call('browser_intercept', { tabId: s.tabId, action: 'clear' });
    assert.match(await fetchIn(fid), /hello from api/);
  } finally {
    await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
    await h.browser.send('Target.detachFromTarget', { sessionId: ext }).catch(() => {});
  }
});

test('browser_intercept clear lifts the rules from a cross-site iframe that attaches while it runs', async () => {
  const s = await A.call('spaces_create', { name: 'iframes intercept clear', url: `${SITE}/iframe-app.html` });
  try {
    await A.call('browser_wait', { tabId: s.tabId, selector: 'text=Run remote query', timeoutMs: 15_000 });
    await A.call('browser_intercept', { tabId: s.tabId, action: 'add', urlPattern: '*/api/data?oopif=*', body: '{}' });
    // A slow command holds the tab's queue, so clear waits behind it; meanwhile the page adds a
    // cross-site frame. The frame starts with the rules the tab had, and the MCP server, which
    // already dropped them, does not know it has them.
    const busy = A.call('browser_cdp', { tabId: s.tabId, method: 'Runtime.evaluate', params: { awaitPromise: true, expression: `new Promise((r) => {
      setTimeout(() => { const f = document.createElement('iframe'); f.src = '${REMOTE_SITE}/iframe-app-inner.html?remote=1&late=1'; document.body.append(f); }, 300);
      setTimeout(r, 2500);
    })` } });
    await sleep(100);
    const cleared = await A.call('browser_intercept', { tabId: s.tabId, action: 'clear' });
    await busy;
    assert.deepEqual(cleared.rules, []);
    let late: { frameId: string; sessionId: string } | undefined;
    for (let i = 0; i < 50 && !late; i++) {
      late = (await A.call('browser_frames', { tabId: s.tabId })).frames.find((f: { url: string; sessionId?: string }) => f.sessionId && f.url.includes('late=1'));
      if (!late) await sleep(100);
    }
    assert.ok(late, 'the late frame attached');
    const { latestSeq } = await A.call('browser_events', { tabId: s.tabId, limit: 1 });
    const got = (await A.call('browser_evaluate', { tabId: s.tabId, frameId: late!.frameId, expression: `fetch('/api/data?oopif=late').then((r) => r.text())` })).value;
    assert.match(got, /hello from api/);
    // Nothing paused there: no rule is left on the frame.
    const { events } = await A.call('browser_events', { tabId: s.tabId, methodPrefix: 'Fetch.requestPaused', sinceSeq: latestSeq });
    assert.deepEqual(events.map((e: { sessionId?: string }) => e.sessionId), []);
  } finally {
    await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
  }
});

const timesOut = (p: Promise<unknown>) => assert.rejects(p, (e: Error) => code(e) === 'TIMEOUT' && /The action ran/.test(e.message));
const inFrameAt = async (urlPart: string, expression: string) => {
  const f = (await A.call('browser_frames', { tabId })).frames.find((x: { url: string }) => x.url.includes(urlPart));
  return (await A.call('browser_evaluate', { tabId, frameId: f.frameId, expression })).value;
};

test('waitForText sees text an action makes appear in frames of another origin, not text already there', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?alt=${ALT_PORT}` });
  await A.call('browser_wait', { tabId, selector: 'text=Run alt query' });
  await A.call('browser_wait', { tabId, selector: 'text=Run remote query', timeoutMs: 15_000 });
  // Another site (its own process), then another origin on the same site (the page's process).
  for (const target of ['text=Run remote query', 'text=Run alt query']) {
    await timesOut(A.call('browser_click', { tabId, target, waitForText: 'Select up to 50 log groups', waitTimeoutMs: 500 }));
    await A.call('browser_navigate', { tabId, reload: true, waitFor: target });
    const r = await A.call('browser_click', { tabId, target, waitForText: 'row 1 for all', waitTimeoutMs: 5000 });
    assert.equal(r.appeared, 'row 1 for all');
  }
  // A frame that loads another document: what the new one shows counts.
  await inRemote(`document.getElementById('run').onclick = () => { location.href = '/iframe-app-inner.html?alt=1'; }`);
  assert.equal((await A.call('browser_click', { tabId, target: 'text=Run remote query', waitForText: 'Select up to 50 log groups', waitTimeoutMs: 5000 })).appeared, 'Select up to 50 log groups');
});

test('waitForText: text in a hidden frame of another origin counts only once the frame is shown', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?alt=${ALT_PORT}&althidden=1` });
  await A.call('browser_wait', { tabId, selector: 'text=Run alt query', state: 'attached' });
  await inFrameAt(`:${ALT_PORT}/`, `document.body.append('Hidden result'); window.flash = () => { const p = document.createElement('p'); p.textContent = 'Flash'; document.body.append(p); setTimeout(() => p.remove(), 100); }; 1`);
  await A.call('browser_evaluate', { tabId, expression: `document.getElementById('top').onclick = () => { if (window.reveal) setTimeout(() => { document.getElementById('alt').style.visibility = 'visible'; }, 400); }; 1` });
  await timesOut(A.call('browser_click', { tabId, target: '#top', waitForText: 'Hidden result', waitTimeoutMs: 500 }));
  await A.call('browser_evaluate', { tabId, expression: 'window.reveal = 1' });
  // Text that came and went while the frame was hidden never showed.
  await inFrameAt(`:${ALT_PORT}/`, 'setTimeout(flash, 300); 1');
  await timesOut(A.call('browser_click', { tabId, target: '#top', waitForText: 'Flash', waitTimeoutMs: 1200 }));
  await A.call('browser_evaluate', { tabId, expression: `document.getElementById('alt').style.visibility = 'hidden'` });
  assert.equal((await A.call('browser_click', { tabId, target: '#top', waitForText: 'Hidden result', waitTimeoutMs: 5000 })).appeared, 'Hidden result');
});

test('a frame that hangs holds up neither a click nor the text it waits for elsewhere', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html` });
  await A.call('browser_wait', { tabId, selector: 'text=Run remote query', timeoutMs: 15_000 });
  await A.call('browser_evaluate', { tabId, expression: `document.getElementById('top').onclick = () => setTimeout(() => { document.getElementById('banner').textContent = 'Top done'; }, 300); 1` });
  await inRemote('setTimeout(() => { const end = Date.now() + 6000; while (Date.now() < end) {} }, 0); 1');
  const t0 = Date.now();
  assert.equal((await A.call('browser_click', { tabId, target: '#top', waitForText: 'Top done', requests: false })).appeared, 'Top done');
  assert.ok(Date.now() - t0 < 3500, `took ${Date.now() - t0} ms`);
});

test('a modal opened in a frame of another origin is reported with that origin', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html` });
  // Frames the page reaches do not use up the number of frames asked.
  await A.call('browser_evaluate', { tabId, expression: `for (let i = 0; i < 12; i++) { const f = document.createElement('iframe'); f.srcdoc = 'x'; f.style.width = '20px'; document.body.append(f); } 1` });
  await A.call('browser_wait', { tabId, selector: 'text=Run remote query', timeoutMs: 15_000 });
  await inRemote(`(() => { const d = document.createElement('dialog'); d.innerHTML = '<h2>Approve this?</h2><button id=yes>Yes</button>'; document.body.append(d); d.querySelector('#yes').onclick = () => d.close(); document.getElementById('run').onclick = () => d.showModal(); })()`);
  assert.deepEqual((await A.call('browser_click', { tabId, target: 'text=Run remote query' })).modal, { name: 'Approve this?', buttons: ['Yes'], origin: REMOTE_SITE });
  assert.equal((await A.call('browser_click', { tabId, target: '#yes' })).modal, undefined);
});

test('a snapshot marks the iframes of another origin with it', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/iframe-app.html?alt=${ALT_PORT}` });
  await A.call('browser_wait', { tabId, selector: 'text=Run alt query' });
  await A.call('browser_wait', { tabId, selector: 'text=Run remote query', timeoutMs: 15_000 });
  const snap = (await A.callRaw('browser_snapshot', { tabId, scope: 'full_page' })).content[0].text;
  assert.match(snap, new RegExp(`iframe "Remote frame" @\\d+ \\[origin=${reEscape(REMOTE_SITE)}\\]`));
  assert.match(snap, new RegExp(`iframe "Alt frame" @\\d+ \\[origin=http://127\\.0\\.0\\.1:${ALT_PORT}\\]`));
  assert.match(snap, /iframe "Feature frame" @\d+\n/);
});

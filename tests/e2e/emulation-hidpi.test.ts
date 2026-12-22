// On a HiDPI screen (devicePixelRatio 2, as on most Macs) browser_screenshot asks Chrome for CSS
// pixels with a clip scaled by 1/devicePixelRatio. For a capture with a clip Chrome resizes the
// page's view to the clip times its scale while it captures: the page is drawn at half size in a
// corner of the window, then at full size again, on every screenshot (and every report step).
// The view's size is read from the frames of a screencast the test itself runs beside the agent.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { jpegSize } from '../../mcp/engine.ts';

// Chrome takes the last of a repeated switch, so this overrides the harness's factor of 1.
process.env.E2E_CHROME_FLAGS = `${process.env.E2E_CHROME_FLAGS ?? ''} --force-device-scale-factor=2`.trim();
const { Harness, SITE, pngSize, sleep } = await import('./harness.ts');
type Agent = import('./harness.ts').Agent;

const h = new Harness();
let A: Agent;
let space: { spaceId: number; tabId: number };
let human: string;
let views: string[] = [];

before(async () => {
  await h.start();
  A = await h.agent('emulation-hidpi');
  space = await A.call('spaces_create', { name: 'hidpi', url: `${SITE}/?hidpi=1` });
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `document.body.style.minHeight = '5000px'` });
  await sleep(1500); // the "debugging this browser" bar has slid in
  human = await h.humanSession('hidpi=1');
  h.browser.listeners.add((m: { method?: string; sessionId?: string; params?: { sessionId: number; metadata: { deviceWidth: number; deviceHeight: number } } }) => {
    if (m.method !== 'Page.screencastFrame' || m.sessionId !== human || !m.params) return;
    const size = `${Math.round(m.params.metadata.deviceWidth)}x${Math.round(m.params.metadata.deviceHeight)}`;
    if (views[views.length - 1] !== size) views.push(size);
    void h.browser.send('Page.screencastFrameAck', { sessionId: m.params.sessionId }, human).catch(() => {});
  });
  await h.browser.send('Page.startScreencast', { format: 'jpeg', quality: 20, everyNthFrame: 1 }, human);
  // Keep the page painting, so that a frame is sent for every size the view takes.
  await h.eval(human, `(() => { const d = document.createElement('div'); d.style.cssText = 'position:fixed;left:0;top:0;width:4px;height:4px;background:red'; document.body.appendChild(d); let i = 0; const paint = () => { d.style.opacity = String((i++ % 10) / 10 + 0.05); requestAnimationFrame(paint); }; paint(); })()`);
  await sleep(500);
});
after(() => h.stop());

/** A viewport screenshot: the image's size and the result's scale. */
async function shot() {
  const r = await A.callRaw('browser_screenshot', { tabId: space.tabId });
  const size = pngSize(r.content.find((c: { type: string }) => c.type === 'image').data);
  const meta = JSON.parse(r.content.find((c: { type: string }) => c.type === 'text').text);
  return `${size.width}x${size.height} scale ${meta.scale}`;
}

/** The sizes the page's view took while `fn` ran, in order. */
async function viewsDuring(fn: () => Promise<unknown>): Promise<string[]> {
  await sleep(400);
  views = views.slice(-1);
  await fn();
  await sleep(400);
  return [...views]; // a copy: what comes after (a reset) is not part of it
}

test('a viewport screenshot on a HiDPI screen does not resize the page in its window', async () => {
  assert.equal(await h.eval(human, 'devicePixelRatio'), 2);
  const real = await h.eval(human, 'innerWidth + "x" + innerHeight');
  const images: string[] = [];
  const during = await viewsDuring(async () => {
    for (let i = 0; i < 3; i++) images.push(await shot());
  });
  assert.equal(during.length, 1, `the view went through ${during.join(' -> ')}`);
  // Still in CSS pixels, the units clicks take.
  assert.deepEqual(images, Array(3).fill(`${real} scale 1`));
});

test('a viewport screenshot of an emulated phone on a HiDPI screen does not resize the page in its window', async () => {
  await A.call('browser_emulate', { tabId: space.tabId, device: 'iPhone 15' });
  const images: string[] = [];
  const during = await viewsDuring(async () => {
    for (let i = 0; i < 3; i++) images.push(await shot());
  });
  await A.call('browser_emulate', { tabId: space.tabId, reset: true });
  assert.deepEqual(during, ['393x852'], `the view went through ${during.join(' -> ')}`);
  assert.deepEqual(images, Array(3).fill('393x852 scale 1'));
});

// A plain size has deviceScaleFactor 1: the page's ratio (1) is not the screen's (2) either.
// It is not emulated as mobile, so its scrollbar takes room in the view, as on a screen with
// classic scrollbars (Linux, a Mac with a mouse). The page styles its scrollbar so that it does
// here too, also on a Mac whose scrollbars float over the page.
test('a viewport screenshot of an emulated size at deviceScaleFactor 1 on a HiDPI screen does not resize the page in its window', async () => {
  await h.eval(human, `(() => { const s = document.createElement('style'); s.id = 'bar'; s.textContent = '::-webkit-scrollbar { width: 15px; height: 15px; background: #ddd }'; document.head.appendChild(s); })()`);
  await A.call('browser_emulate', { tabId: space.tabId, width: 390, height: 844 });
  assert.equal(await h.eval(human, 'devicePixelRatio'), 1);
  assert.equal(await h.eval(human, 'innerWidth - document.documentElement.clientWidth'), 15);
  const images: string[] = [];
  const during = await viewsDuring(async () => {
    for (let i = 0; i < 3; i++) images.push(await shot());
  });
  await A.call('browser_emulate', { tabId: space.tabId, reset: true });
  assert.deepEqual(during, ['390x844'], `the view went through ${during.join(' -> ')}`);
  assert.deepEqual(images, Array(3).fill('390x844 scale 1'));
});

test('starting a recording of an emulated phone does not resize the page in its window', async () => {
  await A.call('browser_emulate', { tabId: space.tabId, device: 'iPhone 15' });
  const during = await viewsDuring(async () => {
    await A.call('browser_record', { tabId: space.tabId, action: 'start' });
    await sleep(500);
    await A.call('browser_record', { tabId: space.tabId, action: 'stop' });
  });
  await A.call('browser_emulate', { tabId: space.tabId, reset: true });
  assert.deepEqual(during, ['393x852'], `the view went through ${during.join(' -> ')}`);
});

// The page is loaded under the emulation, so Chrome has given its view the window's size back, and
// it stands still: no frame comes by itself once the view is right.
test('a recording of an emulated phone on a HiDPI screen is sharp', async () => {
  const still = await A.call('spaces_create', { name: 'still', url: `${SITE}/shop` });
  for (const deviceScaleFactor of [1, 3]) {
    await A.call('browser_emulate', { tabId: still.tabId, width: 390, height: 844, deviceScaleFactor });
    await A.call('browser_navigate', { tabId: still.tabId, url: `${SITE}/shop?dpr=${deviceScaleFactor}`, waitFor: '#add' });
    await sleep(500);
    await A.call('browser_record', { tabId: still.tabId, action: 'start' });
    await sleep(2500);
    const { dir } = await A.call('browser_record', { tabId: still.tabId, action: 'stop' });
    const { frames } = JSON.parse(readFileSync(join(dir, 'timeline.json'), 'utf8'));
    const sizes = frames.map((f: { w: number; h: number; file: string }) => `${f.w}x${f.h} ${Object.values(jpegSize(readFileSync(join(dir, f.file)).toString('base64'))!).join('x')}`);
    assert.ok(sizes.length > 0 && sizes.every((x: string) => x === '390x844 780x1688'), JSON.stringify([sizes, frames.map((f: { t: number }) => Math.round(f.t))]));
  }
});

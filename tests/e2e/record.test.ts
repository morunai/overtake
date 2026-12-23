// Recordings: screencast frames and a timeline of the agent's actions and report steps,
// exported as a player page (and as MP4 when ffmpeg is installed).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Harness, SITE, type Agent } from './harness.ts';
import { findExecutable } from '../../mcp/recorder.ts';
import { jpegSize } from '../../mcp/engine.ts';

const h = new Harness();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let A: Agent;
let tabId: number;

before(async () => {
  await h.start();
  A = await h.agent('claude-code-record');
  ({ tabId } = await A.call('spaces_create', { name: 'Record', url: `${SITE}/shop` }));
  await A.call('browser_wait', { tabId, selector: '#add' });
});
after(() => h.stop());

test('a clean recording keeps frames, actions and report steps, and exports a player', async () => {
  await A.call('browser_report', { tabId, action: 'start', title: 'Add to cart' });
  const started = await A.call('browser_record', { tabId, action: 'start', live: false });
  assert.match(started.recording, /^\d{8}-\d{6}-[a-z0-9]{4}$/);
  const again = await A.callRaw('browser_record', { tabId, action: 'start' });
  assert.ok(again.isError && /already being recorded/.test(again.content[0].text), 'one recording per tab');

  await A.call('browser_report', { tabId, action: 'step', step: 'Add the lamp to the cart' });
  await A.call('browser_click', { tabId, target: '#add', waitForText: 'Cart: 1' }).catch(() => A.call('browser_wait', { tabId, selector: '#add' }));
  await A.call('browser_report', { tabId, action: 'step', step: 'Type a quantity' });
  await A.call('browser_type', { tabId, target: 'input[name=qty]', text: '3', clear: true });
  const status = await A.call('browser_record', { tabId, action: 'status' });
  assert.equal(status.recording, started.recording);

  const stopped = await A.call('browser_record', { tabId, action: 'stop' });
  assert.equal(stopped.recording, started.recording);
  assert.ok(stopped.frames > 0, `frames: ${JSON.stringify(stopped)}`);
  assert.equal(stopped.steps, 2);
  const tl = JSON.parse(readFileSync(join(stopped.dir, 'timeline.json'), 'utf8'));
  assert.equal(tl.live, false);
  const click = tl.actions.find((a: { kind: string }) => a.kind === 'click');
  assert.ok(click?.point && click.says === 'Click the "Add to cart" button', JSON.stringify(tl.actions));
  assert.ok(tl.steps[0].requests.some((q: { request: string }) => q.request.startsWith('POST /shop/cart/add')), JSON.stringify(tl.steps[0]));
  for (const f of tl.frames) assert.ok(existsSync(join(stopped.dir, f.file)), f.file);

  const html = await A.call('browser_record', { action: 'export', recording: stopped.recording });
  assert.equal(html.selfContained, true);
  const page = readFileSync(html.file, 'utf8');
  assert.match(page, /data:image\/jpeg;base64,/);
  assert.doesNotMatch(page, /\/\*__OVERTAKE_DATA__\*\/null/, 'data filled in');
  assert.match(page, /"layout":\{"col":[1-9]/, 'the steps have a column');
  const bare = await A.call('browser_record', { action: 'export', recording: stopped.recording, sidebar: false, credits: false });
  assert.match(readFileSync(bare.file, 'utf8'), /"layout":\{"col":0,[\s\S]*"credits":false/, 'the page alone');

  const stoppedTwice = await A.callRaw('browser_record', { tabId, action: 'stop' });
  assert.ok(stoppedTwice.isError, 'nothing to stop');
});

test('a live recording and an MP4 export (when ffmpeg is installed)', async (t) => {
  const r = await A.call('browser_record', { tabId, action: 'start' });
  assert.equal(r.live, true);
  assert.match(r.next, /browser_report step/);
  await A.call('browser_navigate', { tabId, url: `${SITE}/shop`, waitFor: '#add' });
  await A.call('browser_hover', { tabId, target: '#add' });
  const stopped = await A.call('browser_record', { tabId, action: 'stop' });
  assert.ok(stopped.frames > 0);
  if (!findExecutable('ffmpeg', 'OVERTAKE_FFMPEG')) {
    t.skip('ffmpeg is not installed');
    return;
  }
  const mp4 = await A.call('browser_record', { action: 'export', recording: stopped.recording, format: 'mp4' });
  assert.ok(statSync(mp4.file).size > 1000, JSON.stringify(mp4));
  assert.ok(mp4.frames > 0);
});

/** Four recordings, each on a newly loaded page that `setup` changed: how red the top edge of
 *  each first frame is. The effects tint the edges of the page red; the page is white there. */
async function firstFrameTints(setup: string): Promise<number[]> {
  const first: string[] = [];
  for (let i = 0; i < 4; i++) {
    await A.call('browser_navigate', { tabId, url: `${SITE}/shop`, waitFor: '#add' });
    await A.call('browser_evaluate', { tabId, expression: `(() => {
      document.documentElement.style.background = '#fff';
      ${setup}
      return true;
    })()` });
    await sleep(700); // the effects have faded in
    await A.call('browser_record', { tabId, action: 'start' });
    await sleep(300); // a stop right away would replace the screencast's frame with a screenshot
    const { dir } = await A.call('browser_record', { tabId, action: 'stop' });
    first.push(readFileSync(join(dir, 'frames', '000001.jpg')).toString('base64'));
  }
  const tints: number[] = [];
  for (const data of first) {
    const r = await A.call('browser_evaluate', { tabId, expression: `(async () => {
      const bytes = Uint8Array.from(atob('${data}'), (c) => c.charCodeAt(0));
      const img = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
      const ctx = new OffscreenCanvas(img.width, 4).getContext('2d');
      ctx.drawImage(img, 0, 0);
      const px = ctx.getImageData(0, 0, img.width, 4).data;
      let red = 0;
      for (let i = 0; i < px.length; i += 4) red += px[i] - (px[i + 1] + px[i + 2]) / 2;
      return red / (px.length / 4);
    })()` });
    tints.push(Math.round(r.value * 10) / 10);
  }
  return tints;
}

test('the first frame of a recording does not show the dock and effects', async () => {
  // The start reads the viewport size, then hides the effects. This page is busy for a moment
  // right after that read, so it paints without them late: a recording that does not wait for that
  // paint starts with them.
  const tints = await firstFrameTints(`const width = innerWidth;
    Object.defineProperty(window, 'innerWidth', { configurable: true, get() {
      setTimeout(() => { const until = performance.now() + 200; while (performance.now() < until); }, 0);
      return width;
    } });`);
  assert.ok(tints.every((x) => x < 3), `red tint at the top edge per recording: ${tints.join(', ')}`);
});

test('nor on a page that is slow to draw', async () => {
  // Noise that changes with every frame: the page is done with a frame long before the browser
  // shows it. A recording that waits only for the page starts with the picture from before.
  const tints = await firstFrameTints(`document.body.insertAdjacentHTML('beforeend', '<svg style="position:fixed;left:0;top:100px;width:100%;height:500px;pointer-events:none"><filter id="noise" x="0" y="0" width="1" height="1"><feTurbulence type="fractalNoise" baseFrequency="0.9" numOctaves="10"/></filter><rect width="100%" height="100%" filter="url(#noise)"/></svg>');
    const noise = document.querySelector('#noise feTurbulence');
    let seed = 0;
    const next = () => { noise.setAttribute('seed', ++seed); requestAnimationFrame(next); };
    next();`);
  assert.ok(tints.every((x) => x < 3), `red tint at the top edge per recording: ${tints.join(', ')}`);
});

/** How many dark pixels a frame has in a 40 px square around a point of the page. */
async function darkAround(file: string, x: number, y: number): Promise<number> {
  const data = readFileSync(file).toString('base64');
  const r = await A.call('browser_evaluate', { tabId, expression: `(async () => {
    const bytes = Uint8Array.from(atob('${data}'), (c) => c.charCodeAt(0));
    const img = await createImageBitmap(new Blob([bytes], { type: 'image/jpeg' }));
    const k = img.width / innerWidth;
    const ctx = new OffscreenCanvas(40, 40).getContext('2d');
    ctx.drawImage(img, (${x} - 20) * k, (${y} - 20) * k, 40 * k, 40 * k, 0, 0, 40, 40);
    const px = ctx.getImageData(0, 0, 40, 40).data;
    let dark = 0;
    for (let i = 0; i < px.length; i += 4) if (px[i] + px[i + 1] + px[i + 2] < 200) dark++;
    return dark;
  })()` });
  return r.value;
}

test('a live recording shows the cursor from its first frame, and on a new page before the agent acts', async () => {
  const cover = `document.body.insertAdjacentHTML('beforeend', '<div style="position:fixed;inset:0;background:#fff"></div>'); true`;
  // A tab the agent's pointer was never in.
  const fresh = await A.call('spaces_create', { name: 'Cursor', url: `${SITE}/shop` });
  const own = tabId;
  tabId = fresh.tabId;
  try {
    await A.call('browser_wait', { tabId, selector: '#add' });
    await A.call('browser_evaluate', { tabId, expression: cover });
    await sleep(300);
    await A.call('browser_record', { tabId, action: 'start' });
    await sleep(500);
    const first = await A.call('browser_record', { tabId, action: 'stop' });
    const view = (await A.call('browser_evaluate', { tabId, expression: '({ w: innerWidth, h: innerHeight })' })).value;
    const frame = (dir: string, i: number) => join(dir, JSON.parse(readFileSync(join(dir, 'timeline.json'), 'utf8')).frames.at(i).file);
    assert.ok(await darkAround(frame(first.dir, 0), view.w / 2, view.h / 2) > 10, 'the cursor in the middle of the first frame');

    await A.call('browser_navigate', { tabId, url: `${SITE}/shop`, waitFor: '#add' });
    await A.call('browser_record', { tabId, action: 'start' });
    await A.call('browser_hover', { tabId, target: '#add' });
    const at = (await A.call('browser_evaluate', { tabId, expression: '(() => { const r = document.querySelector("#add").getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()' })).value;
    await A.call('browser_navigate', { tabId, url: `${SITE}/shop`, waitFor: '#add' });
    await A.call('browser_evaluate', { tabId, expression: cover });
    await sleep(800);
    const second = await A.call('browser_record', { tabId, action: 'stop' });
    assert.ok(await darkAround(frame(second.dir, -1), at.x, at.y) > 10, 'the cursor where it was, on the new page');
  } finally {
    tabId = own;
    await A.call('spaces_close', { spaceId: fresh.spaceId });
  }
});

test('a script adds a step and a box that stays long enough, and an export can leave out the requests', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/shop`, waitFor: '#add' });
  await A.call('browser_report', { tabId, action: 'start', title: 'Demo' });
  // On an empty part of the page, still there when the note is added.
  const over = { x: 700, y: 400 };
  await A.call('browser_evaluate', { tabId, expression: `document.body.insertAdjacentHTML('beforeend', '<div id="empty" style="position:fixed;left:${over.x - 100}px;top:${over.y - 100}px;width:200px;height:200px"></div>'); true` });
  await A.call('browser_hover', { tabId, target: '#empty' });
  await A.call('browser_record', { tabId, action: 'start' });
  const ran = await A.call('browser_run', { tabId, script: `
    await step('Look at the shop');
    await sleep(1200);
    await step('Add the lamp');
    await note('This button', { target: '#add' });
    await click('#add');
    await step('Too quick');
    await step('Done');
    await sleep(1200);` });
  assert.equal(ran.ok, true, JSON.stringify(ran));
  const stopped = await A.call('browser_record', { tabId, action: 'stop' });
  assert.equal(stopped.highlights, 1);
  assert.ok(stopped.width > 0);
  assert.equal(stopped.hints.length, 1, JSON.stringify(stopped.hints));
  assert.match(stopped.hints[0], /step "Too quick"/);
  const [mark] = JSON.parse(readFileSync(join(stopped.dir, 'timeline.json'), 'utf8')).steps[1].marks;
  assert.ok(mark.tEnd - mark.t >= 2000, `the box stays: ${JSON.stringify(mark)}`);
  // The picture for the report hides the overlay for a moment: the recording keeps the cursor.
  const frames = JSON.parse(readFileSync(join(stopped.dir, 'timeline.json'), 'utf8')).frames;
  const during = frames.filter((f: { t: number }) => f.t <= mark.t + 1500).at(-1);
  const dark = await darkAround(join(stopped.dir, during.file), over.x, over.y);
  assert.ok(dark > 10, 'the cursor is there while the box shows');
  const page = async (o: object) => readFileSync((await A.call('browser_record', { action: 'export', recording: stopped.recording, ...o })).file, 'utf8');
  assert.match(await page({}), /POST \/shop\/cart\/add/);
  const demo = await page({ requests: false });
  assert.doesNotMatch(demo, /POST \/shop\/cart\/add/);
  assert.match(demo, /"title":"Add the lamp"/, 'the steps stay');
});

test('while recording, the page scrolls to an element in a motion, and the click still lands', async () => {
  // A list with its own scroll box, below the fold: the page and the box both have to scroll.
  const setup = `(() => {
    document.body.innerHTML = '<div style="height:2500px">top</div><div id="box" style="height:300px;overflow:auto"><div style="height:1500px">list</div><button id="far">Far</button></div><div style="height:1500px"></div>';
    window.trail = []; window.clicks = 0;
    addEventListener('scroll', () => trail.push(Math.round(scrollY) + ':' + Math.round(box.scrollTop)), { capture: true });
    far.onclick = () => { clicks++; };
    scrollTo(0, 0);
    return true;
  })()`;
  const click = async () => {
    await A.call('browser_navigate', { tabId, url: `${SITE}/shop`, waitFor: '#add' });
    await A.call('browser_evaluate', { tabId, expression: setup });
    await sleep(100);
    await A.call('browser_evaluate', { tabId, expression: 'trail.length = 0' });
    await A.call('browser_click', { tabId, target: '#far' });
    return (await A.call('browser_evaluate', { tabId, expression: '({ clicks, positions: new Set(trail).size, y: scrollY, box: box.scrollTop })' })).value;
  };
  const plain = await click();
  assert.equal(plain.clicks, 1);
  assert.ok(plain.positions <= 2, `no motion without a recording: ${JSON.stringify(plain)}`);

  await A.call('browser_record', { tabId, action: 'start' });
  const smooth = await click();
  const { dir } = await A.call('browser_record', { tabId, action: 'stop' });
  assert.equal(smooth.clicks, 1, 'the click lands after the motion');
  assert.ok(smooth.positions >= 8, `a visible motion: ${JSON.stringify(smooth)}`);
  assert.ok(Math.abs(smooth.y - plain.y) <= 10 && Math.abs(smooth.box - plain.box) <= 10, `it ends where the jump ends: ${JSON.stringify([smooth, plain])}`);
  const tl = JSON.parse(readFileSync(join(dir, 'timeline.json'), 'utf8'));
  const at = tl.actions.find((a: { kind: string }) => a.kind === 'click').t;
  const near = tl.frames.filter((f: { t: number }) => f.t > at - 700 && f.t < at + 100).length;
  assert.ok(near >= 5, `frames of the motion: ${near}`);

  await A.call('browser_record', { tabId, action: 'start', smoothScroll: false });
  const off = await click();
  await A.call('browser_record', { tabId, action: 'stop' });
  assert.equal(off.clicks, 1);
  assert.ok(off.positions <= 2, `smoothScroll false: ${JSON.stringify(off)}`);
});

test('while recording, a covered element is scrolled to the middle in a motion too', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/shop`, waitFor: '#add' });
  await A.call('browser_record', { tabId, action: 'start' });
  try {
    await A.call('browser_evaluate', { tabId, expression: `(() => {
      document.body.innerHTML = '<div style="position:sticky;top:0;height:80px;background:#fc0">header</div><div style="height:2500px"></div><button id="under">Under</button><div style="height:2500px"></div>';
      window.trail = []; window.clicks = 0;
      under.onclick = () => { clicks++; };
      scrollTo(0, under.offsetTop - 20);
      return new Promise((r) => setTimeout(() => { addEventListener('scroll', () => trail.push(Math.round(scrollY))); r(true); }, 100));
    })()` });
    await A.call('browser_click', { tabId, target: '#under' });
    const got = (await A.call('browser_evaluate', { tabId, expression: '({ clicks, positions: new Set(trail).size })' })).value;
    assert.equal(got.clicks, 1);
    assert.ok(got.positions >= 8, `a visible motion: ${JSON.stringify(got)}`);
  } finally {
    await A.call('browser_record', { tabId, action: 'stop' });
  }
});

test('a note with a target is a box in the recording, until the page scrolls', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/shop`, waitFor: '#add' });
  await A.call('browser_evaluate', { tabId, expression: `document.body.insertAdjacentHTML('beforeend', '<div style="height:2500px"></div><button id="low">Low</button><div style="height:900px"></div>'); true` });
  await A.call('browser_report', { tabId, action: 'start', title: 'Marked' });
  await A.call('browser_record', { tabId, action: 'start' });
  await A.call('browser_report', { tabId, action: 'step', step: 'Look at the button' });
  await A.call('browser_report', { tabId, action: 'note', target: '#low', note: 'This one' });
  const at = (await A.call('browser_evaluate', { tabId, expression: '(() => { const r = low.getBoundingClientRect(); return { x: r.left, y: r.top, scroll: scrollY }; })()' })).value;
  assert.ok(at.scroll > 1500, `scrolled to it: ${JSON.stringify(at)}`);
  await sleep(600);
  await A.call('browser_evaluate', { tabId, expression: 'scrollBy(0, 200); true' });
  await sleep(600);
  await A.call('browser_report', { tabId, action: 'note', target: '#add', note: 'And this one' });
  await sleep(300);
  await A.call('browser_report', { tabId, action: 'step', step: 'Go on' });
  const stopped = await A.call('browser_record', { tabId, action: 'stop' });
  const tl = JSON.parse(readFileSync(join(stopped.dir, 'timeline.json'), 'utf8'));
  const [low, add] = tl.steps[0].marks;
  assert.ok(Math.abs(low.box.x - at.x) <= 1 && Math.abs(low.box.y - at.y) <= 1, JSON.stringify([low, at]));
  assert.ok(low.tEnd - low.t > 400 && low.tEnd - low.t < 3500, `ends with the scroll: ${JSON.stringify(low)}`);
  assert.ok(add.t > low.tEnd && add.tEnd > add.t && add.tEnd <= tl.steps[0].tEnd, `ends with the step: ${JSON.stringify(tl.steps)}`);
  assert.equal(tl.steps[1].marks, undefined);
  const html = await A.call('browser_record', { action: 'export', recording: stopped.recording });
  assert.match(readFileSync(html.file, 'utf8'), /"marks":\[\{"note":"This one"/);
});

test('a removed password field keeps the secret out of the report and recording timeline', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/shop`, waitFor: '#add' });
  await A.call('browser_evaluate', { tabId, expression: `(() => {
    const form = document.createElement('form');
    form.innerHTML = '<input id="record-secret" type="password" aria-label="Access code"><button>Continue</button>';
    form.onsubmit = (e) => e.preventDefault();
    form.addEventListener('input', () => form.remove(), { once: true });
    document.body.prepend(form);
    return true;
  })()` });
  await A.call('browser_report', { tabId, action: 'start', title: 'Secret form' });
  await A.call('browser_report', { tabId, action: 'step', step: 'Submit the access code' });
  await A.call('browser_record', { tabId, action: 'start', live: false });
  const secret = 'recording-dummy-secret-3948';
  // The form takes the text and is gone before the Enter: that is said, and the typing is recorded.
  await assert.rejects(A.call('browser_type', { tabId, target: '#record-secret', text: secret, submit: true }), (e: Error & { code?: string }) => {
    assert.equal(e.code, 'INPUT_INTERRUPTED', e.message);
    assert.match(e.message, /The text was typed, but .*so Enter was not pressed/);
    assert.ok(!e.message.includes(secret));
    return true;
  });
  const removed = await A.call('browser_evaluate', { tabId, expression: '!document.getElementById("record-secret")' });
  assert.equal(removed.value, true, 'the original password field disappeared before receipt');
  const draft = await A.call('browser_report', { tabId, action: 'get' });
  const stopped = await A.call('browser_record', { tabId, action: 'stop' });
  const timeline = readFileSync(join(stopped.dir, 'timeline.json'), 'utf8');
  assert.ok(!JSON.stringify(draft).includes(secret), 'report must not retain a submitted password');
  assert.ok(!timeline.includes(secret), 'timeline must not retain a submitted password');
  const typed = JSON.parse(timeline).actions.find((a: { kind: string }) => a.kind === 'type');
  assert.ok(typed?.secret, JSON.stringify(typed));
});

/** A recording's timeline, each frame with its image's size. */
function frames(dir: string) {
  const tl = JSON.parse(readFileSync(join(dir, 'timeline.json'), 'utf8'));
  for (const f of tl.frames) f.img = jpegSize(readFileSync(join(dir, f.file)).toString('base64'));
  return tl;
}

test('a recording of an emulated phone shows the phone page, whole', async () => {
  // The shop has no viewport tag: a phone lays it out 980 pixels wide and scales it down.
  const ready = `document.body.insertAdjacentHTML('beforeend', '<button id="low" style="position:fixed;right:20px;bottom:20px">Low</button>'); low.onclick = () => { low.textContent = 'Done'; }; true`;
  await A.call('browser_emulate', { tabId, width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await A.call('browser_navigate', { tabId, url: `${SITE}/shop`, waitFor: '#add' });
  await A.call('browser_record', { tabId, action: 'start', live: false });
  await sleep(500);
  await A.call('browser_navigate', { tabId, url: `${SITE}/shop?again`, waitFor: '#add' });
  await A.call('browser_evaluate', { tabId, expression: ready });
  await A.call('browser_click', { tabId, target: '#low' });
  await sleep(300);
  const { dir } = await A.call('browser_record', { tabId, action: 'stop' });
  const tl = frames(dir);
  const click = tl.actions.find((a: { kind: string }) => a.kind === 'click');
  const last = tl.frames.at(-1);
  for (const f of tl.frames) {
    assert.deepEqual([f.w, f.h], [390, 844], JSON.stringify(tl.frames));
    assert.ok(f.img.w >= 390 && Math.abs(f.img.w / f.img.h - 390 / 844) < 0.01, JSON.stringify(tl.frames));
  }
  assert.ok(last.t > click.t, 'the end is there');
  assert.ok(click.point.x > 390, `a point in the page's own pixels: ${JSON.stringify(click)}`);
  assert.ok(click.point.x * last.zoom < 390 && click.point.x * last.zoom > 300 && click.point.y * last.zoom < 844 && click.point.y * last.zoom > 750, `in the bottom right corner of the frame: ${JSON.stringify([click, last])}`);
});

test('a device switched on and off while recording is followed, and the reset stays', async () => {
  await A.call('browser_emulate', { tabId, reset: true });
  await A.call('browser_navigate', { tabId, url: `${SITE}/shop`, waitFor: '#add' });
  await A.call('browser_record', { tabId, action: 'start' });
  await sleep(500);
  await A.call('browser_emulate', { tabId, width: 390, height: 844, deviceScaleFactor: 3, mobile: true });
  await A.call('browser_hover', { tabId, target: '#add' });
  await sleep(500);
  await A.call('browser_emulate', { tabId, reset: true });
  await A.call('browser_hover', { tabId, target: 'input[name=qty]' });
  await sleep(500);
  const { dir } = await A.call('browser_record', { tabId, action: 'stop' });
  const tl = frames(dir);
  const phone = tl.frames.filter((f: { w: number }) => f.w === 390);
  assert.ok(tl.frames[0].w > 1000 && phone.length && tl.frames.at(-1).w > 1000, JSON.stringify(tl.frames));
  assert.ok(phone.every((f: { img: { h: number } }) => f.img.h >= 844), `at full size, not cut down to the window's height: ${JSON.stringify(phone)}`);
  assert.ok((await A.call('browser_evaluate', { tabId, expression: 'innerWidth' })).value > 1000);
});

test('a recording that ends while the person has control leaves no screencast behind', async () => {
  const { spaceId, tabId } = await A.call('spaces_create', { name: 'Handed off', url: `${SITE}/shop` });
  await A.call('browser_wait', { tabId, selector: '#add' });
  await A.call('browser_record', { tabId, action: 'start' });
  await A.call('space_handoff', { spaceId, reason: 'Sign in' });
  await A.call('browser_record', { tabId, action: 'stop' });
  await A.call('space_resume', { spaceId });
  // Chrome refuses this start while the last screencast still runs.
  await A.call('browser_record', { tabId, action: 'start' });
  const stopped = await A.call('browser_record', { tabId, action: 'stop' });
  assert.ok(stopped.frames > 0, JSON.stringify(stopped));
  await A.call('spaces_close', { spaceId });
});

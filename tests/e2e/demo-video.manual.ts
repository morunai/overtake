// Landing page hero video: two agents work in their own Spaces on the Fernway demo shop, a person
// takes over one of them and gives it back. Runs in a throwaway headless Chrome profile with the
// current extension build, so the video always shows the UI as it is now.
//   node tests/e2e/demo-video.manual.ts [outDir]
// Writes demo.mp4 (needs ffmpeg), demo-poster.jpg and stills of each control state.
import { mkdirSync, writeFileSync, rmSync, mkdtempSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Harness, sleep } from './harness.ts';
import { startShop } from '../../demo/shop/server.mjs';

const out = process.argv[2] || join(import.meta.dirname, '..', '..', 'artifacts', 'site');
mkdirSync(out, { recursive: true });
const W = 1280, H = 800, FPS = 12;
const PORT = 8798;
const SHOP = `http://127.0.0.1:${PORT}`;
const shop = await startShop(PORT, '127.0.0.1');
const h = new Harness();
await h.start();
const frames = mkdtempSync(join(tmpdir(), 'overtake-demo-'));

// The camera: grabs the page it points at FPS times a second.
let camera = '';
let n = 0;
const times: number[] = [];
let filming = true;
async function film() {
  while (filming) {
    const t = Date.now();
    if (camera) {
      const shot = await h.browser.send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: 88 }, camera).catch(() => null);
      if (shot) times.push(Date.now()), writeFileSync(join(frames, `f${String(n++).padStart(5, '0')}.jpg`), Buffer.from(shot.data, 'base64'));
    }
    await sleep(Math.max(0, 1000 / FPS - (Date.now() - t)));
  }
}
async function sized(session: string) {
  await h.browser.send('Emulation.setDeviceMetricsOverride', { width: W, height: H, deviceScaleFactor: 1, mobile: false }, session);
}
// A still at 1600x1000 without changing the page's layout (which would show in the video).
async function still(session: string, name: string, height = H) {
  // Two captures of one page at once come out garbled: hold the camera for this one.
  const cam = camera;
  camera = '';
  await sleep(200);
  const { data } = await h.browser.send<{ data: string }>('Page.captureScreenshot', { format: 'jpeg', quality: 86, clip: { x: 0, y: 0, width: W, height, scale: 1.25 } }, session);
  camera = cam;
  writeFileSync(join(out, name), Buffer.from(data, 'base64'));
  console.log('wrote', name);
}
async function cut(session: string) {
  await sized(session);
  await sleep(150);
  camera = session;
}

try {
  const A = await h.agent('claude-code');
  const B = await h.agent('codex');
  const C = await h.agent('claude-code');
  const O = await h.extensionPage('overview.html');
  await cut(O);
  const filmed = film().catch((e) => { filming = false; console.error('camera stopped:', e.message); });
  await sleep(1500);

  // Scene 1: the overview fills up as two agents start working.
  const a = await A.call('spaces_create', { name: 'SHOP-12 add to cart', url: `${SHOP}/p/copper-kettle` });
  await A.call('space_status', { spaceId: a.spaceId, text: 'Reproducing SHOP-12' });
  await sleep(1200);
  const b = await B.call('spaces_create', { name: 'Compare kettle prices', url: `${SHOP}/c/kitchen` });
  await B.call('space_status', { spaceId: b.spaceId, text: 'Reading the kitchen range' });
  await sleep(1000);
  const c = await C.call('spaces_create', { name: 'Shipping FAQ summary', url: `${SHOP}/help/shipping` });
  await C.call('space_status', { spaceId: c.spaceId, text: 'Summarizing delivery times' });
  await sleep(1200);
  await B.call('browser_scroll', { tabId: b.tabId, direction: 'down', amount: 500 }).catch(() => {});
  await sleep(2600);

  // Scene 2: inside claude-code's Space. The person takes over, looks around and gives it back.
  const page = await h.humanSession('/p/copper-kettle');
  await h.eval(page, 'scrollTo(0, 0)');
  await cut(page);
  await sleep(1000);
  await A.call('browser_click', { tabId: a.tabId, target: '.sw:nth-of-type(2) span', label: 'Black' }).catch(() => {});
  await sleep(1100);
  await A.call('browser_click', { tabId: a.tabId, target: '[data-step="1"]', label: 'More' }).catch(() => {});
  await sleep(700);
  await still(page, 'agent.jpg');
  await sleep(400);
  const take = await h.overlayButton(page, 'Take over');
  if (take) {
    await h.browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: take.x, y: take.y }, page);
    await sleep(500);
    await h.humanClick(page, take.x, take.y);
  }
  await sleep(1200);
  await still(page, 'human.jpg');
  await sleep(600);
  await h.browser.send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: 640, y: 500, deltaX: 0, deltaY: 420 }, page).catch(() => {});
  await sleep(1600);
  await h.eval(page, "scrollTo({ top: 0, behavior: 'smooth' })");
  await sleep(1200);
  const back = await h.overlayButton(page, 'Give back');
  if (back) {
    await h.browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: back.x, y: back.y }, page);
    await sleep(500);
    await h.humanClick(page, back.x, back.y);
  }
  await sleep(1500);
  await A.call('browser_click', { tabId: a.tabId, target: '#addBtn', label: 'Add to cart', waitForText: 'Added to cart' }).catch(() => {});
  await sleep(2000);

  // Scene 3: back on the overview, codex needs the person to sign in.
  await B.call('browser_navigate', { tabId: b.tabId, url: `${SHOP}/account/login` }).catch(() => {});
  await B.call('space_handoff', { spaceId: b.spaceId, reason: 'Sign in to compare member prices' }).catch(() => {});
  await cut(O);
  await sleep(3800);

  filming = false;
  await filmed;
  console.log('frames', n);

  // Stills of the other states, outside the video.
  const login = await h.humanSession('/account/login');
  await sized(login);
  await sleep(600);
  await still(login, 'handoff.jpg');
  await h.humanAction(O, 'pause', c.spaceId);
  const help = await h.humanSession('/help/shipping');
  await sized(help);
  await sleep(1200);
  await still(help, 'paused.jpg');
  // Two more Spaces so the overview shows every state in two full rows.
  const d = await B.call('spaces_create', { name: 'Coffee gear under $50', url: `${SHOP}/c/coffee` });
  await B.call('space_status', { spaceId: d.spaceId, text: 'Filtering by price' });
  const e = await C.call('spaces_create', { name: 'Check the order history', url: `${SHOP}/search?q=mug` });
  await C.call('space_status', { spaceId: e.spaceId, text: 'Looking for past orders' });
  await C.call('browser_scroll', { tabId: e.tabId, direction: 'down', amount: 200 }).catch(() => {});
  await sleep(3000);
  await h.humanAction(O, 'takeover', e.spaceId);
  // Taller than the video, so both rows of cards fit.
  await h.browser.send('Emulation.setDeviceMetricsOverride', { width: W, height: 1010, deviceScaleFactor: 1, mobile: false }, O);
  await sleep(3500);
  await still(O, 'overview.jpg', 1010);

  // Encode with each frame held as long as it really lasted, so the video plays at real speed.
  const list = times.map((t, i) => `file 'f${String(i).padStart(5, '0')}.jpg'\nduration ${((times[i + 1] ?? t + 1000 / FPS) - t) / 1000}`).join('\n');
  writeFileSync(join(frames, 'list.txt'), `${list}\nfile 'f${String(n - 1).padStart(5, '0')}.jpg'\n`);
  const mp4 = join(out, 'demo.mp4');
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'concat', '-safe', '0', '-i', join(frames, 'list.txt'),
    '-r', String(FPS), '-vf', 'scale=1200:-2:flags=lanczos,format=yuv420p', '-c:v', 'libx264', '-preset', 'slow', '-crf', '26', '-movflags', '+faststart', '-an', mp4]);
  execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-ss', '6', '-i', mp4, '-frames:v', '1', '-q:v', '4', join(out, 'demo-poster.jpg')]);
  console.log('wrote', mp4);
} finally {
  filming = false;
  await h.stop();
  shop.close();
  rmSync(frames, { recursive: true, force: true });
}

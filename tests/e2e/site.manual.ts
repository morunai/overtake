// Landing page assets: an agent reproduces Fernway's SHOP-12 in a throwaway headless Chrome
// profile (the demo shop on 127.0.0.1, its demo account, nothing personal), with a repro report
// and a recording. Writes stills of the Space, each repro step, the side panel and the recording player.
//   node tests/e2e/site.manual.ts [outDir]
import { mkdirSync, writeFileSync, copyFileSync } from 'node:fs';
import { join } from 'node:path';
import { Harness, sleep } from './harness.ts';
import { startShop } from '../../demo/shop/server.mjs';

const out = process.argv[2] || join(import.meta.dirname, '..', '..', 'artifacts', 'site');
mkdirSync(out, { recursive: true });
const PORT = 8797;
const SHOP = `http://127.0.0.1:${PORT}`;
const shop = await startShop(PORT, '127.0.0.1');
const h = new Harness();
await h.start();

async function sized(session: string, width: number, height: number, dsf = 2) {
  await h.browser.send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: dsf, mobile: false }, session);
}
async function shot(session: string, name: string) {
  const { data } = await h.browser.send<{ data: string }>('Page.captureScreenshot', { format: 'png' }, session);
  writeFileSync(join(out, name), Buffer.from(data, 'base64'));
  console.log('wrote', name);
}

try {
  const A = await h.agent('claude-code');
  const sp = await A.call('spaces_create', { name: 'SHOP-12 add to cart', url: `${SHOP}/p/copper-kettle` });
  const tabId = sp.tabId;
  await A.call('browser_wait', { tabId, selector: '#addBtn' });
  const page = await h.humanSession('/p/copper-kettle');
  await sized(page, 1280, 800);
  await A.call('space_status', { spaceId: sp.spaceId, text: 'Reproducing SHOP-12' });

  await A.call('browser_report', {
    tabId, action: 'start', bugId: 'SHOP-12', title: 'Add to cart hangs on "Adding..." after signing in in another tab',
    environment: 'Fernway demo', expected: 'A "session expired" notice, or the item is added.', actual: 'The request answers 500 and both buttons stay disabled.',
  });
  const rec = await A.call('browser_record', { tabId, action: 'start' });

  await A.call('browser_report', { tabId, action: 'step', step: 'Add the kettle to the cart as a guest', how: 'On the product page, click Add to cart.' });
  await A.call('browser_click', { tabId, target: '#addBtn', label: 'Add to cart', waitForText: 'Added to cart' });
  await sleep(600);
  await shot(page, 'repro-1.png');

  await A.call('browser_report', { tabId, action: 'step', step: 'Sign in in a second tab', how: 'Open the shop in a new tab and sign in with the demo account. Leave the product tab as it is.' });
  const t2 = await A.call('browser_tabs', { action: 'new', spaceId: sp.spaceId, url: `${SHOP}/account/login` });
  const tab2 = t2.tabId;
  await A.call('browser_wait', { tabId: tab2, selector: 'input[name=email]' });
  await A.call('browser_type', { tabId: tab2, target: 'input[name=email]', text: 'demo@fernway.test' });
  await A.call('browser_type', { tabId: tab2, target: 'input[name=password]', text: 'demo1234', submit: true });
  await A.call('browser_wait', { tabId: tab2, text: 'Your orders' });
  const signedIn = await h.humanSession('/account');
  await sized(signedIn, 1280, 800);
  await sleep(500);
  await shot(signedIn, 'repro-2.png');
  await A.call('browser_tabs', { action: 'close', tabId: tab2 });
  await A.call('browser_tabs', { action: 'select', tabId });

  await A.call('browser_report', { tabId, action: 'step', step: 'Back on the product tab, click Add to cart', how: 'Do not reload. Click Add to cart.', expect: 'The item is added, or a notice asks to reload.' });
  const click = await A.call('browser_click', { tabId, target: '#addBtn', label: 'Add to cart' });
  await sleep(800);
  const failed = (click.requests ?? []).find((q: { status?: number }) => q.status === 500);
  if (failed) {
    await A.call('browser_report', {
      tabId, action: 'note', requestId: failed.requestId, purpose: 'Adds the product to the cart',
      fields: [{ name: 'form_key', expected: 'the key of the signed-in session', actual: 'the guest key the page still has' }],
      note: 'Answers an HTML error page; the page script fails on it and never enables the buttons again.',
    });
  }
  await A.call('browser_click', { tabId, target: '#buyNow', label: 'Buy now' }).catch(() => {});
  await sleep(500);
  await shot(page, 'stuck.png');
  await shot(page, 'repro-3.png');

  // The side panel while the report is being built.
  const P = await h.extensionPage(`panel.html?windowId=${sp.windowId}`);
  await sized(P, 400, 860);
  await sleep(1500);
  await shot(P, 'panel.png');

  await A.call('browser_report', { tabId, action: 'step', step: 'Reload and try again', how: 'Reload the page, then click Add to cart.' });
  await A.call('browser_navigate', { tabId, reload: true });
  await A.call('browser_click', { tabId, target: '#addBtn', label: 'Add to cart', waitForText: 'Added to cart' });
  await sleep(600);
  await shot(page, 'repro-4.png');
  await A.call('browser_report', { tabId, action: 'update', attempts: { reproduced: 3, total: 3 }, hypothesis: 'Signing in replaces the form key. The stale key gets a redirect, which the cart plugin does not accept as a JSON route answer.' });
  await sleep(1200);
  await shot(P, 'panel-done.png');

  await A.call('browser_record', { tabId, action: 'stop' });
  const exported = await A.call('browser_record', { action: 'export', recording: rec.recording });
  const report = await A.call('browser_report', { tabId, action: 'export', dir: join(out, 'report') });
  console.log('report', JSON.stringify(report));
  copyFileSync(exported.file, join(out, 'recording.html'));

  // The player, at the failing step.
  const { targetId } = await h.browser.send<{ targetId: string }>('Target.createTarget', { url: `file://${exported.file}` });
  const { sessionId: V } = await h.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
  await sized(V, 1440, 900);
  await sleep(1500);
  await h.eval(V, `(() => { const c = document.querySelectorAll('#steps > *')[2]; c?.click(); return !!c; })()`);
  await sleep(1800);
  await h.eval(V, `document.getElementById('play')?.click()`);
  await sleep(300);
  await h.eval(V, `(() => { const b = document.getElementById('play'); if (b && /pause/i.test(b.textContent + b.ariaLabel)) b.click(); return 1; })()`);
  await shot(V, 'player.png');

  // The overview.
  const O = await h.extensionPage('overview.html');
  await sized(O, 1280, 800);
  await sleep(1500);
  await shot(O, 'overview.png');
  // A video of the repro for the page (needs ffmpeg; skipped without it).
  const mp4 = await A.call('browser_record', { action: 'export', recording: rec.recording, format: 'mp4', skipIdle: true }).catch((e: Error) => ({ error: e.message }));
  if (mp4.file) copyFileSync(mp4.file, join(out, 'repro.mp4'));
  console.log('mp4', JSON.stringify(mp4));
} finally {
  await h.stop();
  shop.close();
}

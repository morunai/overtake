// screenshot() and emulate() in browser_run, images too large for a result or for Chrome's own
// messages, and what an agent is told when Chrome goes away in the middle of an action.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { jpegSize } from '../../mcp/engine.ts';
import { Harness, SITE, pngSize, sleep, type Agent } from './harness.ts';

const h = new Harness();
const dir = mkdtempSync(join(tmpdir(), 'overtake-shots-'));
let A: Agent;
let tabId: number;
before(async () => {
  await h.start();
  A = await h.agent('run-screenshot');
  ({ tabId } = await A.call('spaces_create', { name: 'shots', url: `${SITE}/` }));
});
after(async () => {
  await h.stop();
  rmSync(dir, { recursive: true, force: true });
});

const fileSize = (file: string) => pngSize(readFileSync(file).toString('base64'));
const images = (r: { content: any[] }) => r.content.filter((c) => c.type === 'image');
/** browser_run with its whole result: the receipt, the images and the text parts after the receipt. */
async function run(script: string, args?: unknown) {
  const r = await A.callRaw('browser_run', { tabId, script, args });
  assert.ok(!r.isError, JSON.stringify(r.content).slice(0, 500));
  return { receipt: JSON.parse(r.content[0].text), images: images(r), labels: r.content.slice(1).filter((c) => c.type === 'text').map((c) => c.text as string) };
}
/** Put a canvas of noise, which no format makes small, at the top of the page. */
const noise = (width: number, height: number, dpr: number) => A.call('browser_evaluate', { tabId, expression: `(() => {
  document.getElementById('noise')?.remove();
  const c = Object.assign(document.createElement('canvas'), { id: 'noise', width: ${width * dpr}, height: ${height * dpr} });
  c.style.cssText = 'position:absolute;left:0;top:0;z-index:9;width:${width}px;height:${height}px';
  const d = new ImageData(c.width, c.height);
  for (let i = 0; i < d.data.length; i += 65536) crypto.getRandomValues(d.data.subarray(i, i + 65536));
  for (let i = 3; i < d.data.length; i += 4) d.data[i] = 255;
  c.getContext('2d').putImageData(d, 0, 0);
  document.body.append(c);
})()` });

test('one script takes three pages at two sizes, saved to files', async () => {
  const r = await run(`
    const out = [];
    for (const [width, height] of [[1440, 900], [390, 844]]) {
      await emulate({ width, height });
      for (const page of ['/', '/shop', '/results.html']) {
        await navigate(args.site + page);
        out.push(await screenshot({ path: args.dir + '/' + width + '-' + out.length + '.png' }));
      }
    }
    await emulate({ reset: true });
    return out;`, { site: SITE, dir });
  assert.equal(r.receipt.ok, true, JSON.stringify(r.receipt.error));
  assert.equal(r.images.length, 0, 'saved images do not come back');
  assert.equal(r.receipt.result.length, 6);
  for (const [i, s] of r.receipt.result.entries()) {
    assert.deepEqual(Object.keys(s).sort(), ['bytes', 'clip', 'savedTo', 'scale']);
    assert.deepEqual(fileSize(s.savedTo), i < 3 ? { width: 1440, height: 900 } : { width: 390, height: 844 });
  }
});

test('images without a path come after the receipt, at most six, also when the run fails', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/` });
  const r = await run(`await screenshot({ target: 'h1' }); await screenshot({ path: args + '/inline.png', inline: true, format: 'png' }); return 'done';`, dir);
  assert.equal(r.receipt.result, 'done');
  assert.equal(r.images.length, 2);
  assert.equal(r.labels[0], 'Step 1: screenshot of h1, scale 1.');
  assert.match(r.labels[1], /^Step 2: screenshot, scale 1, saved to .*inline\.png\.$/);
  assert.equal(r.receipt.imagesLeftOut, undefined);

  const many = await run(`for (let i = 0; i < 8; i++) await screenshot({ target: 'h1' }); throw new Error('late');`);
  assert.equal(many.receipt.ok, false);
  assert.equal(many.images.length, 6);
  assert.equal(many.receipt.imagesLeftOut.length, 2);
  assert.match(many.receipt.imagesLeftOut[0], /^step 7: a run returns at most 6 images \(not saved: pass path\)/);
});

test('bad options and a path outside the allowed places are refused, and the script can catch that', async () => {
  const r = await run(`
    const why = [];
    for (const f of [() => screenshot({ fullpage: true }), () => screenshot({ tabId: 1 }), () => emulate({ width: '390' }), () => emulate(),
      () => screenshot({ path: args.ssh }), () => screenshot({ path: args.taken })]) await f().then(() => why.push('ran'), (e) => why.push(e.code + ': ' + e.message));
    return why;`, { ssh: join(process.env.HOME!, '.ssh', 'overtake-test.png'), taken: join(dir, 'inline.png') });
  const why: string[] = r.receipt.result;
  assert.match(why[0], /^BAD_REQUEST: screenshot\(\) takes the options of browser_screenshot.*fullpage/);
  assert.match(why[1], /^BAD_REQUEST: .*tabId/);
  assert.match(why[2], /^BAD_REQUEST: emulate\(\) takes the options of browser_emulate.*width/);
  assert.match(why[3], /^BAD_REQUEST: /);
  const direct = await A.callRaw('browser_screenshot', { tabId, path: join(process.env.HOME!, '.ssh', 'overtake-test.png') });
  assert.equal(why[4], direct.content[0].text, 'the same refusal as the tool');
  assert.ok(!existsSync(join(process.env.HOME!, '.ssh', 'overtake-test.png')));
  assert.match(why[5], /overwrite/);
  assert.equal(r.images.length, 0);
});

test('an image over 4.5 MB comes back as a smaller copy that says so; the full one is saved', async () => {
  await A.call('browser_emulate', { tabId, width: 1200, height: 800, deviceScaleFactor: 2 });
  await noise(1000, 900, 2);
  const path = join(dir, 'noise.png');
  const r = await A.callRaw('browser_screenshot', { tabId, target: '#noise', hiDpi: true, inline: true, path });
  const meta = JSON.parse(r.content.find((c) => c.type === 'text').text);
  const [img] = images(r);
  assert.ok(img, JSON.stringify(meta));
  assert.equal(img.mimeType, 'image/jpeg');
  assert.deepEqual(jpegSize(img.data), { w: 1000 * meta.scale, h: 900 * meta.scale });
  assert.equal(meta.scale, 1, 'the scale of the image returned');
  assert.ok(meta.bytes > 4_500_000);
  assert.match(meta.note, /over the 4\.5 MB limit .*smaller copy \(JPEG, scale 1\)\. The full one \(PNG, scale 2\)/);
  assert.equal(meta.savedTo, path);
  assert.deepEqual(fileSize(path), { width: 2000, height: 1800 });

  const s = await run(`return await screenshot({ target: '#noise', hiDpi: true })`);
  assert.equal(s.images[0].mimeType, 'image/jpeg');
  assert.match(s.labels[0], /scale 1, saved to .*smaller copy/);
  assert.equal(s.receipt.result.scale, 2, 'the scale of the file');
  await A.call('browser_emulate', { tabId, reset: true });
});

test('a reply over what Chrome passes on is an error at once, and the Space stays usable', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/` });
  const { targetInfos } = await h.browser.send('Target.getTargets');
  const worker = targetInfos.find((t: { url: string; type: string }) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  const { sessionId: sw } = await h.browser.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  const tooLarge = async (tool: string, args: Record<string, unknown>) => {
    const from = Date.now();
    const r = await A.callRaw(tool, { tabId, ...args });
    assert.ok(Date.now() - from < 30_000, `${tool}: ${Date.now() - from} ms`);
    assert.equal(r.isError, true);
    assert.match(r.content[0].text, /^RESULT_TOO_LARGE: The command ran.*leave out hiDpi/);
    assert.equal((await A.call('browser_evaluate', { tabId, expression: '1 + 1' })).value, 2);
  };
  await tooLarge('browser_evaluate', { expression: `'x'.repeat(70 * 1024 * 1024)` });
  try {
    // A picture of this size takes Chrome long to make: here only its size is real.
    await h.eval(sw, `(() => {
      const send = chrome.debugger.sendCommand;
      globalThis.hugeTest = { restore: () => { chrome.debugger.sendCommand = send; } };
      chrome.debugger.sendCommand = async (...args) => args[1] === 'Page.captureScreenshot' ? { data: 'A'.repeat(68 * 1024 * 1024) } : send.apply(chrome.debugger, args);
    })()`);
    await tooLarge('browser_screenshot', {});
  } finally {
    await h.eval(sw, 'hugeTest.restore()').catch(() => {});
  }
});

// Last: it ends the browser.
test('when Chrome goes away, a click and a script say that the action may have run', async () => {
  const other = await A.call('spaces_create', { name: 'other', url: `${SITE}/` });
  const click = A.callRaw('browser_click', { tabId, target: '#btn', waitForText: 'never there', waitTimeoutMs: 30_000 });
  const script = A.callRaw('browser_run', { tabId: other.tabId, script: `await click('#btn'); await sleep(30000);` });
  await sleep(2500);
  h.chrome.kill('SIGKILL');
  for (const [what, r] of [['click', await click], ['script', await script]] as const) {
    assert.equal(r.isError, true, what);
    assert.match(r.content[0].text, /^EXTENSION_NOT_CONNECTED: The connection to Chrome closed while this was running .*may have run: check the page before you repeat it\./, what);
  }
  assert.match((await script).content[0].text, /browser_run stopped at step 2, line 1; the steps before it ran/);
});

// Remote handoff end to end (prototype). The broker's listener is turned on in the test home's
// settings.json; a Node WebSocket client plays the person's phone. The agent hands off with
// remote: true, the "phone" opens the one-time link, sees frames of the tab at its own size,
// taps and types into the test page, and gives back; the agent's space_wait_for_control returns
// and the page size is put back. A second use of the link, a desktop Take over and Stop end or
// refuse the session, and the agent's own tabs cannot reach the remote page.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Harness, SITE, sleep, connectDevTools, stopProcess, E2E_BROWSER, type Agent, type Cdp } from './harness.ts';
import { browserPath } from '../../scripts/platform.mjs';
import { Phone } from '../remote-phone.ts';

const h = new Harness();
let A: Agent;
let port: number;
let space: { spaceId: number; tabId: number };
let human: string;
let ext: string;
let desktopWidth = 0;

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const p = (s.address() as net.AddressInfo).port;
  await new Promise((r) => s.close(r));
  return p;
}

const width = () => h.eval<number>(human, 'innerWidth');
async function until(what: string, check: () => Promise<boolean>, ms = 10_000) {
  const deadline = Date.now() + ms;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await sleep(100);
  }
}

/** The agent hands off remotely; returns the parsed result and whether a screenshot came. */
async function handoff(reason: string) {
  const r = await A.callRaw('space_handoff', { spaceId: space.spaceId, reason, remote: true });
  assert.ok(!r.isError, r.content[0]?.text);
  const result = JSON.parse(r.content.find((c) => c.type === 'text').text);
  const image = r.content.find((c) => c.type === 'image');
  return { result, image, token: String(result.remote?.url ?? '').split('/h/')[1] };
}

async function openPhone(token: string) {
  const phone = await Phone.connect(port);
  phone.hello(token, { width: 390, height: 700, dpr: 2 });
  await phone.next((m) => m.type === 'session');
  return phone;
}

// The relay's log and the test's own marks, printed at the end to diagnose CI runs.
const workerLog: string[] = [];
let workerSession: string | null = null;

before(async () => {
  port = await freePort();
  await h.start({ settings: { remoteHandoff: { enabled: true, port } } });
  const { targetInfos } = await h.browser.send('Target.getTargets');
  const worker = targetInfos.find((t: { type: string; url: string }) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  if (worker) {
    const { sessionId } = await h.browser.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
    workerSession = sessionId;
  }
  A = await h.agent('remote handoff');
  const s = await A.call('spaces_create', { name: 'remote handoff', url: `${SITE}/` });
  space = { spaceId: s.spaceId, tabId: s.tabId };
  await A.call('browser_wait', { tabId: space.tabId, selector: '#name' });
  human = await h.humanSession(`${SITE}/`);
  ext = await h.extensionPage('overview.html', { background: true });
  desktopWidth = await width();
  // Capture the tab's network from here on, so the test can show what the agent would see.
  await A.call('browser_network', { tabId: space.tabId, action: 'clear' });
});

after(async () => {
  // The relay's own log (steps, timings, end reasons), read from the service worker.
  if (workerSession) {
    const r = await h.browser.send('Runtime.evaluate', { expression: 'JSON.stringify(globalThis.overtakeRemoteLog ?? [])', returnByValue: true }, workerSession).catch(() => null);
    for (const line of JSON.parse(r?.result?.value ?? '[]') as string[]) workerLog.push(`${line} (relay)`);
  }
  if (workerLog.length) console.log(`extension remote handoff log:\n${workerLog.sort().join('\n')}`);
  await h.stop();
});

/** Mark a step in the test's own log, so a CI failure shows how far it got and when. */
const mark = (what: string) => workerLog.push(`${new Date().toISOString()} test: ${what}`);

test('the agent\'s own tabs cannot reach the remote page', async () => {
  const r = await A.call('browser_evaluate', {
    tabId: space.tabId,
    expression: `fetch('http://127.0.0.1:${port}/h/${'x'.repeat(43)}', { mode: 'no-cors' }).then(() => 'reached', () => 'blocked')`,
  });
  assert.equal(r.value ?? r, 'blocked');
});

test('handoff gives the agent the reason, a screenshot and a one-time link', async () => {
  const { result, image, token } = await handoff('Type your name');
  assert.equal(result.reason, 'Type your name');
  assert.equal(result.control, 'USER_CONTROL');
  assert.equal(result.remote.enabled, true);
  assert.match(result.remote.url, new RegExp(`^http://127\\.0\\.0\\.1:${port}/h/[A-Za-z0-9_-]{43}$`));
  assert.ok(image, 'a screenshot of the tab comes with the result');
  assert.equal(image.mimeType, 'image/jpeg');

  const phone = await openPhone(token);
  // Frames of the tab, at the phone's size.
  const frame = await phone.next((m) => m.type === 'frame', 15_000);
  assert.deepEqual([...frame.jpeg.subarray(0, 2)], [0xff, 0xd8], 'a JPEG frame');
  await until('the page has the phone\'s width', async () => (await width()) === 390);

  // Tap the name field and type into it, as the person.
  const box = await h.eval<{ x: number; y: number }>(human, `(() => { const r = document.getElementById('name').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  phone.send({ type: 'input', input: { type: 'tap', x: box.x, y: box.y } });
  await until('the field has the focus', async () => (await h.eval<string>(human, 'document.activeElement?.id ?? ""')) === 'name');
  phone.send({ type: 'input', input: { type: 'text', text: 'Remote Ada' } });
  await until('the text arrived', async () => (await h.eval<string>(human, `document.getElementById('name').value`)) === 'Remote Ada');
  // The page submits what the person typed while it is shown remotely.
  await h.eval(human, `fetch('/api/data?from=remote', { method: 'POST', body: 'code=' + document.getElementById('name').value }).then(() => 1, () => 0)`);

  // A second use of the same link is refused.
  const again = await Phone.connect(port);
  again.hello(token);
  assert.match(String((await again.next((m) => m.type === 'closed')).reason), /already used|expired|not valid/);

  // Give back from the phone: the agent's wait returns and the page size comes back.
  const waiter = A.call('space_wait_for_control', { spaceId: space.spaceId, timeoutMs: 20_000 });
  await sleep(200);
  phone.send({ type: 'giveback' });
  assert.match(String((await phone.next((m) => m.type === 'closed')).reason), /back with the agent/);
  const w = await waiter;
  assert.equal(w.inControl, true, 'space_wait_for_control returned on the remote Give back');
  await until('the page size is restored', async () => (await width()) === desktopWidth);
  assert.equal(await h.eval<string>(human, `document.getElementById('name').value`), 'Remote Ada', 'the person\'s text stays');

  // Nothing of the remote session reached the agent: no frames, not the request, not its body.
  const net = JSON.stringify(await A.call('browser_network', { tabId: space.tabId, action: 'list', limit: 400 }));
  assert.ok(!net.includes('from=remote'), `the request made while shown remotely is not in the agent's network log: ${net.slice(0, 500)}`);
  assert.ok(!net.includes('Remote Ada'));
});

/** A second, headless Chrome that plays the phone: its own profile, a 390 px touch screen. */
async function phoneBrowser() {
  const profile = mkdtempSync(join(tmpdir(), 'overtake-phone-'));
  const proc = spawn(browserPath(E2E_BROWSER)!, [
    '--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-port=0', '--no-first-run', '--no-default-browser-check',
    '--disable-search-engine-choice-screen', '--window-size=390,844', 'about:blank',
  ], { stdio: 'ignore' });
  let cdp: Cdp | null = null;
  try {
    cdp = await connectDevTools(proc, join(profile, 'DevToolsActivePort'));
    const { targetInfos } = await cdp.send('Target.getTargets');
    const page = targetInfos.find((t: { type: string }) => t.type === 'page');
    const { sessionId } = await cdp.send('Target.attachToTarget', { targetId: page.targetId, flatten: true });
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }, sessionId);
    await cdp.send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 }, sessionId);
    await cdp.send('Page.enable', {}, sessionId);
    const c = cdp;
    const ev = async <T = any>(expression: string): Promise<T> =>
      (await c.send('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId)).result.value;
    const touch = async (points: { x: number; y: number }[][]) => {
      await c.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: points[0] }, sessionId);
      for (const p of points.slice(1)) await c.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: p }, sessionId);
      await c.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] }, sessionId);
    };
    const tap = (x: number, y: number) => touch([[{ x, y }]]);
    const rect = (sel: string) => ev<{ x: number; y: number; width: number; height: number }>(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x, y: r.y, width: r.width, height: r.height }; })()`);
    const tapOn = async (sel: string) => {
      const r = await rect(sel);
      await tap(r.x + r.width / 2, r.y + r.height / 2);
    };
    const status = () => ev<string>(`document.getElementById('status').textContent`);
    const close = async () => {
      c.close();
      await stopProcess(proc);
      rmSync(profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    };
    return { cdp: c, sessionId, ev, touch, tap, tapOn, rect, status, close, navigate: (url: string) => c.send('Page.navigate', { url }, sessionId) };
  } catch (e) {
    cdp?.close();
    await stopProcess(proc);
    rmSync(profile, { recursive: true, force: true });
    throw e;
  }
}

test('the real handoff page in a phone browser: tap, swipe, type, reload, Give back', async () => {
  // A tall, changing page (a screencast sends frames only when the page changes).
  await A.call('browser_evaluate', {
    tabId: space.tabId,
    // The dock sits at the top left and, at a phone's width, can cover the field: move the field below it.
    expression: `document.body.style.minHeight = '4000px'; document.body.style.paddingTop = '240px'; document.getElementById('name').value = ''; document.activeElement?.blur(); scrollTo(0, 0);
      const tick = document.createElement('div'); tick.id = 'tick'; document.body.prepend(tick);
      window.__tick = setInterval(() => { tick.textContent = String(Date.now()); }, 100); true`,
  });
  const { token } = await handoff('Type your name on the phone');
  const link = `http://127.0.0.1:${port}/h/${token}`;
  const phone = await phoneBrowser();
  try {
    await phone.navigate(link);
    await until('the page connects', async () => /Connected/.test(await phone.status().catch(() => '')), 15_000);
    assert.equal(await phone.ev('location.pathname'), '/h/', 'the token is taken out of the address bar');
    await until('a frame is shown', async () => (await phone.ev<number>(`document.getElementById('frame').naturalWidth`)) > 0, 15_000);
    const shown = await phone.rect('#screen');
    await until('the tab takes the page\'s width', async () => (await width()) === Math.round(shown.width));
    // Frames from before the resize can still be on screen: map taps only once the picture has
    // the tab's new shape, as the person would tap what they see.
    await until('the picture has the tab\'s shape', async () => {
      const img = await phone.rect('#frame');
      const ratio = (await h.eval<number>(human, 'innerHeight')) / (await width());
      return img.width > 0 && Math.abs(img.height / img.width - ratio) < 0.02;
    });

    // Map a point of the Space page to the phone's screen, as the person would see it.
    const toPhone = async (x: number, y: number) => {
      const img = await phone.rect('#frame');
      const w = await width();
      const hgt = await h.eval<number>(human, 'innerHeight');
      return { x: img.x + (x * img.width) / w, y: img.y + (y * img.height) / hgt };
    };

    // Tap the name field.
    const box = await h.eval<{ x: number; y: number }>(human, `(() => { const r = document.getElementById('name').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    const at = await toPhone(box.x, box.y);
    await h.eval(human, `addEventListener('mousedown', (e) => { window.__down = { x: Math.round(e.clientX), y: Math.round(e.clientY), on: e.target.id || e.target.tagName }; }, { capture: true, once: true }); true`);
    await phone.tap(at.x, at.y);
    await until('the field has the focus', async () => (await h.eval<string>(human, 'document.activeElement?.id ?? ""')) === 'name')
      .catch(async (e) => {
        const img = await phone.rect('#frame');
        mark(`tap missed: field at ${JSON.stringify(box)}, page ${await width()}x${await h.eval<number>(human, 'innerHeight')}, phone tap ${JSON.stringify(at)}, frame ${JSON.stringify(img)} natural ${await phone.ev<string>(`(() => { const i = document.getElementById('frame'); return i.naturalWidth + 'x' + i.naturalHeight; })()`)}, landed ${JSON.stringify(await h.eval(human, 'window.__down ?? null'))}`);
        throw e;
      });

    // Type Vietnamese text in the phone's text box (as a keyboard or IME commits it) and Send.
    await phone.ev(`document.getElementById('text').focus()`);
    await phone.cdp.send('Input.insertText', { text: 'Nguyễn Ánh' }, phone.sessionId);
    mark(`typed on the phone, tab focus ${await h.eval<string>(human, 'document.activeElement?.id || document.activeElement?.tagName')}`);
    await phone.tapOn('#send button');
    await until('the text arrived', async () => (await h.eval<string>(human, `document.getElementById('name').value`)) === 'Nguyễn Ánh')
      .catch(async (e) => {
        mark(`text not arrived, tab focus ${await h.eval<string>(human, 'document.activeElement?.id || document.activeElement?.tagName')}, phone status ${await phone.status()}`);
        throw e;
      });

    // Swipe up on the picture: the tab scrolls.
    const img = await phone.rect('#frame');
    const cx = img.x + img.width / 2;
    const steps = Array.from({ length: 12 }, (_, i) => [{ x: cx, y: img.y + img.height * 0.8 - i * 25 }]);
    await phone.touch(steps);
    await until('the tab scrolled', async () => (await h.eval<number>(human, 'scrollY')) > 0);

    // Reload the page: it reconnects with its own key, the token is not needed again.
    mark('reload');
    await phone.ev('window.beforeReload = true');
    await phone.cdp.send('Page.reload', {}, phone.sessionId);
    await until('the page reloads', async () => (await phone.ev<boolean>('window.beforeReload === undefined').catch(() => false)) === true, 15_000);
    await until('the page reconnects', async () => /Connected/.test(await phone.status().catch(() => '')), 15_000);
    mark('reconnected');
    await until('a frame is shown again', async () => (await phone.ev<number>(`document.getElementById('frame').naturalWidth`)) > 0, 15_000);
    mark('frame after reload');

    // Give back from the phone.
    const waiter = A.call('space_wait_for_control', { spaceId: space.spaceId, timeoutMs: 20_000 });
    await sleep(200);
    mark('tap Give back');
    await phone.tapOn('#giveback');
    await until('the page reacts to Give back', async () => /Giving control back|back with the agent/.test(await phone.status()), 5000)
      .catch(async () => mark(`page status after the tap: ${await phone.status()}`));
    assert.equal((await waiter).inControl, true, 'space_wait_for_control returned on the phone\'s Give back');
    await until('the page says control is back', async () => /back with the agent/.test(await phone.status()));
    await until('the page size is restored', async () => (await width()) === desktopWidth);

    // The link again: refused.
    await phone.navigate(link);
    await until('a used link is refused', async () => /already used|expired|not valid/.test(await phone.status().catch(() => '')), 15_000);
  } finally {
    await phone.close();
    await A.call('browser_evaluate', { tabId: space.tabId, expression: `clearInterval(window.__tick); document.body.style.paddingTop = ''; true` }).catch(() => {});
  }
});

test('a desktop Take over ends the remote session', async () => {
  const { token } = await handoff('Check this');
  const phone = await openPhone(token);
  await until('the page has the phone\'s width', async () => (await width()) === 390);
  // The dock on the computer offers Take over while the tab is shown on the phone.
  let btn: { x: number; y: number } | null = null;
  await until('the dock offers Take over', async () => !!(btn = await h.overlayButton(human, 'Take over')));
  await h.humanClick(human, btn!.x, btn!.y);
  assert.match(String((await phone.next((m) => m.type === 'closed')).reason), /took over/);
  await phone.closed;
  await until('the page size is restored', async () => (await width()) === desktopWidth);
  // The link cannot be used again after the end.
  const late = await Phone.connect(port);
  late.hello(token);
  await late.next((m) => m.type === 'closed');
  await h.humanAction(ext, 'giveback', space.spaceId);
  assert.equal((await A.call('space_wait_for_control', { spaceId: space.spaceId, timeoutMs: 5000 })).inControl, true);
});

test('Stop ends the remote session', async () => {
  const { token } = await handoff('Check this too');
  const phone = await openPhone(token);
  await until('the page has the phone\'s width', async () => (await width()) === 390);
  await h.humanAction(ext, 'stop', space.spaceId);
  assert.match(String((await phone.next((m) => m.type === 'closed')).reason), /stopped|no longer waiting/);
  await phone.closed;
});

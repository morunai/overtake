// Remote handoff end to end (prototype). The broker's listener is turned on in the test home's
// settings.json; a Node WebSocket client plays the person's phone. The agent hands off with
// remote: true, the "phone" opens the one-time link, sees frames of the tab at its own size,
// taps and types into the test page, and gives back; the agent's space_wait_for_control returns
// and the page size is put back. A second use of the link, a desktop Take over and Stop end or
// refuse the session, and the agent's own tabs cannot reach the remote page.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Harness, SITE, sleep, type Agent } from './harness.ts';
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

before(async () => {
  port = await freePort();
  await h.start({ settings: { remoteHandoff: { enabled: true, port } } });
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
  await h.stop();
});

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

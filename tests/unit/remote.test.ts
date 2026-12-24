// Remote handoff, without a browser: the listener (pairing, cookies, hosts, sessions), the
// extension's relay with a stand-in for Chrome, and the person's switch.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { createHash } from 'node:crypto';
import { parseRemoteConfig, parseRemoteInput, parseViewport, RemoteServer } from '../../bridge/remote.ts';
import { encodeFrame, FrameReader, OP } from '../../bridge/ws.ts';
import { inHandoff, RemoteRelay, whereOf, type RemoteDeps } from '../../extension/src/background/remote.ts';
import { parsePublicUrl } from '../../extension/src/background/remote-switch.ts';
import { transition, type ControlSnapshot } from '../../shared/control.ts';
import type { RemoteDevice, RemoteOp } from '../../shared/protocol.ts';
import { Phone } from '../remote-phone.ts';

const VIEW = { width: 390, height: 600, dpr: 2 };
const servers: RemoteServer[] = [];
after(() => servers.forEach((s) => s.close()));

async function listener(publicUrl: string | null = null) {
  const ops: [string, RemoteOp][] = [];
  const devices: RemoteDevice[] = [];
  const over: string[] = [];
  const logs: string[] = [];
  const server = new RemoteServer({ op: (sid, op) => ops.push([sid, op]), paired: (d) => devices.push(d), pairingOver: (r) => over.push(r), status: () => {}, log: (...a) => logs.push(a.join(' ')) });
  servers.push(server);
  await server.configure({ port: 0, publicUrl, devices: [] });
  const pair = async () => {
    server.pair('12345678', 60_000);
    return (await Phone.pair(server.port, '12345678')).cookie;
  };
  return { server, ops, devices, over, logs, pair, port: server.port };
}
const get = (port: number, path: string, headers: Record<string, string> = {}) => new Promise<{ status: number; headers: http.IncomingHttpHeaders; body: string }>((resolve, reject) => {
  http.get({ host: '127.0.0.1', port, path, agent: false, headers: { host: `127.0.0.1:${port}`, ...headers } }, (res) => {
    let body = '';
    res.on('data', (c) => { body += c; });
    res.on('end', () => resolve({ status: res.statusCode!, headers: res.headers, body }));
  }).on('error', reject);
});
const tick = (ms = 30) => new Promise((r) => setTimeout(r, ms));

test('nothing listens before it is turned on, and turning it off closes the port', async () => {
  const { server, port } = await listener();
  assert.equal((await get(port, '/')).status, 200);
  await server.configure(null);
  await assert.rejects(get(port, '/'), /ECONNREFUSED/);
});

test('a code pairs one phone; wrong ones use it up; an old one does nothing', async () => {
  const l = await listener();
  assert.equal((await Phone.pair(l.port, '12345678')).text, 'Not pairing');
  l.server.pair('12345678', 60_000);
  for (const bad of ['', '87654321', '1234567', '12345678 ', '00000000']) assert.equal((await Phone.pair(l.port, bad)).status, 403);
  assert.deepEqual(l.over, ['tries']);
  assert.equal((await Phone.pair(l.port, '12345678')).status, 403, 'five wrong codes and it is gone');
  const cookie = await l.pair();
  assert.equal(l.devices.length, 1);
  const [id, key] = cookie.split('=')[1].split('.');
  assert.deepEqual([l.devices[0].id, l.devices[0].hash], [id, createHash('sha256').update(key).digest('hex')], 'only the hash is kept');
  assert.equal((await Phone.pair(l.port, '12345678')).status, 403, 'it works once');
  l.server.pair('12345678', 1000);
  await tick(1100);
  assert.equal(l.over.at(-1), 'expired');
  assert.ok(!l.logs.join().includes('12345678') && !l.logs.join().includes(key));
});

test('pairing and the socket need this origin, an allowed host, and a paired phone', async () => {
  const l = await listener();
  l.server.pair('12345678', 60_000);
  assert.equal((await Phone.pair(l.port, '12345678', { origin: 'https://evil.example' })).status, 403);
  assert.equal((await Phone.pair(l.port, '12345678', { 'content-type': 'text/plain' })).status, 403);
  assert.equal((await Phone.pair(l.port, '12345678', { host: 'evil.example' })).status, 403);
  const { cookie } = await Phone.pair(l.port, '12345678');
  // What a proxy brings from outside is never the computer itself, whatever Host it names.
  for (const name of ['tailscale-funnel-request', 'tailscale-user-login', 'x-forwarded-for', 'forwarded']) assert.equal((await get(l.port, '/', { [name]: 'x' })).status, 403, name);
  await assert.rejects(Phone.connect(l.port), /401/);
  await assert.rejects(Phone.connect(l.port, { cookie: cookie.slice(0, -1) + (cookie.endsWith('A') ? 'B' : 'A') }), /401/);
  await assert.rejects(Phone.connect(l.port, { cookie, origin: null }), /403/);
  await assert.rejects(Phone.connect(l.port, { cookie, origin: 'https://evil.example' }), /403/);
  await assert.rejects(Phone.connect(l.port, { cookie, host: 'rebound.example' }), /403/);
  (await Phone.connect(l.port, { cookie })).close();
  assert.equal(JSON.parse((await get(l.port, '/me')).body).paired, false);
  assert.equal(JSON.parse((await get(l.port, '/me', { cookie })).body).paired, true);
});

test('behind Tailscale only a signed-in tailnet user gets in, and the cookie is for https', async () => {
  const l = await listener('https://mac.example.ts.net');
  const host = 'mac.example.ts.net';
  assert.equal((await get(l.port, '/')).status, 403, 'with an address, not on 127.0.0.1');
  assert.equal((await get(l.port, '/', { host })).status, 403, 'no user: Funnel, the open internet');
  assert.equal((await get(l.port, '/', { host, 'tailscale-user-login': 'someone@example.com', 'tailscale-funnel-request': '?1' })).status, 403);
  const user = { host, 'tailscale-user-login': 'someone@example.com' };
  assert.equal((await get(l.port, '/', user)).status, 200);
  l.server.pair('12345678', 60_000);
  assert.equal((await Phone.pair(l.port, '12345678', { ...user, origin: `http://${host}` })).status, 403);
  const r = await Phone.pair(l.port, '12345678', { ...user, origin: `https://${host}` });
  assert.match(r.setCookie, /HttpOnly; SameSite=Strict; Secure$/);
  assert.ok(!l.logs.join().includes('someone@'));
});

test('the page runs only its own script and cannot be framed', async () => {
  const { port } = await listener();
  const r = await get(port, '/');
  assert.match(String(r.headers['content-security-policy']), /default-src 'none'; script-src 'self'.*frame-ancestors 'none'/);
  assert.equal(r.headers['cache-control'], 'no-store');
  assert.doesNotMatch(r.body, /https?:\/\/|<script>|style="/);
  assert.equal((await get(port, '/../etc/passwd')).status, 404);
});

test('a session is for a waiting Space; a phone that comes back goes on, another one replaces it', async () => {
  const l = await listener();
  const cookie = await l.pair();
  const other = await l.pair();
  const phone = await Phone.connect(l.port, { cookie });
  phone.open(3);
  assert.equal((await phone.next((m) => m.type === 'ended')).type, 'ended');
  assert.equal(l.ops.length, 0);
  l.server.waiting([{ spaceId: 3, name: 'Bank', reason: 'Sign in', agent: 'a' }]);
  assert.equal((await phone.next((m) => m.type === 'waiting' && m.spaces.length === 1)).spaces[0].name, 'Bank');
  phone.input({ type: 'text', text: 'early' });
  phone.open(3);
  await phone.next((m) => m.type === 'opened');
  const sid = l.ops[0][0];
  assert.deepEqual(l.ops, [[sid, { op: 'open', spaceId: 3, viewport: VIEW }]], 'nothing before it is open');
  l.server.frame(sid, Buffer.from('jpg'), { width: 390, height: 600 });
  assert.equal(String((await phone.next((m) => m.type === 'frame')).jpeg), 'jpg');
  phone.close();
  await tick();
  assert.deepEqual(l.ops.at(-1), [sid, { op: 'unview' }]);
  const again = await Phone.connect(l.port, { cookie });
  again.open(3);
  await again.next((m) => m.type === 'opened');
  assert.deepEqual(l.ops.at(-1), [sid, { op: 'view', viewport: VIEW }]);
  again.input({ type: 'text', text: 'x' });
  again.input({ type: 'cdp', method: 'Page.navigate' });
  await tick();
  assert.deepEqual(l.ops.at(-1), [sid, { op: 'input', input: { type: 'text', text: 'x' } }]);

  const second = await Phone.connect(l.port, { cookie: other });
  second.open(3);
  await second.next((m) => m.type === 'opened');
  assert.match((await again.next((m) => m.type === 'ended')).text, /another device/);
  assert.deepEqual(l.ops.find(([, op]) => op.op === 'end'), [sid, { op: 'end', reason: 'replaced' }]);
  again.input({ type: 'text', text: 'late' });
  await tick();
  assert.ok(!JSON.stringify(l.ops).includes('late'));

  // Removing the phone at the computer closes it at once.
  await l.server.configure({ port: 0, publicUrl: null, devices: [l.devices[0]] });
  await second.closed;
  assert.equal(l.ops.at(-1)![1].op, 'end');
  assert.ok(!l.logs.join().includes('Bank'));
});

test('a flood of input is cut', async () => {
  const l = await listener();
  const phone = await Phone.connect(l.port, { cookie: await l.pair() });
  l.server.waiting([{ spaceId: 1, name: '', reason: '', agent: '' }]);
  phone.open(1);
  await phone.next((m) => m.type === 'opened');
  for (let i = 0; i < 500; i++) phone.input({ type: 'key', key: 'Tab' });
  await tick(100);
  assert.ok(l.ops.length <= 61, String(l.ops.length));
  phone.close();
});

test('only taps, scrolls, text and a few keys are accepted from the page', () => {
  assert.deepEqual(parseRemoteInput({ type: 'tap', x: 1, y: 2, button: 'right' }), { type: 'tap', x: 1, y: 2 });
  assert.deepEqual(parseRemoteInput({ type: 'scroll', x: 1, y: 2, dx: 0, dy: 99_999 }), { type: 'scroll', x: 1, y: 2, dx: 0, dy: 5000 });
  assert.deepEqual(parseRemoteInput({ type: 'dialog', accept: false }), { type: 'dialog', accept: false });
  assert.deepEqual(parseRemoteInput({ type: 'text', text: '', back: 3 }), { type: 'text', text: '', back: 3 });
  assert.deepEqual(parseRemoteInput({ type: 'zoom', x: 1, y: 2, by: 2, dx: 0, dy: -3, z: 1 }), { type: 'zoom', x: 1, y: 2, by: 2, dx: 0, dy: -3 });
  for (const bad of [null, 1, {}, { type: 'text', text: 'a', back: -1 }, { type: 'text', text: 'a', back: 1.5 }, { type: 'text', text: 'a', back: 201 }, { type: 'zoom', x: 1, y: 1, by: 0, dx: 0, dy: 0 }, { type: 'zoom', x: 1, y: 1, by: 2 }, { type: 'tap', x: -1, y: 0 }, { type: 'tap', x: '1', y: 0 }, { type: 'tap', x: NaN, y: 0 }, { type: 'text', text: '' }, { type: 'text', text: 'x'.repeat(2001) },
    { type: 'key', key: 'F12' }, { type: 'key', key: 'constructor' }, { type: 'dialog' }, { type: 'navigate', url: 'x' }]) assert.equal(parseRemoteInput(bad), null, JSON.stringify(bad));
  assert.deepEqual(parseViewport({ width: 9999, height: NaN, dpr: 9 }), { width: 1024, height: 700, dpr: 3 });
});

test('the configuration is checked: an https address, a user port, whole hashes', () => {
  assert.equal(parseRemoteConfig(null), null);
  assert.equal(parseRemoteConfig({ port: 80, devices: [] }), null);
  assert.equal(parseRemoteConfig({ port: 8790, publicUrl: 'http://x.example' }), null);
  assert.deepEqual(parseRemoteConfig({ port: 8790, publicUrl: 'https://x.example.ts.net/path', devices: [{ id: 'a', hash: 'short', name: '' }] }), { port: 8790, publicUrl: 'https://x.example.ts.net', devices: [] });
  assert.equal(parseRemoteConfig({ port: 8790, publicUrl: 'https://x.example' }), null);
  assert.throws(() => parsePublicUrl('https://x.example'), /ts\.net/);
  assert.equal(parsePublicUrl(' mac.example.ts.net/ '), 'https://mac.example.ts.net');
  assert.equal(parsePublicUrl(''), null);
  assert.throws(() => parsePublicUrl('http://mac.example.ts.net'), /https/);
});

test('the WebSocket codec round-trips masked and unmasked frames and refuses the wrong kind', () => {
  const server = new FrameReader({ maxPayload: 100_000, requireMask: true });
  const big = 'x'.repeat(70_000);
  const frames = server.push(Buffer.concat([encodeFrame(OP.text, 'hi', true), encodeFrame(OP.text, big, true)]));
  assert.deepEqual(frames.map((f) => f.payload.toString()), ['hi', big]);
  // Split across chunks.
  const whole = encodeFrame(OP.binary, Buffer.from([1, 2, 3, 4, 5]), true);
  assert.deepEqual(server.push(whole.subarray(0, 3)), []);
  assert.deepEqual([...server.push(whole.subarray(3))[0].payload], [1, 2, 3, 4, 5]);
  assert.throws(() => new FrameReader({ maxPayload: 100, requireMask: true }).push(encodeFrame(OP.text, 'hi', false)), /masked/);
  assert.throws(() => new FrameReader({ maxPayload: 10, requireMask: true }).push(encodeFrame(OP.text, 'x'.repeat(11), true)), /too large/);
  const fragment = encodeFrame(OP.text, 'hi', true);
  fragment[0] &= 0x7f;
  assert.throws(() => new FrameReader({ maxPayload: 100, requireMask: true }).push(fragment), /fragmented/);
});

// ---------------------------------------------------------------------------
// The relay

const HANDOFF: ControlSnapshot = { owner: 'a', ownerConnected: true, control: 'USER_CONTROL', userReason: 'handoff', actionRequired: 'Sign in' } as ControlSnapshot;

function relay(over: Partial<RemoteDeps> = {}) {
  const calls: string[] = [];
  const sent: any[] = [];
  const state = { ctl: HANDOFF as ControlSnapshot | null, tabs: new Set([7, 8]), left: false, blocked: false, kind: 'text' as const };
  let r: RemoteRelay;
  const deps: RemoteDeps = {
    control: () => state.ctl,
    handoffTab: async () => 7,
    tabInSpace: (_s, t) => state.tabs.has(t),
    activate: async () => {},
    fresh: async (t) => void calls.push(`fresh ${t}`),
    drop: async (t) => void calls.push(`drop ${t}`),
    cdp: async (t, method, params) => {
      calls.push(`${method}${params?.type ? ` ${params.type}` : ''}${params?.key ? ` ${params.key}` : ''}${params?.text && method === 'Input.insertText' ? ` ${params.text}` : ''}`);
      if (method === 'Emulation.setDeviceMetricsOverride') r.onFrame(t, { data: 'x', sessionId: 1, metadata: { deviceWidth: Number(params!.width), deviceHeight: Number(params!.height) } });
    },
    url: async () => 'https://bank.example/login?token=secret',
    clean: async (t) => { calls.push(`clean ${t}`); state.tabs.add(9); return 9; },
    blocked: async () => state.blocked,
    hold: () => { calls.push('hold'); return true; },
    fields: async (_t, task) => {
      calls.push(`fields ${task}`);
      if (task === 'clear') state.left = false;
      return [{ kind: state.kind, left: task === 'left' && state.left }];
    },
    giveBack: async () => void calls.push('giveBack'),
    changed: () => {},
    toBroker: (m) => void sent.push(m),
    ...over,
  };
  r = new RemoteRelay(deps);
  return { r, calls, sent, state, open: () => r.on('s', { op: 'open', spaceId: 1, viewport: VIEW }) };
}

test('a session starts and ends with a new debugger session, and only shows the address without its path', async () => {
  const t = relay();
  await t.open();
  assert.deepEqual(t.calls.slice(0, 2), ['hold', 'fresh 7']);
  assert.ok(t.r.isPrivate(7) && t.r.active(1));
  await tick(150);
  assert.ok(t.sent.some((m) => m.t === 'remoteFrame' && m.width === 390));
  assert.deepEqual(t.sent.find((m) => m.page?.host)?.page, { host: 'bank.example', secure: true });
  assert.ok(!JSON.stringify(t.sent).includes('secret'));
  await t.r.endSpace(1, 'takeover');
  assert.equal(t.calls.at(-1), 'drop 7');
  assert.deepEqual(t.sent.at(-1), { t: 'remoteEnded', sid: 's', reason: 'takeover' });
  assert.ok(!t.r.isPrivate(7) && !t.r.size);
  assert.deepEqual(whereOf('file:///etc/hosts'), { host: 'file:', secure: false });
});

test('it opens, and takes input, only in the same agent\'s handoff', async () => {
  for (const ctl of [null, { ...HANDOFF, userReason: 'takeover' }, { ...HANDOFF, control: 'AGENT_CONTROL', userReason: null }, { ...HANDOFF, owner: null }] as (ControlSnapshot | null)[]) {
    const t = relay();
    t.state.ctl = ctl;
    assert.equal(inHandoff(ctl), false);
    await t.open();
    assert.deepEqual(t.sent, [{ t: 'remoteEnded', sid: 's', reason: 'left' }]);
    assert.deepEqual(t.calls, []);
  }
  const t = relay();
  await t.open();
  t.state.ctl = { ...HANDOFF, owner: 'b' };
  t.calls.length = 0;
  await t.r.on('s', { op: 'input', input: { type: 'tap', x: 1, y: 1 } });
  await t.r.on('unknown', { op: 'input', input: { type: 'tap', x: 1, y: 1 } });
  assert.deepEqual(t.calls, []);
  t.r.controlChanged(1, 'left');
  await tick();
  assert.equal(t.r.size, 0);
});

test('plain text goes in key by key, other text at once', async () => {
  const t = relay();
  await t.open();
  t.calls.length = 0;
  await t.r.on('s', { op: 'input', input: { type: 'text', text: 'a1' } });
  assert.deepEqual(t.calls.filter((c) => c.startsWith('Input')), ['keyDown a', 'keyUp a', 'keyDown 1', 'keyUp 1'].map((k) => `Input.dispatchKeyEvent ${k}`));
  assert.ok(t.calls.indexOf('fields typing') < t.calls.findIndex((c) => c.startsWith('Input')), 'remembered before a field can send itself off');
  t.calls.length = 0;
  await t.r.on('s', { op: 'input', input: { type: 'text', text: 'mật khẩu' } });
  assert.deepEqual(t.calls.filter((c) => c.startsWith('Input')), ['Input.insertText mật khẩu']);
});

test('Give back asks first while a field still holds a secret', async () => {
  const t = relay();
  await t.open();
  t.state.left = true;
  await t.r.on('s', { op: 'giveback', fields: 'ask' });
  assert.ok(!t.calls.includes('giveBack'));
  assert.deepEqual(t.sent.at(-1).page, { left: true });
  await t.r.on('s', { op: 'giveback', fields: 'clear' });
  assert.deepEqual(t.calls.slice(-3), ['fields clear', 'fields left', 'giveBack']);
});

test('a page that does not answer about its fields is the person\'s decision', async () => {
  const t = relay({ fields: async (_t, task) => { if (task === 'left' || task === 'clear') throw new Error('no answer'); return []; } });
  await t.open();
  for (const fields of ['ask', 'clear'] as const) {
    await t.r.on('s', { op: 'giveback', fields });
    assert.deepEqual(t.sent.at(-1).page, { left: 'unknown' });
  }
  assert.ok(!t.calls.includes('giveBack'));
  await t.r.on('s', { op: 'giveback', fields: 'keep' });
  assert.ok(t.calls.includes('giveBack'));
});

test('a dialog is answered at once, while the tap that opened it still waits', async () => {
  const calls: string[] = [];
  let release!: () => void;
  const t = relay({ cdp: async (id, method, params) => {
    calls.push(method);
    if (method === 'Emulation.setDeviceMetricsOverride') t.r.onFrame(id, { data: 'x', metadata: { deviceWidth: VIEW.width, deviceHeight: VIEW.height } });
    if (params?.type === 'mouseReleased') await new Promise<void>((r) => { release = r; });
  } });
  await t.open();
  const tap = t.r.on('s', { op: 'input', input: { type: 'tap', x: 1, y: 1 } });
  await tick();
  t.r.dialog(7, { type: 'confirm', message: 'Sure?' });
  await t.r.on('s', { op: 'input', input: { type: 'dialog', accept: true } });
  assert.equal(calls.at(-1), 'Page.handleJavaScriptDialog');
  const started = Date.now();
  await tap;
  assert.ok(Date.now() - started < 500);
  release();
});

test('a size Chrome forgot is set again; a tab it cannot show says so; text needs a field', async () => {
  const t = relay();
  await t.open();
  t.calls.length = 0;
  t.r.onFrame(7, { data: 'x', metadata: { deviceWidth: 1280, deviceHeight: 700 } });
  t.r.onFrame(7, { data: 'x', metadata: { deviceWidth: 1280, deviceHeight: 700 } });
  await tick();
  assert.equal(t.calls.filter((c) => c === 'Emulation.setDeviceMetricsOverride').length, 1);
  assert.ok(!t.sent.some((m) => m.t === 'remoteFrame' && m.width === 1280), 'never shown at a size the taps do not match');
  await t.r.on('s', { op: 'input', input: { type: 'clean' } });
  assert.ok(t.calls.indexOf('drop 7') < t.calls.indexOf('fresh 9') && t.r.viewed(9) && !t.r.viewed(7));
  t.state.kind = null as never;
  t.calls.length = 0;
  await t.r.on('s', { op: 'input', input: { type: 'text', text: 'abc' } });
  assert.ok(!t.calls.some((c) => c.startsWith('Input')));
  assert.match(t.sent.at(-1).page.notice, /Tap a field/);
  const b = relay();
  b.state.blocked = true;
  await b.open();
  assert.equal(b.sent.at(-1).reason, 'computer');
});

test('once the phone was used, only the person gives the Space back', () => {
  const held = transition(HANDOFF, { type: 'HUMAN_PHONE' });
  assert.ok(held.ok);
  const s = held.state;
  const agent = HANDOFF.owner!;
  assert.equal(transition(s, { type: 'AGENT_RESUME', agent }).ok, false);
  assert.equal(transition(s, { type: 'AGENT_CLAIM', agent }).ok, false);
  assert.equal(transition({ ...s, ownerConnected: false }, { type: 'AGENT_CLAIM', agent: 'other' }).ok, false);
  const released = transition(s, { type: 'AGENT_RELEASE', agent });
  assert.ok(released.ok && released.state.userReason === 'takeover');
  const back = transition(s, { type: 'HUMAN_GIVE_BACK' });
  assert.ok(back.ok && back.state.control === 'AGENT_CONTROL' && !back.state.held);
  const alone = transition({ ...s, ownerConnected: false }, { type: 'HUMAN_GIVE_BACK' });
  assert.ok(alone.ok && alone.state.owner === null && !alone.state.held);
  assert.equal(transition({ ...HANDOFF, userReason: 'takeover' }, { type: 'HUMAN_PHONE' }).ok, false);
});

test('a refused Give back is told on the phone', async () => {
  const t = relay({ giveBack: async () => { throw new Error('The agent is not connected.'); } });
  await t.open();
  await t.r.on('s', { op: 'giveback', fields: 'keep' });
  await tick();
  assert.deepEqual(t.sent.find((m) => m.page?.notice)?.page, { notice: 'The agent is not connected.' });
  assert.equal(t.r.size, 1);
});

test('it follows a tab opened from the shown one, no other, and goes back when it closes', async () => {
  const t = relay();
  await t.open();
  t.r.activated(1, 9);
  t.r.activated(1, 8, 42);
  await tick();
  assert.ok(!t.calls.includes('fresh 8') && !t.calls.includes('fresh 9'));
  t.r.activated(1, 8, 7);
  await tick();
  assert.ok(t.calls.indexOf('drop 7') < t.calls.indexOf('fresh 8'));
  assert.ok(t.r.isPrivate(7) && t.r.isPrivate(8));
  t.state.tabs.delete(8);
  t.r.gone(8);
  await tick();
  assert.equal(t.calls.filter((c) => c === 'fresh 7').length, 2);
  t.state.tabs.delete(7);
  t.r.gone(7);
  assert.equal(t.sent.at(-1).reason, 'detached');
});

test('a lost debugger session is set up again, unless the person ended it', async () => {
  const t = relay();
  await t.open();
  t.r.detached(7, false);
  await tick();
  assert.equal(t.calls.filter((c) => c === 'fresh 7').length, 2);
  t.r.detached(7, true);
  await tick();
  assert.equal(t.r.size, 0);
});

test('the tab stays private until its debugger session is gone', async () => {
  let done!: () => void;
  const t = relay({ drop: () => new Promise((r) => { done = r; }) });
  await t.open();
  const ended = t.r.endSpace(1, 'given-back');
  assert.ok(t.r.isPrivate(7) && !t.r.showing(7));
  done();
  await ended;
  assert.ok(!t.r.isPrivate(7));
});

test('the last picture always arrives', async () => {
  const t = relay();
  await t.open();
  for (let i = 0; i < 20; i++) t.r.onFrame(7, { data: `f${i}`, sessionId: 1, metadata: { deviceWidth: 390, deviceHeight: 600 } });
  await tick(200);
  const frames = t.sent.filter((m) => m.t === 'remoteFrame');
  assert.equal(frames.at(-1).data, 'f19');
  assert.ok(frames.length <= 3);
});

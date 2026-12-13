// Remote handoff, unit level: the one-time token, the settings flag, what the page may send,
// the WebSocket codec, and the extension's relay (control checks, teardown, that remote input
// goes to the tab as the person's input and nothing of it to the agent).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RemoteSessions, remoteSettings, parseRemoteInput, parseViewport, DEFAULT_PORT } from '../../bridge/remote.ts';
import { encodeFrame, FrameReader, OP } from '../../bridge/ws.ts';
import { RemoteRelay, inHandoff, type RemoteDeps } from '../../extension/src/background/remote.ts';
import type { ControlSnapshot } from '../../shared/control.ts';
import type { ExtensionToBroker } from '../../shared/protocol.ts';

// ---------------------------------------------------------------------------
// Token lifecycle

function sessions(ttlMs = 60_000) {
  let now = 1_000_000;
  const ended: { spaceId: number; reason: string }[] = [];
  const store = new RemoteSessions({ ttlMs, now: () => now, onEnd: (s, reason) => ended.push({ spaceId: s.spaceId, reason }) });
  return { store, ended, advance: (ms: number) => (now += ms) };
}

test('a token works once', () => {
  const { store } = sessions();
  const { token, sid } = store.create(1);
  const first = store.claim(token);
  assert.ok(first, 'the first use gets the session');
  assert.equal(first!.session.sid, sid);
  assert.equal(store.claim(token), null, 'a second use is refused');
});

test('a token is scoped to its Space and a malformed or unknown token gets nothing', () => {
  const { store } = sessions();
  const a = store.create(1);
  const b = store.create(2);
  assert.equal(store.claim(a.token)!.session.spaceId, 1);
  assert.equal(store.claim(b.token)!.session.spaceId, 2);
  for (const bad of ['', 'x', a.token + 'x', 'A'.repeat(43), 42, null, undefined, { token: a.token }]) assert.equal(store.claim(bad), null, String(bad));
});

test('a token expires after the timeout, claimed or not, and an expired session cannot be resumed', () => {
  const { store, ended, advance } = sessions(10_000);
  const unclaimed = store.create(1);
  const claimed = store.create(2);
  const c = store.claim(claimed.token)!;
  advance(9_999);
  assert.ok(store.get(c.session.sid), 'still live just before the timeout');
  advance(1);
  assert.equal(store.claim(unclaimed.token), null, 'an expired token is refused');
  assert.equal(store.resume(c.session.sid, c.resumeKey), null, 'an expired session cannot be resumed');
  assert.deepEqual(ended.map((e) => e.reason).sort(), ['expired', 'expired']);
  assert.equal(store.size, 0);
});

test('only the page that claimed a session can resume it', () => {
  const { store } = sessions();
  const s = store.create(1);
  const c = store.claim(s.token)!;
  assert.equal(store.resume(c.session.sid, c.resumeKey)?.sid, c.session.sid);
  assert.equal(store.resume(c.session.sid, 'wrong'), null);
  assert.equal(store.resume(c.session.sid, s.token), null, 'the token is not a resume key');
  assert.equal(store.resume('other', c.resumeKey), null);
});

test('a session ends once, with its reason, and a new link for the Space replaces the old one', () => {
  const { store, ended } = sessions();
  const first = store.create(7);
  const second = store.create(7);
  assert.deepEqual(ended, [{ spaceId: 7, reason: 'replaced' }]);
  assert.equal(store.claim(first.token), null, 'the replaced token is gone');
  assert.ok(store.claim(second.token));
  assert.equal(store.end(second.sid, 'given-back'), true);
  assert.equal(store.end(second.sid, 'given-back'), false, 'ending twice does nothing');
  assert.equal(store.forSpace(7), undefined);
  for (const reason of ['given-back', 'stopped', 'takeover']) {
    const s = store.create(8);
    store.end(s.sid, reason);
    assert.equal(store.claim(s.token), null, `no use after ${reason}`);
  }
});

// ---------------------------------------------------------------------------
// Settings

test('remote handoff is off unless settings.json turns it on', () => {
  const home = mkdtempSync(join(tmpdir(), 'overtake-remote-settings-'));
  try {
    assert.equal(remoteSettings(home).enabled, false, 'no settings file');
    const write = (v: unknown) => writeFileSync(join(home, 'settings.json'), JSON.stringify(v));
    write({ gnomeFocusGuard: false });
    assert.equal(remoteSettings(home).enabled, false);
    write({ remoteHandoff: { enabled: 'yes' } });
    assert.equal(remoteSettings(home).enabled, false, 'only true turns it on');
    write({ remoteHandoff: { enabled: true } });
    assert.deepEqual(remoteSettings(home), { enabled: true, port: DEFAULT_PORT, publicUrl: null, ttlMs: 600_000 });
    write({ remoteHandoff: { enabled: true, port: 80 } });
    assert.equal(remoteSettings(home).enabled, false, 'a privileged port is refused');
    write({ remoteHandoff: { enabled: true, publicUrl: 'ftp://x' } });
    assert.equal(remoteSettings(home).enabled, false, 'only http(s) public URLs');
    write({ remoteHandoff: { enabled: true, port: 9123, publicUrl: 'https://mac.tailnet.ts.net/some/path', timeoutMinutes: 5 } });
    assert.deepEqual(remoteSettings(home), { enabled: true, port: 9123, publicUrl: 'https://mac.tailnet.ts.net', ttlMs: 300_000 });
    writeFileSync(join(home, 'settings.json'), '{not json');
    assert.equal(remoteSettings(home).enabled, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// What the page may send

test('only taps, scrolls, text and a few keys are accepted from the page', () => {
  assert.deepEqual(parseRemoteInput({ type: 'tap', x: 10, y: 20 }), { type: 'tap', x: 10, y: 20 });
  assert.deepEqual(parseRemoteInput({ type: 'scroll', x: 1, y: 2, dx: 0, dy: 99999 }), { type: 'scroll', x: 1, y: 2, dx: 0, dy: 5000 });
  assert.deepEqual(parseRemoteInput({ type: 'text', text: 'Xin chào' }), { type: 'text', text: 'Xin chào' });
  assert.deepEqual(parseRemoteInput({ type: 'key', key: 'Enter' }), { type: 'key', key: 'Enter' });
  for (const bad of [
    null, 'tap', { type: 'tap', x: -1, y: 0 }, { type: 'tap', x: NaN, y: 0 }, { type: 'tap', x: '1', y: 1 },
    { type: 'text', text: '' }, { type: 'text', text: 'a'.repeat(2001) }, { type: 'key', key: 'F12' }, { type: 'key', key: 'Control' },
    { type: 'cdp', method: 'Network.getAllCookies' }, { type: 'navigate', url: 'https://example.com' }, { type: 'eval', expression: '1' },
  ]) assert.equal(parseRemoteInput(bad), null, JSON.stringify(bad));
  assert.deepEqual(parseViewport({ width: 10, height: 99999, dpr: 9 }), { width: 240, height: 2000, dpr: 3 });
  assert.deepEqual(parseViewport(undefined), { width: 390, height: 844, dpr: 2 });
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
// The extension's relay

const OWNER = 'agentA_123';
const handoff: ControlSnapshot = { control: 'USER_CONTROL', owner: OWNER, ownerConnected: true, userReason: 'handoff', actionRequired: 'Sign in' };
const HANDOFF_ID = 1;

function relay(start: ControlSnapshot = handoff, { recording = false, slow = false, paints = true } = {}) {
  let ctl: ControlSnapshot | null = start;
  let handoffId = HANDOFF_ID;
  let time = 1_000_000;
  const tabs = new Map<number, { managed: boolean }>([[11, { managed: true }], [12, { managed: true }], [13, { managed: false }], [14, { managed: false }]]);
  const attached = new Set<number>();
  const cdp: { tabId: number; method: string; params: Record<string, unknown> }[] = [];
  const toBroker: ExtensionToBroker[] = [];
  const gaveBack: number[] = [];
  let metrics: Record<string, unknown> | null = null;
  const casting = new Set<number>();
  const send = async (tabId: number, method: string, params: Record<string, unknown> = {}) => {
    if (slow) await new Promise((r) => setTimeout(r, 5));
    if (!attached.has(tabId)) throw new Error('not attached');
    // As Chrome: one screencast per tab at a time.
    if (method === 'Page.startScreencast') {
      if (casting.has(tabId)) throw new Error('Screencast is already active');
      casting.add(tabId);
    }
    if (method === 'Page.stopScreencast') casting.delete(tabId);
    cdp.push({ tabId, method, params });
    // A new page size makes the tab paint, and a running screencast sends the frame.
    if (paints && method.startsWith('Emulation.') && casting.has(tabId)) {
      const width = method === 'Emulation.clearDeviceMetricsOverride' ? 1280 : Number(params.width);
      setTimeout(() => r.onFrame(tabId, { metadata: { deviceWidth: width } }), 1);
    }
    return {};
  };
  const deps: RemoteDeps = {
    control: () => ctl,
    handoffId: () => handoffId,
    handoffTab: async () => 11,
    tabInSpace: (_s, tabId) => tabs.get(tabId) ?? null,
    activate: async () => {},
    recording: () => recording,
    cdp: async (tabId, method, params = {}) => {
      attached.add(tabId);
      return send(tabId, method, params);
    },
    cdpIfAttached: send,
    giveBack: async (spaceId) => {
      gaveBack.push(spaceId);
      await r.endSpace(spaceId, 'given-back');
      ctl = { control: 'AGENT_CONTROL', owner: OWNER, ownerConnected: true, userReason: null, actionRequired: null };
      r.controlChanged(spaceId, 'given-back');
    },
    agentMetrics: () => metrics,
    changed: () => {},
    toBroker: (m) => toBroker.push(m),
    now: () => time,
  };
  const r = new RemoteRelay(deps);
  return {
    r, cdp, toBroker, gaveBack, tabs, attached,
    set: (c: ControlSnapshot | null) => (ctl = c),
    setHandoffId: (id: number) => (handoffId = id),
    setMetrics: (m: Record<string, unknown> | null) => (metrics = m),
    advance: (ms: number) => (time += ms),
    methods: () => cdp.map((c) => c.method),
  };
}
const flush = () => new Promise((r) => setTimeout(r, 20));
const VIEWPORT = { width: 390, height: 700, dpr: 2 };
async function viewing(opts?: Parameters<typeof relay>[1]) {
  const t = relay(handoff, opts);
  await t.r.arm('s1', 5, HANDOFF_ID);
  await t.r.view('s1', VIEWPORT);
  return t;
}

test('inHandoff holds only for the same owner in the agent\'s handoff', () => {
  assert.equal(inHandoff(handoff, OWNER), true);
  assert.equal(inHandoff({ ...handoff, userReason: 'takeover' }, OWNER), false);
  assert.equal(inHandoff({ ...handoff, control: 'AGENT_CONTROL', userReason: null }, OWNER), false);
  assert.equal(inHandoff(handoff, 'someoneElse'), false);
  assert.equal(inHandoff({ ...handoff, owner: null }, null), false);
  assert.equal(inHandoff(null, OWNER), false);
});

test('viewing emulates the phone, starts the screencast, and frames go only to the broker', async () => {
  const t = await viewing();
  // The screencast first: it keeps the tab painted, so the page size applies at once.
  assert.deepEqual(t.methods(), ['Page.enable', 'Page.startScreencast', 'Emulation.setDeviceMetricsOverride']);
  assert.deepEqual(t.cdp[2].params, { width: 390, height: 700, deviceScaleFactor: 2, mobile: true });
  assert.equal(t.r.onFrame(11, { data: 'AAAA', metadata: { deviceWidth: 390, deviceHeight: 700 } }), true, 'the caller must not pass the frame on');
  assert.deepEqual(t.toBroker, [{ t: 'remoteFrame', sid: 's1', data: 'AAAA', width: 390, height: 700 }]);
  assert.equal(t.r.onFrame(12, { data: 'BBBB' }), false, 'frames of other tabs are not the relay\'s');
});

test('the phone gets only frames at the requested viewport for mapping taps', async () => {
  const t = await viewing({ paints: false });
  const frame = (deviceWidth: number, deviceHeight: number, data: string) => {
    assert.equal(t.r.onFrame(11, { data, metadata: { deviceWidth, deviceHeight } }), true, 'even discarded frames stay private');
  };
  // The screencast starts before emulation. A desktop frame can arrive after the resize.
  frame(1280, 800, 'desktop');
  frame(390, 700, 'phone');
  frame(1280, 700, 'late');
  // The phone turns: frames of the old orientation are dropped too.
  await t.r.view('s1', { width: 700, height: 390, dpr: 2 });
  frame(390, 700, 'old orientation');
  frame(700, 390, 'turned');
  assert.deepEqual(t.toBroker, [
    { t: 'remoteFrame', sid: 's1', data: 'phone', width: 390, height: 700 },
    { t: 'remoteFrame', sid: 's1', data: 'turned', width: 700, height: 390 },
  ]);
});

test('the page\'s first messages wait for the session to be armed', async () => {
  const t = relay();
  // The tab lookup is slow: view and input arrive before arm has finished.
  const armed = t.r.arm('s1', 5, HANDOFF_ID);
  const v = t.r.view('s1', VIEWPORT);
  const i = t.r.input('s1', { type: 'text', text: 'early' });
  await Promise.all([armed, v]);
  assert.equal(await i, true);
  assert.deepEqual(t.methods(), ['Page.enable', 'Page.startScreencast', 'Emulation.setDeviceMetricsOverride', 'Input.insertText']);
});

test('a link armed for an older handoff, or for no handoff, is refused', async () => {
  const stale = relay();
  stale.setHandoffId(2);
  await stale.r.arm('s1', 5, HANDOFF_ID);
  assert.deepEqual(stale.toBroker, [{ t: 'remoteEnded', sid: 's1', reason: 'left' }]);
  assert.equal(stale.r.size, 0);
  const taken = relay({ ...handoff, userReason: 'takeover' });
  await taken.r.arm('s1', 5, HANDOFF_ID);
  assert.deepEqual(taken.toBroker, [{ t: 'remoteEnded', sid: 's1', reason: 'left' }]);
  // A later handoff of the same Space ends a session made for the earlier one.
  const later = await viewing();
  later.setHandoffId(2);
  assert.equal(await later.r.input('s1', { type: 'text', text: 'x' }), false);
  await flush();
  assert.equal(later.r.size, 0);
});

test('remote input reaches the tab as plain CDP input, in order, never as an agent event', async () => {
  const t = await viewing({ slow: true });
  t.cdp.length = 0;
  // Sent without waiting, as the page does: they still run in order.
  const done = [
    t.r.input('s1', { type: 'tap', x: 100, y: 200 }),
    t.r.input('s1', { type: 'text', text: 'hunter2' }),
    t.r.input('s1', { type: 'key', key: 'Enter' }),
    t.r.input('s1', { type: 'scroll', x: 1, y: 1, dx: 0, dy: 50 }),
  ];
  assert.deepEqual(await Promise.all(done), [true, true, true, true]);
  assert.deepEqual(t.methods(), [
    'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Input.dispatchMouseEvent', 'Input.insertText',
    'Input.dispatchKeyEvent', 'Input.dispatchKeyEvent', 'Input.dispatchMouseEvent',
  ]);
  assert.ok(t.cdp.every((c) => c.tabId === 11), 'only the shown tab');
  assert.deepEqual(t.cdp[3].params, { text: 'hunter2' });
  assert.ok(!JSON.stringify(t.toBroker).includes('hunter2'));
  assert.equal(t.toBroker.length, 0, 'nothing about the input leaves the relay');
});

test('input is refused outside the handoff, for an unknown session, and before viewing', async () => {
  const t = relay();
  assert.equal(await t.r.input('nope', { type: 'text', text: 'x' }), false, 'unknown session');
  await t.r.arm('s1', 5, HANDOFF_ID);
  assert.equal(await t.r.input('s1', { type: 'text', text: 'x' }), false, 'not viewing yet');
  for (const ctl of [
    { ...handoff, userReason: 'takeover' as const },
    { ...handoff, control: 'AGENT_CONTROL' as const, userReason: null },
    { ...handoff, control: 'AGENT_PAUSED' as const, userReason: null },
    { ...handoff, control: 'STOPPED' as const, owner: null, userReason: null },
  ]) {
    const u = await viewing();
    u.set(ctl);
    u.cdp.length = 0;
    assert.equal(await u.r.input('s1', { type: 'tap', x: 1, y: 1 }), false, `refused in ${ctl.control}/${ctl.userReason}`);
    assert.ok(!u.methods().some((m) => m.startsWith('Input.')), 'nothing was dispatched');
    await flush();
    assert.ok(u.toBroker.some((m) => m.t === 'remoteEnded' && m.reason === 'left'), 'and the session ends');
  }
});

test('a tap stops between steps when the session ends', async () => {
  const t = await viewing({ slow: true });
  t.cdp.length = 0;
  const tap = t.r.input('s1', { type: 'tap', x: 5, y: 5 });
  await new Promise((r) => setTimeout(r, 2)); // the move is on its way, the press not yet
  t.set({ ...handoff, userReason: 'takeover' });
  assert.equal(await tap, false);
  const types = t.cdp.filter((c) => c.method === 'Input.dispatchMouseEvent').map((c) => c.params.type);
  assert.ok(!types.includes('mousePressed'), `no press after the end: ${types}`);
});

test('a tab the person switches to is followed only if it belongs to the sign-in', async () => {
  const t = await viewing();
  // An unmanaged tab not opened from a shown tab (one of the person's own): not shown.
  await t.r.tabActivated(5, 14);
  assert.equal(t.r.onFrame(14, { data: 'X' }), false);
  // A popup opened from the shown tab: followed, and the old tab gets its size back.
  t.cdp.length = 0;
  await t.r.tabActivated(5, 13, 11);
  await flush();
  assert.deepEqual(t.methods().slice(0, 2), ['Emulation.clearDeviceMetricsOverride', 'Page.stopScreencast']);
  assert.ok(t.cdp.some((c) => c.tabId === 13 && c.method === 'Page.startScreencast'));
  assert.equal(await t.r.input('s1', { type: 'text', text: 'code' }), true);
  assert.equal(t.cdp.at(-1)!.tabId, 13);
});

test('every way out ends the session and puts the page size back', async () => {
  const exits: [string, (t: Awaited<ReturnType<typeof viewing>>) => Promise<unknown> | void][] = [
    ['given-back', (t) => t.r.giveBack('s1')],
    ['takeover', (t) => t.r.endSpace(5, 'takeover')],
    ['stopped', (t) => { t.set({ control: 'STOPPED', owner: null, ownerConnected: false, userReason: null, actionRequired: null }); t.r.controlChanged(5, 'stopped'); }],
    ['resumed', (t) => { t.set({ ...handoff, control: 'AGENT_CONTROL', userReason: null }); t.r.controlChanged(5, 'resumed'); }],
    ['closed', (t) => t.r.endSpace(5, 'closed')],
    ['tab gone', (t) => t.r.tabGone(11)],
    ['tab left the Space', async (t) => { t.tabs.delete(11); await t.r.input('s1', { type: 'text', text: 'x' }); }],
    ['broker gone', (t) => t.r.endAll('broker')],
    ['expired', (t) => t.r.end('s1', 'expired', false)],
  ];
  for (const [reason, exit] of exits) {
    const t = await viewing();
    t.cdp.length = 0;
    await exit(t);
    await flush();
    assert.equal(t.r.size, 0, `${reason}: no session left`);
    assert.ok(t.methods().includes('Page.stopScreencast'), `${reason}: screencast stopped`);
    assert.ok(t.methods().includes('Emulation.clearDeviceMetricsOverride'), `${reason}: page size restored`);
    if (reason === 'given-back') {
      assert.deepEqual(t.gaveBack, [5], 'Give back is the human Give back');
      const restoredAt = t.methods().indexOf('Emulation.clearDeviceMetricsOverride');
      assert.ok(restoredAt >= 0, 'the size came back before control did (the fake hands control back after endSpace)');
    }
    if (!['expired', 'broker gone'].includes(reason)) assert.ok(t.toBroker.some((m) => m.t === 'remoteEnded' && m.sid === 's1'), `${reason}: the broker is told`);
  }
});

test('a command Chrome holds (a covered window) does not wedge Give back', async () => {
  // Every command that waits for a paint hangs, as for a window Chrome does not paint.
  const hang = new RemoteRelay({
    control: () => handoff, handoffId: () => HANDOFF_ID, handoffTab: async () => 11,
    tabInSpace: () => ({ managed: true }), activate: async () => {}, recording: () => false,
    cdp: async () => ({}), cdpIfAttached: (_t, method) => (method.startsWith('Emulation') || method === 'Page.stopScreencast' ? new Promise(() => {}) : Promise.resolve({})),
    giveBack: async (spaceId) => { await hang.endSpace(spaceId, 'given-back'); gave = true; },
    agentMetrics: () => null, changed: () => {}, toBroker: () => {},
  });
  let gave = false;
  await hang.arm('s1', 5, HANDOFF_ID);
  await hang.view('s1', VIEWPORT);
  const started = Date.now();
  await hang.giveBack('s1');
  assert.equal(gave, true);
  assert.ok(Date.now() - started < 4000, `Give back took ${Date.now() - started} ms`);
});

test('a slow start of the screencast neither ends the session nor holds Give back', async () => {
  // Chrome holds the page size for a tab it does not paint (seen on Linux after the page reloads).
  let gave = false;
  const ended: string[] = [];
  const slow = new RemoteRelay({
    control: () => handoff, handoffId: () => HANDOFF_ID, handoffTab: async () => 11,
    tabInSpace: () => ({ managed: true }), activate: async () => {}, recording: () => false,
    cdp: (_t, method) => (method === 'Emulation.setDeviceMetricsOverride' ? new Promise(() => {}) : Promise.resolve({})),
    cdpIfAttached: async (tabId, method) => {
      if (method === 'Emulation.clearDeviceMetricsOverride') setTimeout(() => slow.onFrame(tabId, { metadata: { deviceWidth: 1280 } }), 1);
      return {};
    },
    giveBack: async (spaceId) => { await slow.endSpace(spaceId, 'given-back'); gave = true; },
    agentMetrics: () => null, changed: () => {},
    toBroker: (m) => { if (m.t === 'remoteEnded') ended.push(m.reason); },
  });
  await slow.arm('s1', 5, HANDOFF_ID);
  const view = slow.view('s1', VIEWPORT);
  await flush();
  const started = Date.now();
  await slow.giveBack('s1');
  assert.equal(gave, true);
  assert.ok(Date.now() - started < 1000, `Give back waited ${Date.now() - started} ms for the screencast start`);
  await view;
  assert.deepEqual(ended, ['given-back'], 'ended by the Give back, not as a tab that cannot be shown');
});

test('a page that comes back before its old connection closed, or a turned phone, keeps the session', async () => {
  const t = await viewing();
  t.cdp.length = 0;
  // No unview in between: the broker saw the new page first.
  await t.r.view('s1', VIEWPORT);
  await t.r.view('s1', { ...VIEWPORT, width: 844, height: 390 });
  assert.equal(t.r.size, 1, 'the session goes on');
  assert.ok(!t.toBroker.some((m) => m.t === 'remoteEnded'), 'and is not ended');
  assert.deepEqual(t.methods().filter((m) => m.includes('Screencast')), ['Page.stopScreencast', 'Page.startScreencast', 'Page.stopScreencast', 'Page.startScreencast']);
});

test('a page that comes back at the same size does not set the size again', async () => {
  const t = await viewing();
  await t.r.unview('s1');
  t.cdp.length = 0;
  await t.r.view('s1', VIEWPORT);
  assert.deepEqual(t.methods(), ['Page.enable', 'Page.startScreencast']);
  await t.r.view('s1', { ...VIEWPORT, width: 844, height: 390 });
  assert.equal(t.methods().at(-1), 'Emulation.setDeviceMetricsOverride', 'a turned phone does');
});

test('the screencast stops only after the tab painted at its restored size', async () => {
  // A covered window gets its new size only when Chrome paints it; the screencast makes it paint.
  const t = await viewing({ paints: false });
  t.cdp.length = 0;
  const ending = t.r.end('s1', 'given-back', true);
  await flush();
  assert.deepEqual(t.methods(), ['Emulation.clearDeviceMetricsOverride'], 'not stopped before a frame');
  t.r.onFrame(11, { metadata: { deviceWidth: 390 } }); // already on its way, at the phone's size
  await flush();
  assert.deepEqual(t.methods(), ['Emulation.clearDeviceMetricsOverride'], 'nor on a frame at the phone\'s size');
  t.r.onFrame(11, { metadata: { deviceWidth: 1280 } });
  await ending;
  assert.deepEqual(t.methods(), ['Emulation.clearDeviceMetricsOverride', 'Page.stopScreencast']);
  // Without a frame it stops anyway, soon.
  const u = await viewing({ paints: false });
  const started = Date.now();
  await u.r.end('s1', 'given-back', true);
  assert.ok(Date.now() - started < 1500);
  assert.equal(u.methods().at(-1), 'Page.stopScreencast');
});

test('Give back cannot overtake desktop Take over while the restored frame is pending', async () => {
  const t = await viewing({ paints: false });
  const actions: string[] = [];
  const finish = async (reason: string) => {
    await t.r.endSpace(5, reason);
    actions.push(reason); // handleHuman applies the transition here
  };
  const takeover = finish('takeover');
  await flush();
  assert.deepEqual(t.toBroker, [{ t: 'remoteEnded', sid: 's1', reason: 'takeover' }]);
  assert.equal(t.r.active(5), false);
  assert.equal(await t.r.input('s1', { type: 'text', text: 'late' }), false);
  const giveback = finish('given-back');
  await flush();
  assert.deepEqual(actions, [], 'neither action has returned control before the repaint');
  t.r.onFrame(11, { metadata: { deviceWidth: 1280 } });
  await Promise.all([takeover, giveback]);
  assert.deepEqual(actions, ['takeover', 'given-back']);
  assert.equal(t.methods().at(-1), 'Page.stopScreencast');
  assert.equal(t.toBroker.length, 1, 'only Take over closed the session');
});

test('teardown never attaches the debugger again', async () => {
  const t = await viewing();
  t.attached.delete(11); // detached (Stop, release) before the session's cleanup ran
  t.cdp.length = 0;
  await t.r.endSpace(5, 'stopped');
  assert.equal(t.attached.has(11), false);
  assert.deepEqual(t.cdp, []);
});

test('frames that arrive after the end stay private for a moment', async () => {
  const t = await viewing();
  await t.r.end('s1', 'given-back', true);
  assert.equal(t.r.onFrame(11, { data: 'late' }), true, 'a late frame is still not the agent\'s');
  assert.equal(t.r.showing(11), true);
  assert.ok(!t.toBroker.some((m) => m.t === 'remoteFrame' && m.data === 'late'), 'and it goes nowhere');
  t.advance(3001);
  assert.equal(t.r.showing(11), false);
});

test('the agent\'s own page size comes back instead of the default', async () => {
  const t = await viewing();
  t.setMetrics({ width: 800, height: 600, deviceScaleFactor: 1, mobile: false });
  t.cdp.length = 0;
  await t.r.end('s1', 'given-back', true);
  assert.deepEqual(t.cdp.find((c) => c.method === 'Emulation.setDeviceMetricsOverride')?.params, { width: 800, height: 600, deviceScaleFactor: 1, mobile: false });
});

test('a page that goes away keeps the session, even mid-start; a recorded Space is not shown', async () => {
  const t = await viewing();
  t.cdp.length = 0;
  await t.r.unview('s1');
  assert.deepEqual(t.methods(), ['Page.stopScreencast'], 'only the screencast stops; the phone size stays for a reconnect');
  assert.equal(t.r.size, 1);
  // The page leaves while the screencast is starting: no screencast is left running.
  const mid = relay(handoff, { slow: true });
  await mid.r.arm('s1', 5, HANDOFF_ID);
  const v = mid.r.view('s1', VIEWPORT);
  await new Promise((r) => setTimeout(r, 3));
  await Promise.all([v, mid.r.unview('s1')]);
  const started = mid.methods().lastIndexOf('Page.startScreencast');
  assert.ok(started < 0 || mid.methods().lastIndexOf('Page.stopScreencast') > started, `screencast left running: ${mid.methods()}`);
  const rec = relay(handoff, { recording: true });
  await rec.r.arm('s2', 5, HANDOFF_ID);
  await rec.r.view('s2', VIEWPORT);
  assert.ok(!rec.methods().includes('Page.startScreencast'));
  assert.deepEqual(rec.toBroker.at(-1), { t: 'remoteEnded', sid: 's2', reason: 'recording' });
});

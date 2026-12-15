// The extension's part of an update switch (extension/src/background/main.ts), with Chrome
// faked as in recovery-lifecycle.test.ts: 'prepare' agrees only with no Space held by an agent
// and a freshly saved checkpoint, and then keeps Spaces from being handed to an agent until the
// switch ends; the reload itself checks the same again; otherwise the broker hears why.
import { test } from 'node:test';
import assert from 'node:assert/strict';

function event() {
  const listeners: ((...args: any[]) => any)[] = [];
  return { addListener: (fn: (...args: any[]) => any) => listeners.push(fn), fire: (...args: any[]) => listeners.map(fn => fn(...args)) };
}

test('prepare agrees only when idle with a saved checkpoint, reserves against assignment, and the reload checks again', async () => {
  const tabs = new Map<number, any>([[11, { id: 11, windowId: 1, index: 0, url: 'https://one.test/', active: true }]]);
  let checkpoint: any = {
    version: 1, epoch: 'same-run', nextSpaceId: 2,
    spaces: [{ id: 1, name: 'One', windowId: 1, createdBy: 'agent', createdAt: 1, reclaim: { agentKey: null, proof: null },
      tabs: [{ tabId: 11, openedBy: 'agent', managed: true, url: 'https://one.test/', active: true }] }],
  };
  let storageFails = false;
  let reloads = 0;
  let booted!: () => void;
  const ready = new Promise<void>(resolve => { booted = resolve; });
  const replies: any[] = [];
  const port = { onMessage: event(), onDisconnect: event(), postMessage: (msg: any) => { replies.push(msg); if (msg.t === 'ready') booted(); } };
  const fake = {
    storage: {
      local: { setAccessLevel: async () => {}, get: async () => ({ spaceCheckpoint: checkpoint }), set: async (v: any) => { if (storageFails) throw new Error('QUOTA_BYTES quota exceeded'); if ('spaceCheckpoint' in v) checkpoint = v.spaceCheckpoint; } },
      session: { get: async () => ({ spaceEpoch: 'same-run' }), set: async () => {}, remove: async () => {} },
    },
    tabs: {
      onCreated: event(), onAttached: event(), onDetached: event(), onRemoved: event(), onUpdated: event(), onMoved: event(), onActivated: event(),
      query: async ({ windowId }: any) => [...tabs.values()].filter(t => t.windowId === windowId),
      sendMessage: async () => 'ack',
    },
    windows: { getAll: async () => [{ id: 1 }], onRemoved: event(), onFocusChanged: event() },
    debugger: { onEvent: event(), onDetach: event(), getTargets: async () => [], attach: async () => {} },
    runtime: { id: 'unit-extension', onMessage: event(), onConnect: event(), connectNative: () => port, getManifest: () => ({ version: 'test' }), getURL: (p: string) => `chrome-extension://unit-extension/${p}`, reload: () => { reloads++; } },
    action: { onClicked: event(), setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    commands: { onCommand: event() }, downloads: { onCreated: event() },
    alarms: { create: () => {}, onAlarm: event() },
    webNavigation: { getAllFrames: async () => [{ frameId: 0 }], getFrame: async () => ({ frameId: 0 }), onCommitted: event(), onBeforeNavigate: event(), onErrorOccurred: event() },
  };
  const previous = (globalThis as any).chrome;
  (globalThis as any).chrome = fake;
  const tick = () => new Promise((resolve) => setTimeout(resolve, 30));
  const human = (action: string, extra: Record<string, unknown> = {}) => new Promise<any>((resolve) => fake.runtime.onMessage.fire(
    { type: 'overtake:human', action, spaceId: 1, extra }, { id: 'unit-extension', url: 'chrome-extension://unit-extension/overview.html' }, resolve));
  const last = (t: string) => replies.filter((m) => m.t === t).at(-1);
  try {
    await import('../../extension/src/background/main.ts');
    await ready;
    port.onMessage.fire({ t: 'agent', agentKey: 'agent-key-1', agentName: 'agent', connected: true, reconnectProof: 'p' });

    // A plain idle question reserves nothing.
    port.onMessage.fire({ t: 'idle?', id: 6 });
    assert.deepEqual(last('idle'), { t: 'idle', id: 6, idle: true });
    // Prepare with a checkpoint that cannot be saved: no.
    storageFails = true;
    port.onMessage.fire({ t: 'prepare', id: 7 });
    await tick();
    assert.deepEqual(last('prepared'), { t: 'prepared', id: 7, ok: false, reason: 'the Space checkpoint could not be saved' });
    storageFails = false;
    // A failed prepare leaves no reservation behind.
    assert.equal((await human('assign', { agentKey: 'agent-key-1' })).ok, true);
    port.onMessage.fire({ t: 'req', id: 2, agentKey: 'agent-key-1', op: 'space.release', args: { spaceId: 1 } });
    await tick();
    // Prepare when idle: yes, and from then on no Space is handed to an agent.
    port.onMessage.fire({ t: 'prepare', id: 8 });
    await tick();
    assert.deepEqual(last('prepared'), { t: 'prepared', id: 8, ok: true });
    const refused = await human('assign', { agentKey: 'agent-key-1' });
    assert.equal(refused.ok, false);
    assert.match(refused.error.message, /installing an update/);
    assert.equal(refused.error.code, 'UNSUPPORTED');

    // The switch ended without a reload: Spaces can be handed over again.
    port.onMessage.fire({ t: 'unreserve' });
    assert.equal((await human('assign', { agentKey: 'agent-key-1' })).ok, true);
    // Held: prepare says so.
    port.onMessage.fire({ t: 'prepare', id: 9 });
    await tick();
    assert.deepEqual(last('prepared'), { t: 'prepared', id: 9, ok: false, reason: 'an agent holds a Space' });

    // An agent holds a Space: no reload, and the broker hears why.
    port.onMessage.fire({ t: 'reload', reason: 'update to 9.9.9' });
    await tick();
    assert.equal(reloads, 0);
    assert.deepEqual(last('reloadDeclined'), { t: 'reloadDeclined', reason: 'an agent holds a Space' });

    // Idle, but the checkpoint cannot be written: no reload either.
    port.onMessage.fire({ t: 'req', id: 3, agentKey: 'agent-key-1', op: 'space.release', args: { spaceId: 1 } });
    await tick();
    assert.equal(last('res').ok, true);
    storageFails = true;
    port.onMessage.fire({ t: 'reload', reason: 'update to 9.9.9' });
    await tick();
    assert.equal(reloads, 0);
    assert.deepEqual(last('reloadDeclined'), { t: 'reloadDeclined', reason: 'the Space checkpoint could not be saved' });

    // Idle and saved: the reload happens.
    storageFails = false;
    port.onMessage.fire({ t: 'reload', reason: 'update to 9.9.9' });
    await tick();
    assert.equal(reloads, 1);
  } finally {
    await new Promise(resolve => setTimeout(resolve, 450));
    (globalThis as any).chrome = previous;
  }
});

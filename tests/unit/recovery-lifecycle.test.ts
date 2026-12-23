// Exercise the actual background bootstrap with Chrome held at its final storage
// await. Human tab moves in this interval must not be dropped or become managed.
import { test } from 'node:test';
import assert from 'node:assert/strict';

function event() {
  const listeners: ((...args: any[]) => any)[] = [];
  return { addListener: (fn: (...args: any[]) => any) => listeners.push(fn), fire: (...args: any[]) => listeners.map(fn => fn(...args)) };
}

test('tab movement and creation during recovery cannot leave agent access outside a Space', async () => {
  const tabs = new Map<number, any>([
    [11, { id: 11, windowId: 1, index: 0, url: 'https://one.test/', active: true }],
    [22, { id: 22, windowId: 2, index: 0, url: 'https://two.test/', active: true }],
  ]);
  const saved = [1, 2].map(id => ({
    id, name: `Space ${id}`, windowId: id, createdBy: 'agent', createdAt: id,
    reclaim: { agentKey: 'original-owner', proof: 'private-proof' },
    tabs: [{ tabId: id * 11, openedBy: 'agent', managed: true, url: `https://${id}.test/`, active: true }],
  }));
  // One from an earlier Chrome run. It cannot be reopened while there is no windows.create, so it stays saved at first.
  saved.push({ ...saved[0], id: 3, name: 'Space 3', dormantSince: Date.now() } as typeof saved[0]);
  let dock: any;
  let checkpoint: any = { version: 1, epoch: 'same-run', nextSpaceId: 4, spaces: saved };
  let atFinalAwait!: () => void, finishRecovery!: () => void, booted!: () => void;
  const reached = new Promise<void>(resolve => { atFinalAwait = resolve; });
  const held = new Promise<void>(resolve => { finishRecovery = resolve; });
  const ready = new Promise<void>(resolve => { booted = resolve; });
  const replies: any[] = [];
  let debuggerAttachments = 0;
  const port = { onMessage: event(), onDisconnect: event(), postMessage: (msg: any) => { replies.push(msg); if (msg.t === 'ready') booted(); } };
  const fake = {
    storage: {
      local: { setAccessLevel: async () => {}, get: async (key: string) => key === 'spaceCheckpoint' ? { spaceCheckpoint: checkpoint } : { 'overtake.dockPos': dock }, set: async (v: any) => { if ('spaceCheckpoint' in v) checkpoint = v.spaceCheckpoint; if ('overtake.dockPos' in v) dock = v['overtake.dockPos']; } },
      session: { get: async () => ({ spaceEpoch: 'same-run' }), set: async () => {}, remove: async () => { atFinalAwait(); await held; } },
    },
    tabs: {
      onCreated: event(), onAttached: event(), onDetached: event(), onRemoved: event(), onUpdated: event(), onMoved: event(), onActivated: event(),
      query: async ({ windowId }: any) => [...tabs.values()].filter(t => t.windowId === windowId),
      sendMessage: async () => 'ack',
      update: async (id: number) => tabs.get(id),
    },
    windows: { getAll: async () => [{ id: 1 }, { id: 2 }], onRemoved: event(), onFocusChanged: event() },
    debugger: { onEvent: event(), onDetach: event(), getTargets: async () => [], attach: async () => { debuggerAttachments++; } },
    runtime: { id: 'unit-extension', onMessage: event(), onConnect: event(), connectNative: () => port, getManifest: () => ({ version: 'test' }) },
    action: { onClicked: event(), setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    commands: { onCommand: event() }, downloads: { onCreated: event() },
    alarms: { create: () => {}, onAlarm: event() },
    webNavigation: { getAllFrames: async () => [{ frameId: 0 }], getFrame: async () => ({ frameId: 0 }), onCommitted: event(), onBeforeNavigate: event(), onErrorOccurred: event() },
  };
  const previous = (globalThis as any).chrome;
  (globalThis as any).chrome = fake;
  try {
    await import('../../extension/src/background/main.ts');
    await reached;
    tabs.get(11).windowId = 3;
    fake.tabs.onDetached.fire(11, { oldWindowId: 1, oldPosition: 0 });
    fake.tabs.onAttached.fire(11, { newWindowId: 3, newPosition: 0 });
    const human = { id: 33, windowId: 1, index: 0, url: 'https://human.test/', active: true };
    tabs.set(33, human);
    fake.tabs.onCreated.fire(human);
    finishRecovery();
    await ready;
    const snapshot = () => {
      let value: any;
      fake.runtime.onMessage.fire({ type: 'overtake:ui:get' }, { id: 'unit-extension', url: 'chrome-extension://unit-extension/overview.html' }, (v: any) => { value = v; });
      return value;
    };
    const space = snapshot().spaces.find((s: any) => s.spaceId === 1);
    assert.deepEqual(space.tabs.map((t: any) => [t.tabId, t.openedBy, t.managed]), [[33, 'user', false]]);
    port.onMessage.fire({ t: 'agent', agentKey: 'original-owner', agentName: 'owner', connected: true, reconnectProof: 'private-proof' });
    // spaces.list tells a session, and no other, which restored Spaces are still kept for it.
    const reclaimable = async (id: number, agentKey: string) => {
      port.onMessage.fire({ t: 'req', id, agentKey, op: 'spaces.list', args: {} });
      for (let i = 0; i < 100 && !replies.some(m => m.t === 'res' && m.id === id); i++) await new Promise(resolve => setTimeout(resolve, 10));
      return replies.find(m => m.t === 'res' && m.id === id).result.reclaimable;
    };
    port.onMessage.fire({ t: 'agent', agentKey: 'other', agentName: 'other', connected: true, reconnectProof: 'other-proof' });
    assert.deepEqual(await reclaimable(101, 'original-owner'), [1, 2, 3], 'open ones and saved ones');
    assert.deepEqual(await reclaimable(102, 'other'), []);
    // While the person restores the saved one and its window is still being made, it is neither saved
    // nor open. It is kept all the same, or a session that asks just then would move and lose it.
    const restore = async (id: number, finish: (made: (w: any) => void, refused: (e: Error) => void) => void) => {
      let asked!: () => void, made!: (w: any) => void, refused!: (e: Error) => void;
      const making = new Promise<void>(resolve => { asked = resolve; });
      (fake.windows as any).create = () => new Promise((resolve, reject) => { made = resolve; refused = reject; asked(); });
      const done = new Promise<any>(resolve => fake.runtime.onMessage.fire(
        { type: 'overtake:human', action: 'restore', spaceId: 3 },
        { id: 'unit-extension', url: 'chrome-extension://unit-extension/overview.html' }, resolve,
      ));
      await making;
      assert.ok(!snapshot().spaces.some((s: any) => s.spaceId === 3), 'its window is not there yet');
      assert.deepEqual(await reclaimable(id, 'original-owner'), [1, 2, 3], 'one that is being reopened');
      assert.deepEqual(await reclaimable(id + 1, 'other'), []);
      finish(made, refused);
      return done;
    };
    assert.equal((await restore(110, (_, refused) => refused(new Error('no window')))).ok, false);
    assert.deepEqual(await reclaimable(112, 'original-owner'), [1, 2, 3], 'saved again, and named once');
    tabs.set(44, { id: 44, windowId: 4, index: 0, url: 'https://1.test/', active: true });
    assert.equal((await restore(120, made => made({ id: 4, tabs: [tabs.get(44)] }))).ok, true);
    assert.deepEqual(await reclaimable(122, 'original-owner'), [1, 2, 3], 'open now, and named once');
    port.onMessage.fire({ t: 'req', id: 1, agentKey: 'original-owner', op: 'space.claim', args: { spaceId: 1 } });
    port.onMessage.fire({ t: 'req', id: 2, agentKey: 'original-owner', op: 'cdp', args: { tabId: 11, method: 'Runtime.evaluate', params: { expression: '1' } } });
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.equal(replies.find(m => m.t === 'res' && m.id === 1).ok, true);
    assert.deepEqual(await reclaimable(103, 'original-owner'), [2, 3], 'a claimed one has an owner again');
    assert.equal(replies.find(m => m.t === 'res' && m.id === 2).error.code, 'TAB_NOT_IN_SPACE');
    assert.equal(debuggerAttachments, 0);
    assert.ok(!checkpoint.spaces[0].tabs.some((t: any) => t.tabId === 11));
    // An old native host with no connection proof cannot authorize a restored Space.
    port.onMessage.fire({ t: 'agent', agentKey: 'old-host-client', agentName: 'legacy', connected: true });
    const refused: any = await new Promise(resolve => fake.runtime.onMessage.fire(
      { type: 'overtake:human', action: 'assign', spaceId: 1, extra: { agentKey: 'old-host-client' } },
      { id: 'unit-extension', url: 'chrome-extension://unit-extension/overview.html' }, resolve,
    ));
    assert.equal(refused.ok, false);
    assert.equal(refused.error.code, 'UNAUTHORIZED');
    assert.equal(snapshot().spaces[0].owner, 'original-owner');
    assert.equal(snapshot().spaces[0].tabs[0].managed, false);
    const preference = (msg: any) => new Promise<any>(resolve => fake.runtime.onMessage.fire(
      { type: 'overtake:dock', ...msg }, { id: 'unit-extension', tab: { id: 33 }, frameId: 0 }, resolve,
    ));
    assert.equal((await preference({ action: 'set', position: { x: NaN, y: 10 } })).ok, false);
    assert.equal((await preference({ action: 'set', position: { x: 120, y: 80, stash: 'left', spaceCheckpoint: 'cannot overwrite' } })).ok, true);
    assert.deepEqual(await preference({ action: 'get', key: 'spaceCheckpoint' }), { x: 120, y: 80, stash: 'left' });
    assert.ok(checkpoint.spaces, 'dock writes cannot replace the checkpoint');
    // A restored Space the person takes over and whose agent leaves: given back, it is no longer
    // kept for anyone, so another agent can claim it.
    const person = (action: string) => new Promise<any>(resolve => fake.runtime.onMessage.fire(
      { type: 'overtake:human', action, spaceId: 1 }, { id: 'unit-extension', url: 'chrome-extension://unit-extension/overview.html' }, resolve,
    ));
    const claim = async (id: number) => {
      port.onMessage.fire({ t: 'req', id, agentKey: 'other', op: 'space.claim', args: { spaceId: 1 } });
      await new Promise(resolve => setTimeout(resolve, 30));
      return replies.find(m => m.t === 'res' && m.id === id).ok;
    };
    assert.equal((await person('takeover')).ok, true);
    port.onMessage.fire({ t: 'agent', agentKey: 'original-owner', agentName: 'owner', connected: false });
    assert.equal(await claim(201), false);
    assert.equal((await person('giveback')).ok, true);
    assert.equal(await claim(202), true);
  } finally {
    finishRecovery();
    await new Promise(resolve => setTimeout(resolve, 450));
    (globalThis as any).chrome = previous;
  }
});

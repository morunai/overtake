// A checkpoint Chrome cannot fully honor (a refused page, malformed entries, an older
// Chrome without storage access levels) must never keep the agent bridge down, and a new
// Chrome run must not reopen windows until the Space is restored or reclaimed.
import { test } from 'node:test';
import assert from 'node:assert/strict';

function event() {
  const listeners: ((...args: any[]) => any)[] = [];
  return { addListener: (fn: (...args: any[]) => any) => listeners.push(fn), fire: (...args: any[]) => listeners.map(fn => fn(...args)) };
}

test('a bad checkpoint still connects the bridge; saved Spaces wait until reclaimed or restored', async () => {
  let checkpoint: any = {
    version: 1, epoch: 'previous-run', nextSpaceId: 9,
    spaces: [
      null, 'junk', { id: -1, name: 'bad id', tabs: [] }, { id: 4, name: 'no tabs field' },
      { id: 2, name: 'Owned', windowId: 1, createdBy: 'agent', createdAt: 1, reclaim: { agentKey: 'owner', proof: 'proof' },
        tabs: [
          { tabId: 5, openedBy: 'agent', managed: true, url: 'chrome://kill/', active: false },
          { tabId: 6, openedBy: 'agent', managed: true, url: 'https://refused.test/', active: true },
          { tabId: 7, openedBy: 'user', managed: false, url: 'https://fine.test/', active: false },
        ] },
      { id: 3, name: 'Human', windowId: 2, createdBy: 'user', createdAt: 2, reclaim: { agentKey: null, proof: null },
        tabs: [{ tabId: 8, openedBy: 'user', managed: false, url: 'https://human.test/', active: true }] },
      { id: 5, name: 'Old', windowId: 3, createdBy: 'user', createdAt: 3, reclaim: { agentKey: null, proof: null }, tabs: [], dormantSince: 1 },
    ],
  };
  const created: any[] = [];
  const opened: string[] = [];
  let nextId = 100;
  const tabs = new Map<number, any>();
  const replies: any[] = [];
  let booted!: () => void;
  const ready = new Promise<void>(resolve => { booted = resolve; });
  const port = { onMessage: event(), onDisconnect: event(), postMessage: (msg: any) => { replies.push(msg); if (msg.t === 'ready') booted(); } };
  const open = (windowId: number, url: string, index: number) => {
    // Chrome refuses some pages; recovery must fall back instead of failing.
    if (url.startsWith('chrome:') || url.startsWith('https://refused.test')) throw new Error("I'm sorry. I'm afraid I can't do that.");
    const t = { id: nextId++, windowId, index, url, active: false };
    tabs.set(t.id, t);
    opened.push(url);
    return t;
  };
  const runtime = { id: 'unit-extension', onMessage: event(), onConnect: event(), onStartup: event(), onInstalled: event(), connectNative: () => port, getManifest: () => ({ version: 'test' }) };
  const fake = {
    storage: {
      local: {
        setAccessLevel: async () => { throw new Error('Not available in this Chrome version'); },
        get: async (key: string) => key === 'spaceCheckpoint' ? { spaceCheckpoint: checkpoint } : {},
        set: async (v: any) => { if ('spaceCheckpoint' in v) checkpoint = v.spaceCheckpoint; },
      },
      session: { get: async () => ({}), set: async () => {}, remove: async () => {} },
    },
    tabs: {
      onCreated: event(), onAttached: event(), onDetached: event(), onRemoved: event(), onUpdated: event(), onMoved: event(), onActivated: event(),
      query: async ({ windowId }: any) => [...tabs.values()].filter(t => t.windowId === windowId),
      update: async (id: number, p: any) => { const t = tabs.get(id); if (p.url !== undefined) { const n = open(t.windowId, p.url, t.index); tabs.delete(n.id); opened.pop(); opened.push(p.url); t.url = p.url; } return t; },
      create: async (p: any) => open(p.windowId, p.url, p.index ?? 0),
      sendMessage: async () => 'ack',
    },
    windows: {
      getAll: async () => [],
      create: async () => { const w = { id: 50 + created.length }; created.push(w); const t = { id: nextId++, windowId: w.id, index: 0, url: 'about:blank', active: true }; tabs.set(t.id, t); return { ...w, tabs: [t] }; },
      onRemoved: event(),
      onFocusChanged: event(),
    },
    debugger: { onEvent: event(), onDetach: event(), getTargets: async () => [], attach: async () => {} },
    runtime,
    action: { onClicked: event(), setBadgeText: async () => {}, setBadgeBackgroundColor: async () => {} },
    commands: { onCommand: event() }, downloads: { onCreated: event() },
    alarms: { create: () => {}, onAlarm: event() },
    webNavigation: { getAllFrames: async () => [{ frameId: 0 }], getFrame: async () => ({ frameId: 0 }), onCommitted: event(), onBeforeNavigate: event(), onErrorOccurred: event() },
  };
  const previous = (globalThis as any).chrome;
  (globalThis as any).chrome = fake;
  try {
    await import('../../extension/src/background/main.ts');
    runtime.onStartup.fire(); // Chrome started this profile: a new run, nothing to adopt.
    await ready;
    const snapshot = () => {
      let value: any;
      runtime.onMessage.fire({ type: 'overtake:ui:get' }, { id: 'unit-extension', url: 'chrome-extension://unit-extension/overview.html' }, (v: any) => { value = v; });
      return value;
    };
    assert.equal(created.length, 0, 'nothing reopens on launch');
    assert.deepEqual(snapshot().spaces, []);
    assert.deepEqual(snapshot().saved.map((s: any) => [s.spaceId, s.name, s.tabCount]), [[2, 'Owned', 3], [3, 'Human', 1]], 'malformed and expired entries are dropped');
    assert.doesNotMatch(JSON.stringify(snapshot().saved), /proof|owner|https?:/, 'the overview gets no URLs or reclaim data');
    assert.doesNotMatch(JSON.stringify(checkpoint), /chrome:\/\/kill/);

    // Another session cannot reopen it; the original session reopens it by reconnecting.
    port.onMessage.fire({ t: 'agent', agentKey: 'intruder', agentName: 'x', connected: true, reconnectProof: 'other' });
    await new Promise(resolve => setTimeout(resolve, 20));
    assert.equal(created.length, 0);
    port.onMessage.fire({ t: 'agent', agentKey: 'owner', agentName: 'owner', connected: true, reconnectProof: 'proof' });
    await new Promise(resolve => setTimeout(resolve, 80));
    assert.equal(created.length, 1);
    const owned = snapshot().spaces.find((s: any) => s.spaceId === 2);
    assert.equal(owned.owner, null, 'reopened released to the human');
    assert.deepEqual(owned.tabs.map((t: any) => [t.url, t.openedBy]), [['about:blank', 'agent'], ['about:blank', 'agent'], ['https://fine.test/', 'user']]);
    assert.deepEqual(snapshot().saved.map((s: any) => s.spaceId), [3]);

    // The human restores or forgets from the overview; content scripts cannot.
    const human = (action: string, spaceId: number, sender: any = { id: 'unit-extension', url: 'chrome-extension://unit-extension/overview.html' }) =>
      new Promise<any>(resolve => { const r = runtime.onMessage.fire({ type: 'overtake:human', action, spaceId }, sender, resolve); if (r[0] === false) resolve(undefined); });
    assert.equal(await human('restore', 3, { id: 'unit-extension', tab: { id: 100 }, frameId: 0 }), undefined);
    assert.equal((await human('restore', 3)).ok, true);
    assert.equal(created.length, 2);
    assert.ok(opened.includes('https://human.test/'));
    assert.equal((await human('forget', 3)).ok, false, 'already restored');
    assert.deepEqual(snapshot().saved, []);
  } finally {
    await new Promise(resolve => setTimeout(resolve, 100));
    (globalThis as any).chrome = previous;
  }
});

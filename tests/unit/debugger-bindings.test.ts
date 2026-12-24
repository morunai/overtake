// What the debugger manager asks of the page before a raw command, and what it does not ask again
// after the caller has checked who has control.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const sent: { method: string; params: any }[] = [];
let answer: (method: string, params: any) => unknown = () => ({});
const onChrome = (major: number) => Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: `Mozilla/5.0 Chrome/${major}.0.0.0 Safari/537.36` } });
onChrome(159);
const listeners: ((source: unknown, method: string, params: unknown) => void)[] = [];
const event = { addListener() {}, removeListener() {} };
(globalThis as any).chrome = {
  storage: { session: { get: async () => ({}), set: async () => {} } },
  runtime: { id: 'aaaa', getManifest: () => ({ name: 'Own name' }) },
  debugger: { onEvent: { addListener: (fn: (typeof listeners)[number]) => { listeners.push(fn); } }, onDetach: event, attach: async () => {}, detach: async () => {}, sendCommand: async (_t: unknown, method: string, params: unknown) => { if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ url: 'https://example.com/' }] }; sent.push({ method, params }); return answer(method, params); } },
  webNavigation: { getAllFrames: async () => [] },
  tabs: { get: async () => ({ url: 'https://a.test/' }) },
};
const { DebuggerManager } = await import('../../extension/src/background/debugger.ts');
type Args = ConstructorParameters<typeof DebuggerManager>;

async function manager(isGlobal: boolean) {
  answer = (method) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F' } } };
    if (method === 'Page.createIsolatedWorld') return { executionContextId: 9 };
    if (method === 'Runtime.evaluate') return { result: { value: isGlobal } };
    return {};
  };
  const d = new DebuggerManager(...([() => {}, () => {}, async () => {}] as unknown as Args));
  await d.ensureAttached(1);
  sent.length = 0;
  return d;
}

test('a binding is looked up once, before the control check, in a world made for it', async () => {
  const d = await manager(false);
  await d.knowWorlds(1, 'Runtime.addBinding', { name: 'mine', executionContextName: 'w' });
  assert.equal(sent.find((c) => c.method === 'Runtime.evaluate')?.params.contextId, 9);
  assert.ok(sent.some((c) => c.method === 'Page.createIsolatedWorld'));
  sent.length = 0;
  await d.sendForAgent(1, 'Runtime.addBinding', { name: 'mine', executionContextName: 'w' });
  assert.deepEqual(sent.map((c) => c.method), ['Runtime.addBinding']);
});

test('a global, or an answer that does not say it is none, refuses the binding', async () => {
  const d = await manager(true);
  await assert.rejects(d.knowWorlds(1, 'Runtime.addBinding', { name: 'document', executionContextName: 'w' }), /already a global/);
  answer = (method) => { if (method === 'Page.getFrameTree') throw new Error('Not attached to an active page'); return {}; };
  await assert.rejects(d.knowWorlds(1, 'Runtime.addBinding', { name: 'mine', executionContextName: 'w' }), /Not attached/);
  // Only a worker has no Page commands.
  answer = (method) => { if (method === 'Page.getFrameTree') throw new Error("'Page.getFrameTree' wasn't found"); return {}; };
  await assert.rejects(d.knowWorlds(1, 'Runtime.addBinding', { name: 'mine', executionContextName: 'w' }), /wasn't found/);
  await d.knowWorlds(1, 'Runtime.addBinding', { name: 'mine', executionContextName: 'w' }, 'worker');
});

test('a binding without a world is sent for the page\'s own, with nothing asked', async () => {
  const d = await manager(true);
  await d.knowWorlds(1, 'Runtime.addBinding', { name: 'setTimeout' });
  await d.sendForAgent(1, 'Runtime.addBinding', { name: 'setTimeout' });
  assert.deepEqual(sent.filter((c) => c.method !== 'Runtime.enable'), [{ method: 'Runtime.addBinding', params: { name: 'setTimeout', executionContextName: '' } }]);
});

test('on a Chrome that refuses an empty world name the binding goes as it is, after the lookup', async () => {
  onChrome(144);
  try {
    const d = await manager(true);
    await assert.rejects(d.knowWorlds(1, 'Runtime.addBinding', { name: 'document' }), /already a global/);
    const ok = await manager(false);
    await ok.knowWorlds(1, 'Runtime.addBinding', { name: 'mine' });
    await assert.rejects(ok.sendForAgent(1, 'Runtime.addBinding', { name: '__overtakeOverlay' }), /not allowed here/);
    sent.length = 0;
    await ok.sendForAgent(1, 'Runtime.addBinding', { name: 'mine' });
    assert.deepEqual(sent, [{ method: 'Runtime.addBinding', params: { name: 'mine' } }]);
  } finally { onChrome(159); }
});

test('in a worker, which has no extension worlds, a binding goes as it is', async () => {
  const d = await manager(true);
  for (const fn of listeners) fn({ tabId: 1 }, 'Target.attachedToTarget', { sessionId: 'W', targetInfo: { targetId: 't', type: 'worker', url: 'https://a.test/w.js' } });
  sent.length = 0;
  await d.knowWorlds(1, 'Runtime.addBinding', { name: 'fetch' }, 'W');
  await d.sendForAgent(1, 'Runtime.addBinding', { name: 'fetch' }, 'W');
  assert.deepEqual(sent.filter((c) => c.method !== 'Runtime.enable'), [{ method: 'Runtime.addBinding', params: { name: 'fetch' } }]);
});

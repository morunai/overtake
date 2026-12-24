// What happens in a tab before the first command of an agent gets to it.
import { test } from 'node:test';
import assert from 'node:assert/strict';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sent: { method: string; sessionId?: string }[] = [];
const listeners: ((source: any, method: string, params: any) => void)[] = [];
const event = { addListener: () => {} };
let answer: (method: string, sessionId?: string) => any = () => ({});
let nextTab = 1;
(globalThis as any).chrome = {
  runtime: { id: 'a'.repeat(32), getManifest: () => ({ name: 'Overtake' }) },
  storage: { session: { get: async () => ({}), set: async () => {} } },
  tabs: { get: async (id: number) => ({ id, url: 'https://example.com/' }) },
  webNavigation: { getAllFrames: async () => [] },
  debugger: {
    onEvent: { addListener: (fn: (typeof listeners)[number]) => { listeners.push(fn); } }, onDetach: event, attach: async () => {}, detach: async () => {},
    sendCommand: async (t: { sessionId?: string }, method: string) => { sent.push({ method, sessionId: t.sessionId }); return answer(method, t.sessionId); },
  },
};
const { DebuggerManager } = await import('../../extension/src/background/debugger.ts');
function manager() {
  sent.length = 0;
  listeners.length = 0;
  return { dbg: new DebuggerManager(() => {}, () => {}, () => {}), tabId: nextTab++ };
}
const page = { frameTree: { frame: { id: 'F', url: 'https://example.com/', securityOrigin: 'https://example.com' } } };

test('a command that comes while the tab is attached waits until its history was started', async () => {
  const { dbg, tabId } = manager();
  let entries = [{ url: 'https://example.com/old' }, { url: 'https://example.com/' }];
  answer = async (method) => {
    if (method === 'Fetch.enable') await sleep(50);
    if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries };
    if (method === 'Page.resetNavigationHistory') entries = entries.slice(-1);
    return method === 'Page.getFrameTree' ? page : {};
  };
  dbg.carriedOver(tabId);
  const first = dbg.ensureAttached(tabId);
  while (!dbg.isAttached(tabId)) await sleep(1);
  await dbg.ensureAttached(tabId);
  await dbg.sendForAgent(tabId, 'Page.enable');
  await first;
  const order = sent.map((c) => c.method);
  assert.ok(order.includes('Page.resetNavigationHistory'));
  assert.ok(order.indexOf('Page.enable') > order.indexOf('Page.resetNavigationHistory'), order.join());
});

test('a blank frame that was there before is looked at before a command gets to it', async () => {
  for (const [origin, refused] of [['file://', true], ['https://example.com', false]] as const) {
    const { dbg, tabId } = manager();
    answer = async (method, sessionId) => {
      if (method === 'Page.getNavigationHistory') return { currentIndex: 0, entries: [{ url: 'https://example.com/' }] };
      if (method === 'Page.getFrameTree' && sessionId) { await sleep(30); return { frameTree: { frame: { id: 'C', url: 'about:blank', securityOrigin: origin } } }; }
      return method === 'Page.getFrameTree' ? page : {};
    };
    await dbg.ensureAttached(tabId);
    listeners[0]!({ tabId }, 'Target.attachedToTarget', { sessionId: 'S', targetInfo: { targetId: 'C', type: 'iframe', url: 'about:blank' }, waitingForDebugger: false });
    const command = dbg.sendForAgent(tabId, 'DOM.getDocument', {}, 'S');
    if (refused) await assert.rejects(command, /local file/); else await command;
    assert.equal(sent.some((c) => c.method === 'DOM.getDocument'), !refused);
  }
});

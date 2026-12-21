// The load check behind browser_navigate ends with the call: nothing asks the page afterwards.
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrokerClient } from '../../mcp/broker-client.ts';
import { Engine } from '../../mcp/engine.ts';
import { ErrorCode, OvertakeError } from '../../shared/protocol.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const timers = () => process.getActiveResourcesInfo().filter((x) => x === 'Timeout').length;

/** A tab whose Page.navigate is answered by `onNavigate`; the page it shows is `href`, still
 *  loading for the first `loadingPolls` polls. */
function rig(o: { href: string; loadingPolls?: number; onNavigate: (load: () => void) => { loaderId?: string; errorText?: string } }) {
  const ops: string[] = [];
  let polls = 0;
  const client = Object.assign(new EventEmitter(), {
    async request(op: string, args: { method: string; params?: { expression?: string } }) {
      if (op === 'spaces.list') return { spaces: [{ spaceId: 1, tabs: [{ tabId: 2 }] }] };
      ops.push(op === 'cdp' ? args.method : op);
      if (op !== 'cdp') return {};
      if (args.method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f' } } };
      if (args.method === 'Page.navigate') return { frameId: 'f', ...o.onNavigate(() => client.emit('event', { type: 'cdp', tabId: 2, method: 'Page.loadEventFired', params: {} })) };
      if (args.method !== 'Runtime.evaluate') return {};
      if (args.params?.expression?.includes('state: document.readyState')) polls++;
      const state = polls <= (o.loadingPolls ?? 0) ? 'loading' : 'complete';
      return { result: { value: { href: o.href, url: o.href, title: 'T', readyState: state, state } } };
    },
  });
  return { engine: new Engine(client as unknown as BrokerClient), ops, polls: () => polls };
}

test('after a redirect the poll stops when the load event decides', async () => {
  const r = rig({ href: 'http://site.test/login', onNavigate: (load) => { setTimeout(load, 300); return { loaderId: 'l' }; } });
  const res = await r.engine.navigate(2, 'http://site.test/', { timeoutMs: 5000 });
  assert.equal(res.loaded, true);
  const before = r.polls();
  assert.ok(before >= 1, 'the poll was running');
  await sleep(700);
  assert.equal(r.polls(), before);
});

test('leaving a certificate warning, the poll goes on until the new page is up', async () => {
  // The warning page's own load event comes first and must not end the only load check.
  const r = rig({
    href: 'http://site.test/', loadingPolls: 2,
    onNavigate: (load) => { setTimeout(load, 5); throw new OvertakeError(ErrorCode.CDP_ERROR, 'Page.navigate: Cannot attach to this target.'); },
  });
  const res = await r.engine.navigate(2, 'http://site.test/', { timeoutMs: 5000 });
  assert.equal(res.loaded, true);
  assert.equal((res as { readyState?: string }).readyState, 'complete');
  assert.equal(r.polls(), 3);
  assert.ok(r.ops.includes('tabs.navigate'));
});

test('no load listener or timer is left behind, whichever way the call ends', async () => {
  const URL1 = 'http://site.test/';
  const run = async (name: string, onNavigate: Parameters<typeof rig>[0]['onNavigate'], o: { href?: string; waitUntil?: 'commit' | 'none'; fails?: boolean } = {}) => {
    const { engine } = rig({ href: o.href ?? URL1, onNavigate });
    const t = await engine.ensureTab(2);
    const before = timers();
    const nav = engine.navigate(2, URL1, { timeoutMs: 10_000, waitUntil: o.waitUntil });
    await (o.fails ? assert.rejects(nav) : nav);
    assert.equal(t.loadWaiters.size, 0, `${name}: listener`);
    // The poll that lost the race may still be in its last pause.
    for (let i = 0; i < 50 && timers() > before; i++) await sleep(20);
    assert.equal(timers(), before, `${name}: timer`);
  };
  await run('the load event', (load) => { setTimeout(load, 5); return { loaderId: 'l' }; }, { href: `${URL1}login` });
  await run('the poll', () => ({ loaderId: 'l' }));
  await run('commit', () => ({ loaderId: 'l' }), { waitUntil: 'commit' });
  await run('none', () => ({ loaderId: 'l' }), { waitUntil: 'none' });
  await run('same document', () => ({}));
  await run('a refused connection', () => ({ errorText: 'net::ERR_CONNECTION_REFUSED' }), { fails: true });
  await run('a take-over', () => { throw new OvertakeError(ErrorCode.USER_IN_CONTROL, 'x'); }, { fails: true });
});

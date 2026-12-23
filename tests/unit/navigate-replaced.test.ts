import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrokerClient } from '../../mcp/broker-client.ts';
import { Engine } from '../../mcp/engine.ts';
import { ErrorCode, OvertakeError } from '../../shared/protocol.ts';

const refusal = () => new OvertakeError(ErrorCode.CDP_ERROR, 'Runtime.evaluate: Cannot attach to this target.');
type Page = { readyState: string };

// A navigation that was accepted while the tab still shows Chrome's interstitial. `onEval` answers
// each Runtime.evaluate (n counts from 0, age in ms): return the page, throw, or never settle.
function rig(onEval: (n: number, age: number) => Page | Promise<Page>, o: { staleLoad?: boolean } = {}) {
  const ops: string[] = [];
  let evals = 0;
  const t0 = Date.now();
  const client = Object.assign(new EventEmitter(), {
    async request(op: string, args: { method: string }) {
      if (op === 'spaces.list') return { spaces: [{ spaceId: 1, tabs: [{ tabId: 2 }] }] };
      ops.push(op === 'cdp' ? args.method : op);
      if (op !== 'cdp') return {};
      if (args.method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'f' } } };
      if (args.method === 'Page.navigate') {
        // The interstitial's own load event, arriving after the navigation was accepted.
        if (o.staleLoad) setTimeout(() => client.emit('event', { type: 'cdp', tabId: 2, method: 'Page.loadEventFired', params: {} }), 5);
        return { frameId: 'f', loaderId: 'l' };
      }
      if (args.method !== 'Runtime.evaluate') return {};
      const p = await onEval(evals++, Date.now() - t0);
      return { result: { value: { href: 'http://site.test/', url: 'http://site.test/', title: 'T', readyState: p.readyState, state: p.readyState } } };
    },
  });
  const navigations = () => ops.filter((m) => m === 'Page.navigate' || m === 'tabs.navigate').length;
  return { engine: new Engine(client as unknown as BrokerClient), ops, evals: () => evals, navigations };
}
const go = (r: ReturnType<typeof rig>, timeoutMs: number, waitUntil?: 'commit') => r.engine.navigate(2, 'http://site.test/', { timeoutMs, ...(waitUntil ? { waitUntil } : {}) });
const done: Page = { readyState: 'complete' };

test('a refused page read is retried, and the navigation runs once in total', async () => {
  const r = rig((n) => { if (n < 3) throw refusal(); return done; });
  const res = await go(r, 1000, 'commit');
  assert.equal(res.url, 'http://site.test/');
  assert.equal(res.loaded, true);
  assert.equal(r.evals(), 4);
  assert.equal(r.navigations(), 1);
});

test('waiting for load, recovery goes on until the destination is complete', async () => {
  const r = rig((n, age) => { if (n < 1) throw refusal(); return { readyState: age < 500 ? 'loading' : 'complete' }; }, { staleLoad: true });
  const res = await go(r, 1500);
  assert.equal((res as { readyState?: string }).readyState, 'complete');
  assert.equal(res.loaded, true);
  assert.equal(r.navigations(), 1);
});

test('a takeover or a local file during recovery propagates at once, with no further requests or navigation', async () => {
  for (const code of [ErrorCode.USER_IN_CONTROL, ErrorCode.LOCAL_FILE]) {
    const r = rig((n) => { throw n === 0 ? refusal() : new OvertakeError(code, 'x'); });
    await assert.rejects(go(r, 1000, 'commit'), (e: unknown) => (e as OvertakeError).code === code);
    assert.equal(r.evals(), 2, code);
    assert.equal(r.navigations(), 1, code);
  }
});

test('a stalled retry ends at the deadline with the original refusal', async () => {
  const r = rig((n) => { if (n === 0) throw refusal(); return new Promise<Page>(() => {}); });
  const t0 = Date.now();
  await assert.rejects(go(r, 800, 'commit'), /Cannot attach to this target/);
  const took = Date.now() - t0;
  assert.equal(r.evals(), 2, 'one retry, and it stays pending');
  assert.ok(took >= 700 && took < 1500, `took ${took} ms`);
});

test('a small timeout is not stretched by the retry', async () => {
  const r = rig(() => { throw refusal(); });
  const t0 = Date.now();
  await assert.rejects(go(r, 50, 'commit'), /Cannot attach to this target/);
  assert.ok(Date.now() - t0 < 300, `took ${Date.now() - t0} ms`);
  assert.ok(r.evals() >= 2, 'at least one retry');
});

test('with no refusal the navigation behaves as before', async () => {
  const r = rig(() => done);
  const res = await go(r, 1000, 'commit');
  assert.equal(r.evals(), 1);
  assert.equal(res.loaded, false);
  assert.equal(r.navigations(), 1);
});

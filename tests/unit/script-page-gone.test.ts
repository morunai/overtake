// A script's page went away under browser_evaluate: the agent is told what happened to it
// (tab closed, local file stopped, or a navigation), whichever signal reaches the engine first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Engine } from '../../mcp/engine.ts';
import { OvertakeError, ErrorCode } from '../../shared/protocol.ts';
import type { BrokerClient } from '../../mcp/broker-client.ts';

const GONE = 'Runtime.evaluate: Inspected target navigated or closed';
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const page = (url = 'https://example.test/', readyState = 'complete') => ({ result: { value: { url, title: 't', readyState } } });
const cdpError = (m: string) => new OvertakeError(ErrorCode.CDP_ERROR, m);

/** An engine whose script call fails as the page goes. `probe` answers the page-info probes
 *  (it gets the probe number); `onScript` runs at that moment, to deliver events in an order. */
function setup(opts: { probe: (n: number) => Promise<unknown> | unknown; onScript?: (client: EventEmitter) => void }) {
  let probes = 0;
  const client = Object.assign(new EventEmitter(), {
    async request(op: string, args: { method?: string; params?: { expression?: string } }) {
      if (op === 'spaces.list') return { spaces: [{ spaceId: 1, tabs: [{ tabId: 7 }] }] };
      if (op !== 'cdp') throw new Error(`unexpected ${op}`);
      if (args.method === 'Runtime.evaluate') {
        if (args.params?.expression?.includes('location.href')) {
          const r = await opts.probe(probes++);
          if (r instanceof Error) throw r;
          return r;
        }
        opts.onScript?.(client);
        throw cdpError(GONE);
      }
      if (args.method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      return {};
    },
  });
  return { client, engine: new Engine(client as unknown as BrokerClient) };
}
const later = (ms: number, fn: () => void) => { setTimeout(fn, ms); };
const closeEvent = (client: EventEmitter, reason = 'Tab 7 was closed by the user.') => client.emit('event', { type: 'tab-closed', tabId: 7, spaceId: 1, code: ErrorCode.TAB_CLOSED, reason });
const detach = (client: EventEmitter, reason = 'target_closed') => client.emit('event', { type: 'debugger-detached', tabId: 7, reason });
const isClosed = (e: OvertakeError) => e.code === ErrorCode.TAB_CLOSED;
/** Rejects with the error, and how long it took. */
async function failure(engine: Engine): Promise<{ e: OvertakeError; ms: number }> {
  const t0 = Date.now();
  try {
    await engine.evaluate(7, 'await 1');
  } catch (e) {
    return { e: e as OvertakeError, ms: Date.now() - t0 };
  }
  throw new Error('evaluate did not fail');
}

test('the close event arriving while the probe fails gives TAB_CLOSED with its reason', async () => {
  const { engine } = setup({ probe: async () => { await sleep(50); return cdpError('No tab with given id'); }, onScript: (c) => later(20, () => closeEvent(c)) });
  const { e } = await failure(engine);
  assert.ok(isClosed(e) && /closed by the user/.test(e.message), e.message);
});

test('the extension answering that the tab is gone is TAB_CLOSED', async () => {
  for (const code of [ErrorCode.TAB_NOT_IN_SPACE, ErrorCode.TAB_CLOSED]) {
    const { engine } = setup({ probe: () => new OvertakeError(code, 'Tab 7 is not in any agent Space.') });
    assert.ok(isClosed((await failure(engine)).e), code);
  }
});

test('detach with target_closed, a probe that was answered, then the close event: TAB_CLOSED', async () => {
  // The review's ordering: the page answered, then the detach and the close event came.
  const { engine } = setup({ probe: async () => { await sleep(30); return page(); }, onScript: (c) => { later(10, () => detach(c)); later(80, () => closeEvent(c)); } });
  const { e } = await failure(engine);
  assert.ok(isClosed(e) && /closed by the user/.test(e.message), e.message);
});

test('detach with target_closed and no close event: TAB_CLOSED after a short bound', async () => {
  const { engine } = setup({ probe: () => cdpError('No tab with given id'), onScript: (c) => later(10, () => detach(c)) });
  const { e, ms } = await failure(engine);
  assert.ok(isClosed(e));
  assert.ok(ms < 3000, `answered in ${ms} ms`);
});

test('detach with target_closed that the debugger attaching again answers is a navigation', async () => {
  // Same reason on a cross-process navigation: the extension attaches again.
  const { engine } = setup({ probe: async () => { await sleep(40); return page('https://example.test/next'); }, onScript: (c) => { later(5, () => detach(c)); later(15, () => c.emit('event', { type: 'debugger-attached', tabId: 7 })); } });
  const { e } = await failure(engine);
  assert.equal(e.code, ErrorCode.PAGE_NAVIGATED);
  assert.match(e.message, /example\.test\/next/);
});

test('a probe answered after an older detach shows the tab was not closed', async () => {
  const { engine } = setup({ probe: async () => page('https://example.test/next'), onScript: (c) => detach(c) });
  const { e, ms } = await failure(engine);
  assert.equal(e.code, ErrorCode.PAGE_NAVIGATED);
  assert.ok(ms < 3000);
});

test('a local file stopped under a script is LOCAL_FILE: the probe does not swallow it', async () => {
  const { engine } = setup({ probe: (n) => (n === 0 ? new OvertakeError(ErrorCode.LOCAL_FILE, 'Tab 7 started to open a local file') : page('about:blank')) });
  assert.equal((await failure(engine)).e.code, ErrorCode.LOCAL_FILE);
});

test('a LOCAL_FILE that comes late, after the first second, is still seen', async () => {
  // The probe waited behind a pause and took the one-shot notice after more than 1 s.
  const { engine } = setup({ probe: async (n) => { if (n > 0) return page('about:blank'); await sleep(1300); return new OvertakeError(ErrorCode.LOCAL_FILE, 'Tab 7 started to open a local file'); } });
  assert.equal((await failure(engine)).e.code, ErrorCode.LOCAL_FILE);
});

test('a plain navigation under a script stays PAGE_NAVIGATED with the new location', async () => {
  const { engine } = setup({ probe: () => page() });
  const { e } = await failure(engine);
  assert.equal(e.code, ErrorCode.PAGE_NAVIGATED);
  assert.match(e.message, /example\.test/);
});

test('a page that never answers is PAGE_NAVIGATED within one absolute deadline', async () => {
  const { engine } = setup({ probe: () => cdpError('busy') });
  const { e, ms } = await failure(engine);
  assert.equal(e.code, ErrorCode.PAGE_NAVIGATED);
  assert.ok(ms < 6500, `answered in ${ms} ms`);
});

// A script's page went away under browser_evaluate: the agent is told what happened to it
// (tab closed, local file stopped, or a navigation), whichever signal reaches the engine first.
import { test, type TestContext } from 'node:test';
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
function setup(opts: { probe: (n: number) => Promise<unknown> | unknown; onScript?: (client: EventEmitter) => void; list?: () => Promise<unknown> }) {
  let probes = 0;
  const client = Object.assign(new EventEmitter(), {
    async request(op: string, args: { method?: string; params?: { expression?: string } }) {
      if (op === 'spaces.list') return opts.list ? opts.list() : { spaces: [{ spaceId: 1, tabs: [{ tabId: 7 }] }] };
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
const attached = (client: EventEmitter) => client.emit('event', { type: 'debugger-attached', tabId: 7 });
const isClosed = (e: OvertakeError) => e.code === ErrorCode.TAB_CLOSED;
const tabMissing = () => new OvertakeError(ErrorCode.TAB_NOT_FOUND, 'Tab 7 does not exist.');

/** Runs the script on virtual time (the engine's clock and timers are faked, so the order of
 *  events and the bounds are exact on any host). Rejects with the error and the virtual ms it took. */
async function failure(t: TestContext, engine: Engine): Promise<{ e: OvertakeError; ms: number }> {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const t0 = Date.now();
  let result: { e: OvertakeError } | undefined;
  engine.evaluate(7, 'await 1').then(() => { throw new Error('evaluate did not fail'); }, (e) => { result = { e }; });
  for (let i = 0; i < 2000 && !result; i++) {
    for (let k = 0; k < 20; k++) await new Promise((r) => setImmediate(r));
    t.mock.timers.tick(5);
  }
  assert.ok(result, 'evaluate did not finish');
  return { e: result.e, ms: Date.now() - t0 };
}

test('the close event arriving while the probe fails gives TAB_CLOSED with its reason', async (t) => {
  const { engine } = setup({ probe: async () => { await sleep(50); return cdpError('busy'); }, onScript: (c) => later(20, () => closeEvent(c)) });
  const { e } = await failure(t, engine);
  assert.ok(isClosed(e) && /closed by the user/.test(e.message), e.message);
});

test('a tab that does not exist, as the probe finds it, is TAB_CLOSED', async (t) => {
  for (const err of [tabMissing(), cdpError('Runtime.evaluate: No tab with given id 7')]) {
    const { engine } = setup({ probe: () => err });
    assert.ok(isClosed((await failure(t, engine)).e), err.message);
    t.mock.timers.reset();
  }
});

test('TAB_NOT_IN_SPACE from the extension is returned as it is (the tab may have left the Space alive)', async (t) => {
  const { engine } = setup({ probe: () => new OvertakeError(ErrorCode.TAB_NOT_IN_SPACE, 'Tab 7 is not in any agent Space.') });
  assert.equal((await failure(t, engine)).e.code, ErrorCode.TAB_NOT_IN_SPACE);
});

test('the page answers, then the debugger ends with target_closed, then the close event: TAB_CLOSED', async (t) => {
  // Answer at 5 ms, detach at 30 ms, close event after the settle time: only the hint holds the answer.
  const { engine } = setup({ probe: async () => { await sleep(5); return page(); }, onScript: (c) => { later(30, () => detach(c)); later(700, () => closeEvent(c)); } });
  const { e } = await failure(t, engine);
  assert.ok(isClosed(e) && /closed by the user/.test(e.message), e.message);
});

test('detach first, a probe started after it answers, the close event much later: TAB_CLOSED', async (t) => {
  const { engine } = setup({ probe: async () => page('https://example.test/next'), onScript: (c) => { later(10, () => detach(c)); later(150, () => closeEvent(c)); } });
  const { e } = await failure(t, engine);
  assert.ok(isClosed(e) && /closed by the user/.test(e.message), e.message);
});

test('detach with target_closed and no close event: TAB_CLOSED once the tab is found missing, within a bound', async (t) => {
  const { engine } = setup({ probe: () => tabMissing(), onScript: (c) => later(10, () => detach(c)) });
  const { e, ms } = await failure(t, engine);
  assert.ok(isClosed(e));
  assert.ok(ms < 3000, `answered in ${ms} ms`);
});

test('detach with target_closed, the tab refuses the debugger but exists: a navigation, not a close', async (t) => {
  // A page the extension may not access ends the session with the same reason.
  for (const code of [ErrorCode.PROTECTED_PAGE, ErrorCode.DEBUGGER_ATTACH_FAILED]) {
    const { engine } = setup({ probe: () => new OvertakeError(code, 'Chrome does not allow extensions to debug this page.'), onScript: (c) => later(10, () => detach(c)) });
    const { e, ms } = await failure(t, engine);
    assert.equal(e.code, ErrorCode.PAGE_NAVIGATED, code);
    assert.ok(ms < 1500, `answered in ${ms} ms, not at the deadline`);
    t.mock.timers.reset();
  }
});

test('the same reason followed by the debugger attaching again is a navigation, answered after the settle time', async (t) => {
  const { engine } = setup({ probe: async () => page('https://example.test/next'), onScript: (c) => { later(5, () => detach(c)); later(15, () => attached(c)); } });
  const { e, ms } = await failure(t, engine);
  assert.equal(e.code, ErrorCode.PAGE_NAVIGATED);
  assert.match(e.message, /example\.test\/next/);
  assert.ok(ms < 1000, `a navigation costs the settle time only: ${ms} ms`);
});

test('a local file stopped under a script is LOCAL_FILE: the probe does not swallow it', async (t) => {
  const { engine } = setup({ probe: (n) => (n === 0 ? new OvertakeError(ErrorCode.LOCAL_FILE, 'Tab 7 started to open a local file') : page('about:blank')) });
  assert.equal((await failure(t, engine)).e.code, ErrorCode.LOCAL_FILE);
});

test('a LOCAL_FILE that comes late, after the first second, is still seen', async (t) => {
  // The probe waited behind a pause and took the one-shot notice after more than 1 s.
  const { engine } = setup({ probe: async (n) => { if (n > 0) return page('about:blank'); await sleep(1300); return new OvertakeError(ErrorCode.LOCAL_FILE, 'Tab 7 started to open a local file'); } });
  assert.equal((await failure(t, engine)).e.code, ErrorCode.LOCAL_FILE);
});

test('a plain navigation under a script stays PAGE_NAVIGATED with the new location, for the settle time', async (t) => {
  const { engine } = setup({ probe: () => page() });
  const { e, ms } = await failure(t, engine);
  assert.equal(e.code, ErrorCode.PAGE_NAVIGATED);
  assert.match(e.message, /example\.test/);
  assert.ok(ms >= 300 && ms < 1000, `${ms} ms`);
});

test('no probe is left over after the page answered (it could swallow a later LOCAL_FILE notice)', async (t) => {
  let probes = 0;
  const { engine } = setup({ probe: () => { probes++; return page(); } });
  assert.equal((await failure(t, engine)).e.code, ErrorCode.PAGE_NAVIGATED);
  assert.equal(probes, 1);
});

test('a page that never answers is PAGE_NAVIGATED at the one deadline, and no probe starts that cannot finish before it', async (t) => {
  const started: number[] = [];
  const { engine } = setup({ probe: () => { started.push(Date.now()); return cdpError('busy'); } });
  const { e, ms } = await failure(t, engine);
  assert.equal(e.code, ErrorCode.PAGE_NAVIGATED);
  assert.ok(ms >= 5000 && ms <= 5100, `deadline ${ms} ms`);
  assert.ok(started.length > 3);
  // The first probe starts at once: the offsets are from the start of the examination.
  assert.ok(Math.max(...started) - started[0] <= 4000, `last probe started at ${Math.max(...started) - started[0]} ms`);
});

test('a probe still out when the detach wait ends is waited for: its tab-missing answer is the close', async (t) => {
  // Answer at once, detach at 30 ms, the next probe (about 225 ms) answers only at about 1.1 s.
  const { engine } = setup({ probe: async (n) => { if (n === 0) return page(); await sleep(880); return tabMissing(); }, onScript: (c) => later(30, () => detach(c)) });
  const { e } = await failure(t, engine);
  assert.ok(isClosed(e), `${e.code}: ${e.message}`);
});

test('a probe still out when the detach wait ends is waited for: its LOCAL_FILE is not lost', async (t) => {
  const { engine } = setup({ probe: async (n) => { if (n === 0) return page('about:blank'); await sleep(880); return new OvertakeError(ErrorCode.LOCAL_FILE, 'Tab 7 started to open a local file'); }, onScript: (c) => later(30, () => detach(c)) });
  assert.equal((await failure(t, engine)).e.code, ErrorCode.LOCAL_FILE);
});

test('a membership list sent before the close but answered after it does not erase the close', async (t) => {
  // The list starts at 60 ms (it sees the tab), the close event comes at 80 ms, the list answers at 90 ms.
  let slow = false;
  let engine: Engine;
  const made = setup({
    probe: () => cdpError('busy'),
    list: async () => { if (slow) await sleep(30); return { spaces: [{ spaceId: 1, tabs: [{ tabId: 7 }] }] }; },
    onScript: (c) => { later(60, () => { slow = true; void engine.listSpaces(); }); later(80, () => closeEvent(c)); },
  });
  engine = made.engine;
  const { e } = await failure(t, engine);
  assert.ok(isClosed(e) && /closed by the user/.test(e.message), `${e.code}: ${e.message}`);
});

test('a probe answered with an exception and no value (a throwing getter) is retried, not a TypeError', async (t) => {
  const { engine } = setup({ probe: (n) => (n === 0 ? { result: { type: 'object', subtype: 'error' }, exceptionDetails: { text: 'Uncaught' } } : page('https://example.test/next')) });
  const { e } = await failure(t, engine);
  assert.equal(e.code, ErrorCode.PAGE_NAVIGATED);
  assert.match(e.message, /example\.test\/next/);
});

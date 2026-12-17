// A script's page went away under browser_evaluate: the agent is told what happened to it
// (tab closed, local file stopped, or a navigation), whichever signal reaches the engine first.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Engine } from '../../mcp/engine.ts';
import { OvertakeError, ErrorCode } from '../../shared/protocol.ts';
import type { BrokerClient } from '../../mcp/broker-client.ts';

const GONE = 'Runtime.evaluate: Inspected target navigated or closed';
const space = (tabs: number[]) => ({ spaceId: 1, tabs: tabs.map((tabId) => ({ tabId })) });

/** An engine whose script call fails as the page goes; `probe` answers the page-info probes after. */
function setup(opts: { listed: () => number[]; probe: () => unknown }) {
  const client = Object.assign(new EventEmitter(), {
    async request(op: string, args: { method?: string; params?: { expression?: string } }) {
      if (op === 'spaces.list') return { spaces: [space(opts.listed())] };
      if (op !== 'cdp') throw new Error(`unexpected ${op}`);
      if (args.method === 'Runtime.evaluate') {
        if (args.params?.expression?.includes('location.href')) {
          const r = opts.probe();
          if (r instanceof Error) throw r;
          return r;
        }
        throw new OvertakeError(ErrorCode.CDP_ERROR, GONE);
      }
      if (args.method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      return {};
    },
  });
  const engine = new Engine(client as unknown as BrokerClient);
  return { client, engine };
}
const probeFails = () => new OvertakeError(ErrorCode.CDP_ERROR, 'Runtime.evaluate: No tab with given id');

test('a tab closed under a script is TAB_CLOSED, not PAGE_NAVIGATED, when the extension no longer lists it', async () => {
  let listed = [7];
  const { engine } = setup({ listed: () => listed, probe: probeFails });
  await engine.listSpaces();
  // The close has reached the extension's list but its event has not reached the engine.
  listed = [];
  const t0 = Date.now();
  await assert.rejects(engine.evaluate(7, 'await 1'), (e: OvertakeError) => e.code === ErrorCode.TAB_CLOSED);
  assert.ok(Date.now() - t0 < 3000, 'answered fast');
});

test('a close event that arrived first gives its own reason', async () => {
  let listed = [7];
  const { client, engine } = setup({ listed: () => listed, probe: probeFails });
  await engine.listSpaces();
  const run = engine.evaluate(7, 'await 1');
  listed = [];
  client.emit('event', { type: 'tab-closed', tabId: 7, spaceId: 1, code: ErrorCode.TAB_CLOSED, reason: 'Tab 7 was closed by the user.' });
  await assert.rejects(run, (e: OvertakeError) => e.code === ErrorCode.TAB_CLOSED && /closed by the user/.test(e.message));
});

test('the debugger ending with the page target is TAB_CLOSED within a bound, even before any close event', async () => {
  const { client, engine } = setup({ listed: () => [7], probe: probeFails });
  await engine.listSpaces();
  client.emit('event', { type: 'debugger-detached', tabId: 7, reason: 'target_closed' });
  const t0 = Date.now();
  await assert.rejects(engine.evaluate(7, 'await 1'), (e: OvertakeError) => e.code === ErrorCode.TAB_CLOSED);
  assert.ok(Date.now() - t0 < 4000, 'bounded');
});

test('a local file stopped under a script is LOCAL_FILE: the probe after the page change does not swallow it', async () => {
  let n = 0;
  const { engine } = setup({
    listed: () => [7],
    // The extension tells once (the first command after the stop); the page is blank after.
    probe: () => (n++ === 0 ? new OvertakeError(ErrorCode.LOCAL_FILE, 'Tab 7 started to open a local file (file:///x), which agents may not read') : { result: { value: { url: 'about:blank', title: '', readyState: 'complete' } } }),
  });
  await engine.listSpaces();
  await assert.rejects(engine.evaluate(7, 'await 1'), (e: OvertakeError) => e.code === ErrorCode.LOCAL_FILE);
});

test('a plain navigation under a script stays PAGE_NAVIGATED with the new location', async () => {
  const { engine } = setup({ listed: () => [7], probe: () => ({ result: { value: { url: 'https://example.test/', title: 't', readyState: 'complete' } } }) });
  await engine.listSpaces();
  await assert.rejects(engine.evaluate(7, 'await 1'), (e: OvertakeError) => e.code === ErrorCode.PAGE_NAVIGATED && /example\.test/.test(e.message));
});

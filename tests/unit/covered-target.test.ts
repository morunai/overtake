// A covered element is scrolled to the middle and looked at again (#pointFor): what the engine
// does with the answers, behind a fake broker. The pages are in tests/e2e/covered-targets.test.ts.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { BrokerClient } from '../../mcp/broker-client.ts';
import { Engine } from '../../mcp/engine.ts';
import { ErrorCode, OvertakeError } from '../../shared/protocol.ts';

/** `looks`: the answers of the hit test in turn, as the y of the element, or null when covered. */
function rig(looks: (number | null)[], onCenter = () => {}) {
  const seen = { looks: 0, centered: 0, input: [] as { params: { y: number } }[][] };
  let y = 0;
  const client = Object.assign(new EventEmitter(), {
    async request(op: string, args: { method: string; steps: { params: { y: number } }[]; params: { functionDeclaration?: string } }) {
      if (op === 'spaces.list') return { spaces: [{ spaceId: 1, tabs: [{ tabId: 2 }] }] };
      if (op === 'tabs.list') return { tabs: [{ tabId: 2 }] };
      if (op === 'input.batch') { seen.input.push(args.steps); return {}; }
      if (op !== 'cdp') return {};
      const fn = args.params.functionDeclaration ?? '';
      switch (args.method) {
        case 'Page.getFrameTree': return { frameTree: { frame: { id: 'top' } } };
        case 'DOM.describeNode': return { node: { backendNodeId: 11, nodeName: 'BUTTON', attributes: [] } };
        case 'DOM.getContentQuads': y = looks[Math.min(seen.looks, looks.length - 1)] ?? 0; return { quads: [[0, y - 5, 10, y - 5, 10, y + 5, 0, y + 5]] };
        case 'Runtime.callFunctionOn':
          if (fn.includes('elementsFromPoint')) return { result: { value: looks[Math.min(seen.looks++, looks.length - 1)] === null ? { ok: false, top: 'div#bar' } : { ok: true } } };
          if (fn.includes("block: 'center'")) { seen.centered++; onCenter(); }
          return { result: { value: null } };
        case 'Runtime.evaluate': return { result: { objectId: 'o', subtype: 'node', value: { url: 'http://127.0.0.1/', title: 'T', count: 1 } } };
        default: return {};
      }
    },
  });
  return { engine: new Engine(client as unknown as BrokerClient), seen };
}
const refused = (message: RegExp) => (e: OvertakeError) => e.code === ErrorCode.ELEMENT_NOT_ACTIONABLE && message.test(e.message);

test('an element that is on top is looked at once and not scrolled again', async () => {
  const { engine, seen } = rig([50]);
  await engine.click(2, '#go');
  assert.deepEqual([seen.looks, seen.centered, seen.input.length], [1, 0, 1]);
});

test('a covered element is centered once, and gets input at a point found twice in a row', async () => {
  const { engine, seen } = rig([null, 90, 70, 70]);
  await engine.click(2, '#go');
  assert.deepEqual([seen.looks, seen.centered, seen.input.length], [4, 1, 1]);
  assert.ok(seen.input[0].every((s) => s.params.y === 70));
});

test('covered still, covered again or moving on: refused with no input, after a few looks', async () => {
  for (const [looks, message, n] of [[[null], /covered by div#bar/, 2], [[null, 90, null], /covered by div#bar/, 3], [[null, 10, 20, 30, 40, 50], /keeps moving/, 5]] as const) {
    const { engine, seen } = rig([...looks]);
    await assert.rejects(engine.click(2, '#go'), refused(message));
    assert.deepEqual([seen.looks, seen.centered, seen.input.length], [n, 1, 0]);
  }
});

test('the human taking over while the element is centered stops the action', async () => {
  const { engine, seen } = rig([null, 50], () => { throw new OvertakeError(ErrorCode.USER_IN_CONTROL, 'The human took over.'); });
  await assert.rejects(engine.click(2, '#go'), (e: OvertakeError) => e.code === ErrorCode.USER_IN_CONTROL);
  assert.deepEqual([seen.looks, seen.input.length], [1, 0]);
});

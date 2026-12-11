import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrokerClient } from '../../mcp/broker-client.ts';
import { Engine } from '../../mcp/engine.ts';
import { ErrorCode, type InputStep } from '../../shared/protocol.ts';

function rig(opts: { detached?: number; noBox?: number; nativeDrag?: boolean } = {}) {
  let next = 1;
  const batches: InputStep[][] = [];
  const checked: number[] = [];
  const measured: number[] = [];
  const client = Object.assign(new EventEmitter(), {
    async request(op: string, args: { method: string; params: Record<string, unknown>; steps: InputStep[] }) {
      if (op === 'spaces.list') return { spaces: [{ spaceId: 1, tabs: [{ tabId: 2 }] }] };
      if (op === 'input.batch') {
        batches.push(args.steps);
        return { nativeDrag: opts.nativeDrag };
      }
      assert.equal(op, 'cdp');
      switch (args.method) {
        case 'Page.getFrameTree': return { frameTree: { frame: { id: 'top' } } };
        case 'Page.enable':
        case 'Page.setLifecycleEventsEnabled':
        case 'Runtime.enable':
        case 'Network.enable':
        case 'Log.enable':
          return {};
        case 'Runtime.evaluate':
          return { result: { subtype: 'node', objectId: String(next++) } };
        case 'DOM.describeNode':
          return { node: { backendNodeId: Number(args.params.objectId), nodeName: 'LI' } };
        case 'DOM.scrollIntoViewIfNeeded':
          return {};
        case 'Runtime.callFunctionOn': {
          const id = Number(args.params.objectId);
          checked.push(id);
          const node = {
            isConnected: opts.detached !== id,
            getBoundingClientRect: () => assert.fail('forced point resolution should not run a renderer hit test'),
          };
          const value = new Function(`return (${args.params.functionDeclaration}).call(this);`).call(node);
          return { result: { value } };
        }
        case 'DOM.getContentQuads': {
          const id = Number(args.params.backendNodeId);
          measured.push(id);
          const x = id * 100;
          return { quads: opts.noBox === id ? [] : [[x, 0, x + 20, 0, x + 20, 20, x, 20]] };
        }
        default: assert.fail(`Unexpected CDP method ${args.method}`);
      }
    },
  });
  return { engine: new Engine(client as unknown as BrokerClient), batches, checked, measured };
}

test('drag checks attachment without hit testing and uses the content quads for both input paths', async () => {
  for (const nativeDrag of [false, true]) {
    const { engine, batches, checked, measured } = rig({ nativeDrag });
    const from = { x: 110, y: 10 };
    const to = { x: 210, y: 10 };
    assert.deepEqual(await engine.drag(2, 'text=Source', 'text=Destination'), {
      dragged: { from, to }, kind: nativeDrag ? 'html5' : 'pointer',
    });
    assert.deepEqual(checked, [1, 2]);
    assert.deepEqual(measured, [1, 2]);
    assert.equal(batches.length, 1);
    const steps = batches[0];
    assert.deepEqual(steps.find(s => s.params.type === 'mousePressed')?.params, {
      type: 'mousePressed', ...from, button: 'left', clickCount: 1, buttons: 1,
    });
    assert.deepEqual(steps.find(s => s.params.type === 'mouseReleased')?.params, {
      type: 'mouseReleased', ...to, button: 'left', clickCount: 1,
    });
    assert.deepEqual(steps.at(-1)?.params, { type: 'drop', ...to });
  }
});

test('drag still refuses stale or boxless targets before dispatching input', async () => {
  const stale = rig({ detached: 2 });
  await assert.rejects(stale.engine.drag(2, 'text=Source', 'text=Destination'), { code: ErrorCode.ELEMENT_NOT_FOUND });
  assert.deepEqual(stale.measured, [1]);
  assert.deepEqual(stale.batches, []);

  const boxless = rig({ noBox: 1 });
  await assert.rejects(boxless.engine.drag(2, 'text=Source', 'text=Destination'), { code: ErrorCode.ELEMENT_NOT_ACTIONABLE });
  assert.deepEqual(boxless.batches, []);
});

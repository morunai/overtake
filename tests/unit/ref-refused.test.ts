// A take-over or an open dialog while an action resolves its @ref: the agent is told that, and not
// that the element is gone.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Engine } from '../../mcp/engine.ts';
import { OvertakeError } from '../../shared/protocol.ts';

for (const code of ['USER_IN_CONTROL', 'DIALOG_OPEN']) {
  test(`every action on a @ref reports ${code}, and sends no input`, async () => {
    let refuse = false;
    let batches = 0;
    const button = { nodeId: '1', ignored: false, parentId: 'root', role: { type: 'role', value: 'button' }, name: { type: 'computedString', value: 'Delete' }, backendDOMNodeId: 11 };
    const client: any = Object.assign(new EventEmitter(), {
      agentKey: 'me',
      async request(op: string, args: any) {
        if (op === 'spaces.list') return { spaces: [{ spaceId: 1, tabs: [{ tabId: 2 }] }] };
        if (op === 'tabs.list') return { tabs: [{ tabId: 2 }] };
        if (refuse && (op === 'cdp' || op === 'input.batch')) throw new OvertakeError(code, 'refused');
        if (op === 'input.batch') batches++;
        if (op !== 'cdp') return {};
        switch (args.method) {
          case 'Page.getFrameTree': return { frameTree: { frame: { id: 'top' } } };
          case 'Page.getLayoutMetrics': return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 } };
          case 'Accessibility.getFullAXTree': return { nodes: [{ nodeId: 'root', ignored: false, role: { type: 'role', value: 'RootWebArea' }, childIds: ['1'] }, button] };
          case 'Accessibility.getPartialAXTree': return { nodes: [button] };
          case 'DOMSnapshot.captureSnapshot': throw new OvertakeError('CDP_ERROR', 'not here');
          case 'Runtime.evaluate': return { result: { value: { url: 'http://127.0.0.1/', title: 'T', href: 'http://127.0.0.1/', state: 'complete' } } };
          default: return {};
        }
      },
    });
    const engine = new Engine(client);
    const { snapshot } = await engine.snapshot(2, { scope: 'full_page' });
    const ref = /"Delete" (@\d+)/.exec(snapshot)![1];
    refuse = true;
    for (const [name, run] of [
      ['click', () => engine.click(2, ref)], ['type', () => engine.type(2, { target: ref, text: 'x' })], ['select', () => engine.select(2, ref, 'x')],
      ['hover', () => engine.hover(2, ref)], ['drag', () => engine.drag(2, ref, '5,5')], ['scroll', () => engine.scroll(2, { target: ref })],
    ] as [string, () => Promise<unknown>][]) {
      await assert.rejects(run(), (e: OvertakeError) => { assert.equal(e.code, code, `${name}: ${e.message}`); return true; });
    }
    assert.equal(batches, 0);
  });
}

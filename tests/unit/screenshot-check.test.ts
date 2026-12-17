// The view's size is read again after a screenshot. A failure of that read keeps the image,
// unless it is a hard stop or the one-time LOCAL_FILE notice: those reach the agent.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Engine } from '../../mcp/engine.ts';
import { OvertakeError, ErrorCode } from '../../shared/protocol.ts';
import type { BrokerClient } from '../../mcp/broker-client.ts';

const METRICS = { cssContentSize: { width: 800, height: 600 }, cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600, scale: 1 } };

/** An engine whose second Page.getLayoutMetrics (the one after the capture) fails with `after`. */
function setup(after: Error) {
  let metrics = 0;
  const client = Object.assign(new EventEmitter(), {
    async request(op: string, args: { method?: string }) {
      if (op === 'spaces.list') return { spaces: [{ spaceId: 1, tabs: [{ tabId: 7 }] }] };
      if (op === 'screenshot') return { data: Buffer.from('image').toString('base64') };
      if (op !== 'cdp') throw new Error(`unexpected ${op}`);
      if (args.method === 'Page.getLayoutMetrics') {
        if (metrics++ === 0) return METRICS;
        throw after;
      }
      if (args.method === 'Runtime.evaluate') return { result: { value: [1, 800, 600] } };
      if (args.method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      return {};
    },
  });
  return new Engine(client as unknown as BrokerClient);
}

test('the LOCAL_FILE notice and hard stops from the check after a screenshot reach the agent', async () => {
  for (const code of [ErrorCode.LOCAL_FILE, ErrorCode.USER_IN_CONTROL, ErrorCode.TAB_CLOSED, ErrorCode.STOPPED]) {
    const engine = setup(new OvertakeError(code, `${code} from the check`));
    await assert.rejects(engine.screenshot(7, {}), (e: OvertakeError) => e.code === code, code);
  }
});

test('an ordinary failure of the check after a screenshot keeps the image', async () => {
  for (const err of [new OvertakeError(ErrorCode.CDP_ERROR, 'Page.getLayoutMetrics: busy'), new OvertakeError(ErrorCode.TIMEOUT, 'slow'), new Error('socket')]) {
    const shot = await setup(err).screenshot(7, {});
    assert.equal(Buffer.from(shot.data!, 'base64').toString(), 'image', err.message);
  }
});

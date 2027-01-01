// The view's size is read again after a screenshot. A failure of that read keeps the image,
// unless it is a hard stop or the one-time LOCAL_FILE notice: those reach the agent.
// A screenshot with a box around an element reads the element's place again too.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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

/** An engine whose element #el is at the next of `places` (the last one stays) each time its box is read. */
function marking(places: number[][]) {
  const shots: { x: number; y: number; w: number; h: number; scale: number; text: string }[] = [];
  let read = -1; // the look at whether something covers the element comes first
  const client = Object.assign(new EventEmitter(), {
    async request(op: string, args: any) {
      if (op === 'spaces.list') return { spaces: [{ spaceId: 1, tabs: [{ tabId: 7 }] }] };
      if (op === 'screenshot') { shots.push(args.mark); return { data: 'cGFnZQ==', marked: 'Ym94' }; }
      switch (args.method) {
        case 'Page.getLayoutMetrics': return METRICS;
        case 'Page.getFrameTree': return { frameTree: { frame: { id: 'main' } } };
        case 'DOM.describeNode': return { node: { backendNodeId: 5, nodeName: 'BUTTON' } };
        case 'DOM.getContentQuads': {
          const [x, y, w, h] = places[Math.min(Math.max(read++, 0), places.length - 1)];
          return { quads: [[x, y, x + w, y, x + w, y + h, x, y + h]] };
        }
        case 'Runtime.evaluate': return /devicePixelRatio/.test(args.params.expression) ? { result: { value: [1, 800, 600] } } : { result: { type: 'object', subtype: 'node', objectId: 'o1' } };
        case 'Runtime.callFunctionOn': return { result: { value: null } };
        default: return {};
      }
    },
  });
  return { engine: new Engine(client as unknown as BrokerClient), shots };
}

test('a marked screenshot is taken again until the element stayed where the box is', async () => {
  const still = marking([[10, 20, 30, 40]]);
  const r = await still.engine.markedShot(7, '#el', 'Here');
  assert.deepEqual(still.shots, [{ x: 10, y: 20, w: 30, h: 40, text: 'Here', scale: 1 }]);
  assert.deepEqual([r.box, r.data, r.marked], [{ x: 10, y: 20, w: 30, h: 40 }, 'cGFnZQ==', 'Ym94']);

  const moved = marking([[10, 20, 30, 40], [10, 90, 30, 40]]);
  assert.equal((await moved.engine.markedShot(7, '#el', 'Here')).box.y, 90);
  assert.deepEqual(moved.shots.map((m) => m.y), [20, 90]);

  const moving = marking(Array.from({ length: 30 }, (_, i) => [10, 20 + i * 5, 30, 40]));
  await assert.rejects(moving.engine.markedShot(7, '#el', 'Here'), /keeps moving/);
  assert.equal(moving.shots.length, 4);
});

test('coordinates and an element out of view cannot be marked', async () => {
  await assert.rejects(marking([[0, 0, 1, 1]]).engine.markedShot(7, '10,20', 'Here'), /must be an element/);
  await assert.rejects(marking([[-500, 20, 30, 40]]).engine.markedShot(7, '#el', 'Here'), /not in view/);
  await assert.rejects(marking([[10, 20, 0, 0]]).engine.markedShot(7, '#el', 'Here'), /not in view/);
});

/** An engine whose extension answers the capture with `reply`. */
function capturing(reply: () => unknown) {
  const client = Object.assign(new EventEmitter(), {
    async request(op: string, args: { method?: string }) {
      if (op === 'spaces.list') return { spaces: [{ spaceId: 1, tabs: [{ tabId: 7 }] }] };
      if (op === 'screenshot') return reply();
      if (args.method === 'Page.getLayoutMetrics') return METRICS;
      if (args.method === 'Runtime.evaluate') return { result: { value: [2, 800, 600] } };
      if (args.method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'main' } } };
      return {};
    },
  });
  return new Engine(client as unknown as BrokerClient);
}

test('an image too large for a result comes as a smaller copy, or the note says it was left out', async () => {
  const before = process.env.OVERTAKE_HOME;
  process.env.OVERTAKE_HOME = mkdtempSync(join(tmpdir(), 'overtake-shot-'));
  try {
    const data = Buffer.alloc(5_100_000).toString('base64');
    const small = await capturing(() => ({ data, small: { data: 'c21hbGw=', factor: 0.25 } })).screenshot(7, { inline: true, hiDpi: true });
    assert.equal(small.data, undefined);
    assert.deepEqual(small.small, { data: 'c21hbGw=', mimeType: 'image/jpeg', scale: 0.5 });
    assert.equal(small.scale, 2);
    assert.match(small.note!, /^The image was 5\.1 MB, over the 4\.5 MB limit.* a smaller copy \(JPEG, scale 0\.5\)\. The full one \(PNG, scale 2\) is in savedTo\.$/);
    // An extension from before this release sends no copy.
    const old = await capturing(() => ({ data })).screenshot(7, { inline: true });
    assert.equal(old.small, undefined);
    assert.match(old.note!, /it is left out\. It is in savedTo/);
    assert.ok(existsSync(old.savedTo!));
    // Not asked for: nothing to explain.
    assert.equal((await capturing(() => ({ data })).screenshot(7, {})).note, undefined);
  } finally {
    rmSync(process.env.OVERTAKE_HOME, { recursive: true, force: true });
    if (before === undefined) delete process.env.OVERTAKE_HOME;
    else process.env.OVERTAKE_HOME = before;
  }
});

test('a capture that times out says that the page may be frozen', async () => {
  const late = capturing(() => { throw new OvertakeError(ErrorCode.TIMEOUT, 'screenshot timed out after 60000 ms.', { noReply: true }); });
  await assert.rejects(late.screenshot(7, {}), (e: OvertakeError) => e.code === 'TIMEOUT' && /^screenshot timed out after 60000 ms\. .*may be frozen/.test(e.message));
});

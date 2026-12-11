import assert from 'node:assert/strict';
import { test } from 'node:test';
import { framePoint } from '../../extension/src/content/frame-input.ts';

test('frame points use content coordinates through nested scales, borders and padding', () => {
  const identity = { a: 1, b: 0, c: 0, d: 1 };
  const outer = framePoint({ x: 153, y: 110 }, { left: 100, top: 20, width: 212, height: 180 },
    424, 120, identity, { x: 4, y: 8 });
  assert.deepEqual(outer, { x: 102, y: 52 });
  const inner = framePoint(outer, { left: 40, top: 32, width: 200, height: 50 },
    100, 100, identity, { x: 3, y: 4 });
  assert.deepEqual(inner, { x: 28, y: 36 });
});

test('frame point translation preserves axes under rotation, reflection and skew', () => {
  assert.deepEqual(framePoint({ x: 130, y: 212 }, { left: 100, top: 200, width: 50, height: 80 },
    80, 50, { a: 0, b: 1, c: -1, d: 0 }, { x: 2, y: 3 }), { x: 10, y: 17 });
  assert.deepEqual(framePoint({ x: 156, y: 219 }, { left: 100, top: 200, width: 110, height: 50 },
    100, 50, { a: -1, b: 0, c: .2, d: 1 }, { x: 2, y: 3 }), { x: 45.8, y: 16 });
  assert.equal(framePoint({ x: 0, y: 0 }, { left: 0, top: 0, width: 0, height: 100 },
    100, 100, { a: 0, b: 0, c: 0, d: 1 }, { x: 0, y: 0 }), null);
});

test('a nested frame acknowledges and clears its own permit with document addressing', async (t) => {
  const { FrameInput } = await import('../../extension/src/background/frame-input.ts');
  const { mock } = t;
  const messages = mock.fn(async (_tabId: number, message: { type: string }, target: { frameId?: number; documentId?: string }) => {
    if (message.type === 'overtake:permit' || target.documentId === 'leaf-document') return 'ack';
    const root = target.frameId === 0;
    return { ownerKey: root ? 'outer-owner' : 'inner-owner', location: { points: [{ x: root ? 54 : 22, y: root ? 46 : 19 }] } };
  });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: { tabs: { sendMessage: messages } } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'chrome', previous);
    else Reflect.deleteProperty(globalThis, 'chrome');
  });
  const contexts = [
    { id: 1, frameId: 'top', uniqueId: 'top-context' },
    { id: 2, frameId: 'outer', uniqueId: 'outer-context' },
    { id: 1, frameId: 'leaf', uniqueId: 'leaf-context', sessionId: 'remote-session' },
  ];
  const send = mock.fn(async (_tabId: number, method: string, params = {}) => {
    const { expression, uniqueContextId, objectId } = params as Record<string, string>;
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top' } } };
    if (method === 'DOM.describeNode') return { node: { frameId: objectId === 'outer-owner' ? 'outer' : 'leaf' } };
    if (method === 'Runtime.evaluate') {
      if (expression.includes('document-id')) return { result: { value: uniqueContextId.replace('context', 'document') } };
      return { result: { objectId: expression.includes('outer-owner') ? 'outer-owner' : 'inner-owner' } };
    }
    assert.equal(method, 'Runtime.releaseObject');
  });
  const routing = new FrameInput(87, {
    overlayContexts: () => contexts,
    childSessions: () => [{ targetId: 'leaf', type: 'iframe', sessionId: 'remote-session', url: '' }],
    send: <T>(tabId: number, method: string, params?: Record<string, unknown>) => send(tabId, method, params) as Promise<T>,
  });
  for (let i = 0; i < 2; i++) {
    await routing.arm({ points: [{ x: 101, y: 92 }] }, { types: ['mousedown'] });
    await routing.clear();
  }
  const targets = [{ frameId: 0 }, { documentId: 'outer-document' }, { documentId: 'leaf-document' }, { documentId: 'leaf-document' }];
  assert.deepEqual(messages.mock.calls.map((c) => c.arguments[2]), [...targets, ...targets]);
  assert.deepEqual(messages.mock.calls[2].arguments[1], {
    type: 'overtake:route-input', location: { points: [{ x: 22, y: 19 }] },
    root: false, permit: { types: ['mousedown'] },
    until: (messages.mock.calls[2].arguments[1] as { until?: number }).until,
  });
  assert.equal(send.mock.calls.filter((c) => c.arguments[1] === 'DOM.describeNode').length, 2);

  messages.mock.mockImplementationOnce(async () => undefined as never);
  await assert.rejects(routing.arm({ focus: true }, { types: ['keydown'], key: 'A' }), /could not acknowledge/i);
  await routing.clear();
  assert.deepEqual(messages.mock.calls.slice(-2).map((c) => [c.arguments[1].type, c.arguments[2]]), [
    ['overtake:route-input', { frameId: 0 }],
    ['overtake:permit', { frameId: 0 }],
  ]);
});

import { gestureSteps, locationFor, permitFor } from '../../extension/src/background/input-permit.ts';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { framePoint, nearPath } from '../../extension/src/content/frame-input.ts';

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
  }, 'unit-burst');
  let original: Awaited<ReturnType<typeof routing.arm>> | undefined;
  for (let i = 0; i < 2; i++) {
    original = await routing.arm({ points: [{ x: 101, y: 92 }] }, { types: ['mousedown'] });
    await routing.clear();
  }
  const targets = [{ frameId: 0 }, { documentId: 'outer-document' }, { documentId: 'leaf-document' }, { documentId: 'leaf-document' }];
  assert.deepEqual(messages.mock.calls.map((c) => c.arguments[2]), [...targets, ...targets]);
  assert.deepEqual(messages.mock.calls[2].arguments[1], {
    type: 'overtake:route-input', location: { points: [{ x: 22, y: 19 }] },
    root: false, permit: { types: ['mousedown'] }, burstId: 'unit-burst',
    until: (messages.mock.calls[2].arguments[1] as { until?: number }).until,
  });
  assert.equal(send.mock.calls.filter((c) => c.arguments[1] === 'DOM.describeNode').length, 2);

  assert.ok(original);
  const captured = await routing.arm({ points: [{ x: 101, y: 92 }] }, { types: ['pointerup'] }, { captured: original });
  assert.deepEqual(captured.dispatch, { sessionId: 'remote-session', point: { x: 22, y: 19 } });
  await routing.clear();

  contexts[2] = { ...contexts[2], uniqueId: 'replacement-context' };
  await assert.rejects(routing.arm({ points: [{ x: 101, y: 92 }] }, { types: ['pointerup'] }, { captured: original }), /could not acknowledge/i);
  assert.ok(!messages.mock.calls.some((c) => c.arguments[2].documentId === 'replacement-document'));


  messages.mock.mockImplementationOnce(async () => undefined as never);
  await assert.rejects(routing.arm({ focus: true }, { types: ['keydown'], key: 'A' }), /could not acknowledge/i);
  await routing.clear();
  assert.deepEqual(messages.mock.calls.slice(-2).map((c) => [c.arguments[1].type, c.arguments[2]]), [
    ['overtake:route-input', { frameId: 0 }],
    ['overtake:permit', { frameId: 0 }],
  ]);
});

test('malformed raw pointer and touch enums cannot install inherited permit values', () => {
  for (const method of ['Input.dispatchMouseEvent', 'Input.dispatchTouchEvent'] as const) {
    for (const type of ['constructor', '__proto__', 'toString', 'unknown', { toString: 'invalid' }]) {
      assert.deepEqual(permitFor({ method, params: { type, x: 3, y: 4 } }, false).types, []);
    }
  }
});

test('touch-scroll permits follow movement and overscroll with the browser slop', () => {
  const location = locationFor({ method: 'Input.synthesizeScrollGesture', params: {
    gestureSourceType: 'touch', x: 25, y: 50, yDistance: -30, xOverscroll: -15,
  } }, undefined, 1.5);
  assert.ok('points' in location && location.paths);
  const [path] = location.paths;
  assert.deepEqual(path, [{ x: 25, y: 50 }, { x: 25, y: 10 }, { x: 40, y: 10 }]);
  assert.equal(nearPath(25, 26, path), true);
  assert.equal(nearPath(37, 11, path), true);
  assert.equal(nearPath(40, 40, path), false);
});

test('a renewed gesture still clears within the short lease if its renderer cannot acknowledge revocation', async (t) => {
  const { FrameInput } = await import('../../extension/src/background/frame-input.ts');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const sends = t.mock.fn(async (_tabId: number, message: { type: string; until?: number }) =>
    message.type === 'overtake:permit' ? undefined : 'ack',
  );
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: { tabs: { sendMessage: sends } } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'chrome', previous);
    else Reflect.deleteProperty(globalThis, 'chrome');
  });
  const routing = new FrameInput(87, {
    childSessions: () => [],
    overlayContexts: () => [],
    send: async () => { assert.fail('top-only routing requires no CDP frame lookups'); },
  }, 'gesture');
  const deadline = Date.now() + 60_000;
  await routing.arm({ points: [{ x: 5, y: 8 }] }, { types: ['wheel'] }, { deadline });
  const stop = routing.renewUntil(deadline, () => true);
  t.mock.timers.tick(500);
  await new Promise<void>((resolve) => setImmediate(resolve));
  stop();
  const renewal = sends.mock.calls.at(-1)?.arguments[1];
  assert.equal(renewal?.type, 'overtake:renew-permit');
  assert.equal(renewal?.until, Date.now() + 1500);

  let cleared = false;
  const clear = routing.clear().then(() => { cleared = true; });
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(cleared, false);
  t.mock.timers.tick(1500);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(cleared, true);
  await clear;
});

test('a cross-document drag arms only dragstart in the press document and clears both permits', async (t) => {
  const { FrameInput } = await import('../../extension/src/background/frame-input.ts');
  const sends = t.mock.fn(async () => 'ack');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: { tabs: { sendMessage: sends } } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'chrome', previous);
    else Reflect.deleteProperty(globalThis, 'chrome');
  });
  const routing = new FrameInput(87, {
    childSessions: () => [], overlayContexts: () => [], send: async () => { assert.fail('no frame discovery required'); },
  }, 'drag');
  const deadline = Date.now() + 1000;
  const destination = await routing.arm({ points: [{ x: 600, y: 150 }] }, { types: ['mousemove'], loose: ['dragstart'] }, { deadline });
  const source = { target: { documentId: 'source-document' }, owners: ['owner'] };
  await routing.armDragStart(source, destination, deadline);
  const [, message, target] = sends.mock.calls.at(-1)!.arguments as any[];
  assert.deepEqual(target, source.target);
  assert.deepEqual(message.permit, { types: ['dragstart'] });
  assert.equal(message.captured, true, 'do not follow focus into another document');
  assert.ok(message.until <= deadline);
  await routing.clear();
  assert.deepEqual(sends.mock.calls.slice(-2).map(c => (c.arguments as any[])[2]), [destination.target, source.target]);
  const before = sends.mock.callCount();
  await routing.armDragStart(source, source, deadline);
  assert.equal(sends.mock.callCount(), before, 'do not overwrite a move permit in the same document');
});

/** FrameInput on the top document only, with a mocked chrome.tabs.sendMessage and clock. */
async function topRouting(t: import('node:test').TestContext, answer: (message: { type: string; until?: number }, call: number) => Promise<unknown>, owns?: () => boolean, frames = [0]) {
  const { FrameInput } = await import('../../extension/src/background/frame-input.ts');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let call = 0;
  const sends = t.mock.fn(async (_tabId: number, message: { type: string; until?: number }, _target?: unknown) => answer(message, call++));
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  const webNavigation = { getAllFrames: async () => frames.map((frameId) => ({ frameId })) };
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: { tabs: { sendMessage: sends }, webNavigation } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'chrome', previous);
    else Reflect.deleteProperty(globalThis, 'chrome');
  });
  const routing = new FrameInput(87, {
    childSessions: () => [],
    overlayContexts: () => [],
    send: async () => { assert.fail('top-only routing requires no CDP frame lookups'); },
  }, 'late-ack', owns);
  return { routing, sends };
}

/** Let pending promise callbacks run, then move the mocked clock on. */
async function advance(t: import('node:test').TestContext, ms: number) {
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(ms);
  for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

const never = () => new Promise<never>(() => {});

test('a permit acknowledged after the 400 ms frame timeout is asked again and the step goes on', async (t) => {
  // The first request is answered only after the timeout, as when Chrome stalls; the second in time.
  const { routing, sends } = await topRouting(t, (_m, call) => (call === 0 ? never() : Promise.resolve('ack')));
  let checks = 0;
  const armed = routing.arm({ points: [{ x: 5, y: 8 }] }, { types: ['mousedown'] }, { deadline: Date.now() + 45_000, check: () => { checks++; } });
  await advance(t, 400);
  assert.deepEqual(await armed, { target: { frameId: 0 }, owners: [], dispatch: undefined });
  const asks = sends.mock.calls.map((c) => c.arguments[1]);
  assert.deepEqual(asks.map((m) => m.type), ['overtake:route-input', 'overtake:route-input']);
  assert.ok(asks[1].until! > asks[0].until!, 'the repeated request carries a fresh lifetime');
  assert.equal(checks, 1, 'control is checked before the request is sent again');
});

test('a dispatched press or key no document of the tab saw is reported as blocked; other steps ask nothing', async (t) => {
  // The destination answers 'blocked' only when asked whether input reached it during its permit.
  const { routing, sends } = await topRouting(t, (m) => Promise.resolve(m.type === 'overtake:permit' && (m as { expect?: boolean }).expect ? 'blocked'
    : m.type === 'overtake:input-seen' ? false : 'ack'));
  await routing.arm({ points: [{ x: 5, y: 8 }] }, { types: ['pointerdown', 'mousedown'] }, { deadline: Date.now() + 45_000 });
  assert.equal(await routing.clear({ since: 1234 }), 'blocked');
  await routing.arm({ points: [{ x: 5, y: 8 }] }, { types: ['pointerup', 'mouseup'] }, { deadline: Date.now() + 45_000 });
  assert.equal(await routing.clear(), undefined);
  const asked = sends.mock.calls.map((c) => c.arguments[1] as { type: string; expect?: boolean; since?: number }).filter((m) => m.type !== 'overtake:route-input');
  assert.deepEqual(asked.map((m) => [m.type, m.expect ?? m.since]), [
    ['overtake:permit', true], ['overtake:input-seen', 1234], ['overtake:permit', undefined],
  ]);
});

test('a press its destination did not see is not blocked when another document of the tab saw input', async (t) => {
  // The page moved an iframe under the point between the permit and the press: the press went
  // there. Chrome did not hold anything back, so this is not INPUT_BLOCKED.
  const { routing, sends } = await topRouting(t, (m) => Promise.resolve(m.type === 'overtake:permit' && (m as { expect?: boolean }).expect ? 'blocked'
    : m.type === 'overtake:input-seen' ? true : 'ack'), undefined, [0, 3]);
  await routing.arm({ points: [{ x: 5, y: 8 }] }, { types: ['pointerdown', 'mousedown'] }, { deadline: Date.now() + 45_000 });
  assert.equal(await routing.clear({ since: 1 }), undefined);
  const seen = sends.mock.calls.filter((c) => (c.arguments[1] as { type: string }).type === 'overtake:input-seen');
  assert.deepEqual(seen.map((c) => c.arguments[2]), [{ frameId: 0 }, { frameId: 3 }], 'every frame of the tab is asked');
});

test('a permit never acknowledged fails the step after about 3 s, and is still revoked', async (t) => {
  const { routing, sends } = await topRouting(t, (m) => (m.type === 'overtake:route-input' ? never() : Promise.resolve('ack')));
  let checks = 0;
  const started = Date.now();
  let error: unknown;
  const armed = routing.arm({ points: [{ x: 5, y: 8 }] }, { types: ['mousedown'] }, { deadline: Date.now() + 45_000, check: () => { checks++; } })
    .catch((e) => { error = e; });
  for (let i = 0; i < 10 && !error; i++) await advance(t, 400);
  await armed;
  assert.match(String(error), /could not acknowledge/i);
  assert.ok(Date.now() - started >= 3000 && Date.now() - started <= 3400, `gave up after ${Date.now() - started} ms`);
  assert.equal(sends.mock.calls.length, 8);
  assert.equal(checks, 7);
  await routing.clear();
  assert.equal(sends.mock.calls.at(-1)?.arguments[1].type, 'overtake:permit', 'the unanswered permit is revoked');
});

test('waiting for a late acknowledgement stops at the deadline and when control is lost', async (t) => {
  const { routing, sends } = await topRouting(t, (m) => (m.type === 'overtake:route-input' ? never() : Promise.resolve('ack')));
  let error: unknown;
  const byDeadline = routing.arm({ focus: true }, { types: ['keydown'] }, { deadline: Date.now() + 1000 }).catch((e) => { error = e; });
  for (let i = 0; i < 5 && !error; i++) await advance(t, 400);
  await byDeadline;
  assert.match(String(error), /could not acknowledge/i);
  assert.equal(sends.mock.calls.length, 3, 'no request after the deadline');

  error = undefined;
  const taken = routing.arm({ focus: true }, { types: ['keydown'] }, { deadline: Date.now() + 45_000, check: () => { throw new Error('USER_IN_CONTROL'); } })
    .catch((e) => { error = e; });
  await advance(t, 400);
  await taken;
  assert.match(String(error), /USER_IN_CONTROL/);
  assert.equal(sends.mock.calls.length, 4, 'nothing is sent again once the human has control');
});

test('a retry that routes into a child frame still revokes the permit the late request installed above it', async (t) => {
  const { FrameInput } = await import('../../extension/src/background/frame-input.ts');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let topAsks = 0;
  // The top document installs the first permit but its answer comes too late; meanwhile an
  // iframe appeared under the point, so the repeated request is routed into it.
  const sends = t.mock.fn(async (_tabId: number, message: { type: string }, target: { frameId?: number; documentId?: string }) => {
    if (message.type !== 'overtake:route-input') return 'ack';
    if (target.documentId === 'leaf-document') return 'ack';
    return topAsks++ === 0 ? never() : { ownerKey: 'leaf-owner', location: { points: [{ x: 4, y: 6 }] } };
  });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: { tabs: { sendMessage: sends } } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'chrome', previous);
    else Reflect.deleteProperty(globalThis, 'chrome');
  });
  const contexts = [{ id: 1, frameId: 'top', uniqueId: 'top-context' }, { id: 2, frameId: 'leaf', uniqueId: 'leaf-context' }];
  const routing = new FrameInput(87, {
    overlayContexts: () => contexts,
    childSessions: () => [],
    send: async <T>(_tabId: number, method: string, params: Record<string, unknown> = {}) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top' } } } as T;
      if (method === 'DOM.describeNode') return { node: { frameId: 'leaf' } } as T;
      if (method === 'Runtime.evaluate') {
        return (String(params.expression).includes('document-id') ? { result: { value: 'leaf-document' } } : { result: { objectId: 'leaf-owner' } }) as T;
      }
      return {} as T;
    },
  }, 'route-change');
  const armed = routing.arm({ points: [{ x: 50, y: 60 }] }, { types: ['mousedown'] }, { deadline: Date.now() + 45_000 });
  await advance(t, 400);
  const route = await armed;
  assert.deepEqual(route.target, { documentId: 'leaf-document' });
  await routing.clear();
  const calls = sends.mock.calls.map((c) => `${c.arguments[1].type.slice(9)} ${JSON.stringify(c.arguments[2])}`);
  // The top document's possible permit is revoked before the step goes into the child, while
  // native input is still ignored, and the child's at the end of the step.
  assert.deepEqual(calls, [
    'route-input {"frameId":0}', 'route-input {"frameId":0}', 'permit {"frameId":0}',
    'route-input {"documentId":"leaf-document"}', 'permit {"documentId":"leaf-document"}',
  ]);
});

async function childRoute(t: import('node:test').TestContext, revokeAnswered: boolean) {
  const { FrameInput } = await import('../../extension/src/background/frame-input.ts');
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  let topAsks = 0;
  // The top document installs the first permit but its answer comes too late; meanwhile an
  // iframe appeared under the point, so the repeated request is routed into it.
  const sends = t.mock.fn(async (_tabId: number, message: { type: string }, target: { frameId?: number; documentId?: string }) => {
    if (message.type !== 'overtake:route-input') return revokeAnswered || target.documentId ? 'ack' : never();
    if (target.documentId === 'leaf-document') return 'ack';
    return topAsks++ === 0 ? never() : { ownerKey: 'leaf-owner', location: { points: [{ x: 4, y: 6 }] } };
  });
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: { tabs: { sendMessage: sends } } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'chrome', previous);
    else Reflect.deleteProperty(globalThis, 'chrome');
  });
  const contexts = [{ id: 1, frameId: 'top', uniqueId: 'top-context' }, { id: 2, frameId: 'leaf', uniqueId: 'leaf-context' }];
  const routing = new FrameInput(87, {
    overlayContexts: () => contexts,
    childSessions: () => [],
    send: async <T>(_tabId: number, method: string, params: Record<string, unknown> = {}) => {
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top' } } } as T;
      if (method === 'DOM.describeNode') return { node: { frameId: 'leaf' } } as T;
      if (method === 'Runtime.evaluate') {
        return (String(params.expression).includes('document-id') ? { result: { value: 'leaf-document' } } : { result: { objectId: 'leaf-owner' } }) as T;
      }
      return {} as T;
    },
  }, 'route-change');
  return { routing, sends };
}

test('a source document that acknowledges dragstart only after the destination permit ran out fails before dispatch', async (t) => {
  // The destination answers at once; the drag's source only to its fifth request, 1.6 s later.
  let sourceAsks = 0;
  const { routing, sends } = await topRouting(t, (m) => {
    if (m.type !== 'overtake:route-input' || !(m as { captured?: unknown }).captured) return Promise.resolve('ack');
    return ++sourceAsks >= 5 ? Promise.resolve('ack') : never();
  });
  const destination = await routing.arm({ points: [{ x: 600, y: 150 }] }, { types: ['mousemove'], loose: ['dragstart'] }, { deadline: Date.now() + 45_000 });
  const started = Date.now();
  let error: unknown;
  let done = 0;
  const armed = routing.armDragStart({ target: { documentId: 'source-document' }, owners: ['owner'] }, destination, Date.now() + 45_000)
    .then(() => { done = Date.now(); }, (e) => { error = e; done = Date.now(); });
  for (let i = 0; i < 20 && !done; i++) await advance(t, 100);
  await armed;
  assert.match(String(error), /could not acknowledge/i);
  assert.ok(done - started <= 1400, `gave up after ${done - started} ms, when the destination permit had run out`);
  assert.equal(sourceAsks, 4, 'no request after the destination permit would have run out');
  void sends;
});

test('no acknowledgement is waited for, or taken, past the deadline', async (t) => {
  // The third request is answered 300 ms after it was sent: past a 1000 ms deadline.
  const { routing } = await topRouting(t, (m, call) => {
    if (m.type !== 'overtake:route-input') return Promise.resolve('ack');
    return call === 2 ? new Promise((resolve) => setTimeout(() => resolve('ack'), 300)) : never();
  });
  const started = Date.now();
  let error: unknown;
  let done = 0;
  const armed = routing.arm({ focus: true }, { types: ['keydown'] }, { deadline: Date.now() + 1000 })
    .then(() => { done = Date.now(); }, (e) => { error = e; done = Date.now(); });
  for (let i = 0; i < 12 && !done; i++) await advance(t, 100);
  await armed;
  assert.match(String(error), /could not acknowledge/i, 'an answer after the deadline is not taken');
  assert.ok(done - started <= 1000, `waited ${done - started} ms`);
});

test('an answer that wins the race only after the worker stalled past the bound counts as none', async (t) => {
  // The frame answers in time, but the worker runs again only after the deadline has passed.
  let answer: (v: unknown) => void = () => {};
  const { routing } = await topRouting(t, (m) => (m.type === 'overtake:route-input' ? new Promise((r) => { answer = r; }) : Promise.resolve('ack')));
  const started = Date.now();
  let error: unknown;
  let done = false;
  const armed = routing.arm({ focus: true }, { types: ['keydown'] }, { deadline: started + 1000 })
    .then(() => { done = true; }, (e) => { error = e; done = true; });
  await advance(t, 100);
  t.mock.timers.setTime(started + 5000);
  answer('ack');
  await advance(t, 0);
  await armed;
  assert.ok(done);
  assert.match(String(error), /could not acknowledge/i, 'an answer handled after the deadline is not taken');
});

test('a step whose permit runs short while the gate opens is not dispatched', async (t) => {
  const { routing } = await topRouting(t, () => Promise.resolve('ack'));
  await routing.arm({ points: [{ x: 5, y: 8 }] }, { types: ['mousedown'] }, { deadline: Date.now() + 45_000 });
  await advance(t, 1300);
  assert.doesNotThrow(() => routing.assertLive());
  await advance(t, 150);
  assert.throws(() => routing.assertLive(), /could not acknowledge/i);
});

test('a burst that no longer owns the gate stops asking, even without a control check', async (t) => {
  // An interrupted press's release is cleaned up after a take-over, with no control check: once
  // another burst owns the tab, its late requests must not replace that burst's permits.
  let owns = true;
  const { routing, sends } = await topRouting(t, (m) => (m.type === 'overtake:route-input' ? never() : Promise.resolve('ack')), () => owns);
  let error: unknown;
  let done = false;
  const armed = routing.arm({ points: [{ x: 5, y: 8 }] }, { types: ['pointerup', 'mouseup'], cleanup: true })
    .then(() => { done = true; }, (e) => { error = e; done = true; });
  await advance(t, 400);
  await advance(t, 300);
  owns = false;
  for (let i = 0; i < 10 && !done; i++) await advance(t, 400);
  await armed;
  assert.match(String(error), /could not acknowledge/i);
  assert.equal(sends.mock.calls.filter((c) => c.arguments[1].type === 'overtake:route-input').length, 2, 'no request after the burst lost the gate');
});

test('when the document above a child does not confirm its possible permit is revoked, the step fails before the gate opens', async (t) => {
  const { routing, sends } = await childRoute(t, false);
  let error: unknown;
  let done = false;
  const armed = routing.arm({ points: [{ x: 50, y: 60 }] }, { types: ['mousedown'] }, { deadline: Date.now() + 45_000 })
    .then(() => { done = true; }, (e) => { error = e; done = true; });
  for (let i = 0; i < 4 && !done; i++) await advance(t, 400);
  await armed;
  assert.match(String(error), /could not acknowledge/i);
  assert.ok(!sends.mock.calls.some((c) => c.arguments[2].documentId === 'leaf-document'), 'the child was not asked');
});

test('a cleanup permit is tracked with the short life the overlay gives it', async (t) => {
  const { routing } = await topRouting(t, () => Promise.resolve('ack'));
  await routing.arm({ points: [{ x: 5, y: 8 }] }, { types: ['pointerup', 'mouseup'], cleanup: true });
  await advance(t, 350);
  assert.doesNotThrow(() => routing.assertLive());
  await advance(t, 100);
  assert.throws(() => routing.assertLive(), /could not acknowledge/i, 'a 500 ms cleanup permit has run out after 450 ms');
});

test('a burst that does not own the gate asks for no permit at all', async (t) => {
  const { routing, sends } = await topRouting(t, () => Promise.resolve('ack'), () => false);
  await assert.rejects(routing.arm({ focus: true }, { types: ['keydown'] }, { deadline: Date.now() + 45_000 }), /could not acknowledge/i);
  assert.equal(sends.mock.callCount(), 0);
});

test('with less than the dispatch margin left before the deadline, no permit is asked for', async (t) => {
  const { routing, sends } = await topRouting(t, () => Promise.resolve('ack'));
  await assert.rejects(routing.arm({ focus: true }, { types: ['keydown'] }, { deadline: Date.now() + 50 }), /could not acknowledge/i);
  assert.equal(sends.mock.callCount(), 0);
});


test('a press is judged on the client area only when the element is drawn at its layout size', async () => {
  const { inClientArea } = await import('../../extension/src/content/frame-input.ts');
  const plain = { transform: 'none', scale: 'none', rotate: 'none', zoom: '1', borderLeftWidth: '0px', borderRightWidth: '0px', borderTopWidth: '0px', borderBottomWidth: '0px' };
  // A 400 x 400 scroll container with a 15 px vertical scrollbar, at (100, 100) before transforms.
  const scroller = (rect: { left: number; top: number; width: number; height: number }, styles: Record<string, string> = {}, parent: Element | null = null) => {
    const el = {
      clientWidth: 385, clientHeight: 400, clientLeft: 0, clientTop: 0, offsetWidth: 400, offsetHeight: 400,
      getBoundingClientRect: () => rect, assignedSlot: null, parentElement: parent, getRootNode: () => ({}),
    } as unknown as Element;
    stylesOf.set(el, { ...plain, ...styles });
    return el;
  };
  const stylesOf = new Map<Element, typeof plain>();
  const styleOf = (e: Element) => stylesOf.get(e) ?? plain;
  const flat = scroller({ left: 100, top: 100, width: 400, height: 400 });
  assert.equal(inClientArea(flat, { x: 300, y: 300 }, styleOf), true);
  assert.equal(inClientArea(flat, { x: 492, y: 300 }, styleOf), false, 'on the scrollbar');
  // A translation moves the rect only: still judged by it.
  const moved = scroller({ left: 150, top: 100, width: 400, height: 400 }, { transform: 'matrix(1, 0, 0, 1, 50, 0)' });
  assert.equal(inClientArea(moved, { x: 542, y: 300 }, styleOf), false, 'on the translated scrollbar');
  assert.equal(inClientArea(moved, { x: 350, y: 300 }, styleOf), true);
  // Scaled to half: the scrollbar is drawn at x 292..300, well inside the unscaled client width.
  const half = scroller({ left: 100, top: 100, width: 200, height: 200 }, { transform: 'matrix(0.5, 0, 0, 0.5, -100, -100)' });
  assert.equal(inClientArea(half, { x: 296, y: 150 }, styleOf), false, 'on the scaled scrollbar');
  // Turned a quarter: the scrollbar is at the bottom, inside the client height.
  const turned = scroller({ left: 100, top: 100, width: 400, height: 400 }, { transform: 'matrix(0, 1, -1, 0, 0, 0)' });
  assert.equal(inClientArea(turned, { x: 300, y: 492 }, styleOf), false, 'on the turned scrollbar');
  const turnedOrScaled: Record<string, string>[] = [{ scale: '0.5' }, { rotate: '90deg' }, { zoom: '0.5' }, { transform: 'matrix3d(1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1)' }];
  for (const styles of turnedOrScaled) {
    assert.equal(inClientArea(scroller({ left: 100, top: 100, width: 200, height: 200 }, styles), { x: 296, y: 150 }, styleOf), false, JSON.stringify(styles));
  }
  // The transform may be on an ancestor.
  const ancestor = { parentElement: null, assignedSlot: null, getRootNode: () => ({}) } as unknown as Element;
  stylesOf.set(ancestor, { ...plain, transform: 'matrix(0.5, 0, 0, 0.5, 0, 0)' });
  assert.equal(inClientArea(scroller({ left: 50, top: 50, width: 200, height: 200 }, {}, ancestor), { x: 246, y: 100 }, styleOf), false, 'inside a scaled ancestor');
  // A scaled element with no scrollbar (a button that grows on hover, with its border) is judged.
  const button = { clientWidth: 96, clientHeight: 36, clientLeft: 2, clientTop: 2, offsetWidth: 100, offsetHeight: 40,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 110, height: 44 }), assignedSlot: null, parentElement: null, getRootNode: () => ({}) } as unknown as Element;
  stylesOf.set(button, { ...plain, transform: 'matrix(1.1, 0, 0, 1.1, 0, 0)', borderLeftWidth: '2px', borderRightWidth: '2px', borderTopWidth: '2px', borderBottomWidth: '2px' });
  assert.equal(inClientArea(button, { x: 105, y: 40 }, styleOf), true);
});

test('a press on the body is judged on its client area when the body scrolls on its own', async () => {
  const { pressLands } = await import('../../extension/src/content/frame-input.ts');
  const plain = { transform: 'none', scale: 'none', rotate: 'none', zoom: '1', borderLeftWidth: '0px', borderRightWidth: '0px', borderTopWidth: '0px', borderBottomWidth: '0px' };
  const styleOf = () => plain;
  const box = (clientWidth: number, clientHeight: number, rect: { left: number; top: number; width: number; height: number }) => ({
    clientWidth, clientHeight, clientLeft: 0, clientTop: 0, offsetWidth: rect.width, offsetHeight: rect.height,
    getBoundingClientRect: () => rect, assignedSlot: null, parentElement: null, getRootNode: () => ({}),
  }) as unknown as Element;
  const root = box(1000, 800, { left: 0, top: 0, width: 1000, height: 800 });
  // html { overflow: hidden } body { margin: 8px; height: 300px; overflow: auto }: the body has a
  // 15 px scrollbar of its own, at x 977..992, and the root is the viewport's scroller.
  const scroller = box(969, 300, { left: 8, top: 8, width: 984, height: 300 });
  const own = { documentElement: root, body: scroller, compatMode: 'CSS1Compat', scrollingElement: root } as unknown as Document;
  assert.equal(pressLands(scroller, { x: 985, y: 100 }, own, styleOf), false, 'on the body\'s own scrollbar');
  assert.equal(pressLands(scroller, { x: 500, y: 100 }, own, styleOf), true);
  // A body whose overflow scrolls the viewport has no scrollbar: a press anywhere on it is judged.
  const body = box(984, 1200, { left: 8, top: 8, width: 984, height: 1200 });
  const plainDoc = { documentElement: root, body, compatMode: 'CSS1Compat', scrollingElement: root } as unknown as Document;
  assert.equal(pressLands(body, { x: 985, y: 100 }, plainDoc, styleOf), true);
  // The viewport's own scrollbar (outside the root's client width) is never judged.
  assert.equal(pressLands(root, { x: 1005, y: 100 }, plainDoc, styleOf), false);
  assert.equal(pressLands(root, { x: 500, y: 100 }, plainDoc, styleOf), true);
  // Quirks mode: the body scrolls the viewport and holds its size.
  const quirksBody = box(1000, 800, { left: 8, top: 8, width: 984, height: 1200 });
  const quirks = { documentElement: root, body: quirksBody, compatMode: 'BackCompat', scrollingElement: quirksBody } as unknown as Document;
  assert.equal(pressLands(quirksBody, { x: 995, y: 100 }, quirks, styleOf), true);
});

test('a wheel step admits one wheel event, in its direction; a synthetic scroll gesture admits its many', () => {
  const wheel = permitFor({ method: 'Input.dispatchMouseEvent', params: { type: 'mouseWheel', x: 3, y: 4, deltaY: 200 } }, false);
  assert.equal(wheel.once, true);
  assert.deepEqual(wheel.wheel, { x: 0, y: 1 }, 'the direction it must have');
  assert.deepEqual(permitFor({ method: 'Input.dispatchMouseEvent', params: { type: 'mouseWheel', x: 3, y: 4, deltaX: -50, deltaY: 0 } }, false).wheel, { x: -1, y: 0 });
  assert.equal(permitFor({ method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 3, y: 4 } }, false).once, undefined);
  assert.equal(permitFor({ method: 'Input.synthesizeScrollGesture', params: { x: 3, y: 4, yDistance: -200 } }, false).once, undefined);
});

test('a synthesized gesture becomes steps that Chrome ends soon, whatever was asked for', () => {
  const gesture = (name: string, params: object, extra: object = {}) => gestureSteps({ method: `Input.synthesize${name}Gesture`, params: { x: 3, y: 4, ...params }, ...extra } as unknown as Parameters<typeof gestureSteps>[0]);
  const plain = { method: 'Input.insertText' as const, params: { text: 'a' } };
  assert.deepEqual(gestureSteps(plain), [plain]);

  const taps = gesture('Tap', { tapCount: 3, duration: 200 }, { sessionId: 'child' });
  assert.deepEqual(taps.map((s) => s.params.type), ['touchStart', 'touchEnd', 'touchStart', 'touchEnd', 'touchStart', 'touchEnd']);
  assert.ok(taps.every((s) => s.sessionId === 'child'));
  assert.equal(taps[1].delayMs, 200);
  assert.deepEqual(gesture('Tap', { tapCount: 2, gestureSourceType: 'mouse' }).map((s) => [s.params.type, s.params.clickCount]), [['mousePressed', 1], ['mouseReleased', 1], ['mousePressed', 2], ['mouseReleased', 2]]);

  const scrolls = gesture('Scroll', { yDistance: -3000, speed: 1, repeatCount: 2, repeatDelayMs: 100 });
  assert.equal(scrolls.length, 3);
  assert.deepEqual(scrolls.map((s) => s.delayMs), [undefined, 100, 100]);
  for (const { params } of scrolls) {
    assert.equal(params.speed, 10_000);
    assert.ok(!('repeatCount' in params) && !('repeatDelayMs' in params));
  }
  assert.equal(gesture('Scroll', { yDistance: -100 })[0].params.speed, 800, 'the speed Chrome uses by itself is enough');
  for (const scaleFactor of [0.1, 10]) assert.ok(gesture('Pinch', { scaleFactor, relativeSpeed: 1 })[0].params.relativeSpeed as number > 3000);

  for (const [name, params] of [
    ['Tap', { duration: 60_000 }], ['Tap', { tapCount: 1e9 }], ['Tap', { tapCount: 0 }], ['Tap', { duration: 'long' }], ['Tap', { x: undefined }],
    ['Scroll', { yDistance: -100, speed: 0 }], ['Scroll', { yDistance: -100, speed: -5 }], ['Scroll', { yDistance: Infinity }], ['Scroll', { yDistance: -9, preventFling: false }], ['Scroll', { repeatCount: 1e6 }],
    ['Pinch', {}], ['Pinch', { scaleFactor: 0 }],
  ] as const) assert.throws(() => gesture(name, params), /BAD_REQUEST|must be|not supported/, `${name} ${JSON.stringify(params)}`);
});

/** A FrameInput on a top document whose answers `reply` gives. */
async function onTop(t: TestContext, reply: (message: { type: string }) => unknown) {
  const { FrameInput } = await import('../../extension/src/background/frame-input.ts');
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  const asked: string[] = [];
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: { tabs: { sendMessage: async (_tab: number, message: { type: string }) => { asked.push(message.type); return reply(message); } } } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'chrome', previous);
    else Reflect.deleteProperty(globalThis, 'chrome');
  });
  const routing = new FrameInput(9, { overlayContexts: () => [], childSessions: () => [], send: async () => { throw new Error('not expected'); } }, 'typing-burst');
  return { routing, asked, route: { target: { frameId: 0 }, owners: [] } };
}

test('a typing step whose focus moved gets no permit, and says so', async (t) => {
  const { routing } = await onTop(t, (m) => (m.type === 'overtake:route-input' ? 'focus-moved' : 'ack'));
  await assert.rejects(routing.arm({ focus: true }, { types: ['keydown'] }, { typing: { kind: 'text', bound: true } }), (e: Error & { data?: { focusMoved?: boolean } }) => e.data?.focusMoved === true);
});

test('what a typing step led to comes with the revocation of its permit', async (t) => {
  const evidence = { outcome: 'landed', bound: true, away: false, reached: true, fields: 1 };
  const { routing } = await onTop(t, (m) => (m.type === 'overtake:permit' ? { reply: 'ack', typing: evidence } : 'ack'));
  await routing.arm({ focus: true }, { types: ['keydown'] }, { typing: { kind: 'text' } });
  assert.equal(await routing.clear(), undefined);
  assert.deepEqual(routing.typed, evidence);
});

test('the wait before and after a clearing key ends as soon as the person takes over', async (t) => {
  // The page never draws a frame, and the old text never goes.
  const { routing, asked, route } = await onTop(t, () => false);
  const stop = new Error('USER_IN_CONTROL');
  for (const wait of ['settleSelection', 'cleared'] as const) {
    asked.length = 0;
    let checks = 0;
    await assert.rejects(routing[wait](route, () => { if (++checks === 2) throw stop; }), stop);
    assert.equal(asked.length, 2, `${wait}: nothing is asked after the take-over`);
  }
});

test('a clear is confirmed only by the document, within a bound', async (t) => {
  let gone = false;
  const { routing, route } = await onTop(t, (m) => m.type === 'overtake:cleared' && gone);
  assert.equal(await routing.cleared(route, () => {}), false);
  setTimeout(() => { gone = true; }, 60);
  assert.equal(await routing.cleared(route, () => {}), true, 'an editor that needs a moment');
});

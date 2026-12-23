// Chrome can stall for over a second, and can lose its reply to a pointer move: what the routing
// of agent input does then.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { FrameInput, type FrameRoute } from '../../extension/src/background/frame-input.ts';

const never = () => new Promise<never>(() => {});
const POINT = { points: [{ x: 5, y: 8 }] };
const PRESS = { types: ['mousedown'] };

async function settle() {
  for (let i = 0; i < 10; i++) await new Promise<void>((resolve) => setImmediate(resolve));
}

/** Let pending promise callbacks run, then move the mocked clock on. */
async function advance(t: TestContext, ms: number) {
  await settle();
  t.mock.timers.tick(ms);
  await settle();
}

/** FrameInput for a page with one iframe under the point. `stall`: the CDP command (or, for
 *  Runtime.evaluate, what its expression contains) that Chrome answers only after `ms`. */
function routing(t: TestContext, stall?: { what: string; ms: number }, frame: (type: string) => Promise<unknown> = async () => 'ack', passed: unknown = false) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const messages: { type: string; documentId?: string }[] = [];
  const commands: string[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: { tabs: {
    sendMessage: async (_tabId: number, message: { type: string }, target: { documentId?: string }) => {
      messages.push({ type: message.type, documentId: target.documentId });
      if (target.documentId) return frame(message.type);
      if (message.type === 'overtake:same-ahead') return passed;
      return message.type === 'overtake:route-input' ? { ownerKey: 'owner', location: POINT } : 'ack';
    },
  } } });
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, 'chrome', previous);
    else Reflect.deleteProperty(globalThis, 'chrome');
  });
  const answer = (method: string, expression: string) => {
    if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'top' } } };
    if (method === 'DOM.describeNode') return { node: { frameId: 'child' } };
    if (method === 'Runtime.evaluate') return { result: expression.includes('document-id') ? { value: 'child-document' } : { objectId: 'owner' } };
    return {};
  };
  const input = new FrameInput(7, {
    childSessions: () => [],
    overlayContexts: () => [{ id: 1, frameId: 'top', uniqueId: 'top-context' }, { id: 2, frameId: 'child', uniqueId: 'child-context' }],
    send: async <T>(_tabId: number, method: string, params: Record<string, unknown> = {}) => {
      const expression = String(params.expression ?? '');
      commands.push(expression.includes('document-id') ? 'document-id' : expression ? 'owner' : method);
      if (stall && (method === stall.what || expression.includes(stall.what))) await new Promise((r) => setTimeout(r, stall.ms));
      return answer(method, expression) as T;
    },
  }, 'burst');
  return { input, messages, commands };
}

for (const what of ['Page.getFrameTree', '__overtakeInputFrameOwner', 'DOM.describeNode', 'document-id']) {
  test(`a lookup on the way into an iframe that Chrome answers after 1.5 s does not fail the step (${what})`, async (t) => {
    const { input, commands } = routing(t, { what, ms: 1500 });
    const armed = input.arm(POINT, PRESS, { deadline: Date.now() + 45_000 });
    armed.catch(() => {});
    for (let i = 0; i < 4; i++) await advance(t, 400);
    assert.deepEqual((await armed).target, { documentId: 'child-document' });
    assert.deepEqual(commands.filter((c) => c !== 'Runtime.releaseObject'), ['Page.getFrameTree', 'owner', 'DOM.describeNode', 'document-id'], 'each lookup is sent once');
  });
}

for (const [what, name] of [['Page.getFrameTree', 'top frame'], ['__overtakeInputFrameOwner', 'frame owner'], ['DOM.describeNode', 'frame ID'], ['document-id', 'document ID']]) test(`a lookup that is never answered fails the step after about 3 s, says which, and asks for no permit in the frame (${name})`, async (t) => {
  const { input, messages } = routing(t, { what, ms: 1e9 });
  const started = Date.now();
  let error: unknown;
  void input.arm(POINT, PRESS, { deadline: Date.now() + 45_000 }).catch((e) => { error = e; });
  for (let i = 0; i < 12 && !error; i++) await advance(t, 400);
  assert.match(String(error), new RegExp(`Could not acknowledge input.*Chrome did not tell the ${name} in time`));
  assert.ok(Date.now() - started >= 3000 && Date.now() - started <= 3400, `gave up after ${Date.now() - started} ms`);
  assert.deepEqual(messages.filter((m) => m.documentId), []);
});

test('a lookup is not waited for past the deadline, nor long for a cleanup release', async (t) => {
  const { input } = routing(t, { what: 'document-id', ms: 1e9 });
  for (const [permit, deadline, most] of [[PRESS, 1000, 1200], [{ types: ['mouseup'], cleanup: true }, undefined, 400]] as const) {
    const started = Date.now();
    let error: unknown;
    void input.arm(POINT, { ...permit, types: [...permit.types] }, deadline ? { deadline: started + deadline } : {}).catch((e) => { error = e; });
    for (let i = 0; i < 20 && !error; i++) await advance(t, 200);
    assert.match(String(error), /Could not acknowledge input/);
    assert.ok(Date.now() - started <= most, `gave up after ${Date.now() - started} ms`);
  }
});

test('a person who takes over while a lookup stalls: no permit is asked for in the frame', async (t) => {
  const { input, messages } = routing(t, { what: 'document-id', ms: 1500 });
  let taken = false;
  let error: unknown;
  void input.arm(POINT, PRESS, { deadline: Date.now() + 45_000, check: () => { if (taken) throw new Error('USER_IN_CONTROL'); } }).catch((e) => { error = e; });
  await advance(t, 400);
  taken = true;
  for (let i = 0; i < 4; i++) await advance(t, 400);
  assert.match(String(error), /USER_IN_CONTROL/);
  assert.deepEqual(messages.filter((m) => m.documentId), []);
});

const ROUTE: FrameRoute = { target: { documentId: 'child-document' }, owners: ['owner'] };

/** How the wait for a move's reply ends within 20 s, and after how long. */
async function moveOutcome(t: TestContext, frame: () => Promise<unknown>, replyAfter?: number, refused?: Error, check?: () => void, passed?: unknown) {
  const { input, messages } = routing(t, undefined, frame, passed);
  const started = Date.now();
  let outcome: string | undefined;
  const reply = replyAfter === undefined ? never() : new Promise((r, reject) => setTimeout(() => refused ? reject(refused) : r({}), replyAfter));
  void input.moveAnswered(ROUTE, reply, started + 45_000, check).then(() => { outcome = 'goes on'; }, (e) => { outcome = String(e); });
  for (let i = 0; i < 200 && !outcome; i++) await advance(t, 100);
  return { outcome, ms: Date.now() - started, asked: messages.map((m) => m.type) };
}

test('a move Chrome never replies to: the burst goes on once its document says that its target is still there', async (t) => {
  const r = await moveOutcome(t, async () => true);
  assert.equal(r.outcome, 'goes on');
  assert.ok(r.ms >= 3000 && r.ms <= 3200, `after ${r.ms} ms`);
  assert.deepEqual(r.asked, ['overtake:same-target']);
});

test('a move Chrome never replies to, with another element at its point now, fails the burst', async (t) => {
  const r = await moveOutcome(t, async () => false);
  assert.match(r.outcome!, /Could not acknowledge input.*what was under the pointer changed/);
  assert.ok(r.ms <= 3200, `after ${r.ms} ms`);
});

test('a move that Chrome refuses while the document is asked fails the burst with that error', async (t) => {
  const r = await moveOutcome(t, () => new Promise((resolve) => setTimeout(() => resolve(true), 200)), 3100, new Error('refused by Chrome'));
  assert.match(r.outcome!, /refused by Chrome/);
});

test('a person who takes over while the document is asked: that is what the burst ends with', async (t) => {
  const r = await moveOutcome(t, async () => false, undefined, undefined, () => { throw new Error('USER_IN_CONTROL'); });
  assert.match(r.outcome!, /USER_IN_CONTROL/);
});

test('a move whose document is busy is waited for, and its late reply counts', async (t) => {
  const r = await moveOutcome(t, never, 8000);
  assert.equal(r.outcome, 'goes on');
  assert.ok(r.ms >= 8000 && r.ms <= 8200, `after ${r.ms} ms`);
});

test('a move whose document was replaced before Chrome replied fails the burst', async (t) => {
  const r = await moveOutcome(t, async () => { throw new Error('No document with that id'); });
  assert.match(r.outcome!, /Could not acknowledge input.*replaced while the pointer moved over it/);
  assert.ok(r.ms <= 3200, `after ${r.ms} ms`);
});

for (const [what, frame] of [['changed', async () => false], ['was replaced', async () => { throw new Error('No document with that id'); }]] as const) {
  test(`what a move only passed over ${what}, and the target is still there: the burst goes on`, async (t) => {
    const r = await moveOutcome(t, frame, undefined, undefined, undefined, true);
    assert.equal(r.outcome, 'goes on');
    assert.ok(r.ms <= 3200, `after ${r.ms} ms`);
    assert.deepEqual(r.asked, ['overtake:same-target', 'overtake:same-ahead']);
  });
}

test('a person who takes over while the top document is asked about the target: that is what the burst ends with', async (t) => {
  let checks = 0;
  const r = await moveOutcome(t, async () => false, undefined, undefined, () => { if (++checks > 1) throw new Error('USER_IN_CONTROL'); }, true);
  assert.match(r.outcome!, /USER_IN_CONTROL/);
});

test('only the top document is told the point an action is for', async (t) => {
  const { input } = routing(t);
  const asked: { ahead?: unknown }[] = [];
  const { sendMessage } = chrome.tabs;
  chrome.tabs.sendMessage = ((tabId: number, message: { type: string; ahead?: unknown }, target: object) => {
    if (message.type === 'overtake:route-input') asked.push({ ahead: message.ahead });
    return (sendMessage as (...a: unknown[]) => unknown)(tabId, message, target);
  }) as typeof sendMessage;
  await input.arm(POINT, PRESS, { ahead: { x: 50, y: 80 }, deadline: Date.now() + 45_000 });
  assert.deepEqual(asked, [{ ahead: { x: 50, y: 80 } }, { ahead: undefined }]);
});

/** How the wait for the pointer before a press ends. `here`: the destination's answers, in turn (the
 *  last one stays); `anywhere`: what it, and the page around it, say about moves anywhere. */
async function reach(t: TestContext, here: unknown[], anywhere: { frame: boolean; page: boolean } = { frame: false, page: false }, check: () => void = () => {}) {
  const { input } = routing(t);
  const api = (globalThis as unknown as { chrome: { tabs: Record<string, unknown>; webNavigation?: unknown } }).chrome;
  api.webNavigation = { getAllFrames: async () => [{ frameId: 0 }] };
  api.tabs.sendMessage = async (_tab: number, m: { anywhere?: true }, target: { documentId?: string }) => {
    if (m.anywhere) return target.documentId ? anywhere.frame : anywhere.page;
    await new Promise((r) => setTimeout(r, 60));
    return here.length > 1 ? here.shift() : here[0];
  };
  let again = 0;
  let outcome: string | undefined;
  const started = Date.now();
  void input.pointerReached(ROUTE, started, started + 45_000, async () => { again++; }, check).then(() => { outcome = 'goes on'; }, (e) => { outcome = String(e); });
  for (let i = 0; i < 200 && !outcome; i++) await advance(t, 20);
  return { outcome, again, ms: Date.now() - started };
}

test('a press into a frame waits until the pointer gets there, with the move sent again', async (t) => {
  assert.deepEqual(await reach(t, [false, false, true]).then(({ outcome, again }) => ({ outcome, again })), { outcome: 'goes on', again: 2 });
});

test('a pointer that is in the frame already, or a frame that does not answer, costs no further move', async (t) => {
  assert.equal((await reach(t, [true])).again, 0);
  t.mock.timers.reset();
  assert.equal((await reach(t, [undefined])).outcome, 'goes on');
});

test('a press into a frame that the pointer never reaches fails when the page around it gets the moves', async (t) => {
  const r = await reach(t, [false], { frame: false, page: true });
  assert.match(r.outcome!, /Could not acknowledge input.*the pointer does not reach it/);
  assert.ok(r.ms >= 1000 && r.ms <= 1300, `after ${r.ms} ms`);
});

test('a press goes out to be judged as ever when no document gets moves, or the frame gets them elsewhere', async (t) => {
  assert.equal((await reach(t, [false])).outcome, 'goes on');
  t.mock.timers.reset();
  assert.equal((await reach(t, [false], { frame: true, page: true })).outcome, 'goes on');
});

test('a person who takes over while the pointer is on its way ends the wait', async (t) => {
  let asked = 0;
  const r = await reach(t, [false], undefined, () => { if (++asked > 2) throw new Error('USER_IN_CONTROL'); });
  assert.match(r.outcome!, /USER_IN_CONTROL/);
  assert.equal(r.again, 1);
});

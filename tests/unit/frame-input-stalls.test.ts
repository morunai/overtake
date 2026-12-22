// Chrome can stall for over a second: what the routing of agent input does then.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { FrameInput } from '../../extension/src/background/frame-input.ts';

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
function routing(t: TestContext, stall?: { what: string; ms: number }, frame: (type: string) => Promise<unknown> = async () => 'ack') {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'] });
  const messages: { type: string; documentId?: string }[] = [];
  const commands: string[] = [];
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'chrome');
  Object.defineProperty(globalThis, 'chrome', { configurable: true, value: { tabs: {
    sendMessage: async (_tabId: number, message: { type: string }, target: { documentId?: string }) => {
      messages.push({ type: message.type, documentId: target.documentId });
      if (target.documentId) return frame(message.type);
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

test('a lookup that is never answered fails the step after about 3 s, says which, and asks for no permit in the frame', async (t) => {
  const { input, messages } = routing(t, { what: 'document-id', ms: 1e9 });
  const started = Date.now();
  let error: unknown;
  void input.arm(POINT, PRESS, { deadline: Date.now() + 45_000 }).catch((e) => { error = e; });
  for (let i = 0; i < 12 && !error; i++) await advance(t, 400);
  assert.match(String(error), /Could not acknowledge input.*no answer to Runtime\.evaluate in time/);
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

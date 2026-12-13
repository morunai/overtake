// When input runs out of time, the answer must match what reached the page: TIMEOUT only when
// nothing was dispatched, and never "expired before dispatch" after a step went out, or an
// agent retries and clicks twice. The races are made deterministic by wrapping
// chrome.debugger.sendCommand in the extension's service worker.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { readFileSync } from 'node:fs';
import { BrokerClient } from '../../mcp/broker-client.ts';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let client: BrokerClient;
let sw: string; // harness session on the extension's service worker

const code = (e: unknown) => (e as { code?: string }).code;

before(async () => {
  await h.start();
  A = await h.agent('input-deadline');
  client = new BrokerClient({
    agentName: 'input deadline raw',
    socketPath: join(h.home, 'run', 'broker.sock'),
    token: readFileSync(join(h.home, 'token'), 'utf8').trim(),
  });
  const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
  const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  assert.ok(worker);
  ({ sessionId: sw } = await h.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: worker.targetId, flatten: true }));
});
after(async () => {
  client?.close();
  await h.stop();
});

/** Wrap sendCommand for one tab. `hook` is the body of an async function of (args, send). */
async function hookCommands(tabId: number, hook: string) {
  await h.eval(sw, `(() => {
    const send = chrome.debugger.sendCommand;
    globalThis.hooked = { restore: () => { chrome.debugger.sendCommand = send; }, sent: [] };
    chrome.debugger.sendCommand = async (...args) => {
      if (args[0].tabId !== ${tabId}) return send.apply(chrome.debugger, args);
      if (args[1].startsWith('Input.dispatch')) hooked.sent.push(args[2].type);
      return (async (args, send) => { ${hook} })(args, (...a) => send.apply(chrome.debugger, a));
    };
  })()`);
}

async function unhook() {
  await h.eval(sw, `(() => { if (!globalThis.hooked) return; hooked.restore(); hooked.done?.(); delete globalThis.hooked; Date.now = globalThis.realNow ?? Date.now; })()`);
}

/** Wait until the Space's tab shows the test page. */
async function loaded(tabId: number, part: string) {
  for (let i = 0; i < 100; i++) {
    const r = await client.request<{ result: { value?: boolean } }>('cdp', {
      tabId, method: 'Runtime.evaluate', params: { expression: `location.href.includes(${JSON.stringify(part)}) && document.readyState === 'complete'`, returnByValue: true },
    }).catch(() => null);
    if (r?.result.value) return;
    await sleep(50);
  }
  assert.fail(`the tab did not load ${part}`);
}

async function waitFor(expression: string, what: string) {
  for (let i = 0; i < 200; i++) {
    if (await h.eval(sw, expression)) return;
    await sleep(10);
  }
  assert.fail(`timed out waiting for ${what}`);
}

test('a press whose reply comes after the deadline is reported as dispatched, not as TIMEOUT', async () => {
  const { spaceId, tabs: [{ tabId }] } = await client.request<{ spaceId: number; tabs: { tabId: number }[] }>(
    'spaces.create', { name: 'late reply', url: `${SITE}/?late-reply=1` },
  );
  try {
    await loaded(tabId, 'late-reply=1');
    await client.request('cdp', { tabId, method: 'Runtime.evaluate', params: { expression: `window.downs = 0; addEventListener('mousedown', () => downs++, true); 1` } });
    // Chrome takes the press, but its reply is held past the command's deadline (a page
    // whose handlers keep the renderer busy, or a slow window, does the same).
    await hookCommands(tabId, `
      if (args[1] === 'Input.dispatchMouseEvent' && args[2].type === 'mousePressed') {
        const result = await send(...args);
        await new Promise((resolve) => { hooked.done = resolve; });
        return result;
      }
      return send(...args);`);
    const pending = client.request('cdp', {
      tabId, method: 'Input.dispatchMouseEvent',
      params: { type: 'mousePressed', x: 240, y: 220, button: 'left', clickCount: 1 }, deadlineMs: 1000,
    });
    void pending.catch(() => {});
    await waitFor('!!hooked.done', 'the press to be sent');
    const human = await h.humanSession('late-reply=1');
    assert.equal(await h.eval(human, 'window.downs'), 1, 'the press reached the page');
    await assert.rejects(pending, (e: Error) => {
      assert.equal(code(e), 'INPUT_INTERRUPTED', e.message);
      assert.match(e.message, /input step had been dispatched/);
      assert.doesNotMatch(e.message, /before dispatch/);
      return true;
    });
  } finally {
    await unhook();
    await client.request('spaces.close', { spaceId }).catch(() => {});
  }
});

test('a timed-out input sends nothing, even when the worker clock lags the timer that answered', async () => {
  const { spaceId, tabs: [{ tabId }] } = await client.request<{ spaceId: number; tabs: { tabId: number }[] }>(
    'spaces.create', { name: 'lagging clock', url: `${SITE}/?lagging-clock=1` },
  );
  try {
    await loaded(tabId, 'lagging-clock=1');
    // Hold the gate opening just before the press until the agent was told TIMEOUT.
    await hookCommands(tabId, `
      if (args[1] === 'Input.setIgnoreInputEvents' && !args[2].ignore && !hooked.done) {
        await new Promise((resolve) => { hooked.done = resolve; });
      }
      return send(...args);`);
    const pending = client.request('cdp', {
      tabId, method: 'Input.dispatchMouseEvent',
      params: { type: 'mousePressed', x: 240, y: 220, button: 'left', clickCount: 1 }, deadlineMs: 1000,
    });
    void pending.catch(() => {});
    await waitFor('!!hooked.done', 'the gate command to be held');
    await assert.rejects(pending, (e: Error) => code(e) === 'TIMEOUT');
    // The timer can fire while Date.now() is still short of the deadline (it may run a
    // millisecond early, and the wall clock can be set back). Make that lag certain.
    await h.eval(sw, `(() => { globalThis.realNow = Date.now; const lag = 60_000; Date.now = () => realNow() - lag; hooked.done(); })()`);
    await sleep(200);
    assert.deepEqual(await h.eval(sw, 'hooked.sent'), [], 'no input after the agent was told TIMEOUT');
  } finally {
    await unhook();
    await client.request('spaces.close', { spaceId }).catch(() => {});
  }
});

test('a click whose release ends the debugger session reports the click, not "expired before dispatch"', async () => {
  const { tabId } = await A.call('spaces_create', { name: 'session ends', url: `${SITE}/?session-ends=1` });
  try {
    await A.call('browser_wait', { tabId, selector: '#btn' });
    const human = await h.humanSession('session-ends=1');
    // Chrome drops the extension's debugger session right after the release went through,
    // the way it does when a click's page reaction loads a page it may not debug.
    await hookCommands(tabId, `
      const result = await send(...args);
      if (args[1] === 'Input.dispatchMouseEvent' && args[2].type === 'mouseReleased') {
        await new Promise((resolve) => { hooked.done = resolve; });
        const detached = new Promise((resolve) => chrome.debugger.onDetach.addListener(function seen(source) {
          if (source.tabId === args[0].tabId) { chrome.debugger.onDetach.removeListener(seen); resolve(); }
        }));
        await chrome.tabs.update(args[0].tabId, { url: 'chrome://version/' });
        await detached;
      }
      return result;`);
    const clicked = A.call('browser_click', { tabId, target: '#btn' });
    void clicked.catch(() => {});
    await waitFor('!!hooked.done', 'the release to be sent');
    assert.equal(await h.eval(human, `document.getElementById('count').dataset.count`), '1', 'the click reached the page');
    await h.eval(sw, 'hooked.done()');
    const outcome = await clicked.then(() => null, (e: Error) => e);
    assert.ok(!outcome || (code(outcome) !== 'TIMEOUT' && !/before dispatch/.test(outcome.message)),
      `the click was dispatched, but the agent was told: ${outcome?.message}`);
    assert.deepEqual(await h.eval(sw, 'hooked.sent'), ['mouseMoved', 'mousePressed', 'mouseReleased']);
  } finally {
    await unhook();
    const { spaces } = await A.call('spaces_list');
    for (const s of spaces) await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
  }
});

/** Hold back the answers to the extension's permit requests (route-input). `hold` is the body of
 *  a function of the request's number that returns how long to hold its answer, or -1 for never. */
async function holdPermitAnswers(hold: string) {
  await h.eval(sw, `(() => {
    const sendMessage = chrome.tabs.sendMessage;
    globalThis.permits = { asked: 0, restore: () => { chrome.tabs.sendMessage = sendMessage; } };
    chrome.tabs.sendMessage = (...args) => {
      const answer = sendMessage.apply(chrome.tabs, args);
      if (args[1]?.type !== 'overtake:route-input') return answer;
      const ms = ((n) => { ${hold} })(permits.asked++);
      if (ms < 0) return new Promise(() => {});
      return answer.then((reply) => new Promise((resolve) => setTimeout(() => resolve(reply), ms)));
    };
  })()`);
}

test('a frame that acknowledges a permit late, as when Chrome stalls, still gets the click', async () => {
  const { tabId } = await A.call('spaces_create', { name: 'late ack', url: `${SITE}/?late-ack=1` });
  try {
    await A.call('browser_wait', { tabId, selector: '#btn' });
    const human = await h.humanSession('late-ack=1');
    await hookCommands(tabId, 'return send(...args);');
    // The first answer comes after 900 ms, past the 400 ms a frame has to answer.
    await holdPermitAnswers('return n === 0 ? 900 : 0;');
    await A.call('browser_click', { tabId, target: '#btn' });
    assert.equal(await h.eval(human, `document.getElementById('count').dataset.count`), '1');
    assert.deepEqual(await h.eval(sw, 'hooked.sent'), ['mouseMoved', 'mousePressed', 'mouseReleased']);
    assert.ok(await h.eval<number>(sw, 'permits.asked') >= 4, 'the late permit was asked for again');
  } finally {
    await h.eval(sw, 'permits?.restore()');
    await unhook();
    const { spaces } = await A.call('spaces_list');
    for (const s of spaces) await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
  }
});

test('a frame that never acknowledges fails the action within the bound and nothing is dispatched', async () => {
  const { tabId } = await A.call('spaces_create', { name: 'no ack', url: `${SITE}/?no-ack=1` });
  try {
    await A.call('browser_wait', { tabId, selector: '#btn' });
    const human = await h.humanSession('no-ack=1');
    await hookCommands(tabId, 'return send(...args);');
    await holdPermitAnswers('return -1;');
    const started = Date.now();
    await assert.rejects(A.call('browser_click', { tabId, target: '#btn' }), (e: Error) => {
      assert.equal(code(e), 'ELEMENT_NOT_ACTIONABLE', e.message);
      assert.match(e.message, /Could not acknowledge input/);
      assert.doesNotMatch(e.message, /had been dispatched/);
      return true;
    });
    const took = Date.now() - started;
    assert.ok(took >= 3000 && took < 6000, `gave up after ${took} ms`);
    assert.deepEqual(await h.eval(sw, 'hooked.sent'), [], 'no input step was dispatched');
    assert.equal(await h.eval(human, `document.getElementById('count').dataset.count`), '0');
  } finally {
    await h.eval(sw, 'permits?.restore()');
    await unhook();
    const { spaces } = await A.call('spaces_list');
    for (const s of spaces) await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
  }
});

test('a step is not dispatched when its permit runs out while the gate opens', async () => {
  const { tabId } = await A.call('spaces_create', { name: 'slow gate', url: `${SITE}/?slow-gate=1` });
  try {
    await A.call('browser_wait', { tabId, selector: '#btn' });
    const human = await h.humanSession('slow-gate=1');
    // Opening the gate for the press takes 1.6 s, as when Chrome stalls: by then the permit the
    // page acknowledged has run out, and the press would be blocked by the shield.
    await hookCommands(tabId, `
      if (args[1] === 'Input.setIgnoreInputEvents' && !args[2].ignore && hooked.sent.includes('mouseMoved') && !hooked.slowed) {
        hooked.slowed = true;
        await new Promise((resolve) => setTimeout(resolve, 1600));
      }
      return send(...args);`);
    await assert.rejects(A.call('browser_click', { tabId, target: '#btn' }), (e: Error) => {
      assert.match(e.message, /Could not acknowledge input/);
      return true;
    });
    assert.deepEqual(await h.eval(sw, 'hooked.sent'), ['mouseMoved'], 'the press was not sent with an expired permit');
    assert.equal(await h.eval(human, `document.getElementById('count').dataset.count`), '0');
  } finally {
    await unhook();
    const { spaces } = await A.call('spaces_list');
    for (const s of spaces) await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
  }
});


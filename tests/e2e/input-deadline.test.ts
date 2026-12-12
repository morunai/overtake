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

test('input that completed is not reported as interrupted when only restoring the gate runs over', async () => {
  const { spaceId, tabs: [{ tabId }] } = await client.request<{ spaceId: number; tabs: { tabId: number }[] }>(
    'spaces.create', { name: 'slow cleanup', url: `${SITE}/?slow-cleanup=1` },
  );
  try {
    await loaded(tabId, 'slow-cleanup=1');
    // The press goes through and Chrome confirms it at once. Closing Chrome's input gate
    // again after it is held past the deadline: only cleanup is late.
    await hookCommands(tabId, `
      if (args[1] === 'Input.setIgnoreInputEvents' && args[2].ignore && hooked.sent.includes('mousePressed') && !hooked.done) {
        await new Promise((resolve) => { hooked.done = resolve; });
      }
      return send(...args);`);
    const t0 = Date.now();
    const pending = client.request('cdp', {
      tabId, method: 'Input.dispatchMouseEvent',
      params: { type: 'mousePressed', x: 240, y: 220, button: 'left', clickCount: 1 }, deadlineMs: 1000,
    });
    void pending.catch(() => {});
    await waitFor('!!hooked.done', 'cleanup to be held');
    const outcome = await pending.then((value) => ({ value }), (e: Error) => ({ error: e }));
    assert.ok(!('error' in outcome), `the press completed, but the agent was told: ${'error' in outcome ? `${code(outcome.error)}: ${outcome.error.message}` : ''}`);
    assert.deepEqual(outcome.value, {}, 'the same answer as an input call that finishes');
    assert.ok(Date.now() - t0 < 5000, 'answered by the command deadline, not after the held cleanup');
    assert.deepEqual(await h.eval(sw, 'hooked.sent'), ['mousePressed']);
  } finally {
    await unhook();
    await client.request('spaces.close', { spaceId }).catch(() => {});
  }
});

test('a pointer drag whose release ends the debugger session reports the drag, not an interruption', async () => {
  const { tabId } = await A.call('spaces_create', { name: 'drag session ends', url: `${SITE}/?drag-session-ends=1` });
  try {
    await A.call('browser_wait', { tabId, selector: '#btn' });
    // A pointer-event drag: no draggable element, so no native drag starts and the native
    // drag events Engine.drag() appends after the release are skipped.
    await A.call('browser_evaluate', { tabId, expression: `(() => {
      for (const [id, top] of [['from', 300], ['to', 300]]) {
        const d = document.createElement('div'); d.id = id;
        d.style.cssText = 'position:fixed;top:' + top + 'px;left:' + (id === 'from' ? 40 : 400) + 'px;width:80px;height:80px;background:#ccd';
        document.body.append(d);
      }
      window.drag = { down: 0, up: 0 };
      addEventListener('pointerdown', () => drag.down++, true);
      addEventListener('pointerup', () => drag.up++, true);
      return 1;
    })()` });
    const human = await h.humanSession('drag-session-ends=1');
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
    const dragged = A.call('browser_drag', { tabId, from: '#from', to: '#to' });
    void dragged.catch(() => {});
    await waitFor('!!hooked.done', 'the release to be sent');
    assert.deepEqual(await h.eval(human, 'window.drag'), { down: 1, up: 1 }, 'the drag reached the page');
    await h.eval(sw, 'hooked.done()');
    const outcome = await dragged.then(() => null, (e: Error) => e);
    assert.ok(!outcome || !['INPUT_INTERRUPTED', 'TIMEOUT'].includes(code(outcome)!),
      `the drag completed, but the agent was told: ${outcome?.message}`);
    const sent: string[] = await h.eval(sw, 'hooked.sent');
    assert.equal(sent.at(-1), 'mouseReleased', 'no native drag event after the pointer release');
  } finally {
    await unhook();
    const { spaces } = await A.call('spaces_list');
    for (const s of spaces) await A.call('spaces_close', { spaceId: s.spaceId }).catch(() => {});
  }
});

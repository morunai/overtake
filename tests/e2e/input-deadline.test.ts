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
    globalThis.hooked = { restore: () => { chrome.debugger.sendCommand = send; }, sent: [], commands: [] };
    chrome.debugger.sendCommand = async (...args) => {
      if (args[0].tabId !== ${tabId}) return send.apply(chrome.debugger, args);
      if (args[1].startsWith('Input.dispatch')) hooked.sent.push(args[2].type);
      hooked.commands.push(args[1] === 'Input.setInterceptDrags' ? args[1] + ':' + args[2].enabled
        : args[1] === 'Input.setIgnoreInputEvents' ? args[1] + ':' + args[2].ignore : args[1]);
      hooked.lastAt = performance.now();
      return (async (args, send) => { ${hook} })(args, (...a) => send.apply(chrome.debugger, a));
    };
  })()`);
}

interface Teardown { resumed?: boolean; ended?: boolean; sent?: string[] }

/** Undo the hooks. Held work is let go first, while the timers and the command log still work:
 *  a held native-drag wait is resumed and its burst given time to end (it turns interception
 *  off last). Errors are returned by the worker and thrown here, since a failed evaluation
 *  would otherwise go unseen. Safe to call twice. */
async function unhook(): Promise<Teardown> {
  const r = await h.eval<Teardown & { error?: string }>(sw, `(async () => {
    try {
      const out = {};
      if (globalThis.hooked) {
        hooked.done?.(); hooked.go?.();
        if (hooked.resumeWait && !hooked.resumed) {
          hooked.resumeWait();
          out.resumed = true;
          // The burst's end turns interception off, cancels a late native drag (opening and
          // closing the gate for it), and gives the gate back last: ended once the last command
          // is that, after interception went off, and no command followed for a while.
          const ended = () => {
            const off = hooked.commands.lastIndexOf('Input.setInterceptDrags:false');
            return off >= 0 && hooked.commands.at(-1) === 'Input.setIgnoreInputEvents:false'
              && hooked.commands.length - 1 > off && performance.now() - hooked.lastAt > 300;
          };
          for (let i = 0; i < 100 && !ended(); i++) await new Promise((r) => hooked.realSetTimeout(r, 20));
          out.ended = ended();
        }
        out.sent = hooked.sent;
        hooked.restoreTimers?.();
        hooked.restore();
        delete globalThis.hooked;
      }
      if (globalThis.realNow) { Date.now = realNow; delete globalThis.realNow; }
      return out;
    } catch (e) {
      return { error: String(e && e.stack || e) };
    }
  })()`);
  if (r?.error) throw new Error(`hook teardown failed: ${r.error}`);
  return r ?? {};
}

/** Take control of the worker's timers once hookCommands ran: the 45 s timer of the next gated
 *  command is captured (it still runs too), so the test fires it at a chosen moment with
 *  hooked.fire(). Once hooked.holdWait is set, the next 15 ms timer (the wait for a late native
 *  drag) is held until hooked.resumeWait(). */
async function hookTimers() {
  await h.eval(sw, `(() => {
    const real = setTimeout;
    hooked.realSetTimeout = (fn, ms) => real(fn, ms); // setTimeout must not be called as a method
    hooked.restoreTimers = () => { globalThis.setTimeout = real; };
    hooked.timers = [];
    hooked.fire = () => hooked.timers.at(-1)();
    globalThis.setTimeout = (fn, ms, ...rest) => {
      if (ms === 45000) hooked.timers.push(fn);
      if (ms === 15 && hooked.holdWait && !hooked.waitHeld) {
        hooked.waitHeld = true;
        hooked.resumeWait = () => { hooked.resumed = true; real(fn, 0); };
        return 0;
      }
      return real(fn, ms, ...rest);
    };
  })()`);
}

/** Steps shaped like Engine.drag(): press, pointer moves and release, then the native tail. */
function dragSteps(from: { x: number; y: number }, to: { x: number; y: number }) {
  const n = 6;
  const at = (i: number) => ({ x: from.x + ((to.x - from.x) * i) / n, y: from.y + ((to.y - from.y) * i) / n });
  return [
    { method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', ...from, button: 'none' } },
    { method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', ...from, button: 'left', clickCount: 1, buttons: 1 }, delayMs: 40 },
    ...Array.from({ length: n }, (_, k) => ({ method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', ...at(k + 1), button: 'left', buttons: 1 }, delayMs: 36, drag: 'pointer' })),
    { method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', ...to, button: 'left', clickCount: 1 }, delayMs: 40, drag: 'pointer' },
    { method: 'Input.dispatchDragEvent', params: { type: 'dragEnter', ...at(1) }, drag: 'native' },
    ...Array.from({ length: n - 1 }, (_, k) => ({ method: 'Input.dispatchDragEvent', params: { type: 'dragOver', ...at(k + 2) }, delayMs: 18, drag: 'native' })),
    { method: 'Input.dispatchDragEvent', params: { type: 'drop', ...to }, delayMs: 40, drag: 'native' },
  ];
}

/** Two boxes on the page, the first optionally draggable (a native HTML5 drag source). */
async function boxes(tabId: number, draggable: boolean) {
  await client.request('cdp', { tabId, method: 'Runtime.evaluate', params: { expression: `(() => {
    for (const [id, left] of [['from', 40], ['to', 400]]) {
      const d = document.createElement('div'); d.id = id; d.textContent = id;
      if (id === 'from' && ${draggable}) d.draggable = true;
      d.style.cssText = 'position:fixed;top:300px;left:' + left + 'px;width:80px;height:80px;background:#ccd';
      document.body.append(d);
    }
    document.getElementById('to').addEventListener('dragover', (e) => e.preventDefault());
    return 1;
  })()` } });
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

/** Wait until the hook reached its point. CI runners can take seconds for a whole action; if
 *  the action ends first, fail with what it answered instead of a bare timeout. */
async function waitFor(expression: string, what: string, action: Promise<unknown>) {
  let ended: string | undefined;
  action.then((v) => { ended = `it answered ${JSON.stringify(v)}`; }, (e: Error) => { ended = `it failed: ${code(e)}: ${e.message}`; });
  for (const until = Date.now() + 10_000; Date.now() < until;) {
    if (await h.eval(sw, expression)) return;
    if (ended) assert.fail(`the action ended before ${what}: ${ended}`);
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
    // The command's own deadline timer is captured, and fired once the press is out and its
    // reply is held: no real time decides whether the press goes out first.
    await hookTimers();
    const pending = client.request('cdp', {
      tabId, method: 'Input.dispatchMouseEvent',
      params: { type: 'mousePressed', x: 240, y: 220, button: 'left', clickCount: 1 },
    });
    void pending.catch(() => {});
    await waitFor('!!hooked.done', 'the press to be sent', pending);
    const human = await h.humanSession('late-reply=1');
    assert.equal(await h.eval(human, 'window.downs'), 1, 'the press reached the page');
    await h.eval(sw, 'hooked.fire()');
    await assert.rejects(pending, (e: Error) => {
      assert.equal(code(e), 'INPUT_INTERRUPTED', e.message);
      assert.match(e.message, /input step had been dispatched/);
      assert.match(e.message, /It was waiting for Chrome's reply to Input\.dispatchMouseEvent \(mousePressed\)\./);
      assert.doesNotMatch(e.message, /before dispatch/);
      return true;
    });
    // Now the held reply may come.
    await h.eval(sw, 'hooked.done()');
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
    await waitFor('!!hooked.done', 'the gate command to be held', pending);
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
    await waitFor('!!hooked.done', 'the release to be sent', clicked);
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
    // The move goes through and Chrome confirms it at once. Closing Chrome's input gate again
    // after it is held past the deadline: only cleanup is late. (A move is not checked for
    // arrival in the page, so nothing but cleanup is left once Chrome confirmed it.)
    await hookCommands(tabId, `
      if (args[1] === 'Input.setIgnoreInputEvents' && args[2].ignore && hooked.sent.includes('mouseMoved') && !hooked.done) {
        await new Promise((resolve) => { hooked.done = resolve; });
      }
      return send(...args);`);
    const t0 = Date.now();
    const pending = client.request('cdp', {
      tabId, method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 240, y: 220 }, deadlineMs: 1000,
    });
    void pending.catch(() => {});
    await waitFor('!!hooked.done', 'cleanup to be held', pending);
    const outcome = await pending.then((value) => ({ value }), (e: Error) => ({ error: e }));
    assert.ok(!('error' in outcome), `the move completed, but the agent was told: ${'error' in outcome ? `${code(outcome.error)}: ${outcome.error.message}` : ''}`);
    assert.deepEqual(outcome.value, {}, 'the same answer as an input call that finishes');
    assert.ok(Date.now() - t0 < 5000, 'answered by the command deadline, not after the held cleanup');
    assert.deepEqual(await h.eval(sw, 'hooked.sent'), ['mouseMoved']);
  } finally {
    await unhook();
    await client.request('spaces.close', { spaceId }).catch(() => {});
  }
});

test('a press whose arrival in the page is not yet checked is not reported as done when the time runs out', async () => {
  const { spaceId, tabs: [{ tabId }] } = await client.request<{ spaceId: number; tabs: { tabId: number }[] }>(
    'spaces.create', { name: 'unchecked press', url: `${SITE}/?unchecked-press=1` },
  );
  try {
    await loaded(tabId, 'unchecked-press=1');
    // Chrome confirms the press, but Chrome may confirm a press it held back from the page
    // (INPUT_BLOCKED). The page's word on it comes after the gate closes again, and closing the
    // gate is held past the deadline: the timer must not answer that the press is done.
    await hookCommands(tabId, `
      if (args[1] === 'Input.setIgnoreInputEvents' && args[2].ignore && hooked.sent.includes('mousePressed') && !hooked.done) {
        await new Promise((resolve) => { hooked.done = resolve; });
      }
      return send(...args);`);
    const pending = client.request('cdp', {
      tabId, method: 'Input.dispatchMouseEvent',
      params: { type: 'mousePressed', x: 240, y: 220, button: 'left', clickCount: 1 }, deadlineMs: 1000,
    });
    void pending.catch(() => {});
    await waitFor('!!hooked.done', 'the gate to close after the press', pending);
    const outcome = await pending.then((value) => ({ value }), (e: Error) => ({ error: e }));
    assert.ok('error' in outcome, `the press was reported as done before the page confirmed it: ${JSON.stringify('value' in outcome ? outcome.value : null)}`);
    assert.equal(code(outcome.error), 'INPUT_INTERRUPTED', outcome.error.message);
    assert.match(outcome.error.message, /input step had been dispatched/);
    assert.deepEqual(await h.eval(sw, 'hooked.sent'), ['mousePressed']);
  } finally {
    await unhook();
    await client.request('spaces.close', { spaceId }).catch(() => {});
  }
});

test('a press found held back keeps its INPUT_BLOCKED answer when the cleanup after it runs over', async () => {
  const { spaceId, tabs: [{ tabId }] } = await client.request<{ spaceId: number; tabs: { tabId: number }[] }>(
    'spaces.create', { name: 'blocked then slow', url: `${SITE}/?blocked-slow=1` },
  );
  try {
    await loaded(tabId, 'blocked-slow=1');
    // Chrome answers for the press but it never reaches the page, as when a browser dialog
    // holds input back: the page says so, and the burst fails with INPUT_BLOCKED. Opening the
    // gate to release the button it may hold is then held past the deadline.
    await hookCommands(tabId, `
      if (args[1] === 'Input.dispatchMouseEvent' && args[2].type === 'mousePressed' && !hooked.dropped) {
        hooked.dropped = true;
        return {};
      }
      if (args[1] === 'Input.setIgnoreInputEvents' && !args[2].ignore && hooked.dropped && !hooked.done) {
        await new Promise((resolve) => { hooked.done = resolve; });
      }
      return send(...args);`);
    const pending = client.request('cdp', {
      tabId, method: 'Input.dispatchMouseEvent',
      params: { type: 'mousePressed', x: 240, y: 220, button: 'left', clickCount: 1 }, deadlineMs: 1000,
    });
    void pending.catch(() => {});
    await waitFor('!!hooked.done', 'the cleanup after the held-back press', pending);
    const outcome = await pending.then((value) => ({ value }), (e: Error) => ({ error: e }));
    assert.ok('error' in outcome, `a press that never reached the page was reported as done: ${JSON.stringify('value' in outcome ? outcome.value : null)}`);
    assert.equal(code(outcome.error), 'INPUT_BLOCKED', `${code(outcome.error)}: ${outcome.error.message}`);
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
    await waitFor('!!hooked.done', 'the release to be sent', dragged);
    assert.deepEqual(await h.eval(human, 'window.drag'), { down: 1, up: 1 }, 'the drag reached the page');
    await h.eval(sw, 'hooked.done()');
    const outcome = await dragged.then(() => null, (e: Error) => e);
    assert.equal(outcome, null, `the drag completed, but the agent was told: ${outcome && `${code(outcome)}: ${outcome.message}`}`);
    const sent: string[] = await h.eval(sw, 'hooked.sent');
    assert.equal(sent.at(-1), 'mouseReleased', 'no native drag event after the pointer release');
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

// A step is never sent with a permit that ran out while Chrome opened the gate. After one stall it is
// made ready again and goes out once; when Chrome stalls every time, it is not sent at all.
for (const stalls of ['once', 'every time']) test(`a step is not dispatched when its permit runs out while the gate opens (${stalls})`, async () => {
  const { tabId } = await A.call('spaces_create', { name: 'slow gate', url: `${SITE}/?slow-gate=1` });
  try {
    await A.call('browser_wait', { tabId, selector: '#btn' });
    const human = await h.humanSession('slow-gate=1');
    // Opening the gate for the press takes 1.6 s, as when Chrome stalls: by then the permit the
    // page acknowledged has run out, and the press would be blocked by the shield.
    await hookCommands(tabId, `
      if (args[1] === 'Input.setIgnoreInputEvents' && !args[2].ignore && hooked.sent.includes('mouseMoved') && !(hooked.slowed && ${stalls === 'once'})) {
        hooked.slowed = (hooked.slowed ?? 0) + 1;
        await new Promise((resolve) => setTimeout(resolve, 1600));
      }
      return send(...args);`);
    if (stalls === 'once') {
      await A.call('browser_click', { tabId, target: '#btn' });
      assert.deepEqual(await h.eval(sw, '[hooked.slowed, hooked.sent]'), [1, ['mouseMoved', 'mousePressed', 'mouseReleased']], 'each step was sent once');
      assert.equal(await h.eval(human, `document.getElementById('count').dataset.count`), '1');
      return;
    }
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

test('a refused step never counts as completed input, even when cleanup runs over', async () => {
  const { spaceId, tabs: [{ tabId }] } = await client.request<{ spaceId: number; tabs: { tabId: number }[] }>(
    'spaces.create', { name: 'refused step', url: `${SITE}/?refused-step=1` },
  );
  try {
    await loaded(tabId, 'refused-step=1');
    // Chrome refuses the press; closing the input gate after it is then held past the deadline.
    await hookCommands(tabId, `
      if (args[1] === 'Input.dispatchMouseEvent' && args[2].type === 'mousePressed') {
        hooked.refused = true;
        throw new Error('Invalid parameters (refused by the test)');
      }
      if (args[1] === 'Input.setIgnoreInputEvents' && args[2].ignore && hooked.refused && !hooked.done) {
        await new Promise((resolve) => { hooked.done = resolve; });
      }
      return send(...args);`);
    const pending = client.request('cdp', {
      tabId, method: 'Input.dispatchMouseEvent',
      params: { type: 'mousePressed', x: 240, y: 220, button: 'left', clickCount: 1 }, deadlineMs: 1000,
    });
    void pending.catch(() => {});
    await waitFor('!!hooked.done', 'cleanup after the refusal to be held', pending);
    const outcome = await pending.then((value) => ({ value }), (e: Error) => ({ error: e }));
    assert.ok('error' in outcome, `a refused press was reported as done: ${JSON.stringify('value' in outcome ? outcome.value : null)}`);
    assert.equal(code(outcome.error), 'TIMEOUT', `${code(outcome.error)}: ${outcome.error.message}`);
  } finally {
    await unhook();
    await client.request('spaces.close', { spaceId }).catch(() => {});
  }
});

test('a drag is not reported as done while it still waits for a late native drag', async () => {
  const { spaceId, tabs: [{ tabId }] } = await client.request<{ spaceId: number; tabs: { tabId: number }[] }>(
    'spaces.create', { name: 'deciding drag', url: `${SITE}/?deciding-drag=1` },
  );
  try {
    await loaded(tabId, 'deciding-drag=1');
    await boxes(tabId, false);
    // After the pointer release the burst waits for Chrome's interception event; the command's
    // timer fires during that wait.
    await hookCommands(tabId, `
      const result = await send(...args);
      if (args[1] === 'Input.dispatchMouseEvent' && args[2].type === 'mouseReleased') hooked.holdWait = true;
      return result;`);
    await hookTimers();
    const pending = client.request('input.batch', { tabId, steps: dragSteps({ x: 80, y: 340 }, { x: 440, y: 340 }) });
    void pending.catch(() => {});
    await waitFor('!!hooked.waitHeld', 'the wait for a native drag', pending);
    await h.eval(sw, 'hooked.fire()');
    const outcome = await pending.then((value) => ({ value }), (e: Error) => ({ error: e }));
    assert.ok('error' in outcome, `the drag was reported as done before its path was settled: ${JSON.stringify('value' in outcome ? outcome.value : null)}`);
    assert.equal(code(outcome.error), 'INPUT_INTERRUPTED', outcome.error.message);
    // Teardown lets the held wait go: the burst ends, and sends no input after the answer.
    const teardown = await unhook();
    assert.equal(teardown.resumed, true, 'teardown resumed the held wait');
    assert.equal(teardown.ended, true, 'the burst ran to its end');
    assert.equal(teardown.sent?.at(-1), 'mouseReleased', 'nothing after the timer answered');
  } finally {
    await unhook();
    await client.request('spaces.close', { spaceId }).catch(() => {});
  }
});

test('a native drag cancel is not counted until Chrome has it', async () => {
  const { spaceId, tabs: [{ tabId }] } = await client.request<{ spaceId: number; tabs: { tabId: number }[] }>(
    'spaces.create', { name: 'pending cancel', url: `${SITE}/?pending-cancel=1` },
  );
  try {
    await loaded(tabId, 'pending-cancel=1');
    await boxes(tabId, true);
    // The page starts a native drag. Its source is made to look like a cross-site frame, so the
    // burst replaces the first native step with a dragCancel; opening the gate for it is held
    // while the command's timer fires.
    await hookCommands(tabId, `
      if (args[1] === 'DOM.describeNode' && hooked.fakeFrame) {
        hooked.faked = true;
        return { node: { nodeName: 'IFRAME' } };
      }
      if (args[1] === 'Input.setIgnoreInputEvents' && !args[2].ignore && hooked.faked && !hooked.go) {
        await new Promise((resolve) => { hooked.go = resolve; });
      }
      return send(...args);`);
    await hookTimers();
    await h.eval(sw, 'hooked.fakeFrame = true');
    const pending = client.request('input.batch', { tabId, steps: dragSteps({ x: 80, y: 340 }, { x: 440, y: 340 }) });
    void pending.catch(() => {});
    await waitFor('!!hooked.go', 'the gate to open for the cancel', pending);
    await h.eval(sw, 'hooked.fire()');
    const outcome = await pending.then((value) => ({ value }), (e: Error) => ({ error: e }));
    assert.ok('error' in outcome, `the drag was reported as cancelled before the cancel was sent: ${JSON.stringify('value' in outcome ? outcome.value : null)}`);
    assert.equal(code(outcome.error), 'INPUT_INTERRUPTED', outcome.error.message);
    assert.ok(!(await h.eval<string[]>(sw, 'hooked.sent')).includes('dragCancel'), 'the cancel had not been sent');
  } finally {
    await unhook();
    await client.request('spaces.close', { spaceId }).catch(() => {});
  }
});

test('a pointer drag whose session ends during the wait for a native drag is reported as done', async () => {
  const { spaceId, tabs: [{ tabId }] } = await client.request<{ spaceId: number; tabs: { tabId: number }[] }>(
    'spaces.create', { name: 'detached wait', url: `${SITE}/?detached-wait=1` },
  );
  try {
    await loaded(tabId, 'detached-wait=1');
    await boxes(tabId, false);
    await hookCommands(tabId, `
      const result = await send(...args);
      if (args[1] === 'Input.dispatchMouseEvent' && args[2].type === 'mouseReleased') hooked.holdWait = true;
      return result;`);
    await hookTimers();
    const pending = client.request('input.batch', { tabId, steps: dragSteps({ x: 80, y: 340 }, { x: 440, y: 340 }) });
    void pending.catch(() => {});
    // Chrome confirmed the release; while the burst waits for a late native drag, Chrome drops
    // its debugger session, and then the command's timer fires.
    await waitFor('!!hooked.waitHeld', 'the wait for a native drag', pending);
    await h.eval(sw, `new Promise((resolve) => {
      chrome.debugger.onDetach.addListener(function seen(source) {
        if (source.tabId === ${tabId}) { chrome.debugger.onDetach.removeListener(seen); resolve(true); }
      });
      chrome.tabs.update(${tabId}, { url: 'chrome://version/' });
    })`);
    await h.eval(sw, 'hooked.fire()');
    const outcome = await pending.then((value) => ({ value }), (e: Error) => ({ error: e }));
    assert.ok(!('error' in outcome), `the pointer drag completed, but the agent was told: ${'error' in outcome ? `${code(outcome.error)}: ${outcome.error.message}` : ''}`);
    assert.deepEqual(outcome.value, { dispatched: 9, nativeDrag: false });
    assert.equal((await unhook()).resumed, true, 'teardown resumed the held wait');
  } finally {
    await unhook();
    await client.request('spaces.close', { spaceId }).catch(() => {});
  }
});

// Chrome can stall for over a second while the extension finds its way into an iframe, and it never
// replies to a pointer move when the frame the move went to goes away before it answered. A click
// must get over the first, and must not spend its whole deadline on the second.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type ServerResponse } from 'node:http';
import { envPort, Harness, REMOTE_SITE, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let sw: string; // harness session on the extension's service worker
let ext: string; // harness session on an extension page, for the person's actions

// Holds a request until the test lets it go. On the port iframes.test.ts uses for its second origin.
const ALT_PORT = envPort('E2E_ALT_PORT', 8767);
const HOLD = `http://localhost:${ALT_PORT}/hold`;
let onHold = (res: ServerResponse) => { res.end(); };
const holder = createServer((_req, res) => onHold(res));

const code = (e: unknown) => (e as { code?: string }).code;

before(async () => {
  await new Promise<void>((resolve, reject) => holder.once('error', reject).listen(ALT_PORT, '127.0.0.1', resolve));
  await h.start();
  A = await h.agent('frame-stalls');
  const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
  const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  assert.ok(worker);
  ({ sessionId: sw } = await h.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: worker.targetId, flatten: true }));
  ext = await h.extensionPage('overview.html');
});
after(async () => {
  await h.stop();
  holder.closeAllConnections();
  holder.close();
});

/** Runs `run` in a Space of its own on `path`. Meanwhile `hook`, the body of a function of (args,
 *  send), stands in for chrome.debugger.sendCommand; `hooked.sent` lists the input it was given. */
async function inSpace(name: string, path: string, hook: string, run: (tabId: number, page: string, spaceId: number) => Promise<void>) {
  const { spaceId, tabId } = await A.call('spaces_create', { name, url: `${SITE}/${path}` });
  try {
    await A.call('browser_wait', { tabId, load: true });
    await h.eval(sw, `(() => {
      const real = chrome.debugger.sendCommand;
      globalThis.hooked = { sent: [], restore: () => { chrome.debugger.sendCommand = real; } };
      const send = (...a) => real.apply(chrome.debugger, a);
      chrome.debugger.sendCommand = (...args) => {
        if (args[1].startsWith('Input.dispatch')) hooked.sent.push(args[2].type);
        return ((args, send) => { ${hook} })(args, send);
      };
    })()`);
    await run(tabId, await h.humanSession(path), spaceId);
  } finally {
    await h.eval(sw, 'globalThis.hooked?.restore()');
    await A.call('spaces_close', { spaceId }).catch(() => {});
  }
}
const sent = () => h.eval<string[]>(sw, 'hooked.sent');
const count = (page: string) => h.eval<string>(page, `document.getElementById('count').dataset.count`);

/** Waits until `expr` holds in the session. */
async function until(session: string, expr: string, what: string) {
  for (let i = 0; i < 200; i++) {
    if (await h.eval(session, `!!(${expr})`)) return;
    await sleep(50);
  }
  assert.fail(`timed out waiting for ${what}`);
}

/** Puts a cross-site document into the page as `tag`. A pointer move over it keeps its process
 *  busy, in a request that the test answers when it is done (see clickWhile). */
async function busyFrame(page: string, tag: 'iframe' | 'object') {
  const url = `${REMOTE_SITE}/input-blocked-frame.html?in=busy`;
  await h.eval(page, `(() => {
    const el = document.createElement('${tag}');
    el.id = 'busy';
    el.style = 'position:fixed;left:0;top:0;width:300px;height:200px;border:0;z-index:9';
    el.${tag === 'object' ? 'data' : 'src'} = '${url}';
    document.body.append(el);
  })()`);
  let frame: { targetId: string } | undefined;
  for (let i = 0; i < 100 && !frame; i++, await sleep(50)) {
    const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
    frame = targetInfos.find((t) => t.url === url);
  }
  assert.ok(frame, 'the cross-site document has a process of its own');
  const { sessionId } = await h.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: frame.targetId, flatten: true });
  await until(sessionId, `document.readyState === 'complete'`, 'the cross-site document');
  await h.eval(sessionId, `(addEventListener('pointermove', () => {
    const xhr = new XMLHttpRequest();
    xhr.open('GET', '${HOLD}', false);
    try { xhr.send(); } catch {}
  }, { once: true }), 1)`);
}

/** Clicks `target` (or runs `tool` on it), and has the page run `then` with the busy element as `el`
 *  while Chrome still waits for that document to handle the pointer move. */
async function clickWhile(tabId: number, page: string, target: string, then: string, tool = 'browser_click', args: object = {}) {
  let release = () => {};
  const held = new Promise<void>((resolve) => {
    onHold = (res) => {
      release = () => res.writeHead(200, { 'access-control-allow-origin': '*' }).end();
      resolve();
    };
  });
  try {
    const started = Date.now();
    const click = A.call(tool, { tabId, target, ...args }).then(() => null, (err: Error) => err);
    await Promise.race([held, click.then((err) => assert.fail(`the click ended before its move reached the document: ${err}`))]);
    await h.eval(page, `(() => { const el = document.getElementById('busy'); ${then} })()`);
    return { e: await click, took: Date.now() - started };
  } finally {
    release();
  }
}

test('a click into an iframe gets over a stall of Chrome while its document is looked up', async () => {
  await inSpace('slow lookup', 'iframe-app.html?slow-lookup=1', `
    if (String(args[2]?.expression).includes('overtake:document-id') && !hooked.stalled) {
      hooked.stalled = true;
      return new Promise((r) => setTimeout(r, 1200)).then(() => send(...args));
    }
    return send(...args);`, async (tabId, page) => {
    await A.call('browser_wait', { tabId, selector: '#run' });
    await A.call('browser_click', { tabId, target: '#run' });
    assert.equal(await h.eval(sw, 'hooked.stalled'), true);
    assert.equal(await h.eval(page, `document.getElementById('feature').contentWindow.runs`), 1);
    assert.deepEqual(await sent(), ['mouseMoved', 'mousePressed', 'mouseReleased']);
  });
});

test('a click on an embedded document that moves to another process under the pointer goes on without the lost reply', async () => {
  await inSpace('lost reply', '?lost-reply=1', 'return send(...args);', async (tabId, page) => {
    await busyFrame(page, 'object');
    const { e, took } = await clickWhile(tabId, page, '#busy', `el.data = '${SITE}/input-blocked-frame.html?in=next';`);
    assert.equal(e, null, String(e));
    assert.ok(took >= 3000, `Chrome replied to the move after all (${took} ms): this no longer tests a lost reply`);
    assert.ok(took < 15_000, `the click took ${took} ms`);
    assert.deepEqual(await sent(), ['mouseMoved', 'mousePressed', 'mouseReleased'], 'nothing is sent twice');
    // The shield of an HTML document in an <object> keeps the press from its page. A PDF viewer has
    // no shield, but cannot say what it got: so ask this document whether input reached it.
    const reached = await h.eval(sw, `chrome.webNavigation.getAllFrames({ tabId: ${tabId} }).then((frames) =>
      chrome.tabs.sendMessage(${tabId}, { type: 'overtake:input-seen', since: 1 }, { frameId: frames.find((f) => f.url.endsWith('in=next')).frameId }))`);
    assert.equal(reached, true, 'the press reached the embedded document');
  });
});

test('a click into an iframe that goes away under the pointer fails soon, without a press on what is there now', async () => {
  await inSpace('frame gone', '?frame-gone=1', 'return send(...args);', async (tabId, page) => {
    await busyFrame(page, 'iframe');
    const { e, took } = await clickWhile(tabId, page, 'text=Hit busy', 'el.remove();');
    assert.equal(code(e), 'ELEMENT_NOT_ACTIONABLE', String(e));
    assert.match(e!.message, /replaced while the pointer moved over it.*1 of 3 input steps had been dispatched/);
    assert.ok(took < 15_000, `the click took ${took} ms`);
    assert.deepEqual(await sent(), ['mouseMoved']);
    // The tab takes input again.
    await A.call('browser_click', { tabId, target: '#btn' });
    assert.equal(await count(page), '1');
  });
});

test('a click on an embedded document that is removed under the pointer fails soon, without a press on what was below it', async () => {
  await inSpace('embed gone', '?embed-gone=1', 'return send(...args);', async (tabId, page) => {
    await busyFrame(page, 'object');
    await h.eval(page, `(document.getElementById('btn').style = 'position:fixed;left:0;top:0;width:300px;height:200px;z-index:8', 1)`);
    const { e, took } = await clickWhile(tabId, page, '#busy', 'el.remove();');
    assert.equal(code(e), 'ELEMENT_NOT_ACTIONABLE', String(e));
    assert.match(e!.message, /what was under the pointer changed.*1 of 3 input steps had been dispatched/);
    assert.ok(took < 15_000, `the click took ${took} ms`);
    assert.deepEqual(await sent(), ['mouseMoved']);
    assert.equal(await count(page), '0');
    // The tab takes input again.
    await A.call('browser_click', { tabId, target: '#btn' });
    assert.equal(await count(page), '1');
  });
});

for (const [name, tool, args, tag] of [
  ['hover', 'browser_hover', {}, 'iframe'],
  ['scroll', 'browser_scroll', { dy: 200 }, 'iframe'],
  ['humanlike click', 'browser_click', { humanlike: true }, 'iframe'],
  ['humanlike click', 'browser_click', { humanlike: true }, 'object'],
] as const) test(`a ${name} whose pointer passes over an <${tag}> that goes away still reaches its target`, async () => {
  await inSpace('passing', `?passing=${tool}-${tag}`, 'return send(...args);', async (tabId, page) => {
    await busyFrame(page, tag);
    // The pointer starts 160 px left of the target and 90 px above it: its first move is over #busy.
    await h.eval(page, `(document.getElementById('btn').style = 'position:fixed;left:310px;top:160px;width:80px;height:40px;z-index:10', 1)`);
    const { e, took } = await clickWhile(tabId, page, '#btn', 'el.remove();', tool, args);
    assert.equal(e, null, String(e));
    assert.ok(took >= 3000, `Chrome replied to the move after all (${took} ms): this no longer tests a lost reply`);
    assert.ok(took < 15_000, `the action took ${took} ms`);
    assert.deepEqual(await sent(), ['mouseMoved', 'mouseMoved', ...(tool === 'browser_click' ? ['mousePressed', 'mouseReleased'] : tool === 'browser_scroll' ? ['mouseWheel'] : [])]);
    assert.equal(await count(page), tool === 'browser_click' ? '1' : '0');
  });
});

for (const [what, then] of [
  ['goes away', 'el.remove();'],
  ['loads another document', `el.src = '${SITE}/input-blocked-frame.html?in=next';`],
]) test(`a humanlike click into an iframe that ${what} on an earlier move fails, without a press on what is there now`, async () => {
  await inSpace('target gone', `?target-gone=${what.split(' ')[0]}`, 'return send(...args);', async (tabId, page) => {
    await busyFrame(page, 'iframe');
    await h.eval(page, `(document.getElementById('btn').style = 'position:fixed;left:0;top:0;width:300px;height:200px;z-index:8', 1)`);
    const { e, took } = await clickWhile(tabId, page, 'text=Hit busy', then, 'browser_click', { humanlike: true });
    assert.equal(code(e), 'ELEMENT_NOT_ACTIONABLE', String(e));
    assert.match(e!.message, /1 of 4 input steps had been dispatched/);
    assert.ok(took < 15_000, `the click took ${took} ms`);
    assert.deepEqual(await sent(), ['mouseMoved']);
    assert.equal(await count(page), '0');
  });
});

test('a page that is busy with the pointer move for longer still gets its click, once', async () => {
  await inSpace('busy page', '?busy-move=1', 'return send(...args);', async (tabId, page) => {
    await h.eval(page, `(document.getElementById('btn').addEventListener('pointermove', () => { for (const end = Date.now() + 9000; Date.now() < end;); }, { once: true }), 1)`);
    await A.call('browser_click', { tabId, target: '#btn' });
    assert.equal(await count(page), '1');
    assert.deepEqual(await sent(), ['mouseMoved', 'mousePressed', 'mouseReleased']);
  });
});

test('a person who takes over while the reply to the move is missing: no press goes out', async () => {
  await inSpace('taken over', '?taken-over=1', `
    const reply = send(...args);
    return args[1] === 'Input.dispatchMouseEvent' && args[2].type === 'mouseMoved' ? new Promise(() => {}) : reply;`, async (tabId, page, spaceId) => {
    const click = A.call('browser_click', { tabId, target: '#btn' }).then(() => null, (err: Error) => err);
    await until(sw, `hooked.sent.includes('mouseMoved')`, 'the move');
    await h.humanAction(ext, 'takeover', spaceId);
    assert.equal(code(await click), 'USER_IN_CONTROL');
    await sleep(3500);
    assert.deepEqual(await sent(), ['mouseMoved']);
    assert.equal(await count(page), '0');
  });
});

test('a person who takes over while a frame lookup never ends: the agent is told that, not that Chrome was slow', async () => {
  await inSpace('taken over in a lookup', 'iframe-app.html?taken-lookup=1', `
    if (String(args[2]?.expression).includes('overtake:document-id')) { hooked.stalled = true; return new Promise(() => {}); }
    return send(...args);`, async (tabId, page, spaceId) => {
    await A.call('browser_wait', { tabId, selector: '#run' });
    const click = A.call('browser_click', { tabId, target: '#run' }).then(() => null, (err: Error) => err);
    await until(sw, 'hooked.stalled', 'the lookup');
    await h.humanAction(ext, 'takeover', spaceId);
    assert.equal(code(await click), 'USER_IN_CONTROL');
    assert.deepEqual(await sent(), []);
  });
});

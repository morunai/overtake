// An agent's raw commands do not run in the overlay's script world: from there a script could send
// what the user's own clicks on the dock send, and take back a Space the user took over.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
before(async () => { await h.start(); A = await h.agent('worlds'); });
after(() => h.stop());

const DENIED = /not allowed here/;
const cdp = (tabId: number, method: string, params: object = {}) => A.call('browser_cdp', { tabId, method, params });
const text = (e: unknown) => String((e as Error)?.message ?? e);

test('no context number reaches the overlay, also after a navigation, and the page\'s own contexts do', async () => {
  const { tabId } = await A.call('spaces_create', { name: 'worlds', url: `${SITE}/index.html` });
  const sweep = async () => {
    const seen = { page: 0, denied: 0 };
    for (let contextId = 1; contextId <= 12; contextId++) {
      const r = await cdp(tabId, 'Runtime.evaluate', { contextId, expression: 'String(globalThis.chrome?.runtime?.id)', returnByValue: true }).catch(text);
      if (typeof r === 'string') { if (DENIED.test(r)) seen.denied++; else assert.match(r, /Cannot find context/); } else { assert.equal(r.result.value, 'undefined'); seen.page++; }
    }
    assert.ok(seen.page >= 1 && seen.denied >= 1, JSON.stringify(seen));
  };
  await sweep();
  await A.call('browser_navigate', { tabId, url: `${SITE}/index.html?again` });
  await sweep();
  await assert.rejects(cdp(tabId, 'Runtime.disable'), /not allowed/);
  // The agent's own isolated world still works.
  const { frameTree } = await cdp(tabId, 'Page.getFrameTree');
  const { executionContextId } = await cdp(tabId, 'Page.createIsolatedWorld', { frameId: frameTree.frame.id, worldName: 'mine' });
  assert.equal((await cdp(tabId, 'Runtime.evaluate', { contextId: executionContextId, expression: '6 * 7' })).result.value, 42);
  const obj = await cdp(tabId, 'Runtime.evaluate', { contextId: executionContextId, expression: '({ a: 5 })' });
  assert.equal((await cdp(tabId, 'Runtime.callFunctionOn', { objectId: obj.result.objectId, functionDeclaration: 'function () { return this.a; }' })).result.value, 5);
});

test('no breakpoint condition runs in the overlay script; one in the page does', async () => {
  const { tabId } = await A.call('spaces_create', { name: 'breakpoints', url: `${SITE}/index.html` });
  await cdp(tabId, 'Debugger.enable');
  for (const urlRegex of ['overlay', '.*']) {
    await assert.rejects(cdp(tabId, 'Debugger.setBreakpointByUrl', { lineNumber: 1, urlRegex, condition: 'chrome.runtime.sendMessage({}), false' }), DENIED);
  }
  for (let id = 1; id < 12; id++) {
    const src = await cdp(tabId, 'Debugger.getScriptSource', { scriptId: String(id) }).catch(() => null);
    if (!src?.scriptSource?.includes('overtake:hello')) continue;
    await assert.rejects(cdp(tabId, 'Debugger.setBreakpoint', { location: { scriptId: String(id), lineNumber: 1 }, condition: '1' }), DENIED);
    await assert.rejects(cdp(tabId, 'Debugger.setScriptSource', { scriptId: String(id), scriptSource: '1' }), DENIED);
  }
  const b = await A.call('browser_debug', { tabId, action: 'set_breakpoint', urlRegex: 'index\\.html', line: 1, condition: 'false' });
  assert.ok(b.breakpointId);
  await cdp(tabId, 'Debugger.disable');
});

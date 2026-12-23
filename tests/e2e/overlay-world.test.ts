// An agent's raw commands do not run in the overlay's script world: from there a script could send
// what the user's own clicks on the dock send, and take back a Space the user took over.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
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
  await cdp(tabId, 'Runtime.addBinding', { name: 'agentBinding' });
  assert.equal((await cdp(tabId, 'Runtime.evaluate', { expression: 'typeof agentBinding' })).result.value, 'function');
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
    const r = await cdp(tabId, 'Debugger.setBreakpointByUrl', { lineNumber: 1, urlRegex, condition: 'chrome.runtime.sendMessage({}), false' });
    for (const l of r.locations) assert.doesNotMatch((await cdp(tabId, 'Debugger.getScriptSource', { scriptId: l.scriptId })).scriptSource, /overtake:hello/);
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

test('the page\'s listeners do not lead to the overlay\'s functions', async () => {
  const { tabId } = await A.call('spaces_create', { name: 'listeners', url: `${SITE}/index.html` });
  await A.call('browser_snapshot', { tabId });
  const { result } = await cdp(tabId, 'Runtime.evaluate', { expression: 'document', objectGroup: 'g' });
  const args = { objectId: result.objectId, depth: -1 };
  // Whatever functions come back must not have an extension's API in reach.
  const reach = async (params: object) => {
    const r = await cdp(tabId, 'DOMDebugger.getEventListeners', params).catch(text);
    if (typeof r === 'string') { assert.match(r, /not allowed/); return 0; }
    let found = 0;
    for (const l of r.listeners) {
      const props = await cdp(tabId, 'Runtime.getProperties', { objectId: l.handler.objectId, ownProperties: true });
      const scopes = props.internalProperties?.find((p: any) => p.name === '[[Scopes]]')?.value.objectId;
      if (!scopes) continue;
      for (const scope of (await cdp(tabId, 'Runtime.getProperties', { objectId: scopes, ownProperties: true })).result) {
        if (!scope.value?.objectId) continue;
        const v = await cdp(tabId, 'Runtime.callFunctionOn', { objectId: scope.value.objectId, functionDeclaration: 'function () { return typeof this.object?.chrome?.runtime?.sendMessage; }', returnByValue: true }).catch(() => null);
        if (v?.result?.value === 'function') found++;
      }
    }
    return found;
  };
  assert.equal(await reach(args), 0);
  assert.equal(await reach({ ...args, pierce: true }), 0);
});

test('a binding goes into the page, not into the overlay, there and on a later page', async () => {
  const { tabId } = await A.call('spaces_create', { name: 'bindings', url: 'about:blank' });
  const ext = await h.extensionPage('overview.html');
  const inOverlay = () => h.eval<string>(ext, `chrome.scripting.executeScript({ target: { tabId: ${tabId} }, func: () => [typeof agentBinding, typeof laterBinding, globalThis.__overtakeOverlay === true].join() }).then((r) => r[0].result)`);
  const inPage = async () => (await cdp(tabId, 'Runtime.evaluate', { expression: '[typeof agentBinding, typeof laterBinding, typeof __overtakeOverlay].join()' })).result.value;
  // On a page without the overlay, for the ones to come. Twice is the same as once.
  for (const name of ['agentBinding', '__overtakeOverlay', 'agentBinding']) await cdp(tabId, 'Runtime.addBinding', { name });
  await cdp(tabId, 'Runtime.evaluate', { expression: 'delete globalThis.setTimeout; delete globalThis.fetch' });
  for (const name of ['setTimeout', 'fetch', 'document', 'caches', '__overtakeOverlay', 'chrome']) await assert.rejects(cdp(tabId, 'Runtime.addBinding', { name, executionContextName: 'an extension not seen yet' }), DENIED, name);
  const own = await h.eval<string>(ext, 'chrome.runtime.getManifest().name');
  await assert.rejects(cdp(tabId, 'Runtime.addBinding', { name: 'any', executionContextName: own }), DENIED);
  await A.call('browser_navigate', { tabId, url: `${SITE}/index.html` });
  // With the overlay there already.
  await cdp(tabId, 'Runtime.addBinding', { name: 'laterBinding' });
  for (const url of ['', '?again']) {
    if (url) await A.call('browser_navigate', { tabId, url: `${SITE}/index.html${url}` });
    assert.equal(await inPage(), 'function,function,function', url);
    assert.equal(await inOverlay(), 'undefined,undefined,true', url);
  }
});

test('no breakpoint condition runs in an extension script that calls itself something else', async () => {
  await h.browser.send('Extensions.loadUnpacked', { path: join(import.meta.dirname, '..', 'fixtures', 'named-script') });
  const { tabId } = await A.call('spaces_create', { name: 'named', url: `${SITE}/index.html` });
  await cdp(tabId, 'Debugger.enable');
  const url = 'webpack://named/content.js';
  const at = { lineNumber: 2, condition: 'globalThis.touched = true, false' };
  // Without a condition nothing runs there: this shows that the script is there and is found.
  const plain = await cdp(tabId, 'Debugger.setBreakpointByUrl', { url, lineNumber: 2 });
  assert.equal(plain.locations.length, 1);
  await cdp(tabId, 'Debugger.removeBreakpoint', { breakpointId: plain.breakpointId });
  await cdp(tabId, 'Debugger.resume').catch(() => {});
  await assert.rejects(cdp(tabId, 'Debugger.setBreakpointByUrl', { url, ...at }), DENIED);
  for (const urlRegex of ['webpack', '.*']) {
    const r = await cdp(tabId, 'Debugger.setBreakpointByUrl', { urlRegex, ...at });
    for (const l of r.locations) assert.doesNotMatch((await cdp(tabId, 'Debugger.getScriptSource', { scriptId: l.scriptId })).scriptSource, /namedScript/, urlRegex);
  }
  await cdp(tabId, 'Debugger.disable');
});

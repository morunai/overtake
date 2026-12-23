import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ExtensionWorlds, contextOfId } from '../../extension/src/background/extension-worlds.ts';

const OWN = 'chrome-extension://aaaa/overlay.js';
function setup() {
  const w = new ExtensionWorlds('Own name');
  const ctx = (id: number, uniqueId: string, origin: string, name = '', session?: string) =>
    w.onEvent(1, session, 'Runtime.executionContextCreated', { context: { id, uniqueId, origin, name } });
  ctx(1, 'u1', 'https://a.test');
  ctx(2, 'u2', 'chrome-extension://aaaa', 'Overtake');
  ctx(3, 'u3', 'chrome-extension://bbbb', 'Passwords');
  ctx(4, 'u4', 'https://a.test', 'agent world');
  ctx(2, 's2', 'https://frame.test', '', 'S');
  const no = (method: string, params: Record<string, unknown>, session?: string) => assert.throws(() => w.check(1, session, method, params), /script world|condition|pierce/, `${method} ${JSON.stringify(params)}`);
  return { w, ctx, no };
}

test('commands into an extension world are refused, by number, unique ID, name, object and call frame', () => {
  const { w, no } = setup();
  for (const id of [2, 3]) {
    no('Runtime.evaluate', { contextId: id, expression: '1' });
    no('Runtime.evaluate', { uniqueContextId: `u${id}`, expression: '1' });
    for (const m of ['Runtime.callFunctionOn', 'Runtime.compileScript', 'Runtime.runScript', 'Runtime.globalLexicalScopeNames', 'Runtime.addBinding', 'DOM.resolveNode']) no(m, { executionContextId: id });
    no('Runtime.callFunctionOn', { objectId: `0.${id}.1`, functionDeclaration: 'f' });
    no('Runtime.callFunctionOn', { objectId: '0.1.1', arguments: [{ objectId: `-5.0${id}.7` }] });
    no('Runtime.awaitPromise', { promiseObjectId: `0.${id}.1` });
    no('Runtime.queryObjects', { prototypeObjectId: `0.${id}.1` });
    no('Debugger.evaluateOnCallFrame', { callFrameId: `0.${id}.0`, expression: '1' });
    no('Debugger.setBreakpointOnFunctionCall', { objectId: `0.${id}.1`, condition: '1' });
  }
  no('Runtime.addBinding', { name: 'x', executionContextName: 'Passwords' });
  for (const id of ['0.4294967298.1', ' 0.2.1', '0.+2.1', '0.2', 2, null]) assert.throws(() => w.check(1, undefined, 'Runtime.getProperties', { objectId: id }), /invalid object/);
  assert.equal(contextOfId('-12.4.9'), 4);
});

test('the page\'s own worlds work, numbers are per session, and are sent as the unique ID', () => {
  const { w, ctx, no } = setup();
  assert.deepEqual(w.check(1, undefined, 'Runtime.evaluate', { contextId: 4, expression: '1' }), { uniqueContextId: 'u4', expression: '1' });
  assert.deepEqual(w.check(1, 'S', 'Runtime.callFunctionOn', { executionContextId: 2 }), { uniqueContextId: 's2' });
  const p = { objectId: '0.1.1', arguments: [{ value: { objectId: '0.2.1' } }] };
  assert.equal(w.check(1, undefined, 'Runtime.callFunctionOn', p), p);
  assert.throws(() => w.check(1, undefined, 'Runtime.evaluate', { contextId: 9 }), /Cannot find context/);
  assert.throws(() => w.check(1, undefined, 'Runtime.getProperties', { objectId: '0.9.1' }), /Cannot find context/);
  assert.throws(() => w.check(1, undefined, 'Runtime.evaluate', { uniqueContextId: 'x' }), /Cannot find context/);
  no('DOMDebugger.getEventListeners', { objectId: '0.1.1', pierce: true });
  w.check(1, undefined, 'DOMDebugger.getEventListeners', { objectId: '0.1.1', depth: -1 });
  // A new process starts its numbers again.
  w.onEvent(1, undefined, 'Runtime.executionContextsCleared', {});
  ctx(4, 'n4', 'chrome-extension://aaaa');
  no('Runtime.evaluate', { contextId: 4 });
  assert.throws(() => w.check(1, undefined, 'Runtime.evaluate', { contextId: 1 }), /Cannot find context/);
});

test('breakpoints and script changes stay out of extension scripts', () => {
  const { w, no } = setup();
  const parsed = (scriptId: string, url: string, executionContextId: number) => w.onEvent(1, undefined, 'Debugger.scriptParsed', { scriptId, url, executionContextId });
  parsed('10', 'https://a.test/app.js', 1);
  parsed('11', '', 3);
  parsed('12', 'chrome-extension://bbbb/fill.js', 3);
  parsed('13', 'webpack://ext/a.js?x=(1)', 3);
  const bp = 'Debugger.setBreakpointByUrl';
  for (const scriptId of ['11', '12']) { no('Debugger.setBreakpoint', { location: { scriptId }, condition: '1' }); no('Debugger.setScriptSource', { scriptId }); }
  for (const extra of [{ url: OWN }, { url: 'webpack://ext/a.js?x=(1)' }, { scriptHash: 'x' }, { url: 'https://a.test/app.js', urlRegex: '.*' }, { url: '' }, {}]) no(bp, { lineNumber: 0, condition: '1', ...extra });
  for (const ok of [{ url: 'https://a.test/app.js', condition: 'n > 1' }, { urlRegex: '.*' }]) w.check(1, undefined, bp, { lineNumber: 0, ...ok });
  const re = (urlRegex: string) => new RegExp(w.check(1, undefined, bp, { lineNumber: 0, urlRegex, condition: '1' }).urlRegex as string);
  for (const r of ['.*', '', 'app\\.js$|fill', '^https:|^chrome', '(a)pp|(?<n>x)', 'overlay|a.test']) {
    assert.ok(re(r).test('https://a.test/app.js'), r);
    for (const url of ['', OWN, 'webpack://ext/a.js?x=(1)',  'chrome-extension://bbbb/fill.js', 'Chrome-Extension://cccc/app.js']) assert.ok(!re(r).test(url), `${r} ${url}`);
  }
  assert.ok(re('.*').test('webpack://ext/a.js?x=(1)2') && re('.*').test('webpack://page/b.js'), 'only that very name');
  const long = `webpack://${'x'.repeat(300)}`;
  parsed('14', `${long}1`, 3);
  no(bp, { lineNumber: 0, condition: '1', url: `${long}1` });
  assert.ok(!re('1$').test(`${long}1`) && !re('.*').test(`${long}1`), 'a long name is known by its start');
  assert.ok(!re('^app').test('https://a.test/app.js'));
  assert.throws(() => re('a)(?:b'), /not a valid/);
  w.check(1, undefined, 'Debugger.setBreakpoint', { location: { scriptId: '10' }, condition: '1' });
  w.onEvent(1, undefined, 'Debugger.paused', { callFrames: [{ callFrameId: '0.3.0' }] });
  no('Debugger.setReturnValue', { newValue: { value: true } });
  w.onEvent(1, undefined, 'Debugger.paused', { callFrames: [{ callFrameId: '0.1.0' }] });
  w.check(1, undefined, 'Debugger.setReturnValue', { newValue: { value: true } });
});

test('a binding stays out of the worlds of extensions, seen or not', () => {
  const { w } = setup();
  const add = (params: Record<string, unknown>) => () => w.check(1, undefined, 'Runtime.addBinding', params);
  for (const name of ['mine', 'setTimeout', '__overtakeOverlay']) for (const none of [{}, { executionContextName: '' }, { executionContextName: null }]) assert.deepEqual(add({ name, ...none })(), { name, executionContextName: '' }, 'only the page\'s own world');
  for (const name of ['__overtakeOverlay', '__overtake\nx', 'chrome', 'browser']) assert.throws(add({ name, executionContextName: 'not seen yet' }), /not allowed here/, name);
  add({ name: 'mine', executionContextName: 'agent world' })();
  const on = (reach: 'every' | 'worker', name: string) => w.check(1, undefined, 'Runtime.addBinding', { name }, reach);
  assert.deepEqual(on('every', 'mine'), { name: 'mine' }, 'a Chrome that refuses the empty name does not get it');
  assert.throws(() => on('every', '__overtakeOverlay'), /not allowed here/);
  assert.deepEqual(on('worker', 'chrome'), { name: 'chrome' });
  add({ name: 'chrome', executionContextId: 4 })();
  assert.throws(add({ name: 'mine', executionContextName: 'Own name' }), /script world/, 'also before it runs in the tab');
  w.onEvent(1, undefined, 'Runtime.executionContextsCleared', {});
  assert.throws(add({ name: 'mine', executionContextName: 'Passwords' }), /script world/, 'one seen before');
  assert.ok(ExtensionWorlds.concerns('Runtime.addBinding', { name: 'mine' }), 'the contexts are asked for first');
});

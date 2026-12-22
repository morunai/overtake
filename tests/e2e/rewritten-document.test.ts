// document.open() keeps a document but erases every listener in it, the shield's and the dock's
// included. The person must still be kept out while the agent has control, still be able to take
// over, and the agent must be told the truth about its input.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let space: { spaceId: number; tabId: number };
let n = 0;

before(async () => {
  await h.start();
  A = await h.agent('rewritten');
  space = await A.call('spaces_create', { name: 'rewritten' });
});
after(() => h.stop());

const FIELD = '<button id="b" style="position:absolute;left:300px;top:200px">Go</button><input id="q" style="position:absolute;left:300px;top:260px">';
/** Counts in the page what reaches it. `first`: a listener of the page that runs before all others. */
const SCRIPT = (first = '') => `<script>window.clicks = 0; window.keys = ''; ${first} document.getElementById('b').addEventListener('click', () => clicks++); document.getElementById('q').addEventListener('keydown', (e) => { keys += e.key; });</script>`;
const EDITOR = '<iframe id="f" style="position:absolute;left:0;top:0;width:700px;height:500px"></iframe>';
const WRITE = (doc: string, first = '') => `(() => { const d = ${doc}; d.open(); d.write(${JSON.stringify(FIELD + SCRIPT(first)).replaceAll('</', '<\\/')}); d.close(); })()`;

async function open(): Promise<string> {
  const mark = `rewritten=${++n}`;
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/frame.html?${mark}` });
  return h.humanSession(mark);
}
const FRAME = `document.getElementById('f').contentDocument`;
/** How a page comes to a rewritten document; `at`: that document, seen from the page. */
const CASES: { name: string; at: string; write: (page: string) => Promise<unknown> }[] = [
  { name: 'the top document', at: 'document', write: (page) => h.eval(page, WRITE('document')) },
  { name: 'opened twice, the second time while empty', at: 'document', write: async (page) => {
    await h.eval(page, 'document.open()');
    await h.eval(page, 'document.open()');
    await h.eval(page, WRITE('document'));
  } },
  { name: 'an editor in a frame', at: FRAME, write: async (page) => {
    await h.eval(page, `document.body.innerHTML = ${JSON.stringify(EDITOR)}; new Promise((r) => setTimeout(r, 300))`);
    await h.eval(page, WRITE(FRAME));
  } },
  { name: 'a frame written as soon as it is there', at: FRAME, write: (page) => h.eval(page, `document.body.innerHTML = ${JSON.stringify(EDITOR)}; ${WRITE(FRAME)}; new Promise((r) => setTimeout(r, 300))`) }, // a new frame asks for the shield's state first
];
const key = async (page: string, k: string) => {
  for (const type of ['keyDown', 'keyUp']) await h.browser.send('Input.dispatchKeyEvent', { type, key: k, text: type === 'keyDown' ? k : undefined }, page);
};
const seen = (page: string, at: string) => h.eval<[number, string, string]>(page, `(() => { const w = ${at}.defaultView; return [w.clicks, w.keys, ${at}.getElementById('q').value]; })()`);

for (const { name, at, write } of CASES) {
  test(`${name}: the person's input stays out, and the agent's is reported as it was`, async () => {
    const page = await open();
    await write(page);
    await h.eval(page, `${at}.defaultView.focus(); ${at}.getElementById('q').focus()`);
    for (const k of 'xyz') await key(page, k);
    await h.humanClick(page, 312, 210);
    assert.deepEqual(await seen(page, at), [0, '', ''], 'nothing of the person reached the page');
    const tabId = space.tabId;
    await A.call('browser_click', { tabId, target: '#b' });
    assert.deepEqual(await seen(page, at), [1, '', ''], 'one click');
    assert.equal((await A.call('browser_type', { tabId, target: '#q', text: 'one' })).value, 'one');
    await A.call('browser_press', { tabId, keys: '2' });
    const slow = await A.call('browser_type', { tabId, text: '34', slowly: true });
    assert.deepEqual([slow.value, slow.note], ['one234', undefined]);
    const bulk = await A.call('browser_type', { tabId, text: '5' });
    assert.deepEqual([bulk.value, bulk.note], ['one2345', undefined]);
    assert.deepEqual(await seen(page, at), [1, '234', 'one2345']);
  });
}

test('the dock comes back with the rewritten page and still takes over', async () => {
  const page = await open();
  await CASES[0].write(page);
  const button = await h.overlayButton(page, 'Take over');
  assert.ok(button, 'the dock is there');
  await h.humanClick(page, button.x, button.y);
  await assert.rejects(A.call('browser_click', { tabId: space.tabId, target: '#b' }), (e: Error & { code?: string }) => e.code === 'USER_IN_CONTROL');
  await h.eval(page, `document.getElementById('q').focus()`);
  await key(page, 'x');
  assert.deepEqual(await seen(page, 'document'), [0, 'x', 'x'], 'the person has the page');
  const back = await h.overlayButton(page, 'Give back');
  assert.ok(back);
  await h.humanClick(page, back.x, back.y);
  await A.call('space_wait_for_control', { spaceId: space.spaceId, timeoutMs: 5000 });
  await A.call('browser_click', { tabId: space.tabId, target: '#b' });
  assert.deepEqual(await seen(page, 'document'), [1, 'x', 'x']);
});

test('a rewritten page whose own listeners come first and hide the input: never reported as blocked or not typed', async () => {
  const page = await open();
  await h.eval(page, WRITE('document', `window.hidden = 0; for (const t of ['pointerdown', 'mousedown', 'keydown', 'beforeinput', 'input']) addEventListener(t, (e) => { hidden++; e.stopImmediatePropagation(); }, true);`));
  const tabId = space.tabId;
  await A.call('browser_click', { tabId, target: '#b' });
  assert.equal((await A.call('browser_type', { tabId, target: '#q', text: 'one' })).value, 'one');
  await A.call('browser_press', { tabId, keys: '2' });
  assert.deepEqual(await h.eval(page, `[document.getElementById('q').value, hidden > 0]`), ['one2', true]);
});

test('a rewritten page still tells what Chrome held back, and a text that went nowhere', async () => {
  const page = await open();
  const tabId = space.tabId;
  await CASES[0].write(page);
  await h.eval(page, `document.body.insertAdjacentHTML('beforeend', '<canvas id="grid" tabindex="0" style="position:absolute;left:300px;top:300px"></canvas>')`);
  await assert.rejects(A.call('browser_type', { tabId, target: '#grid', text: 'one' }), /Nothing was typed/);
  // Chrome's sign-in dialog comes over the tab and drops all input to it.
  await h.eval(page, `(fetch('/api/auth-required').catch(() => {}), 1)`);
  let error: Error & { code?: string } | undefined;
  for (let i = 0; i < 50 && !error; i++) {
    await A.call('browser_click', { tabId, target: '#b' }).catch((e) => { error = e; });
    await sleep(100);
  }
  assert.equal(error?.code, 'INPUT_BLOCKED', String(error));
  const before = await seen(page, 'document');
  await assert.rejects(A.call('browser_press', { tabId, keys: 'x' }), (e: Error & { code?: string }) => e.code === 'INPUT_BLOCKED');
  assert.deepEqual(await seen(page, 'document'), before, 'the page got nothing');
});

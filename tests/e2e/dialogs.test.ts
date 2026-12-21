// A JavaScript dialog (alert, confirm, prompt, "Leave site?") holds the page until it is answered,
// and Chrome holds back its reply to the input that opened it. The agent must hear of the dialog at
// once, and must not be told more about its input than the extension knows it sent.
import { test, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let tabId: number;
let spaceId: number;

/** Well under the 45 s a held command used to take. */
const PROMPT_MS = 10_000;
async function soon<T>(p: Promise<T>): Promise<T> {
  const t0 = Date.now();
  try {
    return await p;
  } finally {
    const ms = Date.now() - t0;
    assert.ok(ms < PROMPT_MS, `answered after ${ms} ms`);
  }
}
type Failure = Error & { code?: string };
const failure = (p: Promise<unknown>) => soon(p).then((v) => assert.fail(`did not fail: ${JSON.stringify(v)}`), (e: Failure) => e);
const evaluate = async (expression: string) => (await A.call('browser_evaluate', { tabId, expression })).value;
const log = () => evaluate('window.log.join()');
const answer = (accept = true, promptText?: string) => A.call('browser_dialog', { tabId, accept, ...(promptText === undefined ? {} : { promptText }) });

/** A page with one big button and a log of what it saw. */
async function page(script: string) {
  await A.call('browser_navigate', { tabId, url: `${SITE}/results.html` });
  await evaluate(`(() => {
    window.log = [];
    document.body.innerHTML = '<button id="b" style="width:200px;height:80px">Go</button><p><input id="i"></p><p><select id="s"><option>one<option>two</select></p><a id="a" href="/">away</a>';
    const b = document.getElementById('b'), i = document.getElementById('i'), s = document.getElementById('s');
    for (const k of ['mousedown', 'mouseup', 'click', 'dblclick']) b.addEventListener(k, () => log.push(k));
    ${script}
    return 1; })()`);
}

before(async () => {
  await h.start();
  A = await h.agent('dialogs');
  ({ tabId, spaceId } = await A.call('spaces_create', { name: 'dialogs' }));
});
after(async () => { await h.stop(); });
beforeEach(async () => { await answer().catch(() => {}); });

test('a click that opens a dialog says so at once, other calls name the dialog, and the next click works', async () => {
  await page(`b.addEventListener('click', () => log.push('answer ' + confirm('Delete 3 files?')));`);
  const r = await soon(A.call('browser_click', { tabId, target: '#b', waitForText: 'Deleted' }));
  assert.equal(r.dialog.type, 'confirm');
  assert.equal(r.dialog.message, 'Delete 3 files?');
  assert.equal(r.appeared, false);
  // Chrome had not answered for the release: the receipt does not pass that over.
  assert.match(r.unconfirmed, /All 3 input steps had been dispatched when it opened\. Whether the page got the last step is not confirmed/);
  for (const [tool, args] of [
    ['browser_snapshot', {}], ['browser_screenshot', {}], ['browser_evaluate', { expression: '1' }], ['browser_wait', { selector: '#b' }],
    ['browser_click', { target: '#b' }], ['browser_click', { target: '144,84' }], ['browser_press', { keys: 'a' }], ['browser_navigate', { reload: true }],
  ] as const) {
    const e = await failure(A.call(tool, { tabId, ...args }));
    assert.equal(e.code, 'DIALOG_OPEN', `${tool}: ${e.message}`);
    assert.match(e.message, /confirm dialog is open: "Delete 3 files\?".*browser_dialog/);
  }
  assert.equal((await answer(false)).handled.type, 'confirm');
  assert.equal(await log(), 'mousedown,mouseup,click,answer false');
  // Clicks right after the answer: the interrupted one is still closing the gate behind itself.
  for (let i = 0; i < 5; i++) {
    await soon(A.call('browser_click', { tabId, target: '#b' }));
    await answer(true);
  }
  assert.equal(await log(), 'mousedown,mouseup,click,answer false' + ',mousedown,mouseup,click,answer true'.repeat(5));
  assert.equal((await failure(answer())).code, 'BAD_REQUEST', 'no dialog is open any more');
});

test('input that a dialog cuts short is reported as such, and its other steps never reach the page', async () => {
  await page(`b.addEventListener('click', () => alert('first click'), { once: true });`);
  let e = await failure(A.call('browser_click', { tabId, target: '#b', clickCount: 2 }));
  assert.equal(e.code, 'INPUT_INTERRUPTED', e.message);
  assert.match(e.message, /alert dialog is open: "first click".*3 of 5 input steps.*The other 2 steps will not be sent/);
  await answer();
  await sleep(500);
  assert.equal(await log(), 'mousedown,mouseup,click', 'no second click after the answer');

  await page(`b.addEventListener('mousedown', () => alert('pressed'), { once: true });`);
  e = await failure(A.call('browser_click', { tabId, target: '#b' }));
  assert.equal(e.code, 'INPUT_INTERRUPTED', e.message);
  assert.match(e.message, /2 of 3 input steps/);
  await answer();
  await sleep(500);
  assert.equal(await log(), 'mousedown', 'the press is not completed to a click after the answer');
  await A.call('browser_click', { tabId, target: '#b' });
  assert.equal(await log(), 'mousedown,mousedown,mouseup,click', 'the next click is whole');

  await page(`i.addEventListener('keydown', () => alert('key'), { once: true });`);
  e = await failure(A.call('browser_type', { tabId, target: '#i', text: 'abc', slowly: true }));
  assert.equal(e.code, 'INPUT_INTERRUPTED', e.message);
  assert.match(e.message, /1 of 6 input steps/);
  await answer();
  await sleep(500);
  assert.equal(await evaluate(`document.getElementById('i').value`), 'a', 'nothing more is typed after the answer');
});

test('a dialog from a timer ends the command it interrupts; one from a change handler is named too', async () => {
  await page('');
  let e = await failure(A.call('browser_evaluate', { tabId, expression: `new Promise(() => setTimeout(() => alert('Session over'), 300))` }));
  assert.equal(e.code, 'DIALOG_OPEN', e.message);
  assert.match(e.message, /"Session over".*Runtime\.\w+ was running when it opened/);
  await answer();
  await page(`s.addEventListener('change', () => log.push(prompt('Why?')));`);
  e = await failure(A.call('browser_select', { tabId, target: '#s', values: 'two' }));
  assert.equal(e.code, 'DIALOG_OPEN', e.message);
  assert.match(e.message, /prompt dialog is open: "Why\?"/);
  await answer(true, 'because');
  assert.equal(await log(), 'because');
});

test('"Leave site?" ends a navigation, a reload and a link click at once, and its answer decides', async () => {
  const dirty = async () => {
    await page(`addEventListener('beforeunload', (e) => e.preventDefault());`);
    await A.call('browser_click', { tabId, target: '#b' }); // Chrome asks only after the page got input
  };
  const where = async () => {
    await sleep(300);
    return await evaluate('location.pathname + location.search');
  };
  await dirty();
  let e = await failure(A.call('browser_navigate', { tabId, url: `${SITE}/?left=1` }));
  assert.equal(e.code, 'DIALOG_OPEN', e.message);
  assert.match(e.message, /beforeunload dialog is open.*accepts it \(leaves the page\)/);
  await answer(false);
  assert.equal(await where(), '/results.html');
  assert.equal(await log(), 'mousedown,mouseup,click', 'still the same document');
  e = await failure(A.call('browser_navigate', { tabId, reload: true }));
  assert.equal(e.code, 'DIALOG_OPEN', e.message);
  await answer(false);
  assert.equal(await log(), 'mousedown,mouseup,click');
  const r = await soon(A.call('browser_click', { tabId, target: '#a' }));
  assert.equal(r.dialog.type, 'beforeunload');
  await answer(true);
  assert.equal(await where(), '/');
});

test('browser_run answers a confirm its own click opened', async () => {
  await page(`b.addEventListener('click', () => log.push('answer ' + confirm('Sure?')));`);
  const r = await soon(A.callRaw('browser_run', { tabId, script: `const c = await click('#b'); await dialog(true); return [c.dialog.message, await evaluate('log.at(-1)')];` }));
  assert.ok(!r.isError, r.content[0].text);
  assert.deepEqual(JSON.parse(r.content[0].text).result, ['Sure?', 'answer true']);
});

test('a page that opens a dialog as it loads fails the navigation with DIALOG_OPEN, and can still be left', async () => {
  const e = await failure(A.call('browser_navigate', { tabId, url: `${SITE}/alert-on-load.html` }));
  assert.equal(e.code, 'DIALOG_OPEN', e.message);
  assert.match(e.message, /"Welcome"/);
  const r = await soon(A.call('browser_navigate', { tabId, url: `${SITE}/results.html` }));
  assert.match(r.url, /results\.html$/);
});

test('a take-over while a dialog is open is still a hard stop, and leaves the page to the human', async () => {
  await page(`b.addEventListener('mousedown', () => alert('mine'), { once: true });`);
  // The human's side, before the dialog: only a session that saw it open can answer it.
  const human = await h.humanSession('/results.html');
  await h.browser.send('Page.enable', {}, human);
  await failure(A.call('browser_click', { tabId, target: '#b' }));
  const ext = await h.extensionPage('overview.html', { background: true });
  assert.equal((await h.humanAction(ext, 'takeover', spaceId)).ok, true);
  for (const [tool, args] of [['browser_click', { target: '#b' }], ['browser_dialog', { accept: true }], ['browser_navigate', { url: SITE }]] as const) {
    assert.equal((await failure(A.call(tool, { tabId, ...args }))).code, 'USER_IN_CONTROL', tool);
  }
  await h.browser.send('Page.handleJavaScriptDialog', { accept: true }, human);
  await sleep(500);
  assert.equal(await h.eval(human, 'log.join()'), 'mousedown', 'nothing of the interrupted click goes on');
  await h.humanClick(human, 144, 84);
  assert.equal(await h.eval(human, 'log.join()'), 'mousedown,mousedown,mouseup,click', 'the human has the page');
  assert.equal((await h.humanAction(ext, 'giveback', spaceId)).ok, true);
  await A.call('browser_click', { tabId, target: '#b' });
});

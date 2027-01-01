// A wait that explains itself: it ends early when a popup opens over the page, not for anything
// that leaves the page usable, and a timeout says what the page shows.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let tabId: number;
type Fail = Error & { code?: string };
const OFFER = /"Get Plus 50% off" opened over the page\. Buttons: "Claim offer", "Maybe later", "Close"\. Nothing was clicked/;

before(async () => {
  await h.start();
  A = await h.agent('wait-popups');
  ({ tabId } = await A.call('spaces_create', { name: 'wait popups' }));
});
after(async () => {
  await h.stop();
});

const open = (query = '') => A.call('browser_navigate', { tabId, url: `${SITE}/wait-popups.html${query}` });
const page = (expression: string, frameId?: string) => A.call('browser_evaluate', { tabId, expression, ...(frameId ? { frameId } : {}) });
/** The error of a wait for something that never comes. */
async function failed(args: object = {}): Promise<{ e: Fail; ms: number }> {
  const t0 = Date.now();
  const e = await A.call('browser_wait', { tabId, selector: '#done', timeoutMs: 6000, ...args }).then(() => null, (x: Fail) => x);
  assert.ok(e, 'the wait must fail');
  return { e, ms: Date.now() - t0 };
}

for (const kind of ['modal', 'overlay', 'shadow', 'frame', 'crossframe']) {
  test(`a popup that opens during the wait ends it early: ${kind}`, async () => {
    await open();
    await page(`show('${kind}', 800)`);
    const { e, ms } = await failed({ timeoutMs: 15_000 });
    assert.equal(e.code, 'INTERRUPTED', e.message);
    assert.match(e.message, OFFER);
    assert.ok(ms < 8000, `${ms} ms`);
    assert.equal((await page('window.clicked || 0')).value, 0);
  });
}

test('a modal dialog beside the centre counts when its backdrop takes the page', async () => {
  await open();
  await page(`show('aria', 500)`);
  const { e } = await failed();
  assert.equal(e.code, 'INTERRUPTED', e.message);
  assert.match(e.message, /"Terms have changed" opened over the page\. Buttons: "Accept"\./);
});

for (const where of ['same', 'cross']) {
  test(`a popup inside an iframe of the page: ${where}-site`, async () => {
    await open(`?frame=${where}`);
    await A.call('browser_wait', { tabId, function: where === 'same' ? `document.getElementById('app').contentWindow.show` : 'true', load: true });
    let frameId: string | undefined;
    if (where === 'cross') {
      for (let i = 0; i < 50 && !frameId; i++) {
        frameId = (await A.call('browser_frames', { tabId })).frames.find((f: { outOfProcess: boolean; sessionId?: string; frameId: string }) => f.outOfProcess && f.sessionId)?.frameId;
        if (!frameId) await sleep(100);
      }
      assert.ok(frameId);
      await page(`show('overlay', 1500)`, frameId);
    } else await page(`document.getElementById('app').contentWindow.show('overlay', 1500)`);
    const { e } = await failed({ timeoutMs: 10_000 });
    assert.equal(e.code, 'INTERRUPTED', e.message);
    assert.match(e.message, OFFER);
  });
}

for (const [what, call] of [
  ['a cookie bar', `show('cookies', 300)`], ['a toast', `show('toast', 300)`], ['a dialog in a corner', `show('corner', 300)`],
  ['a loading overlay that stays', `show('spinner', 300)`], ['an overlay with a button that goes away at once', `show('busy', 300, 250)`],
  ['a new view of the app', `show('view', 300)`], ['a new view under the app\'s header', `shell(), show('view', 300)`],
]) {
  test(`does not interrupt: ${what}`, async () => {
    await open();
    await page(call);
    const { e } = await failed({ timeoutMs: 2500 });
    assert.equal(e.code, 'TIMEOUT', e.message);
  });
}

test('a popup over an app with a header and a background still interrupts', async () => {
  await open();
  await page(`shell(), show('overlay', 300)`);
  const { e } = await failed();
  assert.equal(e.code, 'INTERRUPTED', e.message);
  assert.match(e.message, OFFER);
});

test('waitForText of an action waits on behind a popup that the action opened', async () => {
  await open();
  await page(`document.getElementById('status').onclick = () => { show('job', 600); setTimeout(() => { document.querySelector('.left').textContent = 'Ready now'; }, 2600); }, true`);
  const r = await A.call('browser_click', { tabId, target: '#status', waitForText: 'Ready now' });
  assert.equal(r.appeared, 'Ready now', JSON.stringify(r));
});

test('a popup that was open before the wait does not interrupt, and the timeout names it', async () => {
  for (const kind of ['modal', 'overlay']) {
    await open(`?open=${kind}`);
    const { e } = await failed({ timeoutMs: 1800 });
    assert.equal(e.code, 'TIMEOUT', e.message);
    assert.match(e.message, /Over the page: "Get Plus 50% off"\. Buttons: "Claim offer", "Maybe later", "Close"\./);
  }
});

test('a page that replaces this one starts afresh: what it came with is not news', async () => {
  await open();
  await page(`setTimeout(() => location.assign('/wait-popups.html?open=modal'), 400), true`);
  const { e } = await failed({ timeoutMs: 3000 });
  assert.equal(e.code, 'TIMEOUT', e.message);
  assert.match(e.message, /Over the page: "Get Plus 50% off"/);
});

test('the condition wins over a popup, and a popup that holds what is waited for is left alone', async () => {
  await open();
  await page(`show('modal', 0), setTimeout(() => { document.getElementById('status').textContent = 'All done'; }, 300), true`);
  const r = await A.call('browser_wait', { tabId, text: 'All done', timeoutMs: 5000 });
  assert.equal(r.satisfied, true);
  // The dialog of the job itself, with a Cancel button: the wait is for its text to go.
  await open();
  await page(`show('job', 0), setTimeout(() => { document.querySelector('.left').textContent = 'Ready'; }, 2500), true`);
  await sleep(50);
  await A.call('browser_wait', { tabId, textGone: 'Exporting...', timeoutMs: 6000 });
  await open();
  await page(`show('job', 300), setTimeout(() => { document.querySelector('.left').remove(); }, 2500), true`);
  await A.call('browser_wait', { tabId, function: `document.querySelector('.card') && !document.querySelector('.left')`, selector: '.left', state: 'hidden', timeoutMs: 6000 });
});

test('onInterrupt: "ignore" waits on, and the timeout still names the popup', async () => {
  await open();
  await page(`show('modal', 300)`);
  const { e, ms } = await failed({ timeoutMs: 2500, onInterrupt: 'ignore' });
  assert.equal(e.code, 'TIMEOUT');
  assert.ok(ms >= 2500, `${ms} ms`);
  assert.match(e.message, /Over the page: "Get Plus 50% off"/);
  // A plain pause stays one.
  await open();
  await page(`show('modal', 100)`);
  assert.deepEqual(await A.call('browser_wait', { tabId, delayMs: 1500 }), { waited: 1500 });
});

test('browser_run: a script can catch INTERRUPTED and go on, or opt out', async () => {
  await open();
  const r = await A.call('browser_run', { tabId, script: `
    await evaluate("show('modal', 300)");
    let caught;
    try { await wait({ selector: '#done', timeoutMs: 8000 }); } catch (e) { caught = { code: e.code, message: e.message }; }
    await click('text=Maybe later');
    await evaluate("document.querySelector('dialog').close()");
    await evaluate("show('modal', 300)");
    let second;
    try { await wait({ selector: '#done', timeoutMs: 2000, onInterrupt: 'ignore' }); } catch (e) { second = e.code; }
    let bad;
    try { await wait({ selector: '#done', onInterrupt: 'close' }); } catch (e) { bad = e.code; }
    return { caught, second, bad, clicked: await evaluate('window.clicked') };` });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  assert.equal(r.result.caught.code, 'INTERRUPTED');
  assert.match(r.result.caught.message, OFFER);
  assert.deepEqual([r.result.second, r.result.bad, r.result.clicked], ['TIMEOUT', 'BAD_REQUEST', 1]);
});

test('waitFor of browser_navigate is interrupted too, and says the page is open', async () => {
  const e = await A.call('browser_navigate', { tabId, url: `${SITE}/wait-popups.html?late=modal`, waitFor: '#done', timeoutMs: 12_000 }).then(() => null, (x: Fail) => x);
  assert.ok(e);
  assert.equal(e.code, 'INTERRUPTED', e.message);
  assert.match(e.message, /The page is open: go on with browser_wait/);
});

test('a timeout says where the page is, whether it still changes, and how its text ends', async () => {
  await open();
  await page(`document.getElementById('pw').value = 'hunter2-secret', document.getElementById('status').textContent = 'Say "hi" ' + 'x '.repeat(400) + 'the end'`);
  await sleep(300);
  let { e } = await failed({ text: 'Never', timeoutMs: 2600 });
  assert.equal(e.code, 'TIMEOUT');
  assert.match(e.message, /^(TIMEOUT: )?Condition not met within 2600 ms: \{[^}]*\}\. The page had not changed for \d s\. URL: http\S+wait-popups\.html /);
  assert.doesNotMatch(e.message, /tabId|timeoutMs|hunter2|Over the page/);
  assert.match(e.message, /Page text ends: "…[^"]*the end( Password)?"$/);
  assert.ok(e.message.length < 700, `${e.message.length}`);
  await page(`setInterval(() => { document.getElementById('status').textContent = 'Step ' + Date.now(); }, 200), fetch('/api/data?delay=5000'), true`);
  ({ e } = await failed({ timeoutMs: 1500 }));
  assert.match(e.message, /The page was still changing \(1 request in flight\)\./);
  // A page that is stuck does not hold the answer up.
  await page(`setTimeout(() => { const t = Date.now(); while (Date.now() - t < 6000); }, 200), true`);
  const stuck = await failed({ timeoutMs: 1500 });
  assert.match(stuck.e.message, /The page did not answer/);
  assert.ok(stuck.ms < 4500, `${stuck.ms} ms`);
});

// Chrome drops all input to a tab while a browser dialog covers it (the HTTP sign-in prompt, a
// password breach warning) and still answers CDP as if the input went through. The agent must be
// told, not handed a click or a key that silently did nothing. Input that goes past the page on
// purpose (into a plugin, a frame, a page popup) must not be mistaken for that.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, REMOTE_SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let tabId: number;
const code = (e: unknown) => (e as { code?: string } | null)?.code;
const evaluate = async (expression: string) => (await A.call('browser_evaluate', { tabId, expression })).value;
const choice = () => evaluate('document.body.dataset.choice ?? null');

before(async () => {
  await h.start();
  A = await h.agent('input-blocked');
  ({ tabId } = await A.call('spaces_create', { name: 'input-blocked' }));
});
after(async () => {
  await h.stop();
});

test('input Chrome holds back behind its sign-in dialog fails with INPUT_BLOCKED, and works again once the dialog is gone', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/results.html` });
  await A.call('browser_click', { tabId, target: '#new' });
  assert.equal(await choice(), 'new', 'clicks reach the page before the dialog');
  // A frame filled with document.open, as ads and editors are, takes nothing from what the page can tell.
  await evaluate(`(() => { const d = document.body.appendChild(document.createElement('iframe')).contentDocument; setTimeout(() => { d.open(); d.write('<p>ad'); d.close(); }, 200); return new Promise((r) => setTimeout(r, 400, 1)); })()`);
  // A request that needs HTTP authentication: Chrome shows its sign-in dialog over the tab.
  await evaluate(`(fetch('/api/auth-required').catch(() => {}), 1)`);
  let blocked: unknown;
  // When the dialog comes up between the press and the release of a click, the press reached the
  // page and the release is dropped: no click, and nothing tells. Only a release is not checked,
  // so this can happen once, right before the dialog holds everything back.
  let lostRelease = -1;
  for (let i = 0; i < 50 && !blocked; i++) {
    await evaluate('delete document.body.dataset.choice');
    try {
      await A.call('browser_click', { tabId, target: '#folder' });
    } catch (e) {
      blocked = e;
      break;
    }
    if (await choice() === null) {
      assert.equal(lostRelease, -1, `click ${i + 1} was reported as done, but the page never got it`);
      lostRelease = i;
      continue;
    }
    // Until the dialog is up the click lands; a click that "worked" without reaching the page
    // is the silent failure this test is about.
    assert.equal(lostRelease, -1, `click ${lostRelease + 1} was reported as done, but the page never got it`);
    await sleep(100);
  }
  assert.equal(code(blocked), 'INPUT_BLOCKED', String(blocked));
  assert.match(String(blocked), /did not reach the page/);
  assert.match(String(blocked), /close the dialog, then retry\.$/);
  assert.equal(await choice(), null, 'the page saw nothing of the blocked click');
  // Keys are held back too, and browser_type types nothing.
  await evaluate(`(() => { window.__keys = 0; addEventListener('keydown', () => window.__keys++); document.getElementById('route').focus(); return 1; })()`);
  await assert.rejects(A.call('browser_press', { tabId, keys: 'Space' }), (e: Error) => code(e) === 'INPUT_BLOCKED' && /key press/.test(e.message));
  await assert.rejects(A.call('browser_type', { tabId, target: '#search', text: 'cats' }), (e: Error) => code(e) === 'INPUT_BLOCKED');
  const page = await evaluate(`({ keys: window.__keys, search: document.getElementById('search').value, pressed: document.getElementById('route').getAttribute('aria-pressed') })`);
  assert.deepEqual(page, { keys: 0, search: '', pressed: 'false' });
  // Leaving for another site closes the dialog: input reaches the page again.
  await A.call('browser_navigate', { tabId, url: `${REMOTE_SITE}/results.html` });
  await A.call('browser_click', { tabId, target: '#folder' });
  assert.equal(await choice(), 'folder');
});

test('a dialog that opens partway through typing: the agent is told some of the text went in, and never which key was held back', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/input-blocked.html?authOnKey=1` });
  const text = 'Q'.repeat(60);
  // The first key typed opens the sign-in dialog; the rest of the text is held back.
  const e = await A.call('browser_type', { tabId, target: '#slow', text, slowly: true }).then(() => null, (err: Error) => err);
  assert.equal(code(e), 'INPUT_BLOCKED', String(e));
  const typed = await evaluate(`document.getElementById('slow').value`) as string;
  assert.ok(typed.length >= 1 && typed.length < text.length, `typed ${typed.length} of ${text.length} characters`);
  // Retrying the whole action would type the text again after what went in.
  assert.doesNotMatch(e!.message, /then retry/);
  assert.match(e!.message, /Earlier input of this action went out before it.*check the page and do only what is missing/);
  // The key held back may be a character of a password: the message does not say which.
  assert.doesNotMatch(e!.message, /Q/);
  await A.call('browser_navigate', { tabId, url: `${REMOTE_SITE}/results.html` });
});

test('presses and keys that go into a PDF viewer, an <object>, a cross-site frame or a page popup are not reported as blocked', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/input-blocked.html`, waitFor: 'text=Hit remote' });
  // Chrome's PDF viewer is a frame of its own, where no content script runs: the press and the
  // keys go there, and the page around it sees nothing of them.
  const pdfFrame = async () => (await A.call('browser_frames', { tabId })).frames.some((f: { ownerElement?: string }) => f.ownerElement === 'embed#pdf');
  for (let i = 0; i < 50 && !(await pdfFrame()); i++) await sleep(100);
  assert.ok(await pdfFrame(), 'the PDF viewer has a frame in the <embed>');
  await A.call('browser_click', { tabId, target: '#pdf' });
  await A.call('browser_press', { tabId, keys: 'a' });
  // An <object> holding a document of its own.
  await A.call('browser_click', { tabId, target: '#obj' });
  // A cross-site frame: the press and the keys reach its document, not the page's.
  await A.call('browser_click', { tabId, target: 'text=Hit remote' });
  await A.call('browser_click', { tabId, target: '[aria-label="Field remote"]' });
  await A.call('browser_press', { tabId, keys: 'z' });
  for (let i = 0; i < 20 && (await evaluate('window.seen.length')) < 2; i++) await sleep(50);
  assert.deepEqual(await evaluate('window.seen'), ['remote:click', 'remote:key z']);
  // A date picker is a page popup: while it is open, keys go to it and not to the page.
  await A.call('browser_click', { tabId, target: '#date' });
  await evaluate(`(document.getElementById('date').showPicker(), 1)`);
  await sleep(300);
  await A.call('browser_press', { tabId, keys: '1' });
  await A.call('browser_press', { tabId, keys: 'Escape' });
});

test('a dialog that opens on the click of browser_type: the agent is told the click went out, not to retry', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/input-blocked.html?authOnPress=1` });
  // The press on the field asks for HTTP authentication: the click and the focus go through, and
  // the sign-in dialog comes up once the 401 is back, normally before the text (a batch of its
  // own) starts. On a slow machine some keys may still get in first: either way the agent must
  // hear that the click went out.
  const text = 'Q'.repeat(60);
  const e = await A.call('browser_type', { tabId, target: '#slow', text, slowly: true }).then(() => null, (err: Error) => err);
  assert.equal(code(e), 'INPUT_BLOCKED', String(e));
  assert.equal(await evaluate('document.activeElement.id'), 'slow', 'the click went through');
  const typed = (await evaluate(`document.getElementById('slow').value`) as string).length;
  assert.ok(typed < text.length, `typed ${typed} of ${text.length} characters`);
  // Retrying would click the field again (and type again what went in).
  assert.doesNotMatch(e!.message, /then retry\./);
  const before = typed === 0 ? '#slow was clicked' : `#slow was clicked, then \\d+ of \\d+ input steps of the next batch`;
  assert.match(e!.message, new RegExp(`Earlier input of this action went out before it \\(${before}\\).*check the page and do only what is missing`));
  assert.doesNotMatch(e!.message, /Q/);
  await A.call('browser_navigate', { tabId, url: `${REMOTE_SITE}/results.html` });
});

test('a press on a page that has not rendered yet is not blamed on a browser dialog', async () => {
  // A render-blocking stylesheet keeps the page from rendering for a while, with no dialog
  // anywhere. Chrome holds the press until it renders or delivers it anyway (it does not answer
  // for it and drop it, as it does behind a dialog): the agent must not be told to hand off.
  await A.call('browser_navigate', { tabId, url: `${SITE}/render-blocked.html`, waitUntil: 'commit' });
  for (let i = 0; i < 50 && !(await evaluate(`!!document.getElementById('go')`).catch(() => false)); i++) await sleep(50);
  const e = await A.call('browser_click', { tabId, target: '#go' }).then(() => null, (err: Error) => err);
  assert.notEqual(code(e), 'INPUT_BLOCKED', String(e));
  assert.equal(await evaluate(`performance.getEntriesByType('paint').length`), 0, 'the click went out before the page rendered');
  // Once it renders, input reaches it.
  await A.call('browser_wait', { tabId, load: true, timeoutMs: 20000 });
  await evaluate('delete document.body.dataset.clicked');
  await A.call('browser_click', { tabId, target: '#go' });
  assert.equal(await evaluate('document.body.dataset.clicked ?? null'), 'yes');
});

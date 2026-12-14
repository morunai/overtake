// Chrome drops all input to a tab while a browser dialog covers it (the HTTP sign-in prompt, a
// password breach warning) and still answers CDP as if the input went through. The agent must be
// told, not handed a click or a key that silently did nothing.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, REMOTE_SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let tabId: number;
const code = (e: unknown) => (e as { code?: string }).code;
const choice = async () => (await A.call('browser_evaluate', { tabId, expression: 'document.body.dataset.choice ?? null' })).value;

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
  // A request that needs HTTP authentication: Chrome shows its sign-in dialog over the tab.
  await A.call('browser_evaluate', { tabId, expression: `(fetch('/api/auth-required').catch(() => {}), 1)` });
  let blocked: unknown;
  for (let i = 0; i < 50 && !blocked; i++) {
    await A.call('browser_evaluate', { tabId, expression: 'delete document.body.dataset.choice' });
    try {
      await A.call('browser_click', { tabId, target: '#folder' });
    } catch (e) {
      blocked = e;
      break;
    }
    // Until the dialog is up the click lands; a click that "worked" without reaching the page
    // is the silent failure this test is about.
    assert.equal(await choice(), 'folder', `click ${i + 1} was reported as done, but the page never got it`);
    await sleep(100);
  }
  assert.equal(code(blocked), 'INPUT_BLOCKED', String(blocked));
  assert.match(String(blocked), /did not reach the page/);
  assert.equal(await choice(), null, 'the page saw nothing of the blocked click');
  // Keys are held back too, and browser_type types nothing.
  await A.call('browser_evaluate', { tabId, expression: `(() => { window.__keys = 0; addEventListener('keydown', () => window.__keys++); document.getElementById('route').focus(); return 1; })()` });
  await assert.rejects(A.call('browser_press', { tabId, keys: 'Space' }), (e: Error) => code(e) === 'INPUT_BLOCKED' && /key press/.test(e.message));
  await assert.rejects(A.call('browser_type', { tabId, target: '#search', text: 'cats' }), (e: Error) => code(e) === 'INPUT_BLOCKED');
  const page = (await A.call('browser_evaluate', { tabId, expression: `({ keys: window.__keys, search: document.getElementById('search').value, pressed: document.getElementById('route').getAttribute('aria-pressed') })` })).value;
  assert.deepEqual(page, { keys: 0, search: '', pressed: 'false' });
  // Leaving for another site closes the dialog: input reaches the page again.
  await A.call('browser_navigate', { tabId, url: `${REMOTE_SITE}/results.html` });
  await A.call('browser_click', { tabId, target: '#folder' });
  assert.equal(await choice(), 'folder');
});

// Side panel: the repro report the agent builds, the tab's network and console (credentials
// masked), and the buttons the human uses there (save the report, stop the recording).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { Harness, SITE, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let tabId: number;
let spaceId: number;
let P: string; // the panel page
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const text = (sel: string) => h.eval<string>(P, `[...document.querySelectorAll(${JSON.stringify(sel)})].map((e) => e.textContent).join('\\n')`);
async function until<T>(fn: () => Promise<T>, ok: (v: T) => boolean, ms = 5000): Promise<T> {
  const end = Date.now() + ms;
  let v = await fn();
  while (!ok(v) && Date.now() < end) {
    await sleep(100);
    v = await fn();
  }
  return v;
}

before(async () => {
  await h.start();
  A = await h.agent('claude-code-panel');
  const sp = await A.call('spaces_create', { name: 'Panel', url: `${SITE}/shop` });
  tabId = sp.tabId;
  spaceId = sp.spaceId;
  await A.call('browser_wait', { tabId, selector: '#add' });
  P = await h.extensionPage(`panel.html?windowId=${sp.windowId}`);
});
after(() => h.stop());

test('the panel follows the agent tab: status, then the report as it is built', async () => {
  assert.match(await until(() => text('#whoText'), (t) => /is driving/.test(t)), /Claude Code is driving/);
  assert.match(await text('#pane-repro'), /No repro report yet/);

  await A.call('browser_report', { tabId, action: 'start', title: 'Add to cart keeps the cart empty', bugId: 'TEST-9', expected: 'Cart: 1', actual: 'Cart: 0' });
  await A.call('browser_report', { tabId, action: 'step', step: 'Add the lamp to the cart' });
  const click = await A.call('browser_click', { tabId, target: '#add' });
  const post = click.requests.find((q: { method: string }) => q.method === 'POST');
  await A.call('browser_report', { tabId, action: 'step', step: 'Check the cart' });
  await A.call('browser_report', { tabId, action: 'note', requestId: post.requestId, purpose: 'Adds the product to the cart', fields: [{ name: 'form_key', expected: 'abcd1234efgh5678 (cookie)', actual: 'zyxw9876vuts5432 (page)' }] });
  const repro = await until(() => text('#pane-repro'), (t) => /Adds the product to the cart/.test(t));
  assert.match(repro, /TEST-9 · QC repro/);
  assert.match(repro, /Add to cart keeps the cart empty/);
  assert.match(repro, /1Add the lamp to the cart/);
  assert.match(repro, /POST\/shop\/cart\/add302 → \/shop/);
  assert.match(repro, /form_keyexpectedabcd…78 \(cookie\)actualzyxw…32 \(page\)/, 'compared fields, tokens shortened');
  assert.match(await text('#whoSub'), /Step 2 of 2/);
});

test('network and console of the tab, with credentials masked', async () => {
  // fetch resolves at headers. Consume the body and wait for the panel's loadingFinished duration.
  await A.call('browser_evaluate', { tabId, expression: `fetch('/api/session?token=abc123secret').then((r) => r.json()).then(() => console.error('boom from the page'))` });
  await h.eval(P, `document.querySelector('[data-tab=net]').click()`);
  const duration = await until(() => text('#netList .nrow[title*="/api/session"]:has(.chip.ok) .t'), Boolean);
  assert.ok(duration, 'the session request finished successfully');
  const net = await text('#netList');
  assert.doesNotMatch(net, /abc123secret/, 'query tokens masked');
  assert.match(net, /POST\/shop\/cart\/addDocument302/);
  await h.eval(P, `[...document.querySelectorAll('.nrow')].find((r) => r.textContent.includes('/api/session')).click()`);
  await until(() => text('#netDetail'), (t) => /Response headers/i.test(t));
  await h.eval(P, `[...document.querySelectorAll('#netDetail button')].find((b) => b.textContent.includes('Load response'))?.click()`);
  const detail = await until(() => text('#netDetail'), (t) => /"ok"/.test(t));
  assert.doesNotMatch(detail, /test-session-secret|test-access-secret/, 'Set-Cookie and token fields in the body are masked');
  assert.match(detail, /"user": "tester"/);
  await h.eval(P, `document.querySelector('[data-tab=console]').click()`);
  assert.match(await until(() => text('#conList'), (t) => /boom from the page/.test(t)), /boom from the page/);
});

test('panel buttons: save the report, stop the recording', async () => {
  await A.call('browser_record', { tabId, action: 'start' });
  assert.match(await until(() => h.eval<string>(P, `document.getElementById('rec').hidden ? '' : document.getElementById('rec').textContent`), (t) => /REC/.test(t)), /Stop recording/);
  await h.eval(P, `document.querySelector('[data-tab=repro]').click(); document.getElementById('saveReport').click()`);
  const saved = await until(() => text('#saved'), (t) => /Saved to/.test(t), 10000);
  const dir = saved.replace(/^Saved to /, '').replace(/Copy path$/, '').trim();
  assert.ok(existsSync(join(dir, 'report.md')), dir);

  await h.eval(P, `document.getElementById('recStop').click()`);
  const done = await until(() => text('#recDone'), (t) => /recording\.html/.test(t), 15000);
  assert.match(done, /stopped by you/);
  const r = await A.call('browser_record', { tabId, action: 'stop' });
  assert.equal(r.stoppedBy, 'the user', 'the agent learns the user stopped it');
});

test('network details reset when switching to another tab', async () => {
  await h.eval(P, `document.querySelector('[data-tab=net]').click()`);
  await until(() => text('#netList'), (t) => /api\/session/.test(t));
  await h.eval(P, `[...document.querySelectorAll('.nrow')].find((r) => r.textContent.includes('/api/session')).click()`);
  assert.match(await until(() => text('#netDetail'), (t) => /Response headers/.test(t)), /api\/session/);
  const other = await A.call('browser_tabs', { action: 'new', spaceId, url: `${SITE}/inputs` });
  try {
    await A.call('browser_evaluate', { tabId: other.tabId, expression: `fetch('/api/data?panelOther=1')` });
    assert.match(await until(() => text('#netList'), (t) => /panelOther/.test(t)), /panelOther/);
    assert.equal(await h.eval<boolean>(P, `document.getElementById('netDetail').hidden`), true);
    assert.equal(await text('#netDetail'), '', 'the previous tab details must be discarded');
    await h.eval(P, `document.querySelector('.nrow').click()`);
    assert.match(await until(() => text('#netDetail'), (t) => /Response headers/.test(t)), /panelOther/);
    await A.call('browser_tabs', { action: 'select', tabId });
    await until(() => text('#netList'), (t) => /api\/session/.test(t));
    assert.equal(await h.eval<boolean>(P, `document.getElementById('netDetail').hidden`), true);
    assert.equal(await text('#netDetail'), '', 'switching back also clears the selected request');
  } finally {
    await A.call('browser_tabs', { action: 'close', tabId: other.tabId });
    await A.call('browser_tabs', { action: 'select', tabId });
  }
});

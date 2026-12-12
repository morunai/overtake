// Repro report: steps, the requests each step caused (a form POST answered by a redirect, an
// API call), screenshots, agent notes and the exported Markdown with a cURL to replay.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { Harness, SITE, reEscape, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let tabId: number;
const out = mkdtempSync(join(tmpdir(), 'overtake-report-'));

before(async () => {
  await h.start();
  A = await h.agent('claude-code-report');
  ({ tabId } = await A.call('spaces_create', { name: 'Repro', url: `${SITE}/shop` }));
  await A.call('browser_wait', { tabId, selector: '#add' });
});
after(async () => {
  await h.stop();
  rmSync(out, { recursive: true, force: true });
});

test('a report groups requests by step, keeps the redirect hop and exports Markdown', async () => {
  const started = await A.call('browser_report', { tabId, action: 'start', title: 'Add to cart keeps the cart empty', bugId: 'TEST-1', environment: 'local test shop', preconditions: ['A fresh session'], expected: 'Cart shows 1', actual: 'Cart shows 0' });
  assert.equal(started.started, 'Add to cart keeps the cart empty');

  await A.call('browser_report', { tabId, action: 'step', step: 'Open the product page', how: 'Open /shop.' });
  await A.call('browser_navigate', { tabId, url: `${SITE}/shop`, waitFor: '#add' });

  const s2 = await A.call('browser_report', { tabId, action: 'step', step: 'Add the lamp to the cart' });
  assert.equal(s2.closed.n, 1);
  assert.ok(s2.closed.requests.some((q: { request: string }) => q.request === 'GET /shop'), JSON.stringify(s2.closed));
  assert.equal(s2.closed.screenshot, 'taken');

  const click = await A.call('browser_click', { tabId, target: '#add' });
  const post = (click.requests ?? []).find((q: { method: string }) => q.method === 'POST');
  assert.ok(post?.requestId, `action results carry requestIds while a report is open: ${JSON.stringify(click.requests)}`);
  assert.equal(post.status, 302, 'the POST keeps its own 302, not the GET it redirected to');

  await A.call('browser_report', { tabId, action: 'step', step: 'Check the cart', expect: 'Cart: 1' });
  await A.call('browser_report', { tabId, action: 'note', requestId: post.requestId, purpose: 'Adds the product to the cart', fields: [{ name: 'form_key', expected: 'k3y4from5cookie6789 (cookie)', actual: 'same' }] });
  await A.call('browser_report', { tabId, action: 'note', note: 'The count comes from /api/cart.' });
  await A.call('browser_report', { tabId, action: 'update', attempts: { reproduced: 1, total: 1 }, hypothesis: 'Only a test: the cart works here.' });

  const draft = await A.call('browser_report', { tabId, action: 'get' });
  assert.equal(draft.steps.length, 3);
  assert.deepEqual(draft.steps[1].actions, ['Click the "Add to cart" button']);

  const r = await A.call('browser_report', { tabId, action: 'export', dir: out });
  assert.deepEqual(r.missingScreenshots, []);
  for (const f of ['report.md', 'report.json', 'step-1.png', 'step-2.png', 'step-3.png']) assert.ok(existsSync(join(r.dir, f)), f);
  const md = readFileSync(join(r.dir, 'report.md'), 'utf8');
  assert.match(md, /^# TEST-1 · Add to cart keeps the cart empty/);
  assert.match(md, /### 1\. Open the product page\n\nOpen \/shop\./);
  assert.match(md, /### 2\. Add the lamp to the cart\n\n- Click the "Add to cart" button/);
  assert.match(md, /\| `POST \/shop\/cart\/add` \| 302 → \/shop \| \d+ ms \| Adds the product to the cart \|/);
  assert.match(md, /\| `GET \/api\/cart` \| 200 \|/);
  assert.match(md, /Expect: Cart: 1/);
  assert.match(md, /> Note: The count comes from \/api\/cart\./);
  assert.match(md, /\| form_key \| k3y4…89 \(cookie\) \| same \|/);
  assert.match(md, /Request body:\n\n```\nform_key=\w+&product=42&qty=1\n```/);
  assert.match(md, /Response: 302 Found · Location: \/shop/);
  assert.match(md, new RegExp(`curl -X POST '${reEscape(SITE)}/shop/cart/add'[\\s\\S]*-H 'Cookie: <your session cookies>'[\\s\\S]*--data-raw 'form_key=`));
  assert.match(md, /written by Claude Code/);
});

test('browser_run scripts mark report steps with step()', async () => {
  await A.call('browser_report', { tabId, action: 'start', title: 'Scripted repro' });
  const run = await A.call('browser_run', { tabId, script: `await step('Open the shop', { how: 'Open /shop' }); await navigate(${JSON.stringify(`${SITE}/shop`)}, { waitFor: '#add' }); await step('Add to cart'); await click('#add'); return 'done';` });
  assert.equal(run.ok, true, JSON.stringify(run));
  const d = await A.call('browser_report', { tabId, action: 'get' });
  assert.deepEqual(d.steps.map((s: { title: string }) => s.title), ['Open the shop', 'Add to cart']);
  assert.equal(d.steps[0].screenshot, 'taken');
  assert.deepEqual(d.steps[1].actions, ['Click the "Add to cart" button']);
  assert.ok(d.steps[1].requests.some((q: { request: string; status: string }) => q.request === 'POST /shop/cart/add' && q.status === '302 → /shop'), JSON.stringify(d.steps[1]));
});

test('after the tab closes, the report can be exported but not extended', async () => {
  const sp = await A.call('spaces_create', { name: 'Closing', url: `${SITE}/shop` });
  await A.call('browser_wait', { tabId: sp.tabId, selector: '#add' });
  await A.call('browser_report', { tabId: sp.tabId, action: 'start', title: 'Closed tab' });
  await A.call('browser_report', { tabId: sp.tabId, action: 'step', step: 'Look at the page' });
  await A.call('spaces_close', { spaceId: sp.spaceId });
  let r = await A.callRaw('browser_report', { tabId: sp.tabId, action: 'step', step: 'Too late' });
  for (let i = 0; i < 20 && !(r.isError && /TAB_CLOSED/.test(r.content[0].text)); i++) {
    await new Promise((res) => setTimeout(res, 100));
    r = await A.callRaw('browser_report', { tabId: sp.tabId, action: 'step', step: 'Too late' });
  }
  assert.ok(r.isError && /TAB_CLOSED/.test(r.content[0].text) && /export still writes it/.test(r.content[0].text), JSON.stringify(r.content));
  const x = await A.call('browser_report', { tabId: sp.tabId, action: 'export', dir: out });
  assert.ok(existsSync(join(x.dir, 'report.md')));
});

test('typing classification precedes scripts that remove a password and follows untargeted focus', async () => {
  const sp = await A.call('spaces_create', { name: 'Sensitive typing', url: `${SITE}/shop?token=test-only-url-secret` });
  await A.call('browser_wait', { tabId: sp.tabId, selector: '#add' });
  await A.call('browser_report', { tabId: sp.tabId, action: 'start', title: 'Sensitive typing' });
  await A.call('browser_report', { tabId: sp.tabId, action: 'step', step: 'Enter test credentials' });
  await A.call('browser_evaluate', { tabId: sp.tabId, expression: `(() => { const p = document.createElement('input'); p.id = 'access'; p.type = 'password'; p.setAttribute('aria-label', 'Access code'); p.oninput = () => p.remove(); document.body.prepend(p); return true; })()` });
  await A.call('browser_type', { tabId: sp.tabId, target: '#access', text: 'test-only-password-secret', submit: true });
  await A.call('browser_evaluate', { tabId: sp.tabId, expression: `(() => { const p = document.createElement('input'); p.name = 'otp'; p.id = 'otp'; document.body.prepend(p); p.focus(); return true; })()` });
  await A.call('browser_type', { tabId: sp.tabId, text: 'test-only-otp-secret' });
  await A.call('browser_evaluate', { tabId: sp.tabId, expression: `(() => { const p = document.createElement('input'); p.type = 'password'; p.setAttribute('aria-label', 'Access code'); document.body.prepend(p); p.focus(); return true; })()` });
  await A.call('browser_type', { tabId: sp.tabId, text: 'test-only-focused-password-secret' });
  const draft = await A.call('browser_report', { tabId: sp.tabId, action: 'get' });
  assert.doesNotMatch(JSON.stringify(draft), /test-only-(?:url|password|focused-password|otp)-secret/);
  assert.ok(draft.steps[0].actions.filter((a: string) => a.includes('(value hidden)')).length >= 3, JSON.stringify(draft));
  const exported = await A.call('browser_report', { tabId: sp.tabId, action: 'export', dir: out });
  assert.doesNotMatch(readFileSync(join(exported.dir, 'report.json'), 'utf8'), /test-only-(?:url|password|focused-password|otp)-secret/);
  await A.call('spaces_close', { spaceId: sp.spaceId });
});

test('closing a tab keeps requests from the unclosed final step', async () => {
  const sp = await A.call('spaces_create', { name: 'Closed evidence', url: `${SITE}/shop` });
  await A.call('browser_wait', { tabId: sp.tabId, selector: '#add' });
  await A.call('browser_report', { tabId: sp.tabId, action: 'start', title: 'Closed evidence' });
  await A.call('browser_report', { tabId: sp.tabId, action: 'step', step: 'Send failing request' });
  await A.call('browser_evaluate', { tabId: sp.tabId, expression: `fetch('/missing-close-evidence', {method: 'POST', body: 'password=test-only-close-secret'}).then(r => r.status)` });
  const requests = await A.call('browser_network', { tabId: sp.tabId, urlIncludes: 'missing-close-evidence' });
  assert.ok(JSON.stringify(requests).includes('404'), JSON.stringify(requests));
  await A.call('spaces_close', { spaceId: sp.spaceId });
  const exported = await A.call('browser_report', { tabId: sp.tabId, action: 'export', dir: out });
  const json = JSON.parse(readFileSync(join(exported.dir, 'report.json'), 'utf8'));
  assert.ok(json.steps[0].requests.some((q: { url: string; status: number }) => q.url.includes('missing-close-evidence') && q.status === 404), JSON.stringify(json));
  assert.doesNotMatch(JSON.stringify(json), /test-only-close-secret/);
});

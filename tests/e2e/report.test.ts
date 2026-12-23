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

/** The colours of a saved PNG at some points, and its size. */
async function colours(file: string, points: [number, number][]): Promise<{ size: number[]; at: number[][] }> {
  return (await A.call('browser_evaluate', { tabId, expression: `(async () => {
    const bytes = Uint8Array.from(atob('${readFileSync(file).toString('base64')}'), (c) => c.charCodeAt(0));
    const img = await createImageBitmap(new Blob([bytes], { type: 'image/png' }));
    const ctx = new OffscreenCanvas(img.width, img.height).getContext('2d');
    ctx.drawImage(img, 0, 0);
    return { size: [img.width, img.height], at: ${JSON.stringify(points)}.map(([x, y]) => [...ctx.getImageData(Math.floor(x), Math.floor(y), 1, 1).data.slice(0, 3)]) };
  })()` })).value;
}

test('a note with a target boxes that element in a picture of the step, also in an iframe', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/shop`, waitFor: '#add' });
  await A.call('browser_evaluate', { tabId, expression: `document.body.style.background = '#fff'; document.body.insertAdjacentHTML('beforeend', '<div style="height:1500px"></div><iframe id="f" style="width:300px;height:120px;border:7px solid #ccc" srcdoc="<body style=&quot;margin:20px&quot;><button id=in style=&quot;width:90px;height:30px&quot;>In frame</button>"></iframe><div style="height:900px"></div>'); true` });
  await A.call('browser_wait', { tabId, selector: '#in' });
  await A.call('browser_report', { tabId, action: 'start', title: 'Marked' });
  await A.call('browser_report', { tabId, action: 'step', step: 'Look at the button' });
  const noted = await A.call('browser_report', { tabId, action: 'note', target: '#add', note: 'It stays disabled' });
  assert.deepEqual(noted, { noted: 'step 1', pointsAt: 'button "Add to cart"' });
  const box = (await A.call('browser_evaluate', { tabId, expression: `(({ left, top, right, bottom }) => ({ left, top, right, bottom }))(document.querySelector('#add').getBoundingClientRect())` })).value;
  await A.call('browser_report', { tabId, action: 'step', step: 'Look into the frame' });
  await A.call('browser_report', { tabId, action: 'note', target: '#in', note: 'This one too' });
  const inner = (await A.call('browser_evaluate', { tabId, expression: `(() => { const f = document.querySelector('#f'), o = f.getBoundingClientRect(), r = f.contentDocument.querySelector('#in').getBoundingClientRect(); const x = o.left + 7, y = o.top + 7; return { left: x + r.left, top: y + r.top, right: x + r.right, bottom: y + r.bottom }; })()` })).value;
  assert.ok(inner.top > 0 && inner.bottom < 720, `scrolled into view: ${JSON.stringify(inner)}`);
  const refused = await A.callRaw('browser_report', { tabId, action: 'note', target: '20,20', note: 'x' });
  assert.ok(refused.isError && /must be an element/.test(refused.content[0].text), JSON.stringify(refused.content));

  // A window that is shown can be lower than a headless one.
  const viewHeight = (await A.call('browser_evaluate', { tabId, expression: 'innerHeight' })).value;
  const r = await A.call('browser_report', { tabId, action: 'export', dir: out });
  const json = JSON.parse(readFileSync(join(r.dir, 'report.json'), 'utf8'));
  for (const [i, b] of [box, inner].entries()) {
    const m = json.steps[i].marks[0];
    const x = (b.left + b.right) / 2, y = (b.top + b.bottom) / 2;
    const points: [number, number][] = [[2, viewHeight - 20], [b.left + 6, y], [b.left - 6, y], [b.right + 6, y], [x, b.top - 6], [x, b.bottom + 6]];
    const marked = await colours(join(r.dir, m.picture), points), plain = await colours(join(r.dir, m.plain), points);
    // Some browsers (Brave) round colours a step differently.
    const near = (a: number[], b: number[]) => a.every((c, k) => Math.abs(c - b[k]) <= 3);
    assert.deepEqual(marked.size, plain.size);
    assert.ok(marked.at.slice(2).every((c) => near(c, [229, 36, 59])), `a red line on each side of the element: ${JSON.stringify([i, marked, b])}`);
    assert.ok(plain.at.slice(2).every(([red, green]) => Math.abs(red - green) <= 3), `not in the original: ${JSON.stringify(plain)}`);
    assert.ok(near(marked.at[1], plain.at[1]), 'the element is not dimmed');
    assert.ok(near(plain.at[0], [255, 255, 255]), JSON.stringify(plain));
    assert.ok(marked.at[0].every((c) => c > 90 && c < 150), `the rest is: ${JSON.stringify(marked)}`);
  }
  assert.match(readFileSync(join(r.dir, 'report.md'), 'utf8'), /> Note: It stays disabled\n\n!\[[^\]]*\]\(step-1-mark-1\.png\)/);
});

test('a note with a target moves the element out from under a header, and refuses a reused row', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/reused-rows.html` });
  await A.call('browser_report', { tabId, action: 'start', title: 'Covered' });
  await A.call('browser_report', { tabId, action: 'step', step: 'Look' });
  const js = async (expression: string) => (await A.call('browser_evaluate', { tabId, expression })).value;
  const top = await js(`document.body.insertAdjacentHTML('beforeend', '<div style="height:1500px"></div><button id="low" disabled>Low</button><div style="height:1500px"></div><div style="position:fixed;left:0;right:0;top:0;height:120px;background:#123"></div>'); scrollTo(0, low.getBoundingClientRect().top + scrollY - 20); low.getBoundingClientRect().top`);
  assert.ok(top < 100, `under the header: ${top}`);
  // Disabled: it cannot be clicked, and is exactly what a note may have to show.
  assert.equal((await A.call('browser_report', { tabId, action: 'note', target: '#low', note: 'Stays disabled' })).pointsAt, 'button "Low"');
  assert.ok(await js('low.getBoundingClientRect().top') > 120);

  await js(`document.querySelector('[style*=fixed]').remove(); scrollTo(0, 0)`);
  const s: string = await A.call('browser_snapshot', { tabId, scope: 'full_page' });
  const charlie = /"Delete charlie" (@\d+)/.exec(s)![1];
  await js(`names.splice(1, 1); drawFiles()`);
  const refused = await A.callRaw('browser_report', { tabId, action: 'note', target: charlie, note: 'This one' });
  assert.ok(refused.isError && /now shows another item/.test(refused.content[0].text), JSON.stringify(refused.content));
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
  // The field takes the text and is gone before the Enter: the error says so, without the text, and the report has the step.
  await assert.rejects(A.call('browser_type', { tabId: sp.tabId, target: '#access', text: 'test-only-password-secret', submit: true }), (e: Error) =>
    /The text was typed, but .*so Enter was not pressed/.test(e.message) && !e.message.includes('test-only-password-secret'));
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

test('a key pressed into a field Overtake cannot see is listed without its value, and a shortcut of the page with it', async () => {
  const sp = await A.call('spaces_create', { name: 'Hidden field', url: `${SITE}/shop` });
  await A.call('browser_wait', { tabId: sp.tabId, selector: '#add' });
  await A.call('browser_report', { tabId: sp.tabId, action: 'start', title: 'Hidden field' });
  await A.call('browser_report', { tabId: sp.tabId, action: 'step', step: 'Enter the PIN' });
  await A.call('browser_press', { tabId: sp.tabId, keys: 'j' });
  await A.call('browser_evaluate', { tabId: sp.tabId, expression: `(() => { const host = document.body.appendChild(document.createElement('div')); const root = host.attachShadow({ mode: 'closed' }); root.innerHTML = '<input type="password">'; root.firstChild.focus(); return true; })()` });
  await A.call('browser_press', { tabId: sp.tabId, keys: '7' });
  await A.call('browser_press', { tabId: sp.tabId, keys: 'Enter' });
  const draft = await A.call('browser_report', { tabId: sp.tabId, action: 'get' });
  const actions = draft.steps[0].actions as string[];
  assert.equal(actions.length, 3, JSON.stringify(actions));
  assert.match(actions[0], /Press j/);
  assert.doesNotMatch(actions[1], /7/);
  assert.match(actions[2], /Press Enter/);
  await A.call('spaces_close', { spaceId: sp.spaceId });
});

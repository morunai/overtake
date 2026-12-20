// End-to-end acceptance in real Google Chrome (throwaway profile).
// Each test maps to a step of the acceptance scenario in the task brief.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { join } from 'node:path';
import { BrokerClient } from '../../mcp/broker-client.ts';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { createServer as createHttpsServer } from 'node:https';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { Harness, SITE, SITE_PORT, sleep, pngSize, type Agent } from './harness.ts';

// Test captures go to artifacts/ (gitignored). docs/screenshots holds the curated README images
// (made with tests/e2e/showcase.manual.ts) and must not be overwritten by a test run.
const SHOTS = join(import.meta.dirname, '..', '..', 'artifacts', 'e2e-screenshots');
const h = new Harness();
let A: Agent;
let B: Agent;
let space: { spaceId: number; tabId: number };
let human: string; // harness session on the agent's page
let ext: string; // harness session on the overview page

const code = (e: unknown) => (e as { code?: string }).code;
const count = () => h.eval<string>(human, `document.getElementById('count').dataset.count`).then(Number);

before(async () => {
  await h.start();
});
after(async () => {
  await h.stop();
});

test('1-2. extension loads and an agent connects over MCP', async () => {
  A = await h.agent('agent-alpha');
  const tools = await A.client.listTools();
  const names = tools.tools.map((t) => t.name);
  for (const n of ['spaces_create', 'browser_snapshot', 'browser_screenshot', 'browser_click', 'browser_cdp', 'space_handoff', 'space_wait_for_control']) assert.ok(names.includes(n), n);
  const list = await A.call('spaces_list');
  assert.equal(list.name, 'agent-alpha');
});

test('3-4. create an agent Space and navigate to the test page', async () => {
  const s = await A.call('spaces_create', { name: 'acceptance A' });
  assert.equal(s.control, 'AGENT_CONTROL');
  assert.equal(s.createdBy, 'agent');
  space = { spaceId: s.spaceId, tabId: s.tabId };
  const nav = await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/` });
  assert.equal(nav.title, 'Agent Test Page');
  assert.equal(nav.loaded, true);
  human = await h.humanSession(`${SITE}/`);
  ext = await h.extensionPage('overview.html');
});

test('5. viewport screenshot has the viewport size and hides the overlay', async () => {
  const r = await A.callRaw('browser_screenshot', { tabId: space.tabId });
  assert.ok(!r.isError);
  const img = r.content.find((c) => c.type === 'image');
  const meta = JSON.parse(r.content.find((c) => c.type === 'text').text);
  const size = pngSize(img.data);
  // clientWidth excludes the vertical scrollbar, which the capture includes.
  assert.ok(size.width - meta.viewport.width >= 0 && size.width - meta.viewport.width <= 20, `width ${size.width} vs ${meta.viewport.width}`);
  assert.equal(size.height, meta.viewport.height);
});

test('6. full-page screenshot covers the whole document', async () => {
  // A fresh folder outside the home folder: a path under a "." folder (a worktree in .claude/)
  // would be refused, and the file must not exist yet.
  const dir = mkdtempSync(join(tmpdir(), 'overtake-shot-'));
  const file = join(dir, 'agent-fullpage.png');
  const r = await A.callRaw('browser_screenshot', { tabId: space.tabId, fullPage: true, path: file });
  // With a path, the image is saved rather than returned inline (keeps agent context small).
  assert.equal(r.content.find((c) => c.type === 'image'), undefined);
  const meta = JSON.parse(r.content.find((c) => c.type === 'text').text);
  assert.equal(meta.savedTo, file);
  const size = pngSize(readFileSync(file).toString('base64'));
  assert.ok(size.height > meta.viewport.height, 'taller than the viewport');
  assert.equal(size.height, Math.ceil(meta.contentSize.height));
  assert.equal(size.width, Math.ceil(meta.contentSize.width));
  // An existing file is replaced only with overwrite.
  writeFileSync(file, 'keep');
  await assert.rejects(A.call('browser_screenshot', { tabId: space.tabId, path: file }), /already exists; pass overwrite: true/);
  assert.equal(readFileSync(file, 'utf8'), 'keep');
  const again = JSON.parse((await A.callRaw('browser_screenshot', { tabId: space.tabId, path: file, overwrite: true })).content.find((c) => c.type === 'text').text);
  assert.equal(again.savedTo, file);
  assert.equal(pngSize(readFileSync(file).toString('base64')).width > 0, true);
  rmSync(dir, { recursive: true, force: true });
});

test('7. DOM / accessibility snapshot with refs, including iframes', async () => {
  const snap: string = await A.call('browser_snapshot', { tabId: space.tabId, scope: 'full_page' });
  assert.match(snap, /button "Click me" @\d+/);
  assert.match(snap, /iframe "child frame" @\d+\n\s+- button "Inner frame button" @\d+/);
  assert.match(snap, /iframe "cross-site frame" @\d+\n\s+- button "Inner frame button" @\d+/);
  assert.doesNotMatch(snap, /Take over|Agent control/, 'the overlay is not part of the agent view');
  const vp: string = await A.call('browser_snapshot', { tabId: space.tabId });
  assert.doesNotMatch(vp, /Bottom of page/, 'viewport scope omits content below the fold');
  assert.match(vp, /outside the viewport/);
});

test('8. JavaScript evaluation (top-level await, exceptions)', async () => {
  const r = await A.call('browser_evaluate', { tabId: space.tabId, expression: `await new Promise(r => setTimeout(r, 50)); ({ title: document.title, n: 6 * 7 })` });
  assert.deepEqual(r.value, { title: 'Agent Test Page', n: 42 });
  const ex = await A.call('browser_evaluate', { tabId: space.tabId, expression: `null.x` });
  assert.equal(ex.ok, false);
  assert.match(ex.exception, /TypeError/);
});

test('9-10. genuine CDP click; network request and response inspected', async () => {
  const snap: string = await A.call('browser_snapshot', { tabId: space.tabId });
  const ref = /button "Fetch data" (@\d+)/.exec(snap)![1];
  const click = await A.call('browser_click', { tabId: space.tabId, target: ref, label: 'fetch the data' });
  assert.ok(click.at.x > 0);
  await A.call('browser_wait', { tabId: space.tabId, text: 'hello from api' });
  const list = await A.call('browser_network', { tabId: space.tabId, urlIncludes: '/api/data' });
  assert.equal(list.requests.length, 1);
  assert.equal(list.requests[0].status, 200);
  const detail = await A.call('browser_network', { tabId: space.tabId, action: 'get', requestId: list.requests[0].requestId });
  assert.equal(detail.responseHeaders['x-test-header'], 'overtake');
  assert.match(detail.responseBody, /hello from api/);
  // The click was a trusted CDP event.
  const btn = /button "Click me" (@\d+)/.exec(snap)![1];
  await A.call('browser_click', { tabId: space.tabId, target: btn, label: 'click test button' });
  assert.equal(await count(), 1);
  const log = await h.eval<string>(human, `document.getElementById('log').textContent`);
  assert.match(log, /click isTrusted=true/);
});

test('an action with snapshot: true returns the page after it, with working refs', async () => {
  // Default result is unchanged: one JSON receipt, no snapshot.
  const plain = await A.callRaw('browser_click', { tabId: space.tabId, target: '#btn' });
  assert.equal(plain.content.length, 1);
  assert.ok(JSON.parse(plain.content[0].text).clicked);
  const n = await count();
  const r = await A.callRaw('browser_click', { tabId: space.tabId, target: '#btn', snapshot: true });
  assert.ok(!r.isError);
  assert.equal(r.content.length, 2);
  assert.ok(JSON.parse(r.content[0].text).clicked, 'the receipt comes first');
  const snap: string = r.content[1].text;
  // Nothing navigated: no url/title header (the agent already has them).
  assert.doesNotMatch(snap, /^url: /);
  assert.match(snap, new RegExp(`clicks: ${n + 1}`), 'the snapshot shows the state after the click');
  // Its refs replace the old ones and work.
  const ref = /button "Click me" (@\d+)/.exec(snap)![1];
  await A.call('browser_click', { tabId: space.tabId, target: ref });
  assert.equal(await count(), n + 2);
  // A page that fetches and renders after the click: the snapshot waits for that.
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `(() => { const b = document.createElement('button'); b.id = 'later'; b.textContent = 'Load later'; const out = document.createElement('span'); b.onclick = async () => { const j = await (await fetch('/api/data?delay=200')).json(); out.textContent = 'later: ' + j.message; }; document.getElementById('count').after(b, out); })()` });
  const later = await A.callRaw('browser_click', { tabId: space.tabId, target: '#later', snapshot: true });
  assert.match(later.content[1].text, /later: hello from api/, 'the snapshot shows what the page rendered after its fetch');
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `document.getElementById('later').nextSibling.remove(), document.getElementById('later').remove()` });
  // The other action tools take it too.
  const w = await A.callRaw('browser_wait', { tabId: space.tabId, text: `clicks: ${n + 2}`, snapshot: true });
  assert.match(w.content[1].text, new RegExp(`clicks: ${n + 2}`));
  const p = await A.callRaw('browser_press', { tabId: space.tabId, keys: 'Shift', snapshot: true, snapshotScope: 'full_page' });
  assert.match(p.content[1].text, /button "Click me" @\d+/);
});

test('browser_run runs a whole flow from one script with real input', async () => {
  const n = await count();
  const r = await A.callRaw('browser_run', {
    tabId: space.tabId,
    args: { times: 3, name: 'Ada' },
    script: `
      await fill('#name', args.name);
      for (let i = 0; i < args.times; i++) await click('#btn');
      await wait({ text: 'clicks: ' + (${n} + args.times) });
      const value = await evaluate(() => document.getElementById('name').value);
      assert(value === 'Ada', 'name was typed');
      log('typed', value);
      return { value, url: await url() };
    `,
  });
  assert.ok(!r.isError, r.content[0].text);
  assert.equal(r.content.length, 1, 'no snapshot unless asked or failed');
  const out = JSON.parse(r.content[0].text);
  assert.equal(out.ok, true);
  assert.equal(out.result.value, 'Ada');
  assert.equal(out.steps, 7);
  assert.deepEqual(out.logs, ['typed Ada']);
  assert.equal(await count(), n + 3, 'all three clicks landed');
  // Each click went through the real-input path (the page saw trusted events).
  assert.equal(await h.eval<boolean>(human, `window.__lastPointer?.trusted`), true);
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `document.getElementById('name').value = ''` });
});

test('browser_batch runs steps in order with real input and returns the page once', async () => {
  const n = await count();
  // Trust is recorded for the button's own clicks, from now on: a pointer event from an earlier
  // test or from the typing step proves nothing about these two.
  await h.eval(human, `(window.__batchClicks = [], document.getElementById('btn').addEventListener('click', (e) => window.__batchClicks.push(e.isTrusted)), 1)`);
  const r = await A.callRaw('browser_batch', { tabId: space.tabId, steps: [
    { do: 'type', target: '#name', text: 'Bea', clear: true },
    { do: 'click', target: '#btn' },
    { do: 'click', target: 'text=Click me' },
    { do: 'wait', text: `clicks: ${n + 2}` },
  ] });
  assert.ok(!r.isError, r.content[0].text);
  const out = JSON.parse(r.content[0].text);
  assert.equal(out.done, 4);
  assert.equal(out.of, 4);
  assert.equal(out.error, undefined);
  assert.equal(r.content.length, 2, 'the receipt, then one snapshot');
  assert.match(r.content[1].text, new RegExp(`clicks: ${n + 2}`));
  assert.match(r.content[1].text, /button "Click me" @\d+/);
  assert.equal(await count(), n + 2);
  assert.equal(await h.eval(human, `document.getElementById('name').value`), 'Bea');
  assert.deepEqual(await h.eval(human, `window.__batchClicks`), [true, true], 'both clicks were real input, as browser_click');
  // An empty text is a value: it clears the field.
  await A.call('browser_batch', { tabId: space.tabId, observe: 'none', steps: [{ do: 'type', target: '#name', text: '', clear: true }] });
  assert.equal(await h.eval(human, `document.getElementById('name').value`), '');

  // A step waits for what the step before it set off: the second button only exists after a
  // request that takes 300 ms.
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `(() => {
    const b = document.createElement('button'); b.id = 'mk'; b.textContent = 'Make the next one';
    b.onclick = () => fetch('/api/data?delay=300').then(() => { const c = document.createElement('button'); c.id = 'late-step'; c.textContent = 'Late step'; c.onclick = () => { window.__late = (window.__late || 0) + 1; }; b.after(c); });
    document.body.prepend(b);
  })()` });
  const chained = JSON.parse((await A.callRaw('browser_batch', { tabId: space.tabId, observe: 'none', steps: [{ do: 'click', target: '#mk' }, { do: 'click', target: 'text=Late step' }] })).content[0].text);
  assert.equal(chained.error, undefined, JSON.stringify(chained.error));
  assert.equal(chained.done, 2);
  assert.equal(await h.eval(human, `window.__late`), 1);
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `document.getElementById('mk').remove(), document.getElementById('late-step').remove()` });

  // A failing step stops the batch there; the result names it and still shows the page.
  const before = await count();
  const f = await A.callRaw('browser_batch', { tabId: space.tabId, steps: [{ do: 'click', target: '#btn' }, { do: 'click', target: '#no-such-thing' }, { do: 'click', target: '#btn' }] });
  assert.ok(!f.isError);
  const failed = JSON.parse(f.content[0].text);
  assert.equal(failed.done, 1);
  assert.equal(failed.error.step, 2);
  assert.equal(failed.error.code, 'ELEMENT_NOT_FOUND');
  assert.equal(await count(), before + 1, 'the step after the failed one did not run');
  assert.match(f.content[1].text, new RegExp(`clicks: ${before + 1}`));
  // A step that cannot run as written is refused before anything runs, wherever it is in the list.
  for (const steps of [
    [{ do: 'click', target: '#btn' }, { do: 'click' }],
    [{ do: 'click', target: '#btn' }, { do: 'type', target: '  ', text: 'x' }],
    [{ do: 'click', target: '#btn' }, { do: 'wait', ms: 10, target: '#btn' }],
    [{ do: 'click', target: '#btn' }, { do: 'wait' }],
  ]) await assert.rejects(A.call('browser_batch', { tabId: space.tabId, observe: 'none', steps }), (e: Error) => code(e) === 'BAD_REQUEST' && /Step 2 .*No step ran/.test(e.message));
  assert.equal(await count(), before + 1, 'no step of a refused batch ran');

  // A JavaScript dialog ends the batch at the next step, and the result says it is open.
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `(() => { const b = document.createElement('button'); b.id = 'alerter'; b.textContent = 'Alert me'; b.onclick = () => setTimeout(() => alert('hi'), 0); document.body.prepend(b); })()` });
  const dlg = JSON.parse((await A.callRaw('browser_batch', { tabId: space.tabId, observe: 'none', steps: [{ do: 'click', target: '#alerter' }, { do: 'click', target: '#btn' }] })).content[0].text);
  assert.equal(dlg.done, 1);
  assert.equal(dlg.error.code, 'DIALOG_OPEN');
  assert.equal(dlg.error.step, 2);
  assert.match(dlg.dialog, /browser_dialog/);
  await A.call('browser_dialog', { tabId: space.tabId, accept: true });
  assert.equal(await count(), before + 1, 'the click behind the dialog did not run');
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `document.getElementById('alerter').remove()` });

  // The page as a picture instead, or nothing.
  const shot = await A.callRaw('browser_batch', { tabId: space.tabId, observe: 'screenshot', steps: [{ do: 'press', keys: 'Shift' }] });
  assert.equal(shot.content[1].type, 'image');
  assert.equal(shot.content[1].mimeType, 'image/jpeg');
  const none = await A.callRaw('browser_batch', { tabId: space.tabId, observe: 'none', steps: [{ do: 'press', keys: 'Shift' }] });
  assert.equal(none.content.length, 1);
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `document.getElementById('name').value = ''` });
});

test('browser_batch stops with a tool error when the human stops the agent between steps', async () => {
  const s = await A.call('spaces_create', { name: 'batch stop', url: `${SITE}/?batch-stop=1` });
  await A.call('browser_wait', { tabId: s.tabId, load: true });
  const page = await h.humanSession('?batch-stop=1');
  const clicks = () => h.eval<string>(page, `document.getElementById('count').dataset.count`).then((n) => Number(n) || 0);
  const run = A.callRaw('browser_batch', { tabId: s.tabId, observe: 'none', steps: [{ do: 'click', target: '#btn' }, { do: 'wait', ms: 2000 }, { do: 'click', target: '#btn' }] });
  for (let end = Date.now() + 15_000; (await clicks()) < 1 && Date.now() < end;) await sleep(50);
  await h.humanAction(ext, 'stop', s.spaceId);
  const r = await run;
  assert.ok(r.isError, 'a hard stop is a tool error');
  assert.match(r.content[0].text, /^STOPPED: .*browser_batch stopped at step 2 of 3: 1 completed before it/);
  await sleep(500);
  assert.equal(await clicks(), 1, 'the click after the stop did not run');
  await h.humanAction(ext, 'close', s.spaceId);
});

test('browser_batch does not go on when the human takes over and gives control back between steps', async () => {
  const s = await A.call('spaces_create', { name: 'batch takeover', url: `${SITE}/?batch-takeover=1` });
  await A.call('browser_wait', { tabId: s.tabId, load: true });
  const page = await h.humanSession('?batch-takeover=1');
  const clicks = () => h.eval<string>(page, `document.getElementById('count').dataset.count`).then((n) => Number(n) || 0);
  const run = A.callRaw('browser_batch', { tabId: s.tabId, observe: 'none', steps: [{ do: 'click', target: '#btn' }, { do: 'wait', ms: 2500 }, { do: 'click', target: '#btn' }] });
  for (let end = Date.now() + 15_000; (await clicks()) < 1 && Date.now() < end;) await sleep(50);
  // The agent is in control again well before the pause ends.
  await h.humanAction(ext, 'takeover', s.spaceId);
  await sleep(200);
  await h.humanAction(ext, 'giveback', s.spaceId);
  const r = await run;
  assert.ok(r.isError, 'a take-over ends the batch even though control came back');
  assert.match(r.content[0].text, /^USER_IN_CONTROL: .*browser_batch stopped at step 2 of 3: 1 completed before it/);
  await sleep(3000);
  assert.equal(await clicks(), 1, 'the click after the take-over never ran');
  await A.call('spaces_close', { spaceId: s.spaceId });
});

test('browser_select chooses native <select> options by value or label, with checks and events', async () => {
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `(() => {
    const box = document.createElement('div'); box.id = 'sel-box';
    box.innerHTML = '<select id="team"><option value="">Choose...</option><option value="s">Sales</option><option value="e">Engineering</option><option value="x" disabled>Closed</option><option value="x2">Closed</option></select>'
      + '<fieldset disabled><select id="off"><option>a</option><option>b</option></select></fieldset>'
      + '<select id="tags" multiple><option>red</option><option>green</option><option>blue</option></select><div id="fake">Pick one</div>';
    document.body.prepend(box);
    window.__changes = [];
    box.addEventListener('change', (e) => window.__changes.push(e.target.id + '=' + [...e.target.selectedOptions].map((o) => o.value).join(',')));
  })()` });
  const r = await A.call('browser_select', { tabId: space.tabId, target: '#team', values: 'Engineering' });
  assert.deepEqual(r.selected, [{ value: 'e', label: 'Engineering' }], 'matched by label');
  await A.call('browser_select', { tabId: space.tabId, target: '#team', values: 's' });
  const multi = await A.call('browser_select', { tabId: space.tabId, target: '#tags', values: ['red', 'blue'] });
  assert.deepEqual(multi.selected.map((o: { value: string }) => o.value), ['red', 'blue']);
  assert.deepEqual(await A.call('browser_evaluate', { tabId: space.tabId, expression: 'window.__changes' }).then((x: { value: string[] }) => x.value), ['team=e', 'team=s', 'tags=red,blue'], 'the page saw change events');
  // Re-choosing the current option fires no events, like a user.
  const same = await A.call('browser_select', { tabId: space.tabId, target: '#tags', values: ['red', 'blue'] });
  assert.equal(same.changed, false);
  assert.equal(await A.call('browser_evaluate', { tabId: space.tabId, expression: 'window.__changes.length' }).then((x: { value: number }) => x.value), 3);
  // A disabled option does not hide an enabled one with the same label.
  assert.equal((await A.call('browser_select', { tabId: space.tabId, target: '#team', values: 'Closed' })).selected[0].value, 'x2');
  await assert.rejects(A.call('browser_select', { tabId: space.tabId, target: '#off', values: 'b', force: true }), (e: Error) => code(e) === 'ELEMENT_NOT_ACTIONABLE' && /disabled/.test(e.message), 'disabled by its fieldset');
  // A snapshot ref works too.
  const snap: string = (await A.callRaw('browser_snapshot', { tabId: space.tabId })).content[0].text;
  const ref = /combobox[^\n]*?(@\d+)/.exec(snap)![1];
  assert.equal((await A.call('browser_select', { tabId: space.tabId, target: ref, values: 'Engineering' })).selected[0].value, 'e');
  // Clear errors.
  await assert.rejects(A.call('browser_select', { tabId: space.tabId, target: '#team', values: 'Marketing' }), (e: Error) => code(e) === 'ELEMENT_NOT_FOUND' && /Sales \(s\)/.test(e.message));
  await assert.rejects(A.call('browser_select', { tabId: space.tabId, target: '#team', values: 'x' }), (e) => code(e) === 'ELEMENT_NOT_FOUND', 'disabled options are not chosen');
  await assert.rejects(A.call('browser_select', { tabId: space.tabId, target: '#team', values: ['s', 'e'] }), (e) => code(e) === 'BAD_REQUEST');
  await assert.rejects(A.call('browser_select', { tabId: space.tabId, target: '#fake', values: 'a' }), (e: Error) => code(e) === 'ELEMENT_NOT_ACTIONABLE' && /custom dropdown/.test(e.message));
  // And from a script.
  const run = JSON.parse((await A.callRaw('browser_run', { tabId: space.tabId, script: `const r = await select('#team', 'Sales'); return r.selected[0].value;` })).content[0].text);
  assert.equal(run.result, 's');
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `document.getElementById('sel-box').remove()` });
});

test('browser_run from a file: errors carry the step, the line and a snapshot; caught errors continue', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'overtake-run-'));
  try {
    const file = join(dir, 'flow.js');
    writeFileSync(file, [
      `let caught = null;`,
      `try { await click('#missing-optional', { force: true }); } catch (e) { caught = e.code; }`,
      `await click('#btn');`,
      `await click('#does-not-exist');`,
      `return 'unreachable';`,
    ].join('\n'));
    const r = await A.callRaw('browser_run', { tabId: space.tabId, file });
    assert.ok(!r.isError, r.content[0].text);
    const out = JSON.parse(r.content[0].text);
    assert.equal(out.ok, false);
    assert.equal(out.error.code, 'ELEMENT_NOT_FOUND');
    assert.equal(out.error.line, 4, 'line of the failing call in the file');
    assert.equal(out.error.step, 3);
    assert.equal(out.error.op, 'click');
    assert.equal(out.trail.length, 3);
    assert.equal(r.content.length, 2, 'a failed run comes with a snapshot');
    assert.match(r.content[1].text, /button "Click me" @\d+/);
    // Re-running the same file after a fix needs no re-sent script.
    writeFileSync(file, `await click('#btn'); return await evaluate('document.title');`);
    const again = JSON.parse((await A.callRaw('browser_run', { tabId: space.tabId, file })).content[0].text);
    assert.equal(again.ok, true);
    assert.equal(typeof again.result, 'string');
    // browser_evaluate takes a file too.
    const ev = join(dir, 'probe.js');
    writeFileSync(ev, `document.querySelectorAll('button').length`);
    const e = await A.call('browser_evaluate', { tabId: space.tabId, file: ev });
    assert.ok(e.ok && e.value > 0);
    await assert.rejects(A.call('browser_evaluate', { tabId: space.tabId, file: 'relative.js' }), (x) => code(x) === 'BAD_REQUEST');
    await assert.rejects(A.call('browser_run', { tabId: space.tabId, file: join(dir, 'x.txt') }), (x) => code(x) === 'BAD_REQUEST');
    // Syntax errors point at the line.
    const bad = JSON.parse((await A.callRaw('browser_run', { tabId: space.tabId, script: `await click('#btn');\nconst = 1;` })).content[0].text);
    assert.equal(bad.ok, false);
    assert.equal(bad.error.code, 'SCRIPT_SYNTAX_ERROR');
    assert.equal(bad.error.line, 2, 'syntax errors point at the line');
    // Rethrowing an older error keeps its own step and line.
    const kept = JSON.parse((await A.callRaw('browser_run', { tabId: space.tabId, script: `let first;\ntry { await click('#nope-1', { force: true }); } catch (e) { first = e; }\ntry { await click('#nope-2', { force: true }); } catch {}\nthrow first;` })).content[0].text);
    assert.equal(kept.error.code, 'ELEMENT_NOT_FOUND');
    assert.equal(kept.error.step, 1);
    assert.equal(kept.error.line, 2);
    // Calls the script did not await still run before success is reported.
    const n0 = await count();
    const unawaited = JSON.parse((await A.callRaw('browser_run', { tabId: space.tabId, script: `click('#btn'); click('#btn'); return 'early';` })).content[0].text);
    assert.equal(unawaited.ok, true);
    assert.equal(await count(), n0 + 2, 'both clicks ran, in order, before the result');
    const n2 = await count();
    const chained = JSON.parse((await A.callRaw('browser_run', { tabId: space.tabId, script: `click('#btn').then(() => click('#btn')); return 1;` })).content[0].text);
    assert.equal(chained.ok, true);
    assert.equal(await count(), n2 + 2, 'a chained call started after the return still runs');
    const badArgs = JSON.parse((await A.callRaw('browser_run', { tabId: space.tabId, timeoutMs: 5000, script: `let code; try { await click('#btn', { bad: () => 1 }); } catch (e) { code = e.code; } return code;` })).content[0].text);
    assert.equal(badArgs.ok, true);
    assert.equal(badArgs.result, 'BAD_REQUEST', 'uncloneable arguments fail that call only');
    const failedLater = JSON.parse((await A.callRaw('browser_run', { tabId: space.tabId, script: `click('#nope-3', { force: true }); return 'early';` })).content[0].text);
    assert.equal(failedLater.ok, false, 'an unawaited call that fails fails the run');
    assert.equal(failedLater.error.code, 'ELEMENT_NOT_FOUND');
    // Over the step limit, calls already queued never run.
    const n1 = await count();
    const limited = JSON.parse((await A.callRaw('browser_run', { tabId: space.tabId, script: `for (let i = 0; i < 6; i++) click('#btn'); await sleep(1500);`, maxSteps: 2 })).content[0].text);
    assert.equal(limited.error.code, 'STEP_LIMIT');
    await sleep(500);
    assert.equal(await count(), n1 + 2, 'nothing ran after the limit');
    // The run limits hold.
    const many = JSON.parse((await A.callRaw('browser_run', { tabId: space.tabId, script: `for (;;) await url();`, maxSteps: 5 })).content[0].text);
    assert.equal(many.error.code, 'STEP_LIMIT');
    const slow = JSON.parse((await A.callRaw('browser_run', { tabId: space.tabId, script: `for (;;) {}`, timeoutMs: 1000 })).content[0].text);
    assert.equal(slow.error.code, 'TIMEOUT', 'even a busy loop is stopped');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('browser_run stops at once when the human stops the agent, even if the script catches errors', async () => {
  const s = await A.call('spaces_create', { name: 'script stop', url: `${SITE}/?script-stop=1` });
  await A.call('browser_wait', { tabId: s.tabId, load: true });
  const page = await h.humanSession('?script-stop=1');
  const run = A.callRaw('browser_run', {
    tabId: s.tabId,
    timeoutMs: 20_000,
    script: `for (let i = 0; i < 200; i++) { try { await click('#btn'); await sleep(50); } catch (e) { log('caught', e.code); } }`,
  });
  // Stop once the script is visibly running (a few clicks in), however fast the machine clicks.
  const clicks = () => h.eval<string>(page, `document.getElementById('count').dataset.count`).then((n) => Number(n) || 0);
  for (let end = Date.now() + 15_000; (await clicks()) <= 3 && Date.now() < end;) await sleep(100);
  await h.humanAction(ext, 'stop', s.spaceId);
  const r = await run;
  assert.ok(r.isError, 'a hard stop is a tool error');
  assert.match(r.content[0].text, /^STOPPED: .*browser_run stopped at step \d+/);
  const after = await h.eval<string>(page, `document.getElementById('count').dataset.count`);
  await sleep(800);
  assert.equal(await h.eval<string>(page, `document.getElementById('count').dataset.count`), after, 'no click after the stop');
  assert.ok(Number(after) > 2, `the script ran before the stop (${after} clicks)`);
  await h.humanAction(ext, 'close', s.spaceId);
});

test('browser_run stops on a take-over even while the script is sleeping or busy', async () => {
  const s = await A.call('spaces_create', { name: 'script takeover', url: `${SITE}/?script-takeover=1` });
  await A.call('browser_wait', { tabId: s.tabId, load: true });
  for (const body of [`await sleep(10000); await click('#btn');`, `for (;;) {}`]) {
    const t0 = Date.now();
    const run = A.callRaw('browser_run', { tabId: s.tabId, timeoutMs: 20_000, script: body });
    await sleep(800);
    await h.humanAction(ext, 'takeover', s.spaceId);
    const r = await run;
    assert.ok(r.isError, body);
    assert.match(r.content[0].text, /^USER_IN_CONTROL/, body);
    assert.ok(Date.now() - t0 < 4000, `stopped at once (${Date.now() - t0} ms): ${body}`);
    await h.humanAction(ext, 'giveback', s.spaceId);
    await A.call('space_wait_for_control', { spaceId: s.spaceId, timeoutMs: 5000 });
  }
  // A click queued behind a pause, when the run times out, never runs after Resume.
  const page = await h.humanSession('?script-takeover=1');
  const clicks = () => h.eval<string>(page, `document.getElementById('count').dataset.count`).then(Number);
  const c0 = await clicks();
  await h.humanAction(ext, 'pause', s.spaceId);
  const r = JSON.parse((await A.callRaw('browser_run', { tabId: s.tabId, timeoutMs: 1500, script: `await click('#btn');` })).content[0].text);
  assert.equal(r.error.code, 'TIMEOUT');
  // The same when the script fails early with a click still queued behind the pause.
  const early = JSON.parse((await A.callRaw('browser_run', { tabId: s.tabId, script: `click('#btn'); await new Promise((r) => r()); throw new Error('early');` })).content[0].text);
  assert.equal(early.ok, false);
  assert.match(early.error.message, /early/);
  await h.humanAction(ext, 'resume', s.spaceId);
  await sleep(1000);
  assert.equal(await clicks(), c0, 'the timed-out click did not run after Resume');
  await A.call('spaces_close', { spaceId: s.spaceId });
});

test('network results mask credentials (headers, cookies, tokens, passwords)', async () => {
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `fetch('/api/session?token=test-query-secret&page=1', { method: 'POST', headers: { Authorization: 'Bearer test-bearer-secret', 'Content-Type': 'application/json' }, body: JSON.stringify({ user: 'tester', password: 'test-password-secret' }) }).then((r) => r.json())` });
  const list = await A.call('browser_network', { tabId: space.tabId, urlIncludes: '/api/session' });
  assert.equal(list.requests.length, 1);
  assert.ok(!list.requests[0].url.includes('test-query-secret'), 'query token masked in list');
  let detail: any;
  for (let i = 0; i < 30 && !detail?.responseBody; i++) {
    if (i) await sleep(100); // the body is captured once loadingFinished arrives
    detail = await A.call('browser_network', { tabId: space.tabId, action: 'get', requestId: list.requests[0].requestId });
  }
  const raw = JSON.stringify(detail);
  for (const secret of ['test-query-secret', 'test-bearer-secret', 'test-password-secret', 'test-session-secret', 'test-access-secret']) {
    assert.ok(!raw.includes(secret), `${secret} must not reach the agent`);
  }
  assert.match(detail.requestHeaders.Authorization, /^Bearer \[redacted \d+ chars\]$/);
  assert.match(detail.url, /page=1/, 'non-sensitive parameters stay readable');
  assert.equal(JSON.parse(detail.postData).user, 'tester');
  assert.equal(JSON.parse(detail.responseBody).user, 'tester');
  assert.equal(detail.redacted, true);
  // The raw paths mask the same data: CDP results and recorded Network events.
  const secrets = ['test-query-secret', 'test-bearer-secret', 'test-password-secret', 'test-session-secret', 'test-access-secret'];
  const body = await A.call('browser_cdp', { tabId: space.tabId, method: 'Network.getResponseBody', params: { requestId: list.requests[0].requestId } });
  assert.equal(JSON.parse(body.body).user, 'tester');
  const post = await A.call('browser_cdp', { tabId: space.tabId, method: 'Network.getRequestPostData', params: { requestId: list.requests[0].requestId } });
  assert.equal(JSON.parse(post.postData).user, 'tester');
  const jar = await A.call('browser_cdp', { tabId: space.tabId, method: 'Network.getCookies', params: { urls: [SITE] } });
  assert.ok(jar.cookies.some((c: { name: string }) => c.name === 'sid'), 'cookie names stay visible');
  const events = await A.call('browser_events', { tabId: space.tabId, methodPrefix: 'Network.', limit: 500 });
  assert.ok(events.events.some((e: { method: string }) => e.method === 'Network.requestWillBeSent'));
  for (const [what, v] of [['getResponseBody', body], ['getRequestPostData', post], ['getCookies', jar], ['events', events]] as const) {
    const json = JSON.stringify(v);
    for (const secret of secrets) assert.ok(!json.includes(secret), `${secret} leaked through ${what}`);
  }
  // OAuth-style tokens in the URL fragment are masked in raw CDP results too.
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `location.hash = 'access_token=test-fragment-secret&state=keep-me'` });
  const hist = await A.call('browser_cdp', { tabId: space.tabId, method: 'Page.getNavigationHistory' });
  const histJson = JSON.stringify(hist);
  assert.ok(!histJson.includes('test-fragment-secret'), 'fragment token leaked through Page.getNavigationHistory');
  assert.ok(histJson.includes('#access_token=') && histJson.includes('state=keep-me'), 'the fragment stays readable');
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `history.replaceState(null, '', location.pathname + location.search)` });
});

test('11. blue shield and animated agent cursor are visible; human input is blocked', async () => {
  const wrap = await h.overlayClasses(human, 'wrap');
  assert.match(wrap, /\bon\b/, 'glowing shield is on');
  const cursor = await h.overlayClasses(human, 'cursor');
  assert.match(cursor, /\bshow\b/, 'agent cursor shown');
  const style = await h.overlayStyle(human, 'cursor');
  assert.match(style, /translate\(/, 'cursor positioned from real click coordinates');
  await h.screenshot(human, join(SHOTS, 'agent-control.png'));
  // A human click on the page is swallowed by the shield.
  const before = await count();
  const box = await h.eval<{ x: number; y: number }>(human, `(() => { const r = document.getElementById('btn').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await h.humanClick(human, box.x, box.y);
  await sleep(150);
  assert.equal(await count(), before, 'human click blocked during agent control');
  // Human typing is blocked too.
  await h.browser.send('Input.insertText', { text: 'zzz' }, human);
  assert.equal(await h.eval(human, `document.getElementById('name').value`), '');
});

test('12-13. human takes over from the dock; agent actions cannot continue', async () => {
  const takeover = await h.overlayButton(human, 'Take over');
  assert.ok(takeover, 'dock Take over button is visible');
  await h.humanClick(human, takeover!.x, takeover!.y);
  await sleep(300);
  const list = await A.call('spaces_list');
  const s = list.spaces.find((x: { spaceId: number }) => x.spaceId === space.spaceId);
  assert.equal(s.control, 'USER_CONTROL');
  assert.equal(s.userReason, 'takeover');
  const before = await count();
  await assert.rejects(A.call('browser_click', { tabId: space.tabId, target: '#btn' }), (e) => code(e) === 'USER_IN_CONTROL');
  // No snapshot leaks out after a take-over: the action fails before it.
  const blocked = await A.callRaw('browser_click', { tabId: space.tabId, target: '#btn', snapshot: true });
  assert.ok(blocked.isError);
  assert.equal(blocked.content.length, 1);
  assert.match(blocked.content[0].text, /^USER_IN_CONTROL/);
  await assert.rejects(A.call('browser_evaluate', { tabId: space.tabId, expression: '1' }), (e) => code(e) === 'USER_IN_CONTROL');
  await assert.rejects(A.call('space_resume', { spaceId: space.spaceId }), (e) => code(e) === 'USER_IN_CONTROL');
  await assert.rejects(A.call('space_claim', { spaceId: space.spaceId }), (e) => code(e) === 'USER_IN_CONTROL');
  assert.equal(await count(), before, 'no agent click landed');
  // Human input works again.
  const box = await h.eval<{ x: number; y: number }>(human, `(() => { const r = document.getElementById('btn').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  await h.humanClick(human, box.x, box.y);
  await sleep(150);
  assert.equal(await count(), before + 1, 'human click works after take over');
  assert.doesNotMatch(await h.overlayClasses(human, 'wrap'), /\bon\b/, 'shield removed');
  await h.screenshot(human, join(SHOTS, 'user-control.png'));
});

test('14-15. human gives control back from the dock; the agent resumes', async () => {
  const waiter = A.call('space_wait_for_control', { spaceId: space.spaceId, timeoutMs: 10_000 });
  await sleep(200);
  const back = await h.overlayButton(human, 'Give back');
  assert.ok(back);
  await h.humanClick(human, back!.x, back!.y);
  const w = await waiter;
  assert.equal(w.inControl, true, 'space_wait_for_control resolved on give back');
  const before = await count();
  await A.call('browser_click', { tabId: space.tabId, target: '#btn', label: 'resume clicking' });
  assert.equal(await count(), before + 1);
});

test('the dock drags by its grip, stays in the viewport, and the drag never reaches the page', async () => {
  const gripBox = async () => {
    const n = await h.overlayElement(human, (x) => (x.attributes || []).some((a: string, i: number, arr: string[]) => a === 'class' && arr[i + 1] === 'grip'));
    assert.ok(n, 'dock has a grip');
    const { model } = await h.browser.send<{ model: { content: number[] } }>('DOM.getBoxModel', { backendNodeId: n!.backendNodeId }, human);
    const c = model.content;
    return { x: (c[0] + c[4]) / 2, y: (c[1] + c[5]) / 2 };
  };
  const drag = async (from: { x: number; y: number }, dx: number, dy: number) => {
    await h.browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x, y: from.y, button: 'none' }, human);
    await h.browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', clickCount: 1 }, human);
    for (let i = 1; i <= 8; i++) await h.browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + (dx * i) / 8, y: from.y + (dy * i) / 8, button: 'left', buttons: 1 }, human);
    await h.browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: from.x + dx, y: from.y + dy, button: 'left', clickCount: 1 }, human);
    await sleep(100);
  };
  const before = await count();
  const g0 = await gripBox();
  await drag(g0, 260, 180);
  const g1 = await gripBox();
  assert.ok(Math.abs(g1.x - g0.x - 260) < 3 && Math.abs(g1.y - g0.y - 180) < 3, `dock moved with the grip: ${JSON.stringify({ g0, g1 })}`);
  // Dragged far past the bottom right corner, it stops at the viewport edge.
  await drag(g1, 5000, 5000);
  const vp = await h.eval<{ w: number; h: number }>(human, '({ w: innerWidth, h: innerHeight })');
  const g2 = await gripBox();
  assert.ok(g2.x < vp.w && g2.y < vp.h, `dock stays inside the viewport: ${JSON.stringify({ g2, vp })}`);
  assert.equal(await count(), before, 'the drag did not click the page');
  assert.match(await h.overlayClasses(human, 'wrap'), /\bagent\b/, 'the agent is still in control after a drag');
  await drag(g2, -5000, -5000); // back to the top left for the tests that follow
});

test('a take-over during a wait is reported at once, not masked as a timeout', async () => {
  const pending = A.call('browser_wait', { tabId: space.tabId, function: 'false', timeoutMs: 20_000 }).then(() => 'resolved', (e) => code(e));
  await sleep(500);
  const t0 = Date.now();
  await h.humanAction(ext, 'takeover', space.spaceId);
  assert.equal(await pending, 'USER_IN_CONTROL');
  assert.ok(Date.now() - t0 < 2000, `reported after ${Date.now() - t0} ms`);
  const delayed = A.call('browser_wait', { tabId: space.tabId, delayMs: 300 }).then(() => 'resolved', (e) => code(e));
  assert.equal(await delayed, 'USER_IN_CONTROL', 'delayMs re-checks control');
  await h.humanAction(ext, 'giveback', space.spaceId);
  assert.deepEqual(await A.call('browser_wait', { tabId: space.tabId, delayMs: 300 }), { waited: 300 });
});

test('pause queues agent commands until resume; stop cancels and releases', async () => {
  await h.humanAction(ext, 'pause', space.spaceId);
  const before = await count();
  const pending = A.call('browser_click', { tabId: space.tabId, target: '#btn' });
  await sleep(600);
  assert.equal(await count(), before, 'nothing ran while paused');
  await h.screenshot(human, join(SHOTS, 'agent-paused.png'));
  await h.humanAction(ext, 'resume', space.spaceId);
  await pending;
  assert.equal(await count(), before + 1, 'queued click ran after resume');

  await h.humanAction(ext, 'stop', space.spaceId);
  await assert.rejects(A.call('browser_evaluate', { tabId: space.tabId, expression: '1' }), (e) => code(e) === 'STOPPED');
  assert.doesNotMatch(await h.overlayClasses(human, 'wrap'), /\bon\b/, 'stop never leaves the page locked');
  const claimed = await A.call('space_claim', { spaceId: space.spaceId });
  assert.equal(claimed.control, 'AGENT_CONTROL');
});

test('pause and takeover release an interrupted mouse press without activating the button', async () => {
  const { targetInfos } = await h.browser.send('Target.getTargets');
  const worker = targetInfos.find((t: { url: string; type: string }) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  assert.ok(worker);
  const { sessionId: sw } = await h.browser.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  try {
    for (const action of ['pause', 'takeover']) {
      const before = await count();
      await h.eval(human, `window.abortEventsController?.abort();
        window.abortEventsController = new AbortController();
        window.abortPointerEvents = [];
        for (const type of ['pointerdown', 'pointerup', 'click']) {
          document.querySelector('#btn').addEventListener(type, e => abortPointerEvents.push(e.type), { signal: abortEventsController.signal });
        }`);

      await h.eval(sw, `(() => {
        const send = chrome.debugger.sendCommand;
        globalThis.pauseTest = { restore: () => { chrome.debugger.sendCommand = send; } };
        chrome.debugger.sendCommand = async (...args) => {
          const result = await send.apply(chrome.debugger, args);
          if (args[1] === 'Input.dispatchMouseEvent' && args[2].type === 'mousePressed') {
            await new Promise(resolve => { pauseTest.resume = resolve; });
          }
          return result;
        };
      })()`);
      const click = A.call('browser_click', { tabId: space.tabId, target: '#btn' });
      void click.catch(() => {});
      try {
        for (let i = 0; i < 100 && !await h.eval(sw, '!!pauseTest.resume'); i++) await sleep(10);
        assert.ok(await h.eval(sw, '!!pauseTest.resume'), 'the agent delivered the press');
        assert.equal((await h.humanAction(ext, action, space.spaceId)).ok, true);
        if (action === 'takeover') {
          for (let i = 0; i < 100 && /\bon\b/.test(await h.overlayClasses(human, 'wrap')); i++) await sleep(10);
          assert.doesNotMatch(await h.overlayClasses(human, 'wrap'), /\bon\b/);
        }
        if (action === 'takeover') {
          // The background may fail to revoke the cleanup permit: it must still not eat the
          // human's next click at that spot.
          await h.eval(sw, `(() => {
            const sendMessage = chrome.tabs.sendMessage;
            pauseTest.restoreMessages = () => { chrome.tabs.sendMessage = sendMessage; };
            chrome.tabs.sendMessage = (...args) => args[1]?.type === 'overtake:permit' && args[1].permit === null
              ? Promise.resolve('ack') : sendMessage.apply(chrome.tabs, args);
          })()`);
        }
        await h.eval(sw, 'pauseTest.restore(); pauseTest.resume()');
        await assert.rejects(click, (e: Error) => code(e) === 'USER_IN_CONTROL');
        assert.equal(await count(), before, 'cleanup did not turn a press into a click');
        assert.deepEqual(await h.eval(human, 'abortPointerEvents'), ['pointerdown', 'pointerup']);
        if (action === 'takeover') {
          const at = await h.eval(human, `(() => { const r = document.querySelector('#btn').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
          await h.humanClick(human, at.x, at.y);
          for (let i = 0; i < 30 && await count() === before; i++) await sleep(10);
          assert.equal(await count(), before + 1, 'the human click right after a takeover is not eaten');
        }
      } finally {
        await h.eval(sw, 'pauseTest.restoreMessages?.(); pauseTest.restore(); pauseTest.resume?.(); delete globalThis.pauseTest');
        await click.catch(() => {});
        await h.humanAction(ext, action === 'takeover' ? 'giveback' : 'resume', space.spaceId);
      }
    }
  } finally {
    await h.eval(human, 'abortEventsController.abort()');
    await h.browser.send('Target.detachFromTarget', { sessionId: sw });
  }
});

test('a timed-out input does not dispatch when its native gate later responds', async () => {
  const client = new BrokerClient({
    agentName: 'input deadline',
    socketPath: join(h.home, 'run', 'broker.sock'),
    token: readFileSync(join(h.home, 'token'), 'utf8').trim(),
  });
  const { spaceId, tabs: [{ tabId }] } = await client.request<{ spaceId: number; tabs: { tabId: number }[] }>(
    'spaces.create', { name: 'input deadline', url: `${SITE}/?input-deadline=1` },
  );
  const { targetInfos } = await h.browser.send('Target.getTargets');
  const worker = targetInfos.find((t: { url: string; type: string }) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  assert.ok(worker);
  const { sessionId: sw } = await h.browser.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  try {
    await h.eval(sw, `(() => {
      const send = chrome.debugger.sendCommand;
      globalThis.expiredInput = { presses: 0, restore: () => { chrome.debugger.sendCommand = send; } };
      chrome.debugger.sendCommand = async (...args) => {
        if (args[0].tabId === ${tabId} && args[1] === 'Input.setIgnoreInputEvents' && !args[2].ignore && !expiredInput.release) {
          await new Promise(resolve => { expiredInput.release = resolve; });
        }
        if (args[0].tabId === ${tabId} && args[1] === 'Input.dispatchMouseEvent' && args[2].type === 'mousePressed') expiredInput.presses++;
        return send.apply(chrome.debugger, args);
      };
    })()`);
    const pending = client.request('cdp', {
      tabId, method: 'Input.dispatchMouseEvent',
      params: { type: 'mousePressed', x: 240, y: 220, button: 'left', clickCount: 1 }, deadlineMs: 1000,
    });
    void pending.catch(() => {});
    for (let i = 0; i < 100 && !await h.eval(sw, '!!expiredInput.release'); i++) await sleep(10);
    assert.ok(await h.eval(sw, '!!expiredInput.release'), 'the native gate command was waiting');
    await assert.rejects(pending, (error: Error) => code(error) === 'TIMEOUT');
    await h.eval(sw, 'expiredInput.release()');
    await sleep(150);
    assert.equal(await h.eval(sw, 'expiredInput.presses'), 0);
  } finally {
    await h.eval(sw, 'expiredInput.restore(); expiredInput.release?.(); delete globalThis.expiredInput');
    await client.request('spaces.close', { spaceId }).catch(() => {});
    client.close();
    await h.browser.send('Target.detachFromTarget', { sessionId: sw });
  }
});

test('agent hand-off shows "Need your action" and the owner can resume', async () => {
  const r = await A.call('space_handoff', { spaceId: space.spaceId, reason: 'Please sign in to continue' });
  assert.equal(r.userReason, 'handoff');
  await sleep(200);
  await h.screenshot(human, join(SHOTS, 'handoff.png'));
  await assert.rejects(A.call('browser_evaluate', { tabId: space.tabId, expression: '1' }), (e) => code(e) === 'USER_IN_CONTROL');
  const resumed = await A.call('space_resume', { spaceId: space.spaceId });
  assert.equal(resumed.control, 'AGENT_CONTROL');
});

test('16. a second agent works in its own Space independently and concurrently', async () => {
  B = await h.agent('agent-beta');
  const sb = await B.call('spaces_create', { name: 'acceptance B', url: `${SITE}/?space=b` });
  await B.call('browser_wait', { tabId: sb.tabId, load: true });
  // B cannot touch A's tab, and vice versa.
  await assert.rejects(B.call('browser_click', { tabId: space.tabId, target: '#btn' }), (e) => code(e) === 'NOT_OWNER');
  await assert.rejects(A.call('browser_evaluate', { tabId: sb.tabId, expression: '1' }), (e) => code(e) === 'NOT_OWNER');
  const humanB = await h.humanSession('?space=b');
  const a0 = await count();
  const t0 = Date.now();
  await Promise.all([
    (async () => { for (let i = 0; i < 4; i++) await A.call('browser_click', { tabId: space.tabId, target: '#btn' }); })(),
    (async () => { for (let i = 0; i < 4; i++) await B.call('browser_click', { tabId: sb.tabId, target: '#btn' }); })(),
  ]);
  const elapsed = Date.now() - t0;
  assert.equal(await count(), a0 + 4);
  assert.equal(Number(await h.eval(humanB, `document.getElementById('count').dataset.count`)), 4);
  await h.screenshot(humanB, join(SHOTS, 'second-space.png'));
  // Overview with both spaces.
  await sleep(3000); // previews refresh every 2.5 s
  await h.screenshot(ext, join(SHOTS, 'spaces-overview.png'));
  console.log(`  concurrent 4+4 clicks in ${elapsed} ms`);
});

test('agent disconnect returns control to the user and removes the shield', async () => {
  const sb = (await A.call('spaces_list')).spaces.find((s: { name: string }) => s.name === 'acceptance B');
  const humanB = await h.humanSession('?space=b');
  assert.match(await h.overlayClasses(humanB, 'wrap'), /\bon\b/);
  await B.close();
  await sleep(600);
  const after = (await A.call('spaces_list')).spaces.find((s: { spaceId: number }) => s.spaceId === sb.spaceId);
  assert.equal(after.control, 'USER_CONTROL');
  assert.equal(after.userReason, 'agent-disconnected');
  assert.doesNotMatch(await h.overlayClasses(humanB, 'wrap'), /\bon\b/);
  // Another agent may claim an orphaned space.
  const claimed = await A.call('space_claim', { spaceId: sb.spaceId });
  assert.equal(claimed.owner, (await A.call('spaces_list')).you);
  await A.call('spaces_close', { spaceId: sb.spaceId });
});

test('navigation and frame handling: OOPIF click via ref, frame-scoped evaluate', async () => {
  const frames = await A.call('browser_frames', { tabId: space.tabId });
  const oopif = frames.frames.find((f: { url: string; outOfProcess: boolean }) => f.outOfProcess);
  assert.ok(oopif, 'cross-site iframe is out-of-process');
  const snap: string = await A.call('browser_snapshot', { tabId: space.tabId, scope: 'full_page' });
  const xref = /iframe "cross-site frame" @\d+\n\s+- button "Inner frame button" (@\d+)/.exec(snap)![1];
  await A.call('browser_click', { tabId: space.tabId, target: xref, label: 'click inside OOPIF' });
  const v = await A.call('browser_evaluate', { tabId: space.tabId, frameId: oopif.frameId, expression: `document.getElementById('innerOut').textContent` });
  assert.equal(v.value, 'inner: 1');
  const local = frames.frames.find((f: { url: string; outOfProcess: boolean; depth: number }) => !f.outOfProcess && f.depth === 1);
  const sref = /iframe "child frame" @\d+\n\s+- button "Inner frame button" (@\d+)/.exec(snap)![1];
  await A.call('browser_click', { tabId: space.tabId, target: sref });
  const v2 = await A.call('browser_evaluate', { tabId: space.tabId, frameId: local.frameId, expression: `document.getElementById('innerOut').textContent` });
  assert.equal(v2.value, 'inner: 1');
  // Refs go stale after navigation.
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/?nav=2` });
  await assert.rejects(A.call('browser_click', { tabId: space.tabId, target: xref }), (e) => code(e) === 'ELEMENT_NOT_FOUND');
  human = await h.humanSession('?nav=2');
  assert.match(await h.overlayClasses(human, 'wrap'), /\bon\b/, 'shield is re-applied after navigation');
});

test('typing, keys, scroll and drag use real input', async () => {
  const t = await A.call('browser_type', { tabId: space.tabId, target: '#name', text: 'hello agent', clear: true });
  assert.equal(t.value, 'hello agent');
  await A.call('browser_press', { tabId: space.tabId, keys: 'ControlOrMeta+a' });
  await A.call('browser_type', { tabId: space.tabId, text: 'replaced', slowly: true });
  assert.equal(await h.eval(human, `document.getElementById('name').value`), 'replaced');
  const sc = await A.call('browser_scroll', { tabId: space.tabId, dy: 900 });
  assert.ok(sc.scroll.y > 300, `scrolled to ${sc.scroll.y}`);
  const d = await A.call('browser_drag', { tabId: space.tabId, from: '200,300', to: '400,320' });
  assert.equal(d.dragged.to.x, 400);
});

test('browser_type types nothing when the page moves the focus from the target to another field', async () => {
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/?focus-jump=1` });
  const ev = (e: string) => A.call('browser_evaluate', { tabId: space.tabId, expression: e }).then((r: { value: unknown }) => r.value);
  await ev(`(() => {
    const other = document.createElement('input');
    other.id = 'other';
    other.setAttribute('aria-label', 'Other');
    const label = document.createElement('label');
    label.id = 'otherLabel';
    label.htmlFor = 'other';
    label.textContent = 'Other field';
    // A custom select: its hidden native input is no field to type into, and a click on it moves
    // the focus to a field elsewhere on purpose.
    const pick = document.createElement('div');
    pick.id = 'pick';
    pick.tabIndex = 0;
    pick.textContent = 'Pick one';
    const hidden = document.createElement('input');
    hidden.tabIndex = -1;
    hidden.setAttribute('aria-hidden', 'true');
    pick.append(hidden);
    pick.addEventListener('click', () => other.focus());
    document.getElementById('name').closest('label').after(label, other, pick);
    // Like a heavy app that re-renders on focus and puts the focus somewhere else.
    window.jump = () => other.focus();
    document.getElementById('name').addEventListener('focus', () => window.jump());
  })()`);
  for (const slowly of [false, true]) {
    await assert.rejects(A.call('browser_type', { tabId: space.tabId, target: '#name', text: 'meant for name', slowly }), (e: Error) => {
      assert.equal(code(e), 'ELEMENT_NOT_ACTIONABLE', e.message);
      assert.match(e.message, /the focus is now on textbox "Other", so nothing was typed/);
      return true;
    });
  }
  assert.deepEqual(await ev(`[document.getElementById('name').value, document.getElementById('other').value]`), ['', '']);
  // A label puts the focus on its field: that is typed into, and the result says which field.
  await ev(`window.jump = () => {}`);
  const r = await A.call('browser_type', { tabId: space.tabId, target: '#otherLabel', text: 'via label' });
  assert.equal(r.receivedBy, 'textbox "Other"');
  assert.equal(r.value, 'via label');
  // A target that is no text field may hand the focus on: the text goes there, and the result says so.
  assert.equal((await A.call('browser_type', { tabId: space.tabId, target: '#pick', text: '!' })).receivedBy, 'textbox "Other"');
  assert.equal(await ev(`document.getElementById('other').value`), 'via label!');
  // The target itself: no receivedBy.
  const own = await A.call('browser_type', { tabId: space.tabId, target: '#name', text: 'own' });
  assert.equal(own.receivedBy, undefined);
  assert.equal(await ev(`document.getElementById('name').value`), 'own');
  // A field that removes itself on click and puts the focus on another field: nothing typed,
  // and clear does not erase the other field.
  await ev(`(() => {
    const gone = document.createElement('input');
    gone.id = 'gone';
    gone.setAttribute('aria-label', 'Gone');
    gone.addEventListener('click', () => { gone.remove(); document.getElementById('other').focus(); });
    document.getElementById('pick').after(gone);
  })()`);
  await assert.rejects(A.call('browser_type', { tabId: space.tabId, target: '#gone', text: 'meant for gone', clear: true }), (e: Error) => {
    assert.equal(code(e), 'ELEMENT_NOT_ACTIONABLE', e.message);
    assert.match(e.message, /left the page .*the focus is now on textbox "Other".*so nothing was typed/);
    return true;
  });
  assert.equal(await ev(`document.getElementById('other').value`), 'via label!');
  // The focus moved to an editable without a label: the error names it, never by its text.
  await ev(`(() => {
    const note = document.createElement('div');
    note.id = 'note';
    note.contentEditable = 'true';
    note.textContent = 'confidential draft text';
    document.getElementById('pick').after(note);
    window.jump = () => note.focus();
  })()`);
  await assert.rejects(A.call('browser_type', { tabId: space.tabId, target: '#name', text: 'x' }), (e: Error) => {
    assert.equal(code(e), 'ELEMENT_NOT_ACTIONABLE', e.message);
    assert.match(e.message, /the focus is now on textbox, so nothing was typed/);
    assert.doesNotMatch(e.message, /confidential/);
    return true;
  });
  assert.equal(await ev(`document.getElementById('note').textContent`), 'confidential draft text');
});

test('browser_type types nothing when the page moves the focus after the check, before the text goes out', async () => {
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/?focus-late=1` });
  const ev = (e: string) => A.call('browser_evaluate', { tabId: space.tabId, expression: e }).then((r: { value: unknown }) => r.value);
  await ev(`(() => {
    const name = document.getElementById('name');
    const other = document.createElement('input');
    other.id = 'other';
    other.setAttribute('aria-label', 'Other');
    other.value = 'keep';
    // An input inside a label for another field: the label's field is not where its text goes.
    const label = document.createElement('label');
    label.htmlFor = 'other';
    const wrapped = document.createElement('input');
    wrapped.id = 'wrapped';
    wrapped.setAttribute('aria-label', 'Wrapped');
    wrapped.addEventListener('focus', () => other.focus());
    label.append(wrapped);
    name.closest('label').after(other, label);
    // Like an app whose effect runs a moment after the field took the focus: the focus moves on a
    // timer, armed by a step the page sees only after the focus check passed (the field's labels
    // are read to classify it before the input), so the move lands between the check and the input.
    const labels = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'labels').get;
    window.late = true;
    let armed = false;
    name.addEventListener('focus', () => { armed = window.late; });
    Object.defineProperty(name, 'labels', { get() { if (armed) { armed = false; setTimeout(() => other.focus()); } return labels.call(this); } });
    // Selecting the field's text (clear) moves the focus, when asked to.
    window.selectJump = false;
    name.addEventListener('select', () => { if (window.selectJump) other.focus(); });
  })()`);
  const values = () => ev(`[document.getElementById('name').value, document.getElementById('other').value]`);
  for (const opts of [{}, { slowly: true }, { clear: true }]) {
    await ev(`document.getElementById('name').value = 'old'; document.activeElement.blur()`);
    await assert.rejects(A.call('browser_type', { tabId: space.tabId, target: '#name', text: 'meant for name', ...opts }), (e: Error) => {
      assert.equal(code(e), 'ELEMENT_NOT_ACTIONABLE', `${JSON.stringify(opts)}: ${e.message}`);
      assert.match(e.message, /the focus is now on textbox "Other", so nothing was typed/);
      return true;
    });
    assert.deepEqual(await values(), ['old', 'keep'], JSON.stringify(opts));
  }
  // The select handler of clear moves the focus: neither the Backspace nor the text go there.
  await ev(`window.late = false; window.selectJump = true; document.activeElement.blur()`);
  await assert.rejects(A.call('browser_type', { tabId: space.tabId, target: '#name', text: 'meant for name', clear: true }), (e: Error) => {
    assert.equal(code(e), 'ELEMENT_NOT_ACTIONABLE', e.message);
    assert.match(e.message, /the focus is now on textbox "Other", so nothing was typed/);
    return true;
  });
  assert.deepEqual(await values(), ['old', 'keep']);
  // A text field inside a label for another field: the focus moving to that field is no reason
  // to type there.
  await assert.rejects(A.call('browser_type', { tabId: space.tabId, target: '#wrapped', text: 'meant for wrapped' }), (e: Error) => {
    assert.equal(code(e), 'ELEMENT_NOT_ACTIONABLE', e.message);
    assert.match(e.message, /the focus is now on textbox "Other", so nothing was typed/);
    return true;
  });
  assert.deepEqual(await ev(`[document.getElementById('wrapped').value, document.getElementById('other').value]`), ['', 'keep']);
  // With the page leaving the focus alone, the same calls type into the target.
  await ev(`window.selectJump = false; document.activeElement.blur()`);
  for (const opts of [{}, { slowly: true }]) {
    await ev(`document.activeElement.blur()`);
    const r = await A.call('browser_type', { tabId: space.tabId, target: '#name', text: '!', ...opts });
    assert.equal(r.receivedBy, undefined);
  }
  const r = await A.call('browser_type', { tabId: space.tabId, target: '#name', text: 'new', clear: true });
  assert.equal(r.value, 'new');
  assert.deepEqual(await values(), ['new', 'keep']);
});

test('browser_type types nothing when the page moves the focus to another field inside the same target', async () => {
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/?focus-inside=1` });
  const ev = (e: string) => A.call('browser_evaluate', { tabId: space.tabId, expression: e }).then((r: { value: unknown }) => r.value);
  await ev(`(() => {
    // A sign-in widget: clicking it focuses the user field; the password field is in it too.
    const box = document.createElement('div');
    box.id = 'creds';
    box.style.cssText = 'padding: 20px; border: 1px solid #999';
    const user = document.createElement('input');
    user.id = 'user';
    user.setAttribute('aria-label', 'User');
    const pass = document.createElement('input');
    pass.id = 'pass';
    pass.type = 'password';
    pass.setAttribute('aria-label', 'Pass');
    box.append(user, pass);
    box.addEventListener('click', () => user.focus());
    // Selecting the user field's text (clear) moves the focus to the password, when asked to.
    window.jump = false;
    user.addEventListener('select', () => { if (window.jump) pass.focus(); });
    // The same, in a field of the widget's open shadow root.
    const host = document.createElement('div');
    host.id = 'shadowcreds';
    host.style.cssText = 'padding: 20px; border: 1px solid #999';
    const root = host.attachShadow({ mode: 'open' });
    const suser = document.createElement('input');
    suser.setAttribute('aria-label', 'Shadow user');
    const spass = document.createElement('input');
    spass.type = 'password';
    spass.setAttribute('aria-label', 'Shadow pass');
    root.append(suser, spass);
    host.addEventListener('click', () => suser.focus());
    suser.addEventListener('select', () => { if (window.jump) spass.focus(); });
    document.getElementById('name').closest('label').after(box, host);
    window.creds = () => [user.value, pass.value, suser.value, spass.value];
  })()`);
  await ev(`document.getElementById('user').value = 'old'; document.getElementById('creds').nextElementSibling.shadowRoot.querySelector('input').value = 'old'; window.jump = true`);
  for (const target of ['#creds', '#shadowcreds']) {
    await ev(`document.activeElement.blur()`);
    await assert.rejects(A.call('browser_type', { tabId: space.tabId, target, text: 'meant for user', clear: true }), (e: Error) => {
      assert.equal(code(e), 'ELEMENT_NOT_ACTIONABLE', `${target}: ${e.message}`);
      assert.match(e.message, /the focus is now on textbox "(Shadow p|P)ass", so nothing was typed/, target);
      return true;
    });
  }
  assert.deepEqual(await ev(`creds()`), ['old', '', 'old', '']);
  // With the page leaving the focus alone, the text goes into the field that has it.
  await ev(`window.jump = false; document.activeElement.blur()`);
  const r = await A.call('browser_type', { tabId: space.tabId, target: '#creds', text: 'new', clear: true });
  assert.equal(r.receivedBy, 'textbox "User"');
  await ev(`document.activeElement.blur()`);
  const s = await A.call('browser_type', { tabId: space.tabId, target: '#shadowcreds', text: 'new', clear: true });
  assert.equal(s.receivedBy, 'textbox "Shadow user"');
  assert.deepEqual(await ev(`creds()`), ['new', '', 'new', '']);
});

test('browser_drag completes native HTML5 drags and still does pointer drags', async () => {
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/drag.html` });
  const ev = (e: string) => A.call('browser_evaluate', { tabId: space.tabId, expression: e }).then((r: { value: unknown }) => r.value);
  // Snapshots mark native drag sources and give them refs.
  const snap: string = await A.call('browser_snapshot', { tabId: space.tabId });
  const n1 = /"Native one" (@\d+) \[[^\]]*draggable\]/.exec(snap)?.[1];
  assert.ok(n1, `draggable item has a ref: ${snap}`);
  assert.doesNotMatch(snap, /"Pointer one"[^\n]*\[draggable\]/);
  // A draggable item dropped on a drop zone: the zone reads the page's own drag data. The
  // result waits for the text the drop shows and lists the request it made.
  const d1 = await A.call('browser_drag', { tabId: space.tabId, from: n1!, to: '#bin', waitForText: 'Dropped n1' });
  assert.equal(d1.kind, 'html5');
  assert.equal(d1.appeared, 'Dropped n1');
  assert.ok(d1.requests?.some((r: { method: string; url: string; status: unknown }) => r.method === 'GET' && r.url.endsWith('/api/data?drop=…') && r.status === 200), JSON.stringify(d1.requests));
  assert.equal(await ev(`document.getElementById('bin').dataset.dropped`), 'n1');
  assert.deepEqual(await ev('dragLog'), ['dragstart:n1', 'bin:n1', 'dragend']);
  assert.equal(await ev('clicks'), 0, 'a drag is not a click');
  // Sortable list reorders through dragover and drop on other items.
  const d2 = await A.call('browser_drag', { tabId: space.tabId, from: 'text=Native one', to: 'text=Native three' });
  assert.equal(d2.kind, 'html5');
  assert.equal(await ev(`document.getElementById('native').dataset.order`), 'n2,n3,n1');
  // Pointer-event lists still use the pointer path.
  const d3 = await A.call('browser_drag', { tabId: space.tabId, from: 'text=Pointer one', to: 'text=Pointer three' });
  assert.equal(d3.kind, 'pointer');
  assert.equal(await ev(`document.getElementById('pointer').dataset.order`), 'p2,p3,p1');
  // A pointer drag does not wait out the native steps it skips: the extension polls for a late
  // native drag once (at most 10 polls of 15 ms), not once per skipped step. Counted in the
  // service worker rather than timed, so a slow machine does not fail it.
  const { targetInfos } = await h.browser.send('Target.getTargets');
  const worker = targetInfos.find((t: { url: string; type: string }) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  assert.ok(worker);
  const { sessionId: sw } = await h.browser.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  try {
    await h.eval(sw, `(() => {
      const st = globalThis.setTimeout;
      globalThis.nativePolls = { n: 0, restore: () => { globalThis.setTimeout = st; } };
      globalThis.setTimeout = (fn, ms, ...rest) => { if (ms === 15) nativePolls.n++; return st(fn, ms, ...rest); };
    })()`);
    await A.call('browser_drag', { tabId: space.tabId, from: 'text=Pointer one', to: 'text=Pointer two' });
    const polls = Number(await h.eval(sw, 'nativePolls.n'));
    assert.ok(polls >= 1 && polls <= 10, `a pointer drag polled for a late native drag ${polls} times; one wait is at most 10`);
  } finally {
    await h.eval(sw, 'globalThis.nativePolls?.restore(); delete globalThis.nativePolls');
    await h.browser.send('Target.detachFromTarget', { sessionId: sw });
  }
  // waitForText needs the text to appear because of the action: text already there does not count.
  await assert.rejects(A.call('browser_click', { tabId: space.tabId, target: '#after', waitForText: 'Drag Test Page', waitTimeoutMs: 500 }),
    (e: Error) => code(e) === 'TIMEOUT' && /already there does not count/.test(e.message));
  await ev(`document.getElementById('after').dataset.n = '0'`);
  // Nothing is left held down or intercepted: a click works, and the agent cannot turn
  // drag interception on itself (it would swallow the human's drags).
  await A.call('browser_click', { tabId: space.tabId, target: '#after' });
  assert.equal(await ev(`document.getElementById('after').dataset.n`), '1');
  await assert.rejects(A.call('browser_cdp', { tabId: space.tabId, method: 'Input.setInterceptDrags', params: { enabled: true } }), (e) => code(e) === 'CDP_METHOD_DENIED');
  // Works from a script too.
  const r = JSON.parse((await A.callRaw('browser_run', { tabId: space.tabId, script: `return (await drag('text=Native two', '#bin')).kind;` })).content[0].text);
  assert.equal(r.result, 'html5');
  assert.equal(await ev(`document.getElementById('bin').dataset.dropped`), 'n2');
  // A native drop into an iframe works too.
  const df = await A.call('browser_drag', { tabId: space.tabId, from: 'text=Native three', to: '#frame' });
  assert.equal(df.kind, 'html5');
  assert.ok(((await ev('dragLog')) as string[]).includes('frame:n3'), 'dropped into the iframe');
  // An iframe that appears only after the drag started (it missed the burst's start) still
  // takes the agent's drop.
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/drag.html?late=1` });
  const lz = await ev(`(() => { const r = document.getElementById('lateZone').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`) as { x: number; y: number };
  const dl = await A.call('browser_drag', { tabId: space.tabId, from: 'text=Native two', to: `${lz.x},${lz.y}` });
  assert.equal(dl.kind, 'html5');
  assert.ok(((await ev('dragLog')) as string[]).includes('frame:n2'), `dropped into the late iframe: ${await ev('JSON.stringify(dragLog)')}`);
  // A native drag into a cross-site (out-of-process) iframe cannot be completed: it is
  // cancelled (the source gets dragend) and reported, not claimed as a drop.
  await ev('dragLog.length = 0');
  await assert.rejects(A.call('browser_drag', { tabId: space.tabId, from: 'text=Native one', to: '#xframe' }), (e: Error) => code(e) === 'ELEMENT_NOT_ACTIONABLE' && /cross-site iframe/.test(e.message));
  assert.deepEqual(await ev('dragLog'), ['dragstart:n1', 'dragend']);
  {
    const xr = await ev(`(() => { const r = document.getElementById('xframe').getBoundingClientRect(); return { x: r.x + 30, y: r.y + 16 }; })()`) as { x: number; y: number };
    // And out of one: the iframe's drag is cancelled too.
    const out = await A.callRaw('browser_drag', { tabId: space.tabId, from: `${xr.x},${xr.y}`, to: '#bin' });
    assert.match(out.content[0].text, /^ELEMENT_NOT_ACTIONABLE.*cross-site iframe/);
    const x = (await A.call('browser_frames', { tabId: space.tabId })).frames.find((f: { outOfProcess: boolean; sessionId?: string }) => f.outOfProcess && f.sessionId);
    assert.equal((await A.call('browser_evaluate', { tabId: space.tabId, frameId: x.frameId, expression: 'JSON.stringify(frameLog)' })).value, '["fdragstart","fdragend"]');
    assert.equal(await ev(`document.getElementById('bin').dataset.dropped ?? null`), null);
  }
  // A cross-site iframe that appears under the drop point during the drag: checked right
  // before the drop, so it is cancelled and reported too.
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/drag.html?latex=1` });
  const lzx = await ev(`(() => { const r = document.getElementById('lateZone').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`) as { x: number; y: number };
  await assert.rejects(A.call('browser_drag', { tabId: space.tabId, from: 'text=Native two', to: `${lzx.x},${lzx.y}` }), (e: Error) => code(e) === 'ELEMENT_NOT_ACTIONABLE');
  assert.deepEqual(await ev('dragLog'), ['dragstart:n2', 'dragend']);
  // The same when the iframe moves under the drop point just before the drop.
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/drag.html?move=1` });
  const bc = await ev(`(() => { const r = document.getElementById('bin').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`) as { x: number; y: number };
  await assert.rejects(A.call('browser_drag', { tabId: space.tabId, from: 'text=Native two', to: `${bc.x},${bc.y}` }), (e: Error) => code(e) === 'ELEMENT_NOT_ACTIONABLE');
  assert.deepEqual(await ev('dragLog'), ['dragstart:n2', 'dragend']);
  // A drop zone of the page drawn over a cross-site iframe is a normal drop.
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/drag.html?cover=1` });
  const dc = await A.call('browser_drag', { tabId: space.tabId, from: 'text=Native two', to: '#cover' });
  assert.equal(dc.kind, 'html5');
  assert.deepEqual(await ev('dragLog'), ['dragstart:n2', 'cover:n2', 'dragend']);
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/drag.html?late=1` });
  // Raw drag events sent to a cross-site iframe's own session (frame coordinates) are marked
  // and admitted too.
  let xf: { frameId: string; sessionId?: string } | undefined;
  let frameList: unknown;
  for (let i = 0; i < 40 && !xf?.sessionId; i++) {
    frameList = (await A.call('browser_frames', { tabId: space.tabId })).frames;
    xf = (frameList as { url: string; outOfProcess: boolean; frameId: string; sessionId?: string }[]).find((f) => f.outOfProcess && !!f.sessionId); // the only cross-site frame (its url may read empty)
    if (!xf?.sessionId) await sleep(50);
  }
  assert.ok(xf?.sessionId, `the cross-site drop frame has its own session: ${JSON.stringify(frameList)}`);
  const raw = { items: [{ mimeType: 'text/plain', data: 'raw' }], dragOperationsMask: 1 };
  for (const type of ['dragEnter', 'dragOver', 'drop']) {
    await A.call('browser_cdp', { tabId: space.tabId, method: 'Input.dispatchDragEvent', params: { type, x: 100, y: 60, data: raw }, sessionId: xf!.sessionId });
  }
  const fl = await A.call('browser_evaluate', { tabId: space.tabId, frameId: xf!.frameId, expression: 'frameLog.at(-1)' });
  assert.equal(fl.value, 'frame:raw');
  // A human's native drop while the agent drags natively never lands, in the page or in an
  // iframe, even carrying the agent's own drag data: native drag events bypass Chrome's input
  // gate, so the shield admits one drop only while the agent's drop is dispatched. The human
  // drop adds text/html, so the page can tell whose drop it got. (The human's drag events end
  // Chrome's drag session, so the agent's drop is lost too; only the human's matters here.)
  for (const [i, where] of ['#bin', '#frame'].entries()) {
    await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/drag.html?human-drop=${i}` });
    const hp = await h.humanSession(`drag.html?human-drop=${i}`);
    const pt = await h.eval<{ x: number; y: number }>(hp, `(() => { const r = document.querySelector('${where}').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    let done = false;
    // The agent drops at the very point the human does.
    const agentDrag = A.callRaw('browser_drag', { tabId: space.tabId, from: 'text=Native one', to: `${pt.x},${pt.y}` }).finally(() => (done = true));
    for (let k = 0; k < 200 && !done && !(await h.eval<string[]>(hp, 'dragLog')).length; k++) await sleep(5);
    let tries = 0;
    while (!done) {
      await h.humanDrop(hp, pt.x, pt.y, 'n1', '<b>human</b>');
      tries++;
      await sleep(5);
    }
    const ad = JSON.parse((await agentDrag).content[0].text);
    assert.equal(ad.kind, 'html5', `${where}: the agent drag was native`);
    assert.ok(tries > 3, `${where}: human dropped ${tries} times`);
    const log = await h.eval<string[]>(hp, 'dragLog');
    assert.ok(!log.some((l) => l.endsWith('+html')), `${where}: the human drop was blocked: ${log.join(' ')}`);
  }
  // A take-over in the middle of a native drag cancels it: the page gets dragend, no drop.
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/drag.html?takeover=1` });
  const page = await h.humanSession('drag.html?takeover=1');
  const drag = A.callRaw('browser_drag', { tabId: space.tabId, from: 'text=Native one', to: '#bin' });
  for (let i = 0; i < 200 && !(await h.eval<string[]>(page, 'dragLog')).length; i++) await sleep(10);
  await h.humanAction(ext, 'takeover', space.spaceId);
  const r2 = await drag;
  assert.ok(r2.isError);
  assert.match(r2.content[0].text, /^USER_IN_CONTROL/);
  assert.deepEqual(await h.eval(page, 'dragLog'), ['dragstart:n1', 'dragend']);
  assert.equal(await h.eval(page, `document.getElementById('bin').dataset.dropped ?? null`), null);
  await h.humanAction(ext, 'giveback', space.spaceId);
  await A.call('space_wait_for_control', { spaceId: space.spaceId, timeoutMs: 5000 });
});

test('waitForText waits for text the action makes appear; receipts list requests without secrets', async () => {
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/wait.html` });
  const ev = (e: string) => A.call('browser_evaluate', { tabId: space.tabId, expression: e }).then((r: { value: unknown }) => r.value);
  const click = (target: string, extra: Record<string, unknown> = {}) => A.call('browser_click', { tabId: space.tabId, target, ...extra });
  const timesOut = (p: Promise<unknown>) => assert.rejects(p, (e: Error) => code(e) === 'TIMEOUT');
  // "Saved" is already on the page: a re-save (Saving..., then Saved) counts, a change elsewhere does not.
  assert.equal((await click('#save', { waitForText: 'Saved' })).appeared, 'Saved');
  await timesOut(click('#touch', { waitForText: 'Saved', waitTimeoutMs: 600 }));
  // Text split across elements, in an open shadow root, and in a same-origin iframe.
  assert.equal((await click('#split', { waitForText: 'Order saved' })).appeared, 'Order saved');
  assert.equal((await click('#shadow', { waitForText: 'Shadow done' })).appeared, 'Shadow done');
  assert.equal((await click('#inframe', { waitForText: 'Frame done' })).appeared, 'Frame done');
  // Only visible text counts: hidden text appended does not, hidden text revealed does.
  await timesOut(click('#hiddenadd', { waitForText: 'Ghost text', waitTimeoutMs: 600 }));
  assert.equal((await click('#reveal', { waitForText: 'Confirmed' })).appeared, 'Confirmed');
  await timesOut(click('#mixed', { waitForText: 'Mixed hidden', waitTimeoutMs: 600 }));
  await timesOut(click('#vishidden', { waitForText: 'Invisible text', waitTimeoutMs: 600 }));
  assert.equal((await click('#shadowreveal', { waitForText: 'Shadow reveal' })).appeared, 'Shadow reveal');
  assert.equal((await click('#bareshadow', { waitForText: 'Bare shadow success' })).appeared, 'Bare shadow success');
  // A shadow root attached by the action, and an iframe whose document the action replaces.
  assert.equal((await click('#lateshadow', { waitForText: 'Late shadow' })).appeared, 'Late shadow');
  assert.equal((await click('#srcdoc', { waitForText: 'Srcdoc done' })).appeared, 'Srcdoc done');
  // Watches are cleaned up, after success and after a timeout.
  assert.equal(await ev('Object.keys(window.__overtakeWatch || {}).length'), 0);
  // Two actions sent at once run one after the other: the second cannot take the first's text.
  const [first, second] = await Promise.allSettled([click('#alpha', { waitForText: 'Alpha' }), click('#noop', { waitForText: 'Alpha', waitTimeoutMs: 600 })]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  // After a navigation, the text on the new page counts, shadow roots included.
  assert.equal((await click('#go', { waitForText: 'Arrived in shadow' })).appeared, 'Arrived in shadow');
  // Requests in receipts carry no query values or credentials.
  const f = await click('#secret');
  const req = f.requests?.find((r: { url: string }) => r.url.includes('/api/data'));
  assert.ok(req, JSON.stringify(f.requests));
  assert.match(req.url, /\?code=…&state=…$/);
  assert.doesNotMatch(JSON.stringify(f.requests), /oauth-secret|xyz/);
  // A ref to an element the page replaced is reported as stale.
  const snap: string = await A.call('browser_snapshot', { tabId: space.tabId });
  const ref = /button "Nothing" (@\d+)/.exec(snap)![1];
  await ev(`(() => { const b = document.getElementById('noop'); b.replaceWith(b.cloneNode(true)); })()`);
  await assert.rejects(click(ref), (e: Error) => code(e) === 'ELEMENT_NOT_FOUND' && /stale/.test(e.message));
  await assert.rejects(A.call('browser_drag', { tabId: space.tabId, from: ref, to: '#status' }), (e: Error) => code(e) === 'ELEMENT_NOT_FOUND' && /stale/.test(e.message));
});

test('console, exceptions, interception, emulation, tracing, debugging', async () => {
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/?nav=3` });
  await A.call('browser_click', { tabId: space.tabId, target: '#boom' });
  await sleep(200);
  const con = await A.call('browser_console', { tabId: space.tabId, level: 'exception' });
  assert.ok(con.entries.some((e: { text: string }) => /boom from test page/.test(e.text)));

  await A.call('browser_intercept', { tabId: space.tabId, action: 'add', urlPattern: '*/api/data*', body: JSON.stringify({ message: 'mocked by agent' }) });
  await A.call('browser_click', { tabId: space.tabId, target: '#fetch' });
  await A.call('browser_wait', { tabId: space.tabId, text: 'mocked by agent' });
  await A.call('browser_intercept', { tabId: space.tabId, action: 'clear' });

  const em = await A.call('browser_emulate', { tabId: space.tabId, device: 'iPhone 15' });
  assert.equal(em.applied.metrics.width, 393);
  const w = await A.call('browser_evaluate', { tabId: space.tabId, expression: 'innerWidth' });
  assert.equal(w.value, 393);
  await A.call('browser_emulate', { tabId: space.tabId, reset: true });

  await A.call('browser_trace', { tabId: space.tabId, action: 'start' });
  await A.call('browser_click', { tabId: space.tabId, target: '#slow' });
  // A path that already holds a file is refused before the trace ends, so it keeps running.
  const traceDir = mkdtempSync(join(tmpdir(), 'overtake-trace-'));
  const traceFile = join(traceDir, 'trace.json');
  writeFileSync(traceFile, 'keep');
  await assert.rejects(A.call('browser_trace', { tabId: space.tabId, action: 'stop', path: traceFile }), /already exists; pass overwrite: true/);
  assert.equal(readFileSync(traceFile, 'utf8'), 'keep');
  const tr = await A.call('browser_trace', { tabId: space.tabId, action: 'stop', path: traceFile, overwrite: true });
  assert.ok(tr.eventCount > 50, `trace events: ${tr.eventCount}`);
  assert.equal(tr.savedTo, traceFile);
  assert.ok(JSON.parse(readFileSync(traceFile, 'utf8')).traceEvents.length > 50);
  rmSync(traceDir, { recursive: true, force: true });

  await A.call('browser_debug', { tabId: space.tabId, action: 'enable' });
  const bp = await A.call('browser_debug', { tabId: space.tabId, action: 'set_breakpoint', urlRegex: `127\\.0\\.0\\.1:${SITE_PORT}/\\?nav=3`, line: 35 });
  assert.ok(bp.breakpointId);
  // Clicking calls slowWork(); the breakpoint pauses the page while the click receipt waits.
  const clicking = A.call('browser_click', { tabId: space.tabId, target: '#slow' }).catch((e) => e);
  let st: { paused: boolean; callFrames?: { function: string }[]; locals?: Record<string, unknown> } = { paused: false };
  // The click is dispatched after scrolling and hit testing, which can take seconds on a slow
  // machine. Wait for the pause itself; the click settling first (it only does when it was
  // refused or the page did not pause) ends the wait with what it said.
  let settled: unknown;
  void clicking.then((v) => { settled = v ?? 'resolved'; });
  for (let i = 0; i < 300 && !st.paused && settled === undefined; i++) {
    await sleep(100);
    st = await A.call('browser_debug', { tabId: space.tabId, action: 'state' });
  }
  assert.equal(st.paused, true, `breakpoint hit (the click ended with ${JSON.stringify(settled instanceof Error ? settled.message : settled)})`);
  assert.equal(st.callFrames![0].function, 'slowWork');
  assert.ok('n' in st.locals!);
  const ev = await A.call('browser_debug', { tabId: space.tabId, action: 'evaluate', expression: 'n * 2' });
  assert.equal(ev.value, 2000);
  await A.call('browser_debug', { tabId: space.tabId, action: 'resume' });
  await clicking;
  await A.call('browser_debug', { tabId: space.tabId, action: 'disable' });
});

test('raw CDP is validated: denied methods and malformed names are refused', async () => {
  const r = await A.call('browser_cdp', { tabId: space.tabId, method: 'DOM.getDocument', params: { depth: 0 } });
  assert.ok(r.root);
  await assert.rejects(A.call('browser_cdp', { tabId: space.tabId, method: 'Network.getAllCookies' }), (e) => code(e) === 'CDP_METHOD_DENIED');
  await assert.rejects(A.call('browser_cdp', { tabId: space.tabId, method: 'Input.setIgnoreInputEvents', params: { ignore: true } }), (e) => code(e) === 'CDP_METHOD_DENIED');
  // Raw Input.* still goes through the gate and lands.
  const before = await count();
  const box = await h.eval<{ x: number; y: number }>(human, `(() => { const r = document.getElementById('btn').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  for (const type of ['mousePressed', 'mouseReleased']) await A.call('browser_cdp', { tabId: space.tabId, method: 'Input.dispatchMouseEvent', params: { type, x: box.x, y: box.y, button: 'left', clickCount: 1 } });
  assert.equal(await count(), before + 1);
});

test('CDP attachment failure is reported honestly (protected page)', async () => {
  const t = await A.call('browser_tabs', { action: 'new', spaceId: space.spaceId, url: 'chrome://version/' });
  await sleep(300);
  await assert.rejects(A.call('browser_snapshot', { tabId: t.tabId }), (e) => code(e) === 'PROTECTED_PAGE');
  await A.call('browser_tabs', { action: 'close', tabId: t.tabId });
});

test('tab closed during execution fails fast instead of hanging', async () => {
  const t = await A.call('browser_tabs', { action: 'new', spaceId: space.spaceId, url: `${SITE}/?closing=1` });
  await A.call('browser_wait', { tabId: t.tabId, load: true });
  const long = A.call('browser_evaluate', { tabId: t.tabId, expression: 'await new Promise(r => setTimeout(r, 5000)); 1' }).then(() => 'resolved', (e) => code(e));
  await sleep(400);
  const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
  await h.browser.send('Target.closeTarget', { targetId: targetInfos.find((x) => x.url.includes('closing=1'))!.targetId });
  const t0 = Date.now();
  const outcome = await long;
  assert.ok(['DEBUGGER_DETACHED', 'TAB_CLOSED', 'CDP_ERROR'].includes(String(outcome)), `outcome ${outcome}`);
  assert.ok(Date.now() - t0 < 3000, 'failed fast');
  const tabs = await A.call('browser_tabs', { action: 'list', spaceId: space.spaceId });
  assert.ok(!tabs.tabs.some((x: { tabId: number }) => x.tabId === t.tabId));
});

test('human input during an agent burst is dropped by the browser-level gate', async () => {
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/?burst=1` });
  human = await h.humanSession('?burst=1');
  const before = await count();
  const box = await h.eval<{ x: number; y: number }>(human, `(() => { const r = document.getElementById('btn').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
  let stop = false;
  const spam = (async () => {
    let n = 0;
    while (!stop) {
      await h.humanClick(human, box.x, box.y);
      n++;
    }
    return n;
  })();
  let humanClicks: number;
  try {
    await A.call('browser_type', { tabId: space.tabId, target: '#name', text: 'x'.repeat(60), slowly: true });
  } finally {
    // A failed burst must not keep clicking the page during the next test.
    stop = true;
    humanClicks = await spam;
  }
  assert.ok(humanClicks > 5, `human clicked ${humanClicks} times during the burst`);
  console.log(`  ${humanClicks} human click attempts during a ${60 * 2}-event agent burst`);
  assert.equal(await count(), before, 'no human click landed during agent control');
  assert.equal((await h.eval<string>(human, `document.getElementById('name').value`)).length, 60, 'all agent keystrokes landed');
});

test('the human closing the last agent tab ends the Space', async () => {
  const s = await A.call('spaces_create', { name: 'closed by human', url: `${SITE}/?human-close=1` });
  await A.call('browser_wait', { tabId: s.tabId, load: true });
  const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; url: string }[] }>('Target.getTargets');
  await h.browser.send('Target.closeTarget', { targetId: targetInfos.find((x) => x.url.includes('human-close=1'))!.targetId });
  await sleep(400);
  const list = await A.call('spaces_list');
  assert.ok(!list.spaces.some((x: { spaceId: number }) => x.spaceId === s.spaceId), 'Space ended');
  // The agent's next call says what happened, not just TAB_NOT_IN_SPACE.
  await assert.rejects(A.call('browser_snapshot', { tabId: s.tabId }), (e: Error) => code(e) === 'SPACE_CLOSED' && /user closed the last tab/.test(e.message));
});

test('the human closing the Space window is reported as SPACE_CLOSED with the reason', async () => {
  const s = await A.call('spaces_create', { name: 'window closed by human', url: `${SITE}/?window-close=1` });
  await A.call('browser_wait', { tabId: s.tabId, load: true });
  await h.eval(ext, `chrome.tabs.get(${s.tabId}).then((t) => chrome.windows.remove(t.windowId))`);
  await sleep(400);
  for (const tool of ['browser_click', 'browser_snapshot']) {
    await assert.rejects(A.call(tool, { tabId: s.tabId, target: '#btn' }), (e: Error) => code(e) === 'SPACE_CLOSED' && /user closed the window/.test(e.message), tool);
  }
});

test('navigation under a script and late redirects get clear answers', async () => {
  // A script that navigates the page: a clear PAGE_NAVIGATED with the new URL, no raw CDP error.
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/` });
  await assert.rejects(
    A.call('browser_evaluate', { tabId: space.tabId, expression: `setTimeout(() => location.href = '/?nav=2', 50); await new Promise((r) => setTimeout(r, 3000)); 1` }),
    (e: Error) => code(e) === 'PAGE_NAVIGATED' && e.message.includes('?nav=2'),
  );
  // A page that redirects after its own load: waitFor returns once the element is really there.
  const r = await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/late`, waitFor: '#btn' });
  assert.ok(r.url.includes('from=late'), r.url);
  assert.equal(r.found, '#btn');
  assert.equal(await A.call('browser_evaluate', { tabId: space.tabId, expression: `location.search` }).then((x: { value: string }) => x.value), '?from=late');
  await assert.rejects(A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/`, waitFor: '#never-there', timeoutMs: 1500 }), (e: Error) => code(e) === 'TIMEOUT');
});

test('click receipts: navigation is detected from events, humanlike clicks still work', async () => {
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/` });
  const plain = await A.call('browser_click', { tabId: space.tabId, target: '#btn' });
  assert.equal(plain.navigated, false);
  const human = await A.call('browser_click', { tabId: space.tabId, target: '#btn', humanlike: true });
  assert.equal(human.navigated, false);
  const t0 = Date.now();
  const link = await A.call('browser_click', { tabId: space.tabId, target: '#navlink' });
  assert.equal(link.navigated, true, 'link click reports the navigation');
  assert.match(link.url, /via=link/, 'and returns after the new page loaded');
  assert.ok(Date.now() - t0 < 5000);
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/` });
});

test('click receipts: a hash link or history.pushState does not wait for a commit that never comes', async () => {
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/` });
  await A.call('browser_evaluate', {
    tabId: space.tabId,
    expression: `(() => {
      const a = Object.assign(document.createElement('a'), { id: 'hashlink', href: '#section', textContent: 'hash link' });
      const b = Object.assign(document.createElement('button'), { id: 'pushbtn', textContent: 'push route' });
      b.onclick = () => history.pushState({}, '', '/?route=2');
      document.body.prepend(a, b);
    })()`,
  });
  // Chrome starts and stops loading for these with no commit; waiting for one costs 3 s.
  for (const target of ['#hashlink', '#pushbtn']) {
    const t0 = Date.now();
    const r = await A.call('browser_click', { tabId: space.tabId, target });
    assert.equal(r.navigated, 'same-document', target);
    assert.ok(Date.now() - t0 < 2500, `${target} click returned in ${Date.now() - t0} ms`);
  }
  assert.match((await A.call('browser_evaluate', { tabId: space.tabId, expression: 'location.href' })).value, /\/\?route=2$/);
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/` });
});

test('an untrusted certificate fails with CERT_ERROR and hand-off guidance, and the tab stays usable', async (t) => {
  const dir = mkdtempSync(join(tmpdir(), 'overtake-tls-'));
  try {
    execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', join(dir, 'k.pem'), '-out', join(dir, 'c.pem'), '-days', '1', '-subj', '/CN=localhost'], { stdio: 'ignore' });
  } catch {
    rmSync(dir, { recursive: true, force: true });
    t.skip('openssl not available');
    return;
  }
  const tls = createHttpsServer({ key: readFileSync(join(dir, 'k.pem')), cert: readFileSync(join(dir, 'c.pem')) }, (_q, r) => r.end('<h1>tls</h1>'));
  await new Promise<void>((r) => tls.listen(0, '127.0.0.1', r));
  try {
    const port = (tls.address() as AddressInfo).port;
    await assert.rejects(A.call('browser_navigate', { tabId: space.tabId, url: `https://localhost:${port}/`, timeoutMs: 10_000 }), (e: unknown) => {
      assert.equal(code(e), 'CERT_ERROR');
      assert.match((e as Error).message, /space_handoff/);
      return true;
    });
    const back = await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/` });
    assert.equal(back.loaded, true);
  } finally {
    tls.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('closing the space ends it and releases the debugger', async () => {
  const r = await A.call('spaces_close', { spaceId: space.spaceId });
  assert.equal(r.closed, true);
  const list = await A.call('spaces_list');
  assert.ok(!list.spaces.some((s: { spaceId: number }) => s.spaceId === space.spaceId));
  // The agent's own close is not reported as the user's.
  await assert.rejects(A.call('browser_snapshot', { tabId: space.tabId }), (e: Error) => code(e) === 'SPACE_CLOSED' && /closed by its agent/.test(e.message));
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeAction, foldRepeats, instructions, isRelevant, renderMarkdown, shortUrl, shortenTokens, statusText, toCurl, type Report } from '../../mcp/report.ts';
import type { ActionEvent } from '../../mcp/engine.ts';

const act = (a: Partial<ActionEvent> & Pick<ActionEvent, 'kind'>): ActionEvent => ({ tabId: 1, at: 0, endedAt: 0, ...a });

test('only pages, API calls, writes and failures get a row', () => {
  assert.equal(isRelevant({ type: 'Document', method: 'GET', url: 'https://a.test/' }), true);
  assert.equal(isRelevant({ type: 'XHR', method: 'GET', url: 'https://a.test/api' }), true);
  assert.equal(isRelevant({ type: 'Other', method: 'POST', url: 'https://a.test/save' }), true);
  assert.equal(isRelevant({ type: 'Image', method: 'GET', url: 'https://a.test/a.png' }), false);
  assert.equal(isRelevant({ type: 'Image', method: 'GET', url: 'https://a.test/a.png', status: 404 }), true);
  assert.equal(isRelevant({ type: 'Ping', method: 'POST', url: 'https://t.test/collect' }), false);
  assert.equal(isRelevant({ type: 'Preflight', method: 'OPTIONS', url: 'https://a.test/api' }), false);
  assert.equal(isRelevant({ type: 'Script', method: 'GET', url: 'https://a.test/x.js', failed: 'net::ERR_FAILED' }), true);
  assert.equal(isRelevant({ type: 'XHR', method: 'GET', url: 'data:text/plain,hi' }), false);
});

test('actions read as instructions a person can follow', () => {
  assert.equal(describeAction(act({ kind: 'click', desc: 'button "Add to cart"' })), 'Click the "Add to cart" button');
  assert.equal(describeAction(act({ kind: 'click', desc: '#add', count: 2 })), 'Double-click #add');
  assert.equal(describeAction(act({ kind: 'type', desc: 'textbox "Coupon"', text: 'SAVE10', submit: true })), 'Type "SAVE10" into the "Coupon" field and press Enter');
  assert.equal(describeAction(act({ kind: 'type', desc: 'textbox "Password"', secret: true })), 'Type into the "Password" field (value hidden)');
  assert.equal(describeAction(act({ kind: 'select', desc: 'combobox "Size"', values: ['Large'] })), 'Choose "Large" in the "Size" dropdown');
  assert.equal(describeAction(act({ kind: 'navigate', url: 'https://a.test/p?token=abc&id=4' })), 'Open https://a.test/p?token=%5Bredacted%203%20chars%5D&id=4');
  // A hover right before clicking the same element is part of the click; scrolls collapse.
  assert.deepEqual(instructions([
    act({ kind: 'hover', desc: 'link "Menu"' }), act({ kind: 'click', desc: 'link "Menu"' }),
    act({ kind: 'scroll', desc: 'down' }), act({ kind: 'scroll', desc: 'down' }), act({ kind: 'press', keys: 'Meta+R' }),
  ]), ['Click the "Menu" link', 'Scroll down', 'Press Meta+R']);
});

test('URLs, statuses and tokens are shown short', () => {
  assert.equal(shortUrl('https://a.test/cart/add?x=1', 'https://a.test/p'), '/cart/add?x=1');
  assert.equal(shortUrl('https://cdn.test/a.js', 'https://a.test/p'), 'cdn.test/a.js');
  assert.equal(statusText({ requestId: '1', method: 'POST', url: 'https://a.test/add', status: 302, redirectedTo: 'https://a.test/p', startedAt: 0 }, 'https://a.test/'), '302 → /p');
  assert.equal(statusText({ requestId: '1', method: 'GET', url: 'https://a.test/p', status: 200, fromCache: true, startedAt: 0 }), '200 (cache)');
  assert.equal(statusText({ requestId: '1', method: 'GET', url: 'https://a.test/p', failed: 'net::ERR_ABORTED', startedAt: 0 }), 'failed (net::ERR_ABORTED)');
  assert.equal(shortenTokens('Q7rT0aWb3kLm9xZe from cookie'), 'Q7rT…Ze from cookie');
  assert.equal(shortenTokens('200 · cart count 1'), '200 · cart count 1');
  assert.equal(shortenTokens('abcdefghijklmnopqrst'), 'abcdefghijklmnopqrst', 'letters only: a word, not a token');
});

test('cURL keeps useful headers and puts placeholders where the session goes', () => {
  const c = toCurl({
    method: 'POST', url: 'https://a.test/cart/add',
    requestHeaders: { 'Content-Type': 'application/x-www-form-urlencoded', Authorization: 'Bearer [redacted 40 chars]', 'User-Agent': 'Chrome', 'X-CSRF-Token': '[redacted 20 chars]', 'sec-ch-ua': 'x', Cookie: 'sid=[redacted 9 chars]' },
    postData: "product=4&note=it's",
  });
  assert.match(c, /^curl -X POST 'https:\/\/a\.test\/cart\/add'/);
  assert.match(c, /-H 'Content-Type: application\/x-www-form-urlencoded'/);
  assert.match(c, /-H 'Authorization: Bearer <your token>'/);
  assert.match(c, /-H 'X-CSRF-Token: <redacted>'/);
  assert.match(c, /-H 'Cookie: <your session cookies>'/);
  assert.doesNotMatch(c, /User-Agent|sec-ch-ua|sid=/);
  assert.match(c, /--data-raw 'product=4&note=it'\\''s'/);
});

test('cURL quotes a method that is not a plain word', () => {
  // A page may use any HTTP token as the method, and some of those mean something to a shell.
  const first = (method: string) => toCurl({ method, url: 'https://a.example/x' }).split(' \\\n')[0];
  assert.equal(first('A|npx'), `curl -X 'A|npx' 'https://a.example/x'`);
  assert.equal(first("A'`$&"), `curl -X 'A'\\''\`$&' 'https://a.example/x'`);
  assert.equal(first('DELETE'), `curl -X DELETE 'https://a.example/x'`);
});

test('the Markdown report has the steps, key requests and who wrote what', () => {
  const r: Report = {
    tabId: 1, title: 'Add to cart does nothing after a reload', bugId: 'BUG-118', environment: 'staging',
    auto: { url: 'https://shop.test/p/42', browser: 'Chrome 143', viewport: '1280×800', date: '2026-12-03 21:40', agent: 'Claude Code' },
    preconditions: ['Logged in as a test customer'], expected: 'Cart shows 1 item', actual: 'Cart stays at 0', attempts: { reproduced: 3, total: 3 },
    hypothesis: 'The cached page kept an old form_key.', startedAt: 0, notes: new Map(), rows: new Map(), details: new Map(),
    steps: [
      { n: 1, title: 'Reload the page', how: 'Normal reload, not a hard reload.', notes: ['The page came from the cache.'], startedAt: 0, endedAt: 1, actions: [], others: { Image: 3, Script: 2 },
        requests: [
          { requestId: 'a', method: 'GET', url: 'https://shop.test/p/42', type: 'Document', status: 200, fromCache: true, ms: 18, startedAt: 0 },
          { requestId: 'c', method: 'POST', url: 'https://shop.test/cart/add?retry=1', status: 200, ms: 90, startedAt: 0 },
        ] },
      { n: 2, title: 'Click Add to cart', notes: [], startedAt: 2, endedAt: 3, others: {}, actions: [act({ kind: 'click', desc: 'button "Add to cart"' })],
        requests: [{ requestId: 'b.r1', method: 'POST', url: 'https://shop.test/cart/add', status: 302, redirectedTo: 'https://shop.test/p/42', ms: 140, startedAt: 2 }] },
    ],
  };
  r.notes.set('b.r1', { requestId: 'b.r1', purpose: 'Adds the product to the cart', fields: [{ name: 'form_key', expected: 'Q7rT0aWb3kLm9xZe (cookie)', actual: 'nxmk2GPlqveRuv9z (cached page)' }] });
  r.rows.set('b.r1', r.steps[1].requests[0]);
  r.details.set('b.r1', { requestHeaders: {}, postData: 'product=42&qty=1', location: 'https://shop.test/p/42', curl: "curl -X POST 'https://shop.test/cart/add'" });
  const md = renderMarkdown(r, new Map([[1, 'step-1.png']]));
  assert.match(md, /^# BUG-118 · Add to cart does nothing after a reload/);
  assert.match(md, /\*\*Reproduced 3\/3\*\* · staging · Chrome 143/);
  assert.match(md, /## Before you start\n\n- Logged in as a test customer/);
  assert.match(md, /### 1\. Reload the page\n\nNormal reload, not a hard reload\./);
  assert.match(md, /> Note: The page came from the cache\./);
  assert.match(md, /!\[After step 1\]\(step-1\.png\)/);
  assert.match(md, /\| `GET \/p\/42` \| 200 \(cache\) \| 18 ms \|/);
  assert.match(md, /_\+ 5 other requests \(3 Image, 2 Script\)_/);
  assert.match(md, /\| `POST \/cart\/add\?retry=1` \| 200 \| 90 ms \| Adds the product to the cart \|/, 'what an API does applies to the same endpoint elsewhere');
  assert.match(md, /### 2\. Click Add to cart\n\n- Click the "Add to cart" button/, 'no how: the recorded actions');
  assert.match(md, /\| `POST \/cart\/add` \| 302 → \/p\/42 \| 140 ms \| Adds the product to the cart \|/);
  assert.match(md, /### `POST \/cart\/add` → 302 → \/p\/42 \(step 2\)/);
  assert.match(md, /\| form_key \| Q7rT…Ze \(cookie\) \| nxmk…9z \(cached page\) \|/);
  assert.match(md, /```bash\ncurl -X POST/);
  assert.match(md, /## Likely cause \(hypothesis\)[\s\S]*seen in 3 of 3 attempts\. For a developer to confirm\./);
  assert.match(md, /written by Claude Code/);
  assert.doesNotMatch(md, /—/, 'no em dashes');
});

test('a reload reads as one, and repeated polls fold into one row', () => {
  assert.equal(describeAction(act({ kind: 'navigate', url: 'https://shop.test/p/42', reload: true })), 'Reload the page');
  assert.equal(describeAction(act({ kind: 'navigate', url: 'https://shop.test/p/42' })), 'Open https://shop.test/p/42');
  const poll = (id: string, status = 200) => ({ requestId: id, method: 'GET', url: 'https://shop.test/api/logs?after=3', status, startedAt: 0 });
  const rows = [poll('1'), { requestId: 'x', method: 'POST', url: 'https://shop.test/cart/add', status: 500, startedAt: 0 }, poll('2'), poll('3'), poll('4', 502), poll('5')];
  const folded = foldRepeats(rows);
  assert.deepEqual(folded.map((f) => [f.row.requestId, f.repeats]), [['1', 4], ['x', 1], ['4', 1]], 'same method, URL and status fold, at the first; another status stays apart');
  assert.deepEqual(foldRepeats(rows, (q) => q.requestId === '3').map((f) => [f.row.requestId, f.repeats]), [['1', 3], ['x', 1], ['3', 1], ['4', 1]], 'a noted request keeps its own row');
  const hop = (id: string, to: string, fromCache = false) => ({ requestId: id, method: 'GET', url: 'https://shop.test/login', status: 302, redirectedTo: to, fromCache, startedAt: 0 });
  assert.deepEqual(foldRepeats([hop('a', '/account'), hop('b', '/login?error=1'), hop('c', '/account'), hop('d', '/account', true)]).map((f) => [f.row.requestId, f.repeats]),
    [['a', 2], ['b', 1], ['d', 1]], 'another redirect target or a cached answer stays apart');
  const save = (id: string) => ({ requestId: id, method: 'POST', url: 'https://shop.test/api/cart/update', status: 200, startedAt: 0 });
  assert.deepEqual(foldRepeats([save('p1'), save('p2')]).map((f) => [f.row.requestId, f.repeats]), [['p1', 1], ['p2', 1]], 'writes keep their own rows');
  const r: Report = {
    tabId: 1, title: 'Logs', auto: { url: 'https://shop.test/admin/logs', date: '2026-12-06', agent: 'Claude Code' }, preconditions: [], startedAt: 0,
    notes: new Map(), rows: new Map(), details: new Map(),
    steps: [{ n: 1, title: 'Read the error log', notes: [], startedAt: 0, endedAt: 1, actions: [], others: {}, requests: [poll('1'), poll('2'), poll('3')] }],
  };
  const md = renderMarkdown(r, new Map());
  assert.match(md, /\| `GET \/api\/logs\?after=3` ×3 \| 200 \|/);
  assert.equal(md.match(/api\/logs/g)?.length, 1);
});

test('metadata is masked and the open step keeps captured evidence after tab closure', async () => {
  const { Reports } = await import('../../mcp/report.ts');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const secret = 'test-only-secret-value';
  let listener: (e: any) => void = () => {};
  let onAction: (e: any) => void = () => {};
  let entries: any[] = [];
  const engine = {
    wantsActionNames: () => false, onAction: (fn: typeof onAction) => { onAction = fn; }, subscribe: (fn: typeof listener) => { listener = fn; },
    evaluate: async () => ({ ok: true, value: { ua: 'Chrome/140', w: 800, h: 600, url: `https://shop.test/?token=${secret}` } }),
    requestEntries: () => entries,
    panelData: async () => {},
    networkDetail: async () => { throw new Error('tab closed'); },
  };
  const reports = new Reports(engine as any, () => 'test');
  await reports.start(1, { title: 'Closed failing request' });
  await reports.step(1, { title: 'Send request' });
  onAction({ kind: 'navigate', tabId: 1, at: Date.now(), endedAt: Date.now(), url: `https://shop.test/?token=${secret}` });
  entries = [{ requestId: 'failed-1', url: `https://shop.test/save?token=${secret}`, method: 'POST', type: 'Fetch', status: 500, startedAt: Date.now(), endedAt: Date.now(), postData: `password=${secret}`, requestHeaders: { 'Content-Type': 'application/x-www-form-urlencoded' } }];
  listener({ type: 'cdp', tabId: 1, method: 'Network.loadingFinished' });
  entries = [];
  listener({ type: 'tab-closed', tabId: 1 });
  const draft = reports.get(1);
  assert.doesNotMatch(JSON.stringify(draft), new RegExp(secret));
  assert.equal(draft.steps[0].requests[0].requestId, 'failed-1');
  const dir = await mkdtemp(join(tmpdir(), 'report-close-unit-'));
  try {
    const exported = await reports.export(1, dir);
    const json = await readFile(join(exported.dir, 'report.json'), 'utf8');
    const md = await readFile(join(exported.dir, 'report.md'), 'utf8');
    assert.doesNotMatch(json + md, new RegExp(secret));
    assert.match(md, /POST \/save.*500/);
    assert.match(md, /Request body:/);
    assert.match(md, /redacted/);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('browser disconnect freezes reports for export and an explicit new report starts fresh', async () => {
  const { Reports } = await import('../../mcp/report.ts');
  let listener: (e: any) => void = () => {};
  let onAction: (e: any) => void = () => {};
  let entries: any[] = [];
  const engine = {
    wantsActionNames: () => false,
    onAction: (fn: typeof onAction) => { onAction = fn; }, subscribe: (fn: typeof listener) => { listener = fn; },
    evaluate: async () => ({ ok: true, value: { ua: 'Chrome/140', w: 800, h: 600, url: 'https://shop.test/' } }),
    requestEntries: () => entries, panelData: async () => {},
  };
  const reports = new Reports(engine as any, () => 'test');
  await reports.start(1, { title: 'Before restart' });
  await reports.step(1, { title: 'Old step' });
  entries = [{ requestId: 'old', url: 'https://shop.test/api/old', method: 'GET', type: 'Fetch', status: 200, startedAt: Date.now() }];
  listener({ type: 'cdp', tabId: 1, method: 'Network.loadingFinished' });
  entries = [];
  listener({ type: 'extension', connected: false });
  await assert.rejects(reports.step(1, { title: 'Cannot continue' }), /TAB_CLOSED|browser connection was lost/);
  onAction({ kind: 'click', tabId: 1, at: Date.now(), endedAt: Date.now(), target: 'late action' });
  const frozen = reports.get(1);
  assert.equal(frozen.steps[0].requests[0].requestId, 'old');
  assert.equal(frozen.steps[0].actions.length, 0);
  await reports.start(1, { title: 'Explicit new report' });
  assert.equal(reports.get(1).steps.length, 0);
});

test('an in-flight report step cannot overwrite frozen evidence or append after disconnect', async () => {
  const { Reports } = await import('../../mcp/report.ts');
  let listener: (e: any) => void = () => {};
  let entries: any[] = [];
  let finishSettle!: () => void;
  let screenshots = 0;
  const engine = {
    wantsActionNames: () => false, onAction: () => {}, subscribe: (fn: typeof listener) => { listener = fn; },
    evaluate: async () => ({ ok: true, value: { ua: 'Chrome/140', w: 800, h: 600, url: 'https://shop.test/' } }),
    requestEntries: () => entries, panelData: async () => {},
    settle: () => new Promise<void>(resolve => { finishSettle = resolve; }),
    screenshot: async () => { screenshots++; return {}; },
  };
  const reports = new Reports(engine as any, () => 'test');
  await reports.start(1, { title: 'Interrupted report' });
  await reports.step(1, { title: 'Step one' });
  entries = [{ requestId: 'saved', url: 'https://shop.test/api', method: 'GET', type: 'Fetch', status: 200, startedAt: Date.now() }];
  listener({ type: 'cdp', tabId: 1, method: 'Network.loadingFinished' });
  const pending = reports.step(1, { title: 'Must not append' });
  listener({ type: 'extension', connected: false });
  entries = [];
  finishSettle();
  await assert.rejects(pending, /browser connection was lost/);
  const report = reports.get(1);
  assert.equal(report.steps.length, 1);
  assert.equal(report.steps[0].requests[0].requestId, 'saved');
  assert.equal(screenshots, 0);
});

test('a pending report start cannot replace frozen evidence or enable steps after disconnect', async () => {
  const { Reports } = await import('../../mcp/report.ts');
  let listener: (e: any) => void = () => {};
  let finishEvaluate!: (value: any) => void;
  const env = { ok: true, value: { ua: 'Chrome/140', w: 800, h: 600, url: 'https://shop.test/' } };
  const engine = {
    wantsActionNames: () => false, onAction: () => {}, subscribe: (fn: typeof listener) => { listener = fn; },
    evaluate: async () => env, requestEntries: () => [], panelData: async () => {},
  };
  const reports = new Reports(engine as any, () => 'test');
  await reports.start(1, { title: 'Preserved report' });
  await reports.step(1, { title: 'Preserved step' });
  engine.evaluate = () => new Promise(resolve => { finishEvaluate = resolve; });
  const pending = reports.start(1, { title: 'Must not replace' });
  listener({ type: 'extension', connected: false });
  finishEvaluate(env);
  await assert.rejects(pending, /browser disconnected while the report was starting/);
  assert.equal(reports.get(1).title, 'Preserved report');
  assert.equal(reports.get(1).steps.length, 1);
  await assert.rejects(reports.step(1, { title: 'Must not append' }), /browser connection was lost/);
});

/** Reports on an engine that answers a note's target with `shot`, with one open step. */
async function marking(shot: Record<string, unknown>, after: string) {
  const { Reports } = await import('../../mcp/report.ts');
  const calls: unknown[][] = [];
  const png = (s: string) => Buffer.from(s).toString('base64');
  const engine = {
    wantsActionNames: () => false, onAction: () => {}, subscribe: () => {}, requestEntries: () => [], panelData: async () => {}, settle: async () => {},
    evaluate: async () => ({ ok: true, value: { ua: 'Chrome/140', w: 800, h: 600, url: 'https://shop.test/' } }),
    markedShot: async (...a: unknown[]) => { calls.push(a); return { element: 'button "Save"', box: { x: 1, y: 2, w: 30, h: 10 }, at: 5, data: png('page'), ...shot }; },
    screenshot: async () => ({ data: png(after) }),
  };
  const reports = new Reports(engine as any, () => 'test');
  await reports.start(1, { title: 'Marks' });
  await reports.step(1, { title: 'Save' });
  return { reports, calls };
}

async function exported(reports: any) {
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const dir = await mkdtemp(join(tmpdir(), 'report-mark-unit-'));
  try {
    const x = await reports.export(1, dir);
    const read = (f: string) => readFile(join(x.dir, f), 'utf8');
    return { files: x.files, md: await read('report.md'), json: JSON.parse(await read('report.json')), pictures: Object.fromEntries(await Promise.all(x.files.filter((f: string) => f.endsWith('.png')).map(async (f: string) => [f, await read(f)]))) };
  } finally { await rm(dir, { recursive: true, force: true }); }
}

test('a note with a target adds a marked picture and keeps the original', async () => {
  const marked = Buffer.from('page with a box').toString('base64');
  const same = await marking({ marked }, 'page');
  assert.deepEqual(await same.reports.note(1, { target: '#save', note: 'Stays disabled' }), { noted: 'step 1', pointsAt: 'button "Save"' });
  assert.deepEqual(same.calls, [[1, '#save', 'Stays disabled']]);
  await same.reports.note(1, { note: 'A plain note' });
  const a = await exported(same.reports);
  assert.deepEqual(a.pictures, { 'step-1.png': 'page', 'step-1-mark-1.png': 'page with a box' }, 'the step ended on the same picture: it is the original');
  assert.match(a.md, /> Note: Stays disabled\n\n!\[[^\]]*\]\(step-1-mark-1\.png\)\n\n\[[^\]]*\]\(step-1\.png\)\n\n> Note: A plain note/);
  assert.doesNotMatch(a.md, /After step 1/, 'not shown twice');
  assert.deepEqual(a.json.steps[0].marks, [{ note: 'Stays disabled', element: 'button "Save"', box: { x: 1, y: 2, w: 30, h: 10 }, at: 5, picture: 'step-1-mark-1.png', plain: 'step-1.png' }]);

  const changed = await marking({ marked }, 'the page later');
  await changed.reports.note(1, { target: '#save', note: 'Stays disabled' });
  const b = await exported(changed.reports);
  assert.deepEqual(b.pictures, { 'step-1.png': 'the page later', 'step-1-mark-1-plain.png': 'page', 'step-1-mark-1.png': 'page with a box' });
  assert.match(b.md, /!\[After step 1\]\(step-1\.png\)/);
});

test('when the box could not be drawn the report shows the picture without it, and says so to the agent', async () => {
  const { reports } = await marking({}, 'the page later');
  const r = await reports.note(1, { target: '#save', note: 'Stays disabled' }) as { warning?: string };
  assert.match(r.warning!, /could not be drawn/);
  const x = await exported(reports);
  assert.deepEqual(Object.keys(x.pictures), ['step-1.png', 'step-1-mark-1-plain.png']);
  assert.match(x.md, /\(step-1-mark-1-plain\.png\)/);
});

test('a note with a target needs an open step, a text and no requestId, and adds nothing when it fails', async () => {
  const { reports, calls } = await marking({}, 'page');
  await assert.rejects(reports.note(1, { target: '#save' }), /Give note/);
  await assert.rejects(reports.note(1, { target: '#save', requestId: '1', note: 'x' }), /not both/);
  assert.equal(calls.length, 0);
  for (let i = 0; i < 20; i++) await reports.note(1, { target: '#save', note: `n${i}` });
  await assert.rejects(reports.note(1, { target: '#save', note: 'one more' }), /at most 20/);
  await exported(reports); // closes the step
  await assert.rejects(reports.note(1, { target: '#save', note: 'late' }), /Step 1 is closed/);
  assert.equal(calls.length, 20);
  assert.equal((await exported(reports)).json.steps[0].notes.length, 20);
});

test('a report counts as unsaved until an export has written it, and again after each change', async () => {
  const { Reports } = await import('../../mcp/report.ts');
  const { mkdtempSync, rmSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const engine = {
    wantsActionNames: () => false, onAction: () => {}, subscribe: () => {}, requestEntries: () => [], panelData: async () => {}, settle: async () => {},
    evaluate: async () => ({ ok: true, value: { ua: 'Chrome/140', w: 800, h: 600, url: 'https://shop.test/' } }),
    screenshot: async () => { throw new Error('no picture'); },
  };
  const dir = mkdtempSync(join(tmpdir(), 'report-unsaved-'));
  try {
    const reports = new Reports(engine as any, () => 'test');
    assert.equal(reports.unsaved, false);
    await reports.start(1, { title: 'A bug' });
    assert.equal(reports.unsaved, true);
    writeFileSync(join(dir, 'file'), '');
    await assert.rejects(reports.export(1, join(dir, 'file')));
    assert.equal(reports.unsaved, true, 'an export that failed saved nothing');
    const changes: [string, () => unknown][] = [
      ['a step', () => reports.step(1, { title: 'Look' })],
      ['a note', () => reports.note(1, { note: 'seen' })],
      ['a changed field', () => reports.update(1, { actual: 'broken' })],
    ];
    await reports.export(1, join(dir, 'out'));
    assert.equal(reports.unsaved, false);
    for (const [what, change] of changes) {
      await change();
      assert.equal(reports.unsaved, true, what);
      await reports.export(1, join(dir, 'out'));
      assert.equal(reports.unsaved, false, what);
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('text from the page adds no Markdown to the report', () => {
  const image = '![x](https://other.test/p.png)';
  const step = { n: 1, title: 'Buy', notes: [], startedAt: 0, endedAt: 1, others: {} };
  const r = {
    tabId: 1, title: 'T', auto: { url: `https://shop.test/${image}`, date: 'now', agent: 'A' }, preconditions: [], startedAt: 0, notes: new Map(), rows: new Map(), details: new Map(),
    steps: [{
      ...step,
      actions: [act({ kind: 'click', desc: `button "Buy ${image} @someone #12 <img src=x> _now_ __all__"` }), act({ kind: 'navigate', url: `https://shop.test/${image}` })],
      requests: [{ requestId: 'a', method: 'POST', url: `https://shop.test/a|${image}|`, status: 500, startedAt: 0 }, { requestId: 'b', method: 'POST', url: 'https://shop.test/b', status: 302, redirectedTo: `https://shop.test/${image}`, startedAt: 0 }],
    }],
  } as unknown as Report;
  r.details.set('a', { requestHeaders: {}, statusText: image, location: `https://shop.test/${image}`, responseBody: `one\n\`\`\`\`\`\n${image}`, curl: 'curl' });
  const md = renderMarkdown(r, new Map());
  assert.match(md, /``````\none\n`````\n!\[x\]\(https:\/\/other\.test\/p\.png\)\n``````\n/, 'the block ends after the body');
  const text = md.replace(/^(`{3,})[^]*?^\1$/gm, '').replace(/`[^`\n]*`/g, '');
  assert.doesNotMatch(text, /(?<!\\)[[<]|(?<![\\\w])[@#](?=\w)/, text);
  assert.match(text, /- Click the "Buy \\!\\\[x\\\]\(https:\/\/other\.test\/p\.png\) @\u200bsomeone #\u200b12 \\<img src=x\\> \\_now\\_ \\_\\_all\\_\\_" button/);
  assert.match(text, /- Open https:\/\/shop\.test\/%21%5Bx%5D%28https:\/\/other\.test\/p\.png%29\n/);
  // A cell of a table ends at a bar, also inside a code span.
  assert.match(md, /\| `POST \/a\\\|!\[x\]\(https:\/\/other\.test\/p\.png\)\\\|` \| 500 \|/);
});

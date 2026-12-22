// What a recording, a report and a screenshot hold of the page while the person has it, and when a
// recording ends for good.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BrokerClient } from '../../mcp/broker-client.ts';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let ext: string;

before(async () => {
  await h.start();
  A = await h.agent('claude-code-control');
  ext = await h.extensionPage('overview.html', { background: true });
});
after(() => h.stop());

let n = 0;
/** A Space on a page of its own, and the person's session on that page. */
async function open(agent = A) {
  const mark = `control-${++n}`;
  const { spaceId, tabId } = await agent.call('spaces_create', { name: mark, url: `${SITE}/shop?${mark}` });
  await agent.call('browser_wait', { tabId, selector: '#add' });
  return { spaceId, tabId, person: await h.humanSession(mark) };
}
const frames = async (tabId: number, agent = A) => (await agent.call('browser_record', { tabId, action: 'status' })).frames;
/** The page changes, as when someone uses it. */
const use = (person: string, word: string) => h.eval(person, `(async () => {
  for (let i = 0; i < 8; i++) {
    document.body.insertAdjacentHTML('afterbegin', '<h1>${word} ' + i + '</h1>');
    await new Promise((r) => setTimeout(r, 120));
  }
})()`);
const recMark = async (person: string) => (await h.overlayClasses(person, 'wrap')).split(' ').includes('recording');
const badge = () => h.eval<string>(ext, 'chrome.action.getBadgeText({})');
async function until(what: string, ok: () => Promise<boolean>) {
  for (let i = 0; i < 60; i++) {
    if (await ok()) return;
    await sleep(50);
  }
  assert.fail(what);
}

test('nothing the person does with the page is in a recording or a report, and both go on afterwards', async () => {
  const { spaceId, tabId, person } = await open();
  await A.call('browser_report', { tabId, action: 'start', title: 'Sign in' });
  await A.call('browser_report', { tabId, action: 'step', step: 'Sign in' });
  await A.call('browser_record', { tabId, action: 'start' });
  await sleep(600);
  for (const [take, give] of [
    [() => A.call('space_handoff', { spaceId, reason: 'Sign in' }), () => A.call('space_resume', { spaceId })],
    [() => h.humanAction(ext, 'takeover', spaceId), () => h.humanAction(ext, 'giveback', spaceId)],
  ]) {
    await take();
    const before = await frames(tabId);
    await use(person, 'PERSON');
    await h.eval(person, `fetch('/api/data?by=person').then((r) => r.text())`);
    assert.equal(await frames(tabId), before, 'no frame while the person has the page');
    await give();
    await use(person, 'AGENT');
    assert.ok(await frames(tabId) > before + 2, 'frames go on when the agent has it again');
  }
  await A.call('browser_evaluate', { tabId, expression: `fetch('/api/data?by=agent').then((r) => r.text())` });
  const { requests } = await A.call('browser_network', { tabId, urlIncludes: '/api/data?by=' });
  assert.deepEqual(requests.map((q: any) => [q.url.split('by=')[1], !!q.whileUserHadControl]), [['person', true], ['person', true], ['agent', false]]);
  const { dir } = await A.call('browser_record', { tabId, action: 'stop' });
  const { dir: report } = await A.call('browser_report', { tabId, action: 'export' });
  for (const file of [join(dir, 'timeline.json'), join(report, 'report.json'), join(report, 'report.md')]) {
    const text = readFileSync(file, 'utf8');
    assert.ok(text.includes('by=agent') && !text.includes('by=person'), file);
  }
  await A.call('spaces_close', { spaceId });
});

// The test above holds for the recorder of this server too. An older one keeps what it is sent.
test('no frame leaves the browser while the person has the page', async () => {
  const client = new BrokerClient({ agentName: 'raw frames', socketPath: join(h.home, 'run', 'broker.sock'), token: readFileSync(join(h.home, 'token'), 'utf8').trim() });
  let sent = 0;
  client.on('event', (e) => { if (e.type === 'cdp' && e.method === 'Page.screencastFrame') sent++; });
  try {
    const mark = `control-${++n}`;
    const { spaceId, tabs } = await client.request<any>('spaces.create', { name: mark, url: `${SITE}/shop?${mark}` });
    const { tabId } = tabs[0];
    await until('the page', () => h.humanSession(mark).then((s) => h.eval(s, '!!document.querySelector("#add")'), () => false));
    const person = await h.humanSession(mark);
    await client.request('cdp', { tabId, method: 'Page.enable' });
    await client.request('record.state', { tabId, mode: 'live' });
    await client.request('cdp', { tabId, method: 'Page.startScreencast', params: { format: 'jpeg' } });
    await use(person, 'AGENT');
    assert.ok(sent > 2, `${sent} frames while the agent has the page`);
    for (const [take, give] of [
      [() => client.request('space.handoff', { spaceId, reason: 'Sign in' }), () => client.request('space.resume', { spaceId })],
      [() => h.humanAction(ext, 'takeover', spaceId), () => h.humanAction(ext, 'giveback', spaceId)],
    ]) {
      await take();
      await client.request('spaces.list'); // behind the frames sent before
      sent = 0;
      await use(person, 'PERSON');
      await client.request('spaces.list');
      assert.equal(sent, 0);
      await give();
      await use(person, 'AGENT');
      assert.ok(sent > 2, `${sent} frames after the agent got the page back`);
    }
    await client.request('spaces.close', { spaceId });
  } finally {
    client.close();
  }
});

for (const [name, end, by] of [
  ['Stop', (s: number) => h.humanAction(ext, 'stop', s), 'the user'],
  ['a release', (s: number) => A.call('space_release', { spaceId: s }), 'the release of the Space'],
] as [string, (s: number) => Promise<unknown>, string][]) {
  test(`${name} ends a recording for good: a new claim does not go on with it`, async () => {
    const { spaceId, tabId, person } = await open();
    const { recording } = await A.call('browser_record', { tabId, action: 'start' });
    await use(person, 'AGENT');
    assert.equal(await badge(), 'REC');
    await end(spaceId);
    await A.call('space_claim', { spaceId });
    await A.call('browser_evaluate', { tabId, expression: '1' });
    assert.equal((await A.call('browser_record', { tabId, action: 'status' })).recording, false);
    assert.equal(await recMark(person), false);
    assert.notEqual(await badge(), 'REC');
    const kept = await A.call('browser_record', { tabId, action: 'stop' });
    assert.equal(kept.recording, recording);
    assert.equal(kept.stoppedBy, by);
    assert.ok(kept.frames > 2, 'the frames so far are kept');
    // Nothing runs in the browser any more, and a new recording has its mark.
    await A.call('browser_record', { tabId, action: 'start' });
    assert.equal(await badge(), 'REC');
    assert.ok(await recMark(person));
    await A.call('browser_record', { tabId, action: 'stop' });
    await A.call('spaces_close', { spaceId });
  });
}

test('an agent that goes away leaves no screencast running', async () => {
  const B = await h.agent('claude-code-gone');
  const { spaceId, tabId, person } = await open(B);
  await B.call('browser_record', { tabId, action: 'start' });
  await B.close();
  await until('REC goes away', async () => await badge() !== 'REC' && !await recMark(person));
  await A.call('space_claim', { spaceId });
  // Chrome refuses this start while the last screencast still runs.
  await A.call('browser_record', { tabId, action: 'start' });
  await A.call('browser_record', { tabId, action: 'stop' });
  await A.call('spaces_close', { spaceId });
});

test('REC is per tab: ending one recording leaves the mark of the other', async () => {
  const { spaceId, tabId, person } = await open();
  const other = await A.call('browser_tabs', { action: 'new', spaceId, url: `${SITE}/shop?second` });
  await A.call('browser_wait', { tabId: other.tabId, selector: '#add' });
  const second = await h.humanSession('shop?second');
  await A.call('browser_record', { tabId, action: 'start' });
  await A.call('browser_record', { tabId: other.tabId, action: 'start' });
  await A.call('browser_record', { tabId, action: 'stop' });
  await until('no mark on the first', async () => !await recMark(person));
  assert.ok(await recMark(second), 'the second is still recorded');
  assert.equal(await badge(), 'REC');
  // Ended by the extension too while the person has the page.
  await A.call('space_handoff', { spaceId, reason: 'Look' });
  await A.call('browser_record', { tabId: other.tabId, action: 'stop' });
  await A.call('space_resume', { spaceId });
  assert.notEqual(await badge(), 'REC');
  await A.call('browser_record', { tabId: other.tabId, action: 'start' });
  await A.call('browser_record', { tabId: other.tabId, action: 'stop' });
  await A.call('spaces_close', { spaceId });
});

test('a screencast that is not a recording of Overtake sends nothing', async () => {
  const { spaceId, tabId, person } = await open();
  await A.call('browser_cdp', { tabId, method: 'Page.startScreencast', params: { format: 'jpeg' } });
  await use(person, 'AGENT');
  // Stopped with its first frame: Chrome refuses a start while one runs.
  await A.call('browser_cdp', { tabId, method: 'Page.startScreencast', params: { format: 'jpeg' } });
  await A.call('spaces_close', { spaceId });
});

test('a recording stopped during a pause ends at once', async () => {
  const { spaceId, tabId, person } = await open();
  await A.call('browser_record', { tabId, action: 'start' });
  await h.humanAction(ext, 'pause', spaceId);
  const at = Date.now();
  await A.call('browser_record', { tabId, action: 'stop' });
  assert.ok(Date.now() - at < 3000, `${Date.now() - at} ms`);
  await until('REC goes away', async () => await badge() !== 'REC' && !await recMark(person));
  await h.humanAction(ext, 'resume', spaceId);
  await A.call('browser_record', { tabId, action: 'start' });
  await A.call('browser_record', { tabId, action: 'stop' });
  await A.call('spaces_close', { spaceId });
});

test('a screenshot that ends while the person has the page is not handed out', async () => {
  const { spaceId, tabId, person } = await open();
  await h.eval(person, `document.body.insertAdjacentHTML('beforeend', '<div style="height:15000px;background:repeating-linear-gradient(red,blue 9px)"></div>')`);
  // Chrome resizes the page to take the picture, and the page then waits for a request that is
  // answered only once the person has the page: the take-over is always inside the capture.
  await h.browser.send('Fetch.enable', { patterns: [{ urlPattern: '*hold-the-capture*' }] }, person);
  await h.eval(person, `addEventListener('resize', () => { const r = new XMLHttpRequest(); r.open('GET', '/hold-the-capture', false); r.send(); }, { once: true })`);
  let held: string | undefined;
  const listen = (m: any) => { if (m.method === 'Fetch.requestPaused' && m.sessionId === person) held = m.params.requestId; };
  h.browser.listeners.add(listen);
  const shot = A.callRaw('browser_screenshot', { tabId, fullPage: true });
  await until('the capture reaches the page', async () => !!held);
  h.browser.listeners.delete(listen);
  const taken = h.humanAction(ext, 'takeover', spaceId); // may wait for the page
  await until('the person has the page', async () => (await A.call('spaces_list')).spaces.find((s: any) => s.spaceId === spaceId).control === 'USER_CONTROL');
  await h.browser.send('Fetch.fulfillRequest', { requestId: held, responseCode: 200 }, person);
  await taken;
  const r = await shot;
  assert.ok(r.isError && /^USER_IN_CONTROL/.test(r.content[0].text), JSON.stringify(r).slice(0, 300));
  await h.humanAction(ext, 'giveback', spaceId);
  assert.ok(!(await A.callRaw('browser_screenshot', { tabId, fullPage: true })).isError);
  await A.call('spaces_close', { spaceId });
});

test('keys pressed into a password or code field are hidden in a recording and a report', async () => {
  const { spaceId, tabId, person } = await open();
  await h.eval(person, `document.body.insertAdjacentHTML('afterbegin', '<input id="pw" type="password" aria-label="Access"><fieldset><input id="digit" maxlength="1" aria-label="Digit 1"><input maxlength="1"><input maxlength="1"></fieldset><form><input id="grade" maxlength="1" aria-label="Grade"></form><input id="first" aria-label="Name">')`);
  await A.call('browser_report', { tabId, action: 'start', title: 'Codes' });
  await A.call('browser_report', { tabId, action: 'step', step: 'Enter the code' });
  await A.call('browser_record', { tabId, action: 'start' });
  for (const [target, keys] of [['#pw', 'q'], ['#pw', 'Shift+z'], ['#digit', '7'], ['#grade', 'B'], ['#first', 'k'], ['#first', 'Enter']]) {
    await A.call('browser_click', { tabId, target });
    await A.call('browser_press', { tabId, keys });
  }
  assert.equal(await h.eval(person, 'pw.value + digit.value + grade.value + first.value'), 'qZ7Bk', 'the keys went in');
  for (const [target, text] of [['#digit', '7'], ['#grade', 'C']]) await A.call('browser_type', { tabId, target, text, clear: true });
  const { dir } = await A.call('browser_record', { tabId, action: 'stop' });
  const { actions } = JSON.parse(readFileSync(join(dir, 'timeline.json'), 'utf8'));
  assert.deepEqual(actions.filter((a: any) => a.kind === 'type').map((a: any) => [!!a.secret, a.text]), [[true, undefined], [false, 'C']]);
  const presses = actions.filter((a: any) => a.kind === 'press');
  const hidden = 'Press a key (value hidden)';
  assert.deepEqual(presses.map((a: any) => a.says), [hidden, hidden, hidden, 'Press B', 'Press k', 'Press Enter']);
  assert.ok(presses.slice(0, 3).every((a: any) => a.keys === undefined), JSON.stringify(presses));
  const { dir: report } = await A.call('browser_report', { tabId, action: 'export' });
  assert.doesNotMatch(readFileSync(join(report, 'report.md'), 'utf8'), /Press (q|7|Shift)/);
  await A.call('spaces_close', { spaceId });
});

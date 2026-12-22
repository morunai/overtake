// What the person decides binds every agent: a take-over or a pause ends only when the person gives
// back, resumes, assigns an agent or stops, whatever agents do (release and claim, a new connection,
// a broker that restarts), and while the agent is paused nothing of it acts on the page, not even
// the commands that skip the queue.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let B: Agent;
let ext: string;

type Failure = Error & { code?: string };
const failure = (p: Promise<unknown>) => p.then((v) => assert.fail(`did not fail: ${JSON.stringify(v)}`), (e: Failure) => e);
const refused = async (p: Promise<unknown>, what: string) => assert.equal((await failure(p)).code, 'USER_IN_CONTROL', what);
const human = async (action: string, spaceId: number, extra = {}) => {
  const r = await h.humanAction(ext, action, spaceId, extra);
  assert.equal(r.ok, true, JSON.stringify(r));
  return r.result;
};
const look = async (agent: Agent, spaceId: number) => (await agent.call('spaces_list')).spaces.find((s: { spaceId: number }) => s.spaceId === spaceId);
let n = 0;
async function space(agent = A) {
  const mark = `hold=${++n}`;
  const s = await agent.call('spaces_create', { name: `hold ${n}` });
  await agent.call('browser_navigate', { tabId: s.tabId, url: `${SITE}/results.html?${mark}` });
  return { spaceId: s.spaceId as number, tabId: s.tabId as number, windowId: s.windowId as number, mark };
}
/** The one button of the Space's card in the overview. */
const card = (spaceId: number) => h.eval<string>(ext, `document.querySelector('.card[data-space="${spaceId}"] .foot button')?.textContent`);
const pressCard = (spaceId: number) => h.eval(ext, `document.querySelector('.card[data-space="${spaceId}"] .foot button').click()`);
async function until<T>(f: () => Promise<T>, what: string, ms = 10_000): Promise<T> {
  for (const end = Date.now() + ms; ; await sleep(100)) {
    const v = await f();
    if (v) return v;
    if (Date.now() > end) assert.fail(`no ${what} within ${ms} ms`);
  }
}

before(async () => {
  await h.start();
  A = await h.agent('holder');
  B = await h.agent('other');
  ext = await h.extensionPage('overview.html');
});
after(() => h.stop());

test('a take-over outlives a release: nobody claims the Space until the person gives it back in the overview', async () => {
  const s = await space();
  await human('takeover', s.spaceId);
  await refused(A.call('space_claim', { spaceId: s.spaceId }), 'the owner');
  await refused(B.call('space_claim', { spaceId: s.spaceId }), 'another agent');
  await A.call('space_release', { spaceId: s.spaceId });
  for (const agent of [A, B]) {
    await refused(agent.call('space_claim', { spaceId: s.spaceId }), `${agent.name} after the release`);
    const e = await failure(agent.call('browser_evaluate', { tabId: s.tabId, expression: '1' }));
    assert.equal(e.code, 'USER_IN_CONTROL');
    assert.doesNotMatch(e.message, /space_claim/);
  }
  assert.equal(await until(async () => (await card(s.spaceId)) === 'Give back to agents' && 'yes', 'button to give it back'), 'yes');
  await pressCard(s.spaceId);
  const free = await until(async () => { const x = await look(B, s.spaceId); return x.userReason === 'released' && x; }, 'free Space');
  assert.equal(free.control, 'USER_CONTROL', 'no agent drives until one claims it');
  await B.call('space_claim', { spaceId: s.spaceId });
  assert.equal((await B.call('browser_evaluate', { tabId: s.tabId, expression: '1+1' })).value, 2);
  await B.call('spaces_close', { spaceId: s.spaceId });
});

test('a take-over outlives its agent: a new session gets the Space only after the person gives it back in the dock', async () => {
  const C = await h.agent('leaving');
  const s = await space(C);
  await human('takeover', s.spaceId);
  await C.close();
  await until(async () => !(await look(B, s.spaceId)).ownerConnected, 'disconnect');
  const D = await h.agent('leaving'); // the same agent, back with a new key
  await refused(D.call('space_claim', { spaceId: s.spaceId }), 'claim');
  await refused(D.call('browser_evaluate', { tabId: s.tabId, expression: '1' }), 'command');
  assert.equal((await look(D, s.spaceId)).userReason, 'takeover');
  const page = await h.humanSession(s.mark);
  assert.doesNotMatch(await h.overlayClasses(page, 'wrap'), /\bon\b/, 'the page stays open to the person');
  const btn = (await until(() => h.overlayButton(page, 'Give back'), 'Give back in the dock'))!;
  const wait = watch(D.call('space_wait_for_control', { spaceId: s.spaceId, timeoutMs: 20_000 }));
  await sleep(1000);
  assert.equal(wait.done, false, 'waits while the person has it');
  await h.humanClick(page, btn.x, btn.y);
  await until(async () => wait.done, 'end of the wait', 5000);
  const ended = await wait.p;
  assert.equal(ended.inControl, false);
  assert.match(ended.note, /space_claim/);
  await until(async () => (await look(D, s.spaceId)).userReason === 'released', 'free Space');
  await D.call('space_claim', { spaceId: s.spaceId });
  assert.equal((await D.call('browser_evaluate', { tabId: s.tabId, expression: '1+1' })).value, 2);
  await D.call('spaces_close', { spaceId: s.spaceId });
  await D.close();
});

test('a take-over and a pause outlive a restart of the broker; the agent that comes back gets the Space from the person', async () => {
  const taken = await space();
  const paused = await space();
  const early = await space();
  await human('takeover', taken.spaceId);
  await human('takeover', early.spaceId);
  await human('pause', paused.spaceId);
  // Only the broker this test's own Chrome started.
  const pids = execFileSync('ps', ['-axo', 'pid=,ppid=,command='], { encoding: 'utf8' }).split('\n')
    .map((l) => /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(l)).filter((m) => m && Number(m[2]) === h.chrome.pid && /broker/.test(m[3])).map((m) => Number(m![1]));
  assert.equal(pids.length, 1);
  process.kill(pids[0]);
  await until(() => B.call('spaces_list').then(() => true, () => false), 'new broker');
  for (const s of [taken, paused, early]) { // before its own agent is back
    const now = await look(B, s.spaceId);
    assert.deepEqual([now.control, now.userReason, now.ownerConnected], ['USER_CONTROL', 'takeover', false]);
    await refused(B.call('space_claim', { spaceId: s.spaceId }), 'another agent');
  }
  // Given back while its agent is away: when it comes back it is told to claim the Space, and can.
  await human('giveback', early.spaceId);
  const asked = Date.now();
  assert.match((await A.call('space_wait_for_control', { spaceId: early.spaceId, timeoutMs: 20_000 })).note, /space_claim/);
  assert.ok(Date.now() - asked < 5000, 'no wait for a give back that was');
  const e = await failure(A.call('browser_evaluate', { tabId: early.tabId, expression: '1' }));
  assert.equal(e.code, 'NOT_OWNER');
  assert.match(e.message, /space_claim/);
  await A.call('space_claim', { spaceId: early.spaceId });
  assert.equal((await A.call('browser_evaluate', { tabId: early.tabId, expression: '1+1' })).value, 2);
  await A.call('spaces_close', { spaceId: early.spaceId });
  for (const s of [taken, paused]) {
    await refused(A.call('space_claim', { spaceId: s.spaceId }), 'its own agent, back');
    await refused(A.call('space_resume', { spaceId: s.spaceId }), 'resume');
    await human('giveback', s.spaceId);
    assert.equal((await A.call('space_wait_for_control', { spaceId: s.spaceId, timeoutMs: 5000 })).inControl, true);
    assert.equal((await A.call('browser_evaluate', { tabId: s.tabId, expression: '1+1' })).value, 2);
    await A.call('spaces_close', { spaceId: s.spaceId });
  }
});

test('a pause ends only with the person: no hand-off, and a release leaves the Space with them', async () => {
  const s = await space();
  await human('pause', s.spaceId);
  await refused(A.call('space_handoff', { spaceId: s.spaceId, reason: 'x' }), 'hand-off');
  await refused(A.call('space_resume', { spaceId: s.spaceId }), 'resume');
  assert.equal((await look(A, s.spaceId)).control, 'AGENT_PAUSED');
  await human('resume', s.spaceId);
  await A.call('space_handoff', { spaceId: s.spaceId, reason: 'x' });
  await A.call('space_resume', { spaceId: s.spaceId });
  await human('pause', s.spaceId);
  await A.call('space_release', { spaceId: s.spaceId });
  await refused(A.call('space_claim', { spaceId: s.spaceId }), 'claim after the release');
  // Assigning an agent is the other way back.
  await human('assign', s.spaceId, { agentKey: (await B.call('spaces_list')).you });
  assert.equal((await B.call('browser_evaluate', { tabId: s.tabId, expression: '1+1' })).value, 2);
  await B.call('spaces_close', { spaceId: s.spaceId });
});

test('an agent cannot close a Space the person took over or paused', async () => {
  const s = await space();
  for (const [hold, back] of [['takeover', 'giveback'], ['pause', 'resume']] as const) {
    await human(hold, s.spaceId);
    await refused(A.call('spaces_close', { spaceId: s.spaceId }), hold);
    assert.equal((await look(A, s.spaceId)).tabs.length, 1);
    await human(back, s.spaceId);
  }
  await A.call('space_handoff', { spaceId: s.spaceId, reason: 'done' });
  assert.equal((await A.call('spaces_close', { spaceId: s.spaceId })).closed, true, 'its own hand-off is no bar');
});

/** A promise and whether it has settled. */
function watch<T>(p: Promise<T>) {
  const w = { done: false, p };
  void p.then(() => { w.done = true; }, () => { w.done = true; });
  return w;
}
const confirms = (tabId: number) => A.call('browser_evaluate', { tabId, expression: `(() => { window.log = []; document.body.innerHTML = '<button id="b" style="width:200px;height:80px">Go</button>'; b.onclick = () => log.push(confirm('Delete 3 files?')); })()` });

test('while paused, the agent\'s answer to a dialog waits for Resume, and never goes to another dialog', async () => {
  const s = await space();
  const page = await h.humanSession(s.mark);
  await h.browser.send('Page.enable', {}, page); // to answer as the person does
  await confirms(s.tabId);
  await A.call('browser_click', { tabId: s.tabId, target: '#b' });
  await human('pause', s.spaceId);
  const answer = watch(A.call('browser_dialog', { tabId: s.tabId, accept: true }));
  await sleep(1500);
  assert.equal(answer.done, false, 'held by the pause');
  await human('resume', s.spaceId);
  assert.equal((await answer.p).accepted, true);
  assert.deepEqual((await A.call('browser_evaluate', { tabId: s.tabId, expression: 'log' })).value, [true]);

  // The person answers during the pause, and the page asks something else.
  await A.call('browser_click', { tabId: s.tabId, target: '#b' });
  await human('pause', s.spaceId);
  const late = A.call('browser_dialog', { tabId: s.tabId, accept: true }).then(() => null, (e: Failure) => e);
  await sleep(300);
  const next = h.eval(page, `setTimeout(() => log.push(confirm('And 5 more?')), 0)`).catch(() => {});
  await h.browser.send('Page.handleJavaScriptDialog', { accept: false }, page);
  await next;
  await sleep(500);
  await human('resume', s.spaceId);
  assert.equal((await late)?.code, 'BAD_REQUEST');
  await h.browser.send('Page.handleJavaScriptDialog', { accept: false }, page);
  assert.deepEqual((await A.call('browser_evaluate', { tabId: s.tabId, expression: 'log' })).value, [true, false, false]);

  // A take-over during the wait ends it.
  await A.call('browser_click', { tabId: s.tabId, target: '#b' });
  await human('pause', s.spaceId);
  const held = A.call('browser_dialog', { tabId: s.tabId, accept: true });
  held.catch(() => {});
  await sleep(300);
  await human('takeover', s.spaceId);
  await refused(held, 'the waiting answer');
  await h.browser.send('Page.handleJavaScriptDialog', { accept: false }, page);
  await human('giveback', s.spaceId);
  assert.deepEqual((await A.call('browser_evaluate', { tabId: s.tabId, expression: 'log' })).value, [true, false, false, false]);
  await A.call('spaces_close', { spaceId: s.spaceId });
});

test('while paused, no script of the agent runs at a breakpoint, but the page can be let go', async () => {
  const s = await space();
  await A.call('browser_debug', { tabId: s.tabId, action: 'enable' });
  await A.call('browser_evaluate', { tabId: s.tabId, expression: `(() => { window.log = []; setTimeout(() => { const n = 42; debugger; log.push('went on'); }, 50); })()` });
  await until(async () => (await A.call('browser_debug', { tabId: s.tabId, action: 'state' })).paused, 'breakpoint');
  assert.equal((await A.call('browser_debug', { tabId: s.tabId, action: 'state' })).locals.n, 42);
  await human('pause', s.spaceId);
  const asked = Date.now();
  const state = await A.call('browser_debug', { tabId: s.tabId, action: 'state' });
  assert.ok(Date.now() - asked < 5000, 'answered during the pause');
  assert.equal(state.paused, true);
  assert.equal(state.locals, undefined);
  assert.match(state.note, /human paused the agent.*not read/);
  const ran = watch(A.call('browser_debug', { tabId: s.tabId, action: 'evaluate', expression: `log.push('agent')` }));
  await sleep(1000);
  assert.equal(ran.done, false, 'held by the pause');
  assert.equal((await A.call('browser_debug', { tabId: s.tabId, action: 'resume' })).resumed, true);
  await human('resume', s.spaceId);
  await failure(ran.p); // its call frame is gone
  assert.deepEqual((await A.call('browser_evaluate', { tabId: s.tabId, expression: 'log' })).value, ['went on']);
  await A.call('browser_debug', { tabId: s.tabId, action: 'disable' });
  await A.call('spaces_close', { spaceId: s.spaceId });
});

test('while paused, requests no rule changes go on, and a mocked answer comes after Resume', async () => {
  const s = await space();
  const page = await h.humanSession(s.mark);
  await A.call('browser_intercept', { tabId: s.tabId, action: 'add', urlPattern: '*/api/data?mock*', body: '{"mock":true}' });
  await A.call('browser_cdp', { tabId: s.tabId, method: 'Fetch.enable', params: { patterns: [{ urlPattern: '*/api/data*' }] } });
  await human('pause', s.spaceId);
  await h.eval(page, `(() => { window.got = []; for (const q of ['plain', 'mock']) fetch('/api/data?' + q).then((r) => r.text()).then((t) => got.push(q + ' ' + t.includes('"mock":true'))); })()`);
  await until(() => h.eval(page, 'got.length > 0'), 'answer to the plain request');
  await sleep(1000);
  assert.deepEqual(await h.eval(page, 'got'), ['plain false']);
  await human('resume', s.spaceId);
  await until(() => h.eval(page, 'got.length > 1'), 'mocked answer');
  assert.deepEqual(await h.eval(page, 'got'), ['plain false', 'mock true']);
  await A.call('spaces_close', { spaceId: s.spaceId });
});

test('a request that is too large is refused, whatever the script it is in, and ends no agent\'s connection', async () => {
  const s = await space();
  const own = await space(B);
  for (const text of ['\u6f22'.repeat(400_000), 'x'.repeat(5_000_000)]) {
    assert.equal((await failure(B.call('browser_evaluate', { tabId: own.tabId, expression: `'${text}'` }))).code, 'BAD_REQUEST');
  }
  const now = await look(B, s.spaceId);
  assert.deepEqual([now.control, now.ownerConnected], ['AGENT_CONTROL', true]);
  assert.equal((await failure(B.call('space_claim', { spaceId: s.spaceId }))).code, 'NOT_OWNER');
  assert.equal((await B.call('spaces_close', { spaceId: own.spaceId })).closed, true, 'nor its own');
  assert.equal((await A.call('browser_evaluate', { tabId: s.tabId, expression: '1+1' })).value, 2);
  await A.call('spaces_close', { spaceId: s.spaceId });
});

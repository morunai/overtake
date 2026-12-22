// Human mouse input in the moment Chrome's gate is open for an agent step. The shield keeps it
// from the page, but Chrome has one mouse per page and pairs button events whoever sent them. A
// human press must not take the agent's mousedown, a click Chrome makes of the human's press and
// the agent's release must not reach the page, and when the agent's click is lost the agent must
// be told so, never told it clicked. The races are made deterministic: the service worker's
// chrome.debugger.sendCommand is held at a chosen agent event, with the gate open, while the
// human's events are sent.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let sw: string; // harness session on the extension's service worker
let ext: string; // harness session on the overview page
let space: { spaceId: number; tabId: number };

const code = (e: unknown) => (e as { code?: string }).code;

before(async () => {
  await h.start();
  A = await h.agent('human-race');
  space = await A.call('spaces_create', { name: 'human race' });
  const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
  const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  assert.ok(worker);
  ({ sessionId: sw } = await h.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: worker.targetId, flatten: true }));
  ext = await h.extensionPage('overview.html');
});
after(async () => {
  await h.stop();
});

type When = 'before' | 'after';
type AgentEvent = 'mouseMoved' | 'mousePressed' | 'mouseReleased' | 'keyDown';

interface Hold { when: When; event: AgentEvent; nth?: number }

/** Hold the worker right before or after it sends the agent's nth such event (first by default),
 *  at each of `holds` in turn. */
async function holdAt(holds: Hold[]) {
  await h.eval(sw, `(() => {
    const holds = ${JSON.stringify(holds)};
    const send = chrome.debugger.sendCommand;
    const race = globalThis.race = { restore: () => { chrome.debugger.sendCommand = send; }, held: -1, seen: {} };
    const hold = (i) => new Promise((resolve) => { race.held = i; race.go = () => { race.go = null; resolve(); }; });
    chrome.debugger.sendCommand = async (...args) => {
      const type = args[0].tabId === ${space.tabId} && (args[1] === 'Input.dispatchMouseEvent' || args[1] === 'Input.dispatchKeyEvent') ? args[2].type : null;
      const n = type ? (race.seen[type] = (race.seen[type] ?? 0) + 1) : 0;
      const at = (when) => holds.findIndex((x) => x.when === when && x.event === type && (x.nth ?? 1) === n);
      if (at('before') >= 0) await hold(at('before'));
      const result = await send.apply(chrome.debugger, args);
      if (at('after') >= 0) await hold(at('after'));
      return result;
    };
  })()`);
}

/** Run an agent action, and `during` while it is held at each of `holds`. */
async function raceAt<T>(holds: Hold[], act: () => Promise<T>, during: (i: number) => Promise<unknown>): Promise<PromiseSettledResult<T>> {
  await holdAt(holds);
  try {
    const acting = act();
    void acting.catch(() => {});
    for (let i = 0; i < holds.length; i++) {
      for (let k = 0; k < 300 && (await h.eval(sw, 'race.held')) !== i; k++) await sleep(10);
      assert.equal(await h.eval(sw, 'race.held'), i, `the agent reached ${JSON.stringify(holds[i])}`);
      await during(i);
      await h.eval(sw, 'race.go()');
    }
    return (await Promise.allSettled([acting]))[0];
  } finally {
    await h.eval(sw, 'race.restore(); race.go?.(); delete globalThis.race');
  }
}

/** Run an agent action, and `during` while it is held right before or after one event. */
function race<T>(when: When, event: AgentEvent, act: () => Promise<T>, during: () => Promise<unknown>): Promise<PromiseSettledResult<T>> {
  return raceAt([{ when, event }], act, during);
}

/** Open the test page and record the button events its own listeners get. */
async function openPage(name: string): Promise<string> {
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/?race=${name}` });
  const page = await h.humanSession(`?race=${name}`);
  await h.eval(page, `(() => {
    window.seen = [];
    for (const t of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click', 'dblclick']) {
      addEventListener(t, (e) => seen.push(t + ' ' + (e.target.id || e.target.nodeName)), true);
    }
  })()`);
  return page;
}

const center = (page: string, selector: string) => h.eval<{ x: number; y: number }>(page, `(() => {
  const r = document.querySelector(${JSON.stringify(selector)}).getBoundingClientRect();
  return { x: r.x + r.width / 2, y: r.y + r.height / 2 };
})()`);

const HUMAN = { press: ['mousePressed'], release: ['mouseReleased'], click: ['mousePressed', 'mouseReleased'] } as const;
async function human(page: string, at: { x: number; y: number }, what: keyof typeof HUMAN, clickCount = 1) {
  for (const type of HUMAN[what]) await h.browser.send('Input.dispatchMouseEvent', { type, ...at, button: 'left', clickCount }, page);
}

const count = (page: string) => h.eval<string>(page, `document.getElementById('count').dataset.count`);
const clicks = (seen: string[]) => seen.filter((e) => /click/.test(e));

// A human press before the agent's: it must not take the mousedown out of the agent's press.
for (const [when, event] of [['after', 'mouseMoved'], ['before', 'mousePressed']] as [When, AgentEvent][]) {
  test(`a human press ${when} the agent's ${event} leaves the agent's click whole`, async () => {
    const page = await openPage(`${when}-${event}`);
    const away = await center(page, '#fetch');
    const r = await race(when, event, () => A.call('browser_click', { tabId: space.tabId, target: '#btn' }), () => human(page, away, 'press'));
    assert.equal(r.status, 'fulfilled', String((r as PromiseRejectedResult).reason));
    // Each event once, all on the agent's target, and nothing from the human.
    assert.deepEqual(await h.eval(page, 'seen'), ['pointerdown btn', 'mousedown btn', 'pointerup btn', 'mouseup btn', 'click btn']);
    assert.equal(await count(page), '1');
    await human(page, away, 'release');
  });
}

// A human button event between the agent's press and release: Chrome makes no click of them.
const LOST: [When, AgentEvent, keyof typeof HUMAN][] = [
  ['after', 'mousePressed', 'press'],
  ['after', 'mousePressed', 'release'],
  ['after', 'mousePressed', 'click'],
  ['before', 'mouseReleased', 'press'],
];
for (const [when, event, what] of LOST) {
  test(`a human ${what} ${when} the agent's ${event}: the agent is told no click reached the page`, async () => {
    const page = await openPage(`${when}-${event}-${what}`);
    const away = await center(page, '#fetch');
    const r = await race(when, event, () => A.call('browser_click', { tabId: space.tabId, target: '#btn' }), () => human(page, away, what));
    assert.equal(r.status, 'rejected', 'a lost click is not reported as done');
    const e = (r as PromiseRejectedResult).reason as Error;
    assert.equal(code(e), 'INPUT_INTERRUPTED', e.message);
    assert.match(e.message, /^INPUT_INTERRUPTED: No click event reached the page for this click: .* The page did get the press and the release and may have reacted to them\. Check the page before you retry\. 3 of 3 input steps had been dispatched\.$/);
    assert.doesNotMatch(e.message, /safe/);
    // The page saw the agent's press and release, no click anywhere, and nothing from the human.
    assert.deepEqual(await h.eval(page, 'seen'), ['pointerdown btn', 'mousedown btn', 'pointerup btn', 'mouseup btn']);
    assert.equal(await count(page), '0');
    await human(page, away, 'release');
    // The page saw no click: clicking again gives exactly one.
    await A.call('browser_click', { tabId: space.tabId, target: '#btn' });
    assert.equal(await count(page), '1');
  });
}

// A page that cancels the agent's pointerdown: Chrome then sends no mousedown or mouseup for the
// press, so the human press in between is seen through the pointer events only.
async function cancelPointerdown(page: string) {
  await h.eval(page, `document.getElementById('btn').addEventListener('pointerdown', (e) => e.preventDefault())`);
}

test('a page that cancels pointerdown: a human press between the agent\'s press and release is reported once as a lost click', async () => {
  const page = await openPage('cancel-pointerdown-lost');
  await cancelPointerdown(page);
  const away = await center(page, '#fetch');
  const r = await race('after', 'mousePressed', () => A.call('browser_click', { tabId: space.tabId, target: '#btn' }), () => human(page, away, 'press'));
  assert.equal(r.status, 'rejected', 'a lost click is not reported as done');
  const e = (r as PromiseRejectedResult).reason as Error;
  assert.equal(code(e), 'INPUT_INTERRUPTED', e.message);
  assert.match(e.message, /^INPUT_INTERRUPTED: No click event reached the page for this click: /);
  // The page saw the agent's pointer events only (the mouse events were dropped), and no click.
  assert.deepEqual(await h.eval(page, 'seen'), ['pointerdown btn', 'pointerup btn']);
  assert.equal(await count(page), '0');
  await human(page, away, 'release');
  await A.call('browser_click', { tabId: space.tabId, target: '#btn' });
  assert.equal(await count(page), '1');
});

test('a page that cancels pointerdown: a click that landed is not reported, with or without a human press before it', async () => {
  const page = await openPage('cancel-pointerdown-ok');
  await cancelPointerdown(page);
  const away = await center(page, '#fetch');
  await A.call('browser_click', { tabId: space.tabId, target: '#btn' });
  assert.equal(await count(page), '1');
  const r = await race('after', 'mouseMoved', () => A.call('browser_click', { tabId: space.tabId, target: '#btn' }), () => human(page, away, 'press'));
  assert.equal(r.status, 'fulfilled', String((r as PromiseRejectedResult).reason));
  assert.equal(await count(page), '2');
  await human(page, away, 'release');
});

// Inside a closed shadow root the events are retargeted to the host: the element at the point is
// what tells a press and release on different elements inside it.
async function closedShadowPage(page: string, moves: boolean) {
  await h.eval(page, `(() => {
    const host = document.createElement('div');
    host.id = 'shost';
    host.style.cssText = 'position: fixed; left: 40px; bottom: 40px; width: 160px; height: 50px;';
    const root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = '<div id="under" style="position:absolute;inset:0;background:#0cf"></div><div id="top" style="position:absolute;inset:0;background:#fc0"></div>';
    // The press hides the element it hit: the release lands on the one below.
    ${moves ? `root.getElementById('top').addEventListener('pointerdown', () => { root.getElementById('top').style.display = 'none'; });` : ''}
    document.body.append(host);
  })()`);
}

for (const [moves, what, pattern] of [
  [true, 'on different elements inside it: the click is in doubt', /ended on different elements, so whether the page got a click is not known/],
  [false, 'on the same element inside it: the click is lost', /^INPUT_INTERRUPTED: No click event reached the page for this click: /],
] as const) {
  test(`a click in a closed shadow root with a human press between press and release, ${what}`, async () => {
    const page = await openPage(`closed-shadow-${moves}`);
    await closedShadowPage(page, moves);
    const away = await center(page, '#fetch');
    const r = await race('after', 'mousePressed', () => A.call('browser_click', { tabId: space.tabId, target: '#shost' }), () => human(page, away, 'press'));
    assert.equal(r.status, 'rejected');
    const e = (r as PromiseRejectedResult).reason as Error;
    assert.equal(code(e), 'INPUT_INTERRUPTED', e.message);
    assert.match(e.message, pattern);
    assert.deepEqual(clicks(await h.eval<string[]>(page, 'seen')), []);
    await human(page, away, 'release');
  });
}

// A form in a closed shadow root with a control named like one of its methods: the page can shadow
// the form's own getRootNode, which must not stop the press from being followed.
test('a click on the padding of a form with a control named getRootNode, closed shadow root: a human press between is still reported', async () => {
  const page = await openPage('clobbered');
  await h.eval(page, `(() => {
    const host = document.createElement('div');
    host.id = 'shost';
    host.style.cssText = 'position: fixed; left: 40px; bottom: 40px; width: 160px; height: 50px;';
    host.attachShadow({ mode: 'closed' }).innerHTML = '<form style="position:absolute;inset:0;padding:20px;background:#fc0"><input name="getRootNode" style="position:absolute;right:0;top:0;width:20px"></form>';
    document.body.append(host);
  })()`);
  const away = await center(page, '#fetch');
  const r = await race('after', 'mousePressed', () => A.call('browser_click', { tabId: space.tabId, target: '#shost' }), () => human(page, away, 'press'));
  assert.equal(r.status, 'rejected', 'the human press was seen');
  const e = (r as PromiseRejectedResult).reason as Error;
  assert.equal(code(e), 'INPUT_INTERRUPTED', e.message);
  await human(page, away, 'release');
});

// Inside one closed host the agent presses A, a human presses B and the agent releases over C: Chrome
// may click their common ancestor inside, which shows as a click on the host. It is not the agent's.
test('a human press on another element of the same closed shadow root between press and release: the click is in doubt, not done', async () => {
  const page = await openPage('closed-abc');
  await h.eval(page, `(() => {
    const host = document.createElement('div');
    host.id = 'shost';
    host.style.cssText = 'position: fixed; left: 40px; bottom: 40px; width: 160px; height: 50px;';
    const root = host.attachShadow({ mode: 'closed' });
    // C below everything, B a strip on the left, A over all of it and gone once it is pressed.
    root.innerHTML = '<div style="position:absolute;inset:0"><div style="position:absolute;inset:0;background:#0cf"></div><div id="b" style="position:absolute;left:0;top:0;bottom:0;width:30px;background:#0f6"></div><div id="a" style="position:absolute;inset:0;background:#fc0"></div></div>';
    root.getElementById('a').addEventListener('pointerdown', () => { root.getElementById('a').style.display = 'none'; });
    document.body.append(host);
  })()`);
  const r0 = await h.eval<{ x: number; y: number }>(page, `(() => { const r = document.getElementById('shost').getBoundingClientRect(); return { x: r.x + 10, y: r.y + r.height / 2 }; })()`);
  const r = await race('after', 'mousePressed', () => A.call('browser_click', { tabId: space.tabId, target: '#shost' }), () => human(page, r0, 'press'));
  assert.equal(r.status, 'rejected', 'a click that may be the human\'s is not reported as the agent\'s');
  const e = (r as PromiseRejectedResult).reason as Error;
  assert.equal(code(e), 'INPUT_INTERRUPTED', e.message);
  assert.match(e.message, /ended on different elements, so whether the page got a click is not known/);
  await human(page, r0, 'release');
});

test('a double click keeps both clicks and the dblclick when the human clicks before it', async () => {
  const page = await openPage('double');
  const away = await center(page, '#fetch');
  const r = await race('after', 'mouseMoved', () => A.call('browser_click', { tabId: space.tabId, target: '#btn', clickCount: 2 }), () => human(page, away, 'click'));
  assert.equal(r.status, 'fulfilled', String((r as PromiseRejectedResult).reason));
  assert.deepEqual(clicks(await h.eval<string[]>(page, 'seen')), ['click btn', 'click btn', 'dblclick btn']);
});

test('a human double click during the second click of the agent\'s: no stray dblclick, and the agent is told the first click went through', async () => {
  const page = await openPage('double-second');
  const away = await center(page, '#fetch');
  // The human's second press lands between the agent's second press and release: Chrome pairs
  // it with the agent's release and fires a click and a dblclick on the element containing both.
  const r = await raceAt([{ when: 'after', event: 'mousePressed', nth: 2 }], () => A.call('browser_click', { tabId: space.tabId, target: '#btn', clickCount: 2 }), () => human(page, away, 'press', 2));
  assert.equal(r.status, 'rejected');
  const e = (r as PromiseRejectedResult).reason as Error;
  assert.equal(code(e), 'INPUT_INTERRUPTED', e.message);
  assert.match(e.message, /No click event reached the page for click 2 of this double click: .* The earlier click of it went through\. .* Check the page before you retry\. 5 of 5 input steps/);
  assert.deepEqual(clicks(await h.eval<string[]>(page, 'seen')), ['click btn']);
  await human(page, away, 'release');
});

test('a click that landed is never reported as lost, whatever the human does next', async () => {
  const page = await openPage('landed');
  const away = await center(page, '#fetch');
  for (const what of ['press', 'release', 'click'] as const) {
    await h.eval(page, 'seen.length = 0');
    const r = await race('after', 'mouseReleased', () => A.call('browser_click', { tabId: space.tabId, target: '#btn' }), () => human(page, away, what));
    assert.equal(r.status, 'fulfilled', String((r as PromiseRejectedResult).reason));
    assert.deepEqual(await h.eval(page, 'seen'), ['pointerdown btn', 'mousedown btn', 'pointerup btn', 'mouseup btn', 'click btn'], what);
    await human(page, away, 'release');
  }
  assert.equal(await count(page), '3', 'one click per action');
});

test('when the press and release ended on different elements, the agent is told it is not known', async () => {
  const page = await openPage('replaced');
  // The page replaces the button on press: the agent's release hits the new one.
  await h.eval(page, `btn.addEventListener('mousedown', () => { const b = btn.cloneNode(true); b.id = 'fresh'; btn.replaceWith(b); })`);
  const away = await center(page, '#fetch');
  const r = await race('after', 'mousePressed', () => A.call('browser_click', { tabId: space.tabId, target: '#btn' }), () => human(page, away, 'click'));
  assert.equal(r.status, 'rejected');
  const e = (r as PromiseRejectedResult).reason as Error;
  assert.equal(code(e), 'INPUT_INTERRUPTED', e.message);
  assert.match(e.message, /ended on different elements, so whether the page got a click is not known\. .* Check the page before you retry\./);
  const seen = await h.eval<string[]>(page, 'seen');
  assert.deepEqual(clicks(seen), [], `no click: ${seen.join(', ')}`);
  assert.equal(seen.filter((x) => x.startsWith('mousedown')).length, 1, 'nothing was repeated');
});

for (const [id, title] of [['frame', 'child frame'], ['xframe', 'cross-site frame']]) {
  test(`a human click in a ${title} is never counted as the agent's click there`, async () => {
    const page = await openPage(id);
    const snap: string = await A.call('browser_snapshot', { tabId: space.tabId, scope: 'full_page' });
    const ref = new RegExp(`iframe "${title}" @\\d+(?: \\[origin=\\S+\\])?\\n\\s+- button "Inner frame button" (@\\d+)`).exec(snap)![1];
    const r = await race('after', 'mousePressed', () => A.call('browser_click', { tabId: space.tabId, target: ref }), async () => {
      // The agent scrolled the frame into view; the human clicks in it, below the button.
      const f = await center(page, `#${id}`);
      await human(page, { x: f.x, y: f.y + 30 }, 'click');
    });
    const after: string = await A.call('browser_snapshot', { tabId: space.tabId, scope: 'full_page' });
    const clicked = new RegExp(`iframe "${title}"[^]*?inner: 1`).test(after);
    if (r.status === 'fulfilled') assert.ok(clicked, 'the agent was told it clicked, and the page got the click');
    else {
      assert.equal(code((r as PromiseRejectedResult).reason), 'INPUT_INTERRUPTED');
      assert.ok(!clicked, 'the agent was told no click reached the page, and none did');
    }
  });
}

test('after a lost click, the next action in the page is not affected (Enter clicks another button)', async () => {
  const page = await openPage('after-lost');
  const away = await center(page, '#fetch');
  const r = await race('before', 'mouseReleased', () => A.call('browser_click', { tabId: space.tabId, target: '#btn' }), () => human(page, away, 'press'));
  assert.equal(code((r as PromiseRejectedResult).reason), 'INPUT_INTERRUPTED');
  await human(page, away, 'release');
  await h.eval(page, 'seen.length = 0');
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `document.getElementById('fetch').focus()` });
  await A.call('browser_press', { tabId: space.tabId, keys: 'Enter' });
  assert.deepEqual(clicks(await h.eval<string[]>(page, 'seen')), ['click fetch']);
});

test('a keyboard click on another element is never taken for a stray click', async () => {
  const page = await openPage('keyboard');
  const target = await center(page, '#btn');
  const away = await center(page, '#title');
  // The agent holds the mouse button down on #btn (raw CDP), focuses another button, and presses
  // Enter; the human presses the mouse just before the Enter key goes in.
  for (const type of ['mouseMoved', 'mousePressed']) {
    await A.call('browser_cdp', { tabId: space.tabId, method: 'Input.dispatchMouseEvent', params: { type, ...target, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 } });
  }
  await A.call('browser_evaluate', { tabId: space.tabId, expression: `document.getElementById('fetch').focus()` });
  await h.eval(page, 'seen.length = 0');
  const r = await race('before', 'keyDown', () => A.call('browser_press', { tabId: space.tabId, keys: 'Enter' }), () => human(page, away, 'press'));
  assert.equal(r.status, 'fulfilled', String((r as PromiseRejectedResult).reason));
  assert.deepEqual(clicks(await h.eval<string[]>(page, 'seen')), ['click fetch'], 'the Enter key clicked the focused button');
  await human(page, away, 'release');
  await A.call('browser_cdp', { tabId: space.tabId, method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', ...target, button: 'left', clickCount: 1 } }).catch(() => {});
});

test('a label still passes the agent\'s click on to its checkbox', async () => {
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/console.html?race=label` });
  // The page replaces its own URL as it loads.
  const page = await h.humanSession('/console.html');
  const away = await center(page, '#ndone');
  const r = await race('after', 'mouseReleased', () => A.call('browser_click', { tabId: space.tabId, target: '#nestedText' }), () => human(page, away, 'press'));
  assert.equal(r.status, 'fulfilled', String((r as PromiseRejectedResult).reason));
  assert.equal(await h.eval(page, `document.getElementById('nested').checked`), true);
  await human(page, away, 'release');
});

test('a press that became a native drag is not taken up by a later release', async () => {
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/drag.html?race=native` });
  const page = await h.humanSession('drag.html?race=native');
  const away = await center(page, '#bin');
  // The human presses during the drag's first move; the page then starts a native drag.
  const r = await race('after', 'mouseMoved', () => A.call('browser_drag', { tabId: space.tabId, from: 'text=Native one', to: '#bin' }), () => human(page, { x: away.x, y: away.y + 60 }, 'press'));
  assert.equal(r.status, 'fulfilled', String((r as PromiseRejectedResult).reason));
  await human(page, { x: away.x, y: away.y + 60 }, 'release');
  // A raw release later, elsewhere, must not be judged against the old press.
  const elsewhere = await center(page, '#bin');
  await A.call('browser_cdp', { tabId: space.tabId, method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', ...elsewhere, button: 'left', clickCount: 1 } });
});

test('browser_type still types when its click is lost but the field took the focus on the press', async () => {
  const page = await openPage('type-lost');
  const away = await center(page, '#fetch');
  const r = await race('before', 'mouseReleased', () => A.call('browser_type', { tabId: space.tabId, target: '#name', text: 'hello' }), () => human(page, away, 'press'));
  assert.equal(r.status, 'fulfilled', String((r as PromiseRejectedResult).reason));
  assert.equal((r as PromiseFulfilledResult<{ value: string }>).value.value, 'hello');
  assert.equal(await h.eval(page, `document.getElementById('name').value`), 'hello');
  await human(page, away, 'release');
});

test('browser_type does not type on when its click is lost and another field took the focus', async () => {
  const page = await openPage('type-elsewhere');
  // The page moves the focus to another field when the release comes in.
  await h.eval(page, `(() => {
    const other = Object.assign(document.createElement('input'), { id: 'other' });
    document.body.append(other);
    document.getElementById('name').addEventListener('mouseup', () => other.focus());
  })()`);
  const away = await center(page, '#fetch');
  const r = await race('before', 'mouseReleased', () => A.call('browser_type', { tabId: space.tabId, target: '#name', text: 'hello' }), () => human(page, away, 'press'));
  assert.equal(r.status, 'rejected', 'keys are not sent to another field');
  assert.match(String((r as PromiseRejectedResult).reason), /No click event reached the page/);
  assert.equal(await h.eval(page, `document.getElementById('other').value + '|' + document.getElementById('name').value`), '|');
  await human(page, away, 'release');
});

test('browser_type does not type on when another field had the focus and the target keeps it there', async () => {
  const page = await openPage('type-kept-elsewhere');
  // Another field already has the focus, and the target keeps it there on press.
  await h.eval(page, `(() => {
    const other = Object.assign(document.createElement('input'), { id: 'other' });
    document.body.append(other);
    other.focus();
    document.getElementById('name').addEventListener('mousedown', (e) => e.preventDefault());
  })()`);
  const away = await center(page, '#fetch');
  const r = await race('before', 'mouseReleased', () => A.call('browser_type', { tabId: space.tabId, target: '#name', text: 'hello' }), () => human(page, away, 'press'));
  assert.equal(r.status, 'rejected', 'keys are not sent to another field');
  assert.equal(code((r as PromiseRejectedResult).reason), 'INPUT_INTERRUPTED');
  assert.equal(await h.eval(page, `document.getElementById('other').value + '|' + document.getElementById('name').value`), '|');
  await human(page, away, 'release');
});

test('a pointer drag whose release met a human press is not reported as a lost click', async () => {
  await A.call('browser_navigate', { tabId: space.tabId, url: `${SITE}/drag.html?race=pointer` });
  const page = await h.humanSession('drag.html?race=pointer');
  const away = await center(page, '#after');
  const r = await race('before', 'mouseReleased', () => A.call('browser_drag', { tabId: space.tabId, from: 'text=Pointer one', to: 'text=Pointer three' }), () => human(page, away, 'press'));
  assert.equal(r.status, 'fulfilled', String((r as PromiseRejectedResult).reason));
  assert.equal((r as PromiseFulfilledResult<{ kind: string }>).value.kind, 'pointer');
  await human(page, away, 'release');
});

test('a pause at the same moment is reported as a pause, not as a lost click', async () => {
  const page = await openPage('paused');
  const away = await center(page, '#fetch');
  const r = await race('before', 'mouseReleased', () => A.call('browser_click', { tabId: space.tabId, target: '#btn' }), async () => {
    await human(page, away, 'press');
    assert.equal((await h.humanAction(ext, 'pause', space.spaceId)).ok, true);
  });
  try {
    assert.equal(r.status, 'rejected');
    assert.equal(code((r as PromiseRejectedResult).reason), 'USER_IN_CONTROL', String((r as PromiseRejectedResult).reason));
  } finally {
    await human(page, away, 'release');
    await h.humanAction(ext, 'resume', space.spaceId);
  }
});

/** The page never answers the revocation of the release step's permit (the third revocation). */
async function holdReleaseRevocation() {
  await h.eval(sw, `(() => {
    const sendMessage = chrome.tabs.sendMessage;
    let revokes = 0;
    globalThis.unanswered = { restore: () => { chrome.tabs.sendMessage = sendMessage; } };
    chrome.tabs.sendMessage = (...args) => {
      const answer = sendMessage.apply(chrome.tabs, args);
      if (args[1]?.type === 'overtake:permit' && args[1].permit === null && ++revokes === 3) return new Promise(() => {});
      return answer;
    };
  })()`);
}

test('a click whose release the page does not answer for is not failed when nothing was in the way', async () => {
  // As after a click that starts a download, on a slow machine: the revocation goes unanswered.
  const page = await openPage('unanswered-alone');
  await holdReleaseRevocation();
  try {
    await A.call('browser_click', { tabId: space.tabId, target: '#btn' });
    assert.equal(await count(page), '1');
  } finally {
    await h.eval(sw, 'unanswered.restore()');
  }
});

test('a click whose release the page does not answer for, after a human press, is reported as unconfirmed', async () => {
  const page = await openPage('unanswered');
  const away = await center(page, '#fetch');
  await holdReleaseRevocation();
  try {
    const r = await race('before', 'mouseReleased', () => A.call('browser_click', { tabId: space.tabId, target: '#btn' }), () => human(page, away, 'press'));
    assert.equal(r.status, 'rejected');
    const e = (r as PromiseRejectedResult).reason as Error;
    assert.equal(code(e), 'INPUT_INTERRUPTED', e.message);
    assert.match(e.message, /Whether this click reached the page could not be confirmed/);
  } finally {
    await h.eval(sw, 'unanswered.restore()');
    await human(page, away, 'release');
  }
});

test('a revocation from another burst does not take the lost-click report of this one', async () => {
  const page = await openPage('other-burst');
  const away = await center(page, '#fetch');
  const r = await raceAt([{ when: 'before', event: 'mouseReleased' }, { when: 'after', event: 'mouseReleased' }],
    () => A.call('browser_click', { tabId: space.tabId, target: '#btn' }),
    (i) => i === 0 ? human(page, away, 'press')
      // A stale revocation, as from a superseded burst, reaches the page before this burst's own.
      : h.eval(sw, `chrome.tabs.sendMessage(${space.tabId}, { type: 'overtake:permit', permit: null, burstId: 'an-older-burst' }, { frameId: 0 })`));
  assert.equal(r.status, 'rejected', 'the lost click is still reported');
  assert.match(String((r as PromiseRejectedResult).reason), /No click event reached the page/);
  await human(page, away, 'release');
});

// browser_type while the page moves the focus: text meant for one field must not land in another,
// and the result must not claim text that did not land. The moments that matter are made
// deterministic: the service worker's chrome.debugger.sendCommand is held at a chosen input step,
// with the input gate open and every check behind it, while the page moves the focus.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, REMOTE_SITE, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let sw: string; // harness session on the extension's service worker
let ext: string; // harness session on the overview page
let space: { spaceId: number; tabId: number };

before(async () => {
  await h.start();
  A = await h.agent('type-focus');
  space = await A.call('spaces_create', { name: 'type focus' });
  const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
  const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  assert.ok(worker);
  ({ sessionId: sw } = await h.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: worker.targetId, flatten: true }));
  ext = await h.extensionPage('overview.html');
});
after(() => h.stop());

interface Outcome { ok: boolean; code?: string; message: string; result?: Record<string, any> }

/** Fields in a form, a log of what reaches them, and an extra script. */
const FORM = `<input id="user" aria-label="User"><input id="pass" type="password" aria-label="Pass"><input id="other" aria-label="Other"><button id="del" type="button">Delete</button>`;
let n = 0;
async function open(html: string, script = '', site = SITE): Promise<string> {
  const mark = `type-focus=${++n}`;
  await A.call('browser_navigate', { tabId: space.tabId, url: `${site}/frame.html?${mark}` });
  const page = await h.humanSession(mark);
  await h.eval(page, `(() => {
    document.body.innerHTML = ${JSON.stringify(html)};
    window.seen = [];
    const name = (e) => e && (e.id || e.nodeName);
    for (const t of ['focusin', 'focusout', 'select', 'keydown', 'beforeinput', 'input', 'click']) addEventListener(t, (e) => {
      const s = t + ' ' + name(e.composedPath()[0]) + (t === 'keydown' && e.key.length > 1 ? ' ' + e.key : '');
      const last = seen.at(-1);
      if (last && last[0] === s) last[1]++; else seen.push([s, 1]);
    }, true);
    window.at = (id, count, act) => { let k = 0; document.getElementById(id).addEventListener('input', () => { if (++k === count) act(); }); };
    ${script}
  })()`);
  return page;
}

/** What the page holds now, for the assertions and for the message when one fails. */
const state = (page: string) => h.eval<{ values: Record<string, string>; active: string; seen: [string, number][] }>(page, `({
  values: Object.fromEntries([...document.querySelectorAll('input, textarea, [contenteditable]')].map((e) => [e.id, e.value ?? e.innerText])),
  active: document.activeElement.id || document.activeElement.nodeName, seen })`);

const type = (target: string | undefined, text: string, more: Record<string, unknown> = {}): Promise<Outcome> =>
  A.call('browser_type', { tabId: space.tabId, ...(target ? { target } : {}), text, ...more })
    .then((result: Record<string, any>) => ({ ok: true, message: JSON.stringify(result), result }), (e: Error & { code?: string }) => ({ ok: false, code: e.code, message: e.message }));

/** The outcome and the fields, compared at once; a failure prints everything the page saw. */
async function expect(page: string, r: Outcome, want: { code?: string; message?: RegExp; values: Record<string, string> }) {
  const s = await state(page);
  const all = `outcome ${JSON.stringify(r)}; page ${JSON.stringify(s)}`;
  assert.equal(r.code, want.code, all);
  if (want.message) assert.match(r.message, want.message, all);
  for (const [id, value] of Object.entries(want.values)) assert.equal(s.values[id], value, `#${id}: ${all}`);
}

/** Hold the worker right before it sends the nth command that `match` (an expression on method
 *  and params) picks, and run `during` meanwhile. */
async function heldAt<T>(match: string, nth: number, act: () => Promise<T>, during: () => Promise<unknown>): Promise<T> {
  await h.eval(sw, `(() => {
    const send = chrome.debugger.sendCommand;
    let k = 0;
    const race = globalThis.race = { held: false, restore: () => { chrome.debugger.sendCommand = send; } };
    chrome.debugger.sendCommand = async (...args) => {
      const [target, method, params] = args;
      if (target.tabId === ${space.tabId} && !race.held && (${match}) && ++k === ${nth}) {
        race.held = true;
        await new Promise((resolve) => { race.go = resolve; });
      }
      return send.apply(chrome.debugger, args);
    };
  })()`);
  try {
    const acting = act();
    void acting.catch(() => {});
    for (let i = 0; i < 500 && !(await h.eval(sw, 'race.held')); i++) await sleep(10);
    assert.equal(await h.eval(sw, 'race.held'), true, `the agent reached ${match}`);
    await during();
    await h.eval(sw, 'race.go()');
    return await acting;
  } finally {
    await h.eval(sw, 'race.restore(); race.go?.(); delete globalThis.race');
  }
}
const INSERT = `method === 'Input.insertText'`;
const KEY = `method === 'Input.dispatchKeyEvent' && params.type === 'keyDown'`;
const BACKSPACE = `method === 'Input.dispatchKeyEvent' && params.key === 'Backspace' && params.type === 'rawKeyDown'`;

test('the focus moves after the last check, right before the text goes out: it lands nowhere', async () => {
  for (const [name, slowly, match] of [['insertText', false, INSERT], ['keys', true, KEY]] as const) {
    for (const to of ['pass', 'other']) {
      const page = await open(FORM);
      const r = await heldAt(match, 1, () => type('#user', 'meant for user', { slowly }), () => h.eval(page, `document.getElementById('${to}').focus()`));
      await expect(page, r, { code: 'ELEMENT_NOT_ACTIONABLE', message: /the focus is now on textbox "(Pass|Other)", so nothing was typed/, values: { user: '', pass: '', other: '' } });
      // The page itself saw nothing of the text either.
      const s = await state(page);
      assert.ok(!s.seen.some(([e]) => /^(keydown|beforeinput|input) /.test(e)), `${name}: ${JSON.stringify(s)}`);
    }
  }
});

test('the same inside a cross-site iframe and a closed shadow root', async () => {
  const page = await open(`<iframe id="f" src="${REMOTE_SITE}/frame.html?inside=${n}" style="width:500px;height:300px"></iframe><div id="host"></div><input id="other" aria-label="Other">`,
    `const root = document.getElementById('host').attachShadow({ mode: 'closed' });
     root.innerHTML = '<input aria-label="Closed user"><input type="password" aria-label="Closed pass">';
     window.inner = [...root.querySelectorAll('input')];`);
  await A.call('browser_wait', { tabId: space.tabId, selector: '#inner', state: 'attached', timeoutMs: 15_000 });
  const frame = (await A.call('browser_frames', { tabId: space.tabId })).frames.find((f: { url: string }) => f.url.startsWith(REMOTE_SITE)).frameId;
  const inFrame = (expression: string) => A.call('browser_evaluate', { tabId: space.tabId, frameId: frame, expression }).then((r: { value: any }) => r.value);
  await inFrame(`document.body.innerHTML = '<input id="fuser" aria-label="Frame user"><input id="fpass" type="password">'; document.getElementById('fuser').addEventListener('input', (e) => { if (e.target.value.length === 3) setTimeout(() => document.getElementById('fpass').focus()); }); 1`);
  let r = await type('#fuser', 'qzkvwxjp', { slowly: true });
  const got = await inFrame(`[fuser.value, fpass.value]`);
  assert.equal(r.code, 'INPUT_INTERRUPTED', JSON.stringify([r, got]));
  assert.deepEqual(got, ['qzk', ''], r.message);
  await h.eval(page, `inner[0].focus(); inner[0].addEventListener('input', () => { if (inner[0].value.length === 3) setTimeout(() => inner[1].focus()); })`);
  r = await type(undefined, 'qzkvwxjp', { slowly: true });
  const inside = await h.eval(page, `inner.map((e) => e.value)`);
  assert.equal(r.code, 'INPUT_INTERRUPTED', JSON.stringify([r, inside]));
  assert.deepEqual(inside, ['qzk', ''], r.message);
});

test('the page moves the focus between two characters: the rest is not typed, and the error says how much was', async () => {
  for (const [to, where] of [[`document.getElementById('other').focus()`, 'textbox "Other"'], [`document.getElementById('pass').focus()`, 'textbox "Pass"'], [`document.getElementById('user').blur()`, 'nothing'], [`document.getElementById('del').focus()`, 'button "Delete"']]) {
    const page = await open(FORM, `at('user', 5, () => setTimeout(() => { ${to}; }));`);
    const r = await type('#user', 'x'.repeat(20), { slowly: true, submit: true });
    await expect(page, r, { code: 'INPUT_INTERRUPTED', message: new RegExp(`5 of 20 characters.*${where}`), values: { user: 'xxxxx', other: '', pass: '' } });
  }
});

test('a timer that was due when the key came takes no text either, on a page that is busy', async () => {
  // The third key arrives while a long task runs, with the timer already waiting behind it.
  const page = await open(FORM);
  const r = await heldAt(KEY, 3, () => type('#user', 'abcdef', { slowly: true }), () => h.eval(page, `setTimeout(() => {
    setTimeout(() => document.getElementById('other').focus(), 5);
    for (const end = performance.now() + 400; performance.now() < end;);
  }); 1`));
  await expect(page, r, { code: 'INPUT_INTERRUPTED', message: /of 6 characters.*textbox "Other"/, values: { other: '' } });
  assert.match((await state(page)).values.user, /^abc?$/, r.message);
});

test('a field the page removes does not hand its text to one that only looks like it', async () => {
  for (const [name, rows] of [['in another row', '<p><input></p><p><input id="second"></p>'], ['beside it', '<input><input id="second">'], ['with the same text', '<p><input></p><p><input id="second" value="abc"></p>']]) {
    const page = await open(rows, `
      const [first, second] = document.querySelectorAll('input');
      second.removeAttribute('id'); first.className = 'first'; window.second = second; window.first = first;
      let k = 0;
      first.addEventListener('input', () => { if (++k === 3) setTimeout(() => { first.remove(); second.focus(); }, 5); });`);
    const r = await type('.first', 'abcdefgh', { slowly: true });
    const held = await h.eval(page, '[first.value, second.value]');
    assert.equal(r.code, 'INPUT_INTERRUPTED', `${name}: ${JSON.stringify([r, held])}`);
    assert.match(r.message, /3 of 8 characters/, name);
    assert.deepEqual(held, ['abc', name === 'with the same text' ? 'abc' : ''], name);
  }
  // A new one, drawn somewhere else.
  for (const value of ['', '1']) {
    const page = await open('<p id="one"><input class="first"></p><p id="two"></p>', `
      const first = document.querySelector('input');
      let k = 0;
      first.addEventListener('input', () => { if (++k === 3) setTimeout(() => { first.remove(); two.innerHTML = '<input value="${value}">'; two.firstChild.focus(); }, 5); });`);
    const r = await type('.first', 'abcdefgh', { slowly: true });
    assert.equal(r.code, 'INPUT_INTERRUPTED', r.message);
    assert.equal(await h.eval(page, 'two.firstChild.value'), value);
  }
});

test('a password field never takes over text that started in another kind of field, nor hands its own on', async () => {
  // Moved by the handler of the character itself, which a field that is not a password may follow.
  const page = await open(FORM, `at('user', 3, () => document.getElementById('pass').focus());`);
  await expect(page, await type('#user', 'abcdef', { slowly: true }), { code: 'INPUT_INTERRUPTED', message: /3 of 6 characters/, values: { user: 'abc', pass: '' } });
  // Moved by the key itself: the page got that key, so the error does not say nothing happened.
  const keyed = await open(FORM, `document.getElementById('user').addEventListener('keydown', () => document.getElementById('pass').focus());`);
  await expect(keyed, await type('#user', 'abcdef', { slowly: true }), { code: 'INPUT_INTERRUPTED', message: /0 of 6 characters went into the field, 1 went to the page as key presses only/, values: { user: '', pass: '' } });
  const secret = await open(FORM, `at('pass', 3, () => document.getElementById('other').focus());`);
  const r = await type('#pass', 'secret12', { slowly: true });
  await expect(secret, r, { code: 'INPUT_INTERRUPTED', message: /3 of 8 characters/, values: { pass: 'sec', other: '' } });
  assert.ok(!/ret12/.test(r.message), r.message);
});

test('one-time code boxes: the text follows the page from box to box', async () => {
  const boxes = (attrs: string) => Array.from({ length: 6 }, (_, i) => `<input id="b${i}" ${attrs} aria-label="Digit ${i + 1}">`).join('');
  for (const attrs of ['maxlength="1"', 'maxlength="1" type="password"', 'type="tel" style="width:30px"']) {
    for (const move of ['next.focus()', 'setTimeout(() => next.focus())', 'requestAnimationFrame(() => next.focus())']) {
      const page = await open(boxes(attrs) + '<button id="go">Go</button>', `
        const all = [...document.querySelectorAll('input')];
        all.forEach((e, i) => e.addEventListener('input', () => { const next = all[i + 1]; if (e.value && next) ${move}; }));`);
      const r = await type('#b0', '123456', { slowly: true });
      await expect(page, r, { code: undefined, values: { b0: '1', b1: '2', b2: '3', b3: '4', b4: '5', b5: '6' } });
      assert.equal(r.result!.acrossFields, 6, `${attrs}, ${move}: ${r.message}`);
    }
  }
});

test('fields that hand over in another handler of the key are followed, and all are counted', async () => {
  // At the key's release, once the field is long enough: nothing about the field says so.
  const phone = await open('<input id="a"><input id="b"><input id="c">', `
    const all = [...document.querySelectorAll('input')];
    all.forEach((e, i) => e.addEventListener('keyup', () => { if (e.value.length === 3 && all[i + 1]) all[i + 1].focus(); }));`);
  let r = await type('#a', '5551234567', { slowly: true });
  await expect(phone, r, { code: undefined, values: { a: '555', b: '123', c: '4567' } });
  assert.equal(r.result!.acrossFields, 3, r.message);
  // Not from a password field into one that shows the text.
  const secret = await open(FORM, `document.getElementById('pass').addEventListener('keyup', (e) => { if (e.target.value.length === 3) document.getElementById('other').focus(); });`);
  await expect(secret, await type('#pass', 'secret12', { slowly: true }), { code: 'INPUT_INTERRUPTED', message: /3 of 8 characters/, values: { pass: 'sec', other: '' } });
  // A timer started there is no part of the handling.
  const timer = await open(FORM, `document.getElementById('user').addEventListener('keyup', (e) => { if (e.target.value.length === 3) setTimeout(() => document.getElementById('other').focus()); });`);
  await expect(timer, await type('#user', 'abcdef', { slowly: true }), { code: 'INPUT_INTERRUPTED', message: /3 of 6 characters/, values: { user: 'abc', other: '' } });
  // At the next key, when the box is full: that key's character goes in the next box.
  for (const boxes of [4, 2]) {
    const code = await open(Array.from({ length: boxes }, (_, i) => `<input id="b${i}" maxlength="1">`).join(''), `
      const all = [...document.querySelectorAll('input')];
      all.forEach((e, i) => e.addEventListener('keydown', () => { if (e.value && all[i + 1]) all[i + 1].focus(); }));`);
    r = await type('#b0', '1234'.slice(0, boxes), { slowly: true });
    await expect(code, r, { code: undefined, values: Object.fromEntries([...'1234'].slice(0, boxes).map((c, i) => [`b${i}`, c])) });
    assert.equal(r.result!.acrossFields, boxes, r.message);
  }
  // The first hand-over at the key, the next one when a box has no limit and the character is in.
  const mixed = await open('<input id="a" maxlength="1"><input id="b"><input id="c">', `
    const [a, b, c] = document.querySelectorAll('input');
    a.addEventListener('keydown', () => { if (a.value) b.focus(); });
    b.addEventListener('input', () => c.focus());`);
  r = await type('#a', '1234', { slowly: true });
  await expect(mixed, r, { code: undefined, values: { a: '1', b: '2', c: '34' } });
  assert.equal(r.result!.acrossFields, 3, r.message);
});

test('text that the page led into another field as it came is no success, and its value is not shown', async () => {
  for (const [from, to] of [['user', 'pass'], ['pass', 'other'], ['user', 'other']]) {
    const page = await open(FORM, `document.getElementById('${from}').addEventListener('beforeinput', () => document.getElementById('${to}').focus());`);
    const r = await type(`#${from}`, 'secret');
    await expect(page, r, { code: 'INPUT_INTERRUPTED', message: /moved the focus as the text came.*may be in another field/, values: { [from]: '', [to]: 'secret' } });
    assert.doesNotMatch(r.message, /secret/);
  }
  // To what takes no text, Chrome puts the text in the first field all the same.
  const button = await open(FORM, `document.getElementById('user').addEventListener('beforeinput', () => document.getElementById('del').focus());`);
  await expect(button, await type('#user', 'secret'), { code: undefined, values: { user: 'secret', pass: '', other: '' } });
  // To a field in a frame: the same, and the result says that the focus is elsewhere.
  const outer = await open(`<input id="user"><iframe id="f" src="${SITE}/frame.html?inside=led${n}"></iframe>`);
  await A.call('browser_wait', { tabId: space.tabId, selector: '#inner', state: 'attached', timeoutMs: 15_000 });
  await h.eval(outer, `(() => { const d = document.getElementById('f').contentDocument; d.body.innerHTML = '<input id="in">'; document.getElementById('user').addEventListener('beforeinput', () => d.getElementById('in').focus()); })()`);
  const kept = await type('#user', 'secret');
  await expect(outer, kept, { code: undefined, values: { user: 'secret' } });
  assert.match(kept.result!.note, /the field that has the focus now does not show the text/, kept.message);
  assert.equal(await h.eval(outer, `document.getElementById('f').contentDocument.getElementById('in').value`), '');
  // The same inside a closed shadow root, where the event names only the host.
  const page = await open('<div id="host"></div>', `
    const root = document.getElementById('host').attachShadow({ mode: 'closed' });
    root.innerHTML = '<input aria-label="Closed user"><input type="password" aria-label="Closed pass">';
    window.inner = [...root.querySelectorAll('input')];
    inner[0].addEventListener('beforeinput', () => inner[1].focus()); inner[0].focus();`);
  const r = await type(undefined, 'secret');
  assert.equal(r.code, 'INPUT_INTERRUPTED', JSON.stringify([r, await h.eval(page, 'inner.map((e) => e.value)')]));
});

test('a field the page replaces at every key, and a code whose last box hands on to the submit button', async () => {
  const page = await open('<div id="w"><input id="user" name="q"></div>', `
    const w = document.getElementById('w');
    const redraw = (e) => { const { value } = e.target; w.innerHTML = '<input id="user" name="q">'; const next = w.firstChild; next.value = value; next.addEventListener('input', redraw); next.focus(); };
    document.getElementById('user').addEventListener('input', redraw);`);
  let r = await type('#user', 'abcd', { slowly: true, submit: true });
  await expect(page, r, { code: undefined, values: { user: 'abcd' } });
  assert.equal(r.result!.acrossFields, undefined, 'one field, drawn anew');
  // The clearing key makes the page draw it anew too.
  for (const slowly of [true, false]) {
    await h.eval(page, `document.getElementById('user').value = 'old'`);
    r = await type('#user', 'abcd', { slowly, clear: true });
    await expect(page, r, { code: undefined, values: { user: 'abcd' } });
    assert.equal(r.result!.acrossFields, undefined, r.message);
  }
  const form = await open('<form id="form"><input id="b0" maxlength="1"><input id="b1" maxlength="1"><button id="go">Go</button></form>', `
    const [form, b0, b1, go] = ['form', 'b0', 'b1', 'go'].map((id) => document.getElementById(id));
    form.addEventListener('submit', (e) => { e.preventDefault(); window.sent = (window.sent || 0) + 1; });
    b0.addEventListener('input', () => b1.focus());
    b1.addEventListener('input', () => setTimeout(() => go.focus()));`);
  r = await type('#b0', '42', { slowly: true, submit: true });
  await expect(form, r, { code: undefined, values: { b0: '4', b1: '2' } });
  assert.equal(r.result!.acrossFields, 2, r.message);
  assert.equal(await h.eval(form, 'window.sent'), 1, 'Enter on the submit button sent the form once');
});

test('Enter does not go to what the page focused after the text', async () => {
  const page = await open(FORM, `at('user', 3, () => setTimeout(() => document.getElementById('del').focus())); document.getElementById('del').addEventListener('click', () => { document.getElementById('other').value = 'deleted'; });`);
  const r = await type('#user', 'abc', { slowly: true, submit: true });
  await expect(page, r, { code: 'INPUT_INTERRUPTED', message: /text was typed.*Enter was not pressed/s, values: { user: 'abc', other: '' } });
});

test('an Enter whose own handler moves the focus was pressed, and does what it does for a person', async () => {
  for (const text of ['alice', '']) {
    const page = await open('<form id="form"><input id="user" aria-label="User"><input id="pass" type="password" aria-label="Pass"><button>Go</button></form>', `
      window.sent = window.entered = 0;
      document.getElementById('form').addEventListener('submit', (e) => { e.preventDefault(); window.sent++; });
      document.getElementById('user').addEventListener('keydown', (e) => { if (e.key === 'Enter') { window.entered++; document.getElementById('pass').focus(); } });`);
    await expect(page, await type('#user', text, { submit: true }), { code: undefined, values: { user: text, pass: '' } });
    assert.deepEqual(await h.eval(page, '[entered, sent]'), [1, 1], `text "${text}"`);
  }
  // Enter as part of the text: the page got it, and a field for one line takes no text from it.
  for (const text of ['ab\n', '\n']) {
    const page = await open('<input id="user">');
    const r = await type('#user', text, { slowly: true });
    await expect(page, r, { code: undefined, values: { user: text.trim() } });
    assert.equal(r.result!.note, undefined, r.message);
  }
});

test('text that the field refuses is not a success', async () => {
  for (const slowly of [false, true]) {
    for (const html of ['<input id="user" readonly value="fixed">', '<input id="user" type="number" value="7">']) {
      const page = await open(html);
      const r = await type('#user', 'abc', { slowly });
      await expect(page, r, { code: 'ELEMENT_NOT_ACTIONABLE', message: /took none of the text/, values: { user: /value="(.*)"/.exec(html)![1] } });
    }
  }
  // Part of it: the result says how much.
  const page = await open('<input id="user" maxlength="3">');
  const r = await type('#user', 'abcde', { slowly: true });
  await expect(page, r, { code: undefined, values: { user: 'abc' } });
  assert.match(r.result!.note, /2 of 5 characters/, r.message);
  // The field took it, and does not show it: the page put the old value back, or the text was cut.
  const digits = await open('<input id="user" value="12"><input id="one" maxlength="1">', `document.getElementById('user').addEventListener('input', (e) => { if (/\\D/.test(e.target.value)) e.target.value = '12'; });`);
  for (const [target, text, value] of [['#user', 'abc', '12'], ['#one', '123456', '1']]) {
    const put = await type(target, text);
    await expect(digits, put, { code: undefined, values: { [target.slice(1)]: value } });
    assert.match(put.result!.note, /does not show the text as it was typed/, put.message);
  }
});

test('clear: nothing is typed or submitted when the old text did not go', async () => {
  const page = await open(FORM, `
    const user = document.getElementById('user');
    user.value = 'old';
    user.addEventListener('keydown', (e) => { if (e.key === 'Backspace') e.preventDefault(); });`);
  for (const more of [{}, { slowly: true }, { submit: true }]) {
    const r = await type('#user', 'new', { clear: true, ...more });
    await expect(page, r, { code: 'INPUT_INTERRUPTED', message: /could not confirm that .* was cleared, so the text was not typed/, values: { user: 'old' } });
    assert.ok(!(await state(page)).seen.some(([e]) => /Enter/.test(e)), 'no Enter');
  }
  // Nothing editable to clear at all.
  const none = await open('<div id="pad" tabindex="0">pad</div>');
  await expect(none, await type('#pad', 'new', { clear: true, slowly: true }), { code: 'ELEMENT_NOT_ACTIONABLE', message: /nothing was typed/, values: {} });
  assert.ok(!(await state(none)).seen.some(([e]) => /^keydown/.test(e)), 'no key');
});

test('clear: a handler that drops the selection does not leave the old text in place', async () => {
  for (const html of ['<input id="user" value="old">', '<div id="user" contenteditable>old</div>']) {
    const page = await open(html, `
      const user = document.getElementById('user');
      const collapse = () => { if (user.setSelectionRange) user.setSelectionRange(3, 3); else getSelection().collapse(user, 1); };
      user.addEventListener('select', collapse);
      user.addEventListener('keydown', () => { window.keys = (window.keys || 0) + 1; }, true);`);
    // Also right before the key goes out, whatever the select event did.
    const r = await heldAt(BACKSPACE, 1, () => type('#user', 'new', { clear: true }), () =>
      h.eval(page, `(() => { const u = document.getElementById('user'); if (u.setSelectionRange) u.setSelectionRange(3, 3); else getSelection().collapse(u, 1); })()`));
    await expect(page, r, { code: undefined, values: { user: 'new' } });
  }
});

test('clear: a key handler that drops the selection does not leave the old text in place either', async () => {
  for (const at of [3, 0]) {
    const page = await open('<input id="user" value="old">', `document.getElementById('user').addEventListener('keydown', (e) => e.target.setSelectionRange(${at}, ${at}));`);
    await expect(page, await type('#user', 'new', { clear: true }), { code: undefined, values: { user: 'new' } });
  }
  // Dropped at the very last moment: the Backspace deletes one character, and that is no clear.
  const page = await open('<input id="user" value="old">', `document.getElementById('user').addEventListener('beforeinput', (e) => { if (e.inputType.startsWith('delete')) e.target.setSelectionRange(3, 3); });`);
  await expect(page, await type('#user', 'new', { clear: true, submit: true }), { code: 'INPUT_INTERRUPTED', message: /could not confirm that .* was cleared/, values: { user: 'ol' } });
  assert.ok(!(await state(page)).seen.some(([e]) => /Enter/.test(e)), 'no Enter');
  // A field that is never empty is cleared all the same.
  const zero = await open('<input id="user" value="0">', `document.getElementById('user').addEventListener('input', (e) => { e.target.value = String(Number(e.target.value) || 0); });`);
  await expect(zero, await type('#user', '5', { clear: true }), { code: undefined, values: { user: '5' } });
  // The page puts the old text back once it is gone: the result says that the field holds more.
  const back = await open('<input id="user" value="old">', `document.getElementById('user').addEventListener('input', (e) => { if (!e.target.value) e.target.value = 'old'; });`);
  const r = await type('#user', 'new', { clear: true });
  await expect(back, r, { code: undefined, values: { user: 'oldnew' } });
  assert.match(r.result!.note, /holds more than that now/, r.message);
});

test('clear: Enter does not send a field that holds the old text again beside the new', async () => {
  const refill = (value: string) => `
    window.sent = [];
    const user = document.getElementById('user');
    document.getElementById('form').addEventListener('submit', (e) => { e.preventDefault(); sent.push(user.value); });
    user.addEventListener('input', () => { if (!user.value) user.value = '${value}'; });`;
  const form = (attrs: string) => `<form id="form"><input id="user" ${attrs}><button>Go</button></form>`;
  for (const [attrs, back, text, value] of [['value="1"', '1', '5', '15'], ['value="7"', '1', '5', '15'], ['value="old"', 'old', 'new', 'oldnew'], ['type="password" value="old"', 'old', 'new', 'oldnew']]) {
    for (const more of [{ submit: true }, { submit: true, slowly: true }, { slowly: true, enter: true }]) {
      const page = await open(form(attrs), refill(back));
      const r = await type('#user', 'enter' in more ? `${text}\n` : text, { clear: true, submit: 'submit' in more, slowly: 'slowly' in more });
      await expect(page, r, { code: 'INPUT_INTERRUPTED', message: /put text back.*Enter was not pressed/, values: { user: value } });
      assert.deepEqual(await h.eval(page, 'sent'), [], r.message);
      if (attrs.includes('password')) assert.doesNotMatch(r.message, /\bold/);
    }
  }
  // Nothing to type: Enter would send the old text.
  const none = await open(form('value="old"'), refill('old'));
  await expect(none, await type('#user', '', { clear: true, submit: true }), { code: 'INPUT_INTERRUPTED', message: /Enter was not pressed/, values: { user: 'old' } });
  assert.deepEqual(await h.eval(none, 'sent'), []);
  // Without Enter the text is in, and the result says so of a password field too.
  const pass = await open(form('type="password" value="old"'), refill('old'));
  const r = await type('#user', 'new', { clear: true });
  await expect(pass, r, { code: undefined, values: { user: 'oldnew' } });
  assert.match(r.result!.note, /holds more than that now/, r.message);
  // What the page put there may give way to the text: a zero, a mask, a format around it.
  for (const [attrs, script, text, value] of [
    ['value="0"', `user.addEventListener('input', () => { user.value = String(Number(user.value) || 0); });`, '5', '5'],
    ['value="0.00"', `user.addEventListener('input', () => { const d = user.value.replace(/\\D/g, '').replace(/^0+/, ''); user.value = d ? d + '.00' : '0.00'; });`, '100', '100.00'],
    ['value="same"', '', 'same', 'same'],
  ]) {
    const page = await open(form(attrs), `${refill('')} ${script}`);
    await expect(page, await type('#user', text, { clear: true, submit: true }), { code: undefined, values: { user: value } });
    assert.deepEqual(await h.eval(page, 'sent'), [value]);
  }
});

test('clear: a field that shows only its mask is empty', async () => {
  // The page handles Backspace itself, and what it leaves has no letter and no digit.
  for (const [value, empty] of [['__/__', '__/__'], ['$5', '$'], ['$', '$'], ['12/05', '__/__']]) {
    const page = await open(`<input id="user" value="${value}">`, `
      const user = document.getElementById('user');
      user.addEventListener('keydown', (e) => { if (e.key === 'Backspace') { e.preventDefault(); user.value = '${empty}'; } });
      user.addEventListener('beforeinput', (e) => { if (e.data) { e.preventDefault(); user.value = '${empty}' === '$' ? '$' + e.data : e.data; } });`);
    await expect(page, await type('#user', '12/05', { clear: true }), { code: undefined, values: { user: empty === '$' ? '$12/05' : '12/05' } });
  }
  // One that swallows the key and keeps a text is not, whatever the text is.
  const page = await open('<div id="user" contenteditable>\u{1f389}</div>', `document.getElementById('user').addEventListener('keydown', (e) => { if (e.key === 'Backspace') e.preventDefault(); });`);
  await expect(page, await type('#user', 'new', { clear: true }), { code: 'INPUT_INTERRUPTED', message: /could not confirm/, values: { user: '\u{1f389}' } });
});

test('clear: a take-over during it ends the input, and what the person types stays', async () => {
  const page = await open(FORM, `document.getElementById('user').value = 'old';`);
  const r = await heldAt(`method === 'Input.setIgnoreInputEvents' && params.ignore === false && globalThis.pressed`, 1, async () => {
    // Armed by the click's release: the next gate opening is the clearing key's.
    await h.eval(sw, `(() => { const send = chrome.debugger.sendCommand; chrome.debugger.sendCommand = (...a) => { if (a[1] === 'Runtime.evaluate' && /"clear"/.test(a[2].expression)) globalThis.pressed = true; return send.apply(chrome.debugger, a); }; })()`);
    return type('#user', 'new', { clear: true, submit: true });
  }, async () => {
    assert.equal((await h.humanAction(ext, 'takeover', space.spaceId)).ok, true);
    await h.eval(page, `document.getElementById('user').value = 'typed by the person'`);
  });
  try {
    await expect(page, r, { code: 'USER_IN_CONTROL', values: { user: 'typed by the person' } });
  } finally {
    await h.eval(sw, 'delete globalThis.pressed');
    await h.humanAction(ext, 'giveback', space.spaceId);
  }
});

test('Chrome stalls while it opens the gate for a typing step: it is made ready again, and typed once', async () => {
  for (const more of [{}, { slowly: true }, { clear: true }]) {
    const page = await open(FORM, `document.getElementById('user').value = ${JSON.stringify('clear' in more ? 'old' : '')};`);
    try {
      // After the click's release the gate opens once for the end of that burst, then for the first typing step.
      const r = await heldAt(`globalThis.gateLog?.length && method === 'Input.setIgnoreInputEvents' && params.ignore === false`, 2, async () => {
        await h.eval(sw, `(() => { const send = chrome.debugger.sendCommand; globalThis.gateLog = []; chrome.debugger.sendCommand = (...a) => {
          const what = a[1] === 'Input.setIgnoreInputEvents' ? (a[2].ignore ? 'close' : 'open') : a[1] === 'Input.insertText' || a[1] === 'Input.dispatchKeyEvent' ? 'type' : a[2]?.type === 'mouseReleased' ? 'release' : '';
          if (what && (gateLog.length || what === 'release')) gateLog.push(what);
          return send.apply(chrome.debugger, a);
        }; })()`);
        return type('#user', 'abc', more);
      }, () => sleep(1700));
      await expect(page, r, { code: undefined, values: { user: 'abc' } });
      // The stalled opening is closed again with nothing sent, and the next one lets the step out.
      const log = await h.eval<string[]>(sw, 'gateLog');
      assert.match(log.join(' '), /^release close open close open close open type close /, JSON.stringify(log));
      const keys = (await state(page)).seen.filter(([e]) => /^keydown /.test(e)).map(([e, count]) => `${e} ${count}`);
      assert.deepEqual(keys, 'slowly' in more ? Array(3).fill('keydown user 1') : 'clear' in more ? ['keydown user Backspace 1'] : [], 'each key once');
    } finally {
      await h.eval(sw, 'delete globalThis.gateLog');
    }
  }
});

/** Log the gate and the input from the next release of the mouse on (globalThis.gateLog). */
const LOG_GATE = `(() => { const send = chrome.debugger.sendCommand; globalThis.gateLog = []; chrome.debugger.sendCommand = (...a) => {
  const what = a[1] === 'Input.setIgnoreInputEvents' ? (a[2].ignore ? 'close' : 'open') : a[2]?.type === 'mouseReleased' ? 'release' : '';
  if (what && (gateLog.length || what === 'release')) gateLog.push(what);
  return send.apply(chrome.debugger, a);
}; })()`;
const DELETES = `document.getElementById('del').addEventListener('click', () => { document.getElementById('other').value = 'deleted'; });`;

test('Chrome stalls while it opens the gate and the page moves the focus meanwhile: nothing is typed', async () => {
  const opening = `method === 'Input.setIgnoreInputEvents' && params.ignore === false`;
  const stall = (page: string, move: string) => async () => { await h.eval(page, move); await sleep(1700); };
  // No target: the first step takes the focus as it is, and the second try must not take it anew.
  for (const [from, to] of [['user', 'pass'], ['pass', 'other']]) {
    for (const more of [{}, { slowly: true }, { clear: true }]) {
      const old = 'clear' in more ? 'old' : '';
      const page = await open(FORM, `for (const id of ['user', 'pass', 'other']) document.getElementById(id).value = '${old}'; document.getElementById('${from}').focus();`);
      const r = await heldAt(opening, 1, () => type(undefined, 'abc', more), stall(page, `document.getElementById('${to}').focus()`));
      await expect(page, r, { code: 'ELEMENT_NOT_ACTIONABLE', message: /focus is now on .*so nothing was typed/, values: { user: old, pass: old, other: old } });
    }
  }
  // From a field in a frame to one of the page around it.
  const page = await open(`<iframe id="f" src="${SITE}/frame.html?inside=stall${n}"></iframe><input id="pass" type="password">`);
  await A.call('browser_wait', { tabId: space.tabId, selector: '#inner', state: 'attached', timeoutMs: 15_000 });
  await h.eval(page, `(() => { const d = document.getElementById('f').contentDocument; d.body.innerHTML = '<input id="in">'; d.getElementById('in').focus(); })()`);
  let r = await heldAt(opening, 1, () => type(undefined, 'abc'), stall(page, `document.getElementById('pass').focus()`));
  await expect(page, r, { code: 'ELEMENT_NOT_ACTIONABLE', message: /nothing was typed/, values: { pass: '' } });
  assert.equal(await h.eval(page, `document.getElementById('f').contentDocument.getElementById('in').value`), '');
  // Only Enter.
  const form = await open(FORM, DELETES);
  try {
    r = await heldAt(`globalThis.gateLog?.length && ${opening}`, 2, async () => {
      await h.eval(sw, LOG_GATE);
      return type('#user', '', { submit: true });
    }, stall(form, `document.getElementById('del').focus()`));
  } finally {
    await h.eval(sw, 'delete globalThis.gateLog');
  }
  await expect(form, r, { code: 'ELEMENT_NOT_ACTIONABLE', message: /button "Delete", so Enter was not pressed/, values: { other: '' } });
});

test('only Enter, and the focus moves after the last check of the engine: it is not pressed', async () => {
  const page = await open(FORM, DELETES);
  try {
    // The gate closes after the release, and again when the burst with Enter begins.
    const r = await heldAt(`globalThis.gateLog?.length && method === 'Input.setIgnoreInputEvents' && params.ignore === true`, 2, async () => {
      await h.eval(sw, LOG_GATE);
      return type('#user', '', { submit: true });
    }, () => h.eval(page, `document.getElementById('del').focus()`));
    await expect(page, r, { code: 'ELEMENT_NOT_ACTIONABLE', message: /button "Delete", so Enter was not pressed/, values: { other: '' } });
  } finally {
    await h.eval(sw, 'delete globalThis.gateLog');
  }
});

/** An editor on an EditContext, as newer code editors are built: it keeps its text in `text`, and
 *  Enter in it adds a line. `first` runs in its textupdate listener. */
const EDITOR = (first = '') => `
  window.text = ''; window.enters = 0;
  const ed = document.getElementById('ed');
  ed.editContext = new EditContext();
  ed.editContext.addEventListener('textupdate', (e) => { text += e.text; ${first} });
  ed.addEventListener('beforeinput', (e) => { if (/Paragraph|LineBreak/.test(e.inputType)) { enters++; text += '\\n'; } });`;
const EDITORS = ['<div id="ed" tabindex="0" style="width:300px;height:80px"></div>', '<canvas id="ed" tabindex="0"></canvas>', '<div id="ed" contenteditable style="width:300px;height:80px"></div>'];

test('an editor on an EditContext takes the text, and Enter after it', async () => {
  for (const html of EDITORS) {
    for (const slowly of [false, true]) {
      const page = await open(html, EDITOR());
      let r = await type('#ed', 'hello', { slowly });
      const held = await h.eval(page, 'text');
      assert.deepEqual([r.code, held], [undefined, 'hello'], `${html}: ${r.message}`);
      if (!html.includes('contenteditable')) assert.equal(r.result!.note, undefined, r.message);
      r = await type('#ed', ' you', { slowly, submit: true });
      assert.deepEqual([r.code, await h.eval(page, '[text, enters]')], [undefined, ['hello you\n', 1]], `${html}: ${r.message}`);
    }
  }
});

test('an EditContext that does not tell of the text: no error that nothing was typed, but a note', async () => {
  for (const slowly of [false, true]) {
    const page = await open(EDITORS[0], EDITOR('e.stopImmediatePropagation();'));
    const r = await type('#ed', 'hello', { slowly, submit: true });
    assert.deepEqual([r.code, await h.eval(page, '[text, enters]')], [undefined, ['hello\n', 1]], r.message);
    assert.match(r.result!.note, /went in is not known.*check the page/, r.message);
  }
});

test('text for a field whose focus moves to an EditContext as it goes out: the error does not say that nothing was typed', async () => {
  for (const from of ['user', 'pass']) {
    const page = await open(FORM + EDITORS[0], EDITOR());
    const r = await heldAt(INSERT, 1, () => type(`#${from}`, 'secret', { submit: true }), () => h.eval(page, `ed.focus()`));
    await expect(page, r, { code: 'INPUT_INTERRUPTED', message: /moved the focus as the text came.*may be in another field\. Check the page/, values: { user: '', pass: '', other: '' } });
    assert.doesNotMatch(r.message, /nothing was typed|secret/i);
    assert.equal(await h.eval(page, 'enters'), 0, 'no Enter');
    // As keys, it is turned away.
    const keys = await open(FORM + EDITORS[0], EDITOR());
    const k = await heldAt(KEY, 1, () => type(`#${from}`, 'secret', { slowly: true }), () => h.eval(keys, `ed.focus()`));
    assert.deepEqual([k.code, await h.eval(keys, 'text')], ['ELEMENT_NOT_ACTIONABLE', ''], k.message);
  }
  // The other way round: text that began in the editor stays there.
  const page = await open(FORM + EDITORS[0], EDITOR(`if (text.length === 3) setTimeout(() => document.getElementById('pass').focus());`));
  const r = await type('#ed', 'abcdef', { slowly: true });
  await expect(page, r, { code: 'INPUT_INTERRUPTED', message: /3 of 6 characters/, values: { user: '', pass: '', other: '' } });
  assert.equal(await h.eval(page, 'text'), 'abc');
});

test('keys for a canvas do not follow the focus into a frame, but do within their document', async () => {
  for (const site of [SITE, REMOTE_SITE]) {
    for (const field of ['<input id="in">', '<input id="in" type="password">']) {
      const src = `${site}/frame.html?canvas=${++n}`;
      const page = await open(`<canvas id="grid" tabindex="0"></canvas><iframe id="f" src="${src}"></iframe>`, `
        window.keys = '';
        document.getElementById('grid').addEventListener('keydown', (e) => { keys += e.key; if (keys.length === 3) setTimeout(() => document.getElementById('f').contentWindow.postMessage('focus', '*')); });`);
      await A.call('browser_wait', { tabId: space.tabId, selector: '#inner', state: 'attached', timeoutMs: 15_000 });
      const frameId = (await A.call('browser_frames', { tabId: space.tabId })).frames.find((f: { url: string }) => f.url === src).frameId;
      const inFrame = (expression: string) => A.call('browser_evaluate', { tabId: space.tabId, frameId, expression }).then((r: { value: any }) => r.value);
      await inFrame(`document.body.innerHTML = ${JSON.stringify(field)}; addEventListener('message', () => document.getElementById('in').focus()); 1`);
      const r = await type('#grid', 'abcdefghij', { slowly: true, submit: true });
      const got = await inFrame(`[document.getElementById('in').value, document.activeElement.id]`);
      assert.deepEqual([r.code, got], ['INPUT_INTERRUPTED', ['', 'in']], `${site} ${field}: ${r.message}`);
      assert.match(r.message, /went to the page as key presses only.*so the rest was not typed/, r.message);
      assert.match(await h.eval(page, 'keys'), /^abc/);
    }
  }
  // A grid that opens its cell editor at the first key.
  const page = await open(`<canvas id="grid" tabindex="0"></canvas>${FORM}`, `document.getElementById('grid').addEventListener('keydown', () => document.getElementById('other').focus());`);
  await expect(page, await type('#grid', 'abc', { slowly: true }), { code: undefined, values: { other: 'abc', pass: '' } });
});

test('text for a canvas does not go into the field that had the caret before', async () => {
  const grid = `<div id="dlg" tabindex="-1"><canvas id="grid" tabindex="0"></canvas>${FORM}<div id="ed" contenteditable>old</div><div id="host"></div></div>`;
  const values = { user: 'old', pass: 'old', ed: 'old' };
  const fields = {
    user: `user.focus()`, pass: `pass.focus()`, 'pass, selected': `pass.select()`, ed: `ed.focus()`, 'ed, selected': `ed.focus(); getSelection().selectAllChildren(ed)`,
    'a closed shadow root': `inner.focus()`, 'a closed shadow root, selected': `inner.select()`,
  };
  for (const [name, focus] of Object.entries(fields)) {
    // With the canvas as the target, and with no target after the page dropped the focus or gave it
    // to what is around the field.
    const around = [[undefined, 'dlg.focus()'], [undefined, 'document.documentElement.tabIndex = -1; document.documentElement.focus()']];
    for (const [target, then] of [['#grid', ''], [undefined, 'document.activeElement.blur()'], ...around]) {
      const page = await open(grid, `user.value = pass.value = 'old';
        const root = host.attachShadow({ mode: 'closed' }); root.innerHTML = '<input type="password" value="old">'; window.inner = root.firstChild; ${focus}; ${then}`);
      const r = await type(target, 'secret');
      await expect(page, r, { code: 'ELEMENT_NOT_ACTIONABLE', message: /Nothing was typed/, values });
      assert.equal(await h.eval(page, 'inner.value'), 'old', `${name}: ${r.message}`);
    }
  }
  // A page that leads the text into a password field as it comes: no success.
  const page = await open(`<div id="cells" tabindex="0">cells</div>${FORM}`, `cells.addEventListener('beforeinput', () => pass.focus())`);
  const r = await type('#cells', 'secret');
  await expect(page, r, { code: 'INPUT_INTERRUPTED', message: /may be in another field/, values: { user: '' } });
  // An element that is editable by its style alone holds the caret itself.
  const styled = await open('<p id="p" tabindex="0" style="-webkit-user-modify: read-write">a</p>');
  assert.equal((await type('#p', 'bc')).code, undefined);
  assert.match(await h.eval(styled, 'p.innerText'), /bc/);
});

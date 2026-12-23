// browser_type on fields that typed text does not fill: refused before the click, with what to use
// instead. What typing fills, also through labels and with slowly, still works.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, REMOTE_SITE, SITE, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let tabId: number;

const js = (expression: string, frameId?: string) => A.call('browser_evaluate', { tabId, expression, ...(frameId ? { frameId } : {}) }).then((r) => r.value);
const type = (target: string, text: string, more = {}) => A.call('browser_type', { tabId, target, text, ...more });
const refused = (kind: string, use: RegExp) => (e: Error & { code?: string }) => {
  assert.equal(e.code, 'ELEMENT_NOT_ACTIONABLE', e.message);
  assert.match(e.message, /Typing does not fill /);
  assert.ok(e.message.includes(` (${kind}). Use `), e.message);
  assert.match(e.message, use);
  assert.match(e.message, /Nothing was clicked or typed\.$/);
  return true;
};
/** Replaces the document; every event a click or typing causes is logged. */
const SET = (html: string) => `(() => {
  document.body.innerHTML = '<form>' + ${JSON.stringify(html)} + '</form>';
  window.log = [];
  for (const type of ['mousedown', 'click', 'focusin', 'keydown', 'input', 'change', 'submit']) document.forms[0].addEventListener(type, (e) => { log.push(type); if (type === 'submit') e.preventDefault(); });
  return true;
})()`;
const page = async (html: string) => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/frame.html` });
  await js(SET(html));
};
const SIZES = '<option>Small</option><option>Medium</option><option>Large</option>';

before(async () => {
  await h.start();
  A = await h.agent('type-refused');
  ({ tabId } = await A.call('spaces_create', { name: 'type', url: `${SITE}/frame.html` }));
});
after(() => h.stop());

test('a field that takes no text is refused before the click', async () => {
  for (const kind of ['date', 'time', 'datetime-local', 'month', 'week', 'color', 'range']) {
    await page(`<input id="f" type="${kind}">`);
    const was = await js('f.value');
    let message = '';
    await assert.rejects(type('#f', '2026-01-15', { clear: true, submit: true }), (e: Error) => { message = e.message; return refused(kind, /browser_evaluate/)(e); });
    assert.deepEqual(await js('[f.value, log.join()]'), [was, ''], kind);
    // What the error says to do works, with its example.
    const example = /a value like "([^"]+)"/.exec(message)![1];
    await js(`Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value').set.call(f, ${JSON.stringify(example)}); 1`);
    assert.equal(await js('f.value'), example);
  }
  for (const [html, kind, use] of [
    ['<input id="f" type="checkbox">', 'checkbox', /browser_click/],
    ['<input id="f" type="radio">', 'radio', /browser_click/],
    ['<button id="f" type="button" role="switch">on</button>', 'switch', /browser_click/],
    ['<input id="f" type="submit">', 'submit', /browser_click/],
    ['<input id="f" type="file">', 'file', /browser_upload/],
    [`<select id="f">${SIZES}</select>`, 'select', /browser_select/],
    [`<select id="f" size="3">${SIZES}</select>`, 'select', /browser_select/],
  ] as const) {
    await page(html);
    await assert.rejects(type('#f', 'Medium'), refused(kind, use));
    assert.deepEqual(await js('[!!f.checked, log.join()]'), [false, ''], html);
  }
  // Keys do not reach these either.
  await page('<input id="f" type="checkbox"><input id="r" type="range">');
  await assert.rejects(type('#f', 'x', { slowly: true }), refused('checkbox', /browser_click/));
  await assert.rejects(type('#r', '55', { slowly: true }), refused('range', /browser_evaluate/));
  assert.equal(await js('log.join()'), '');
});

test('a label counts as its control, unless it holds a field of its own', async () => {
  await page('<label id="lab"><input type="hidden"><input id="f" type="checkbox"> <span id="word">Agree</span></label><label id="day" for="d">Day</label><input id="d" type="date">');
  for (const target of ['#lab', '#word', 'text=Agree']) await assert.rejects(type(target, 'x'), refused('checkbox', /browser_click/), target);
  await assert.rejects(type('#day', '2026-01-15'), refused('date', /browser_evaluate/));
  assert.deepEqual(await js('[f.checked, d.value, log.join()]'), [false, '', '']);
  // "Other: ____": the text field in the label of a radio is typed into, itself or by a wrapper.
  await page('<label id="lab"><input id="f" type="radio"> Other <span id="wrap"><input id="other"></span></label>');
  assert.equal((await type('#other', 'abc')).value, 'abc');
  assert.equal((await type('#wrap', 'def', { clear: true })).value, 'def');
});

test('inside iframes and by @ref: refused there too', async () => {
  for (const src of [`${SITE}/frame.html?in`, `${REMOTE_SITE}/frame.html?in`]) {
    await page(`<iframe id="outer" src="${src}" style="width:500px;height:300px"></iframe>`);
    await A.call('browser_wait', { tabId, selector: '#inner', state: 'attached', timeoutMs: 15_000 });
    const frame = (await A.call('browser_frames', { tabId })).frames.find((f: { url: string }) => f.url === src).frameId;
    await js(SET('<input id="f" type="date" aria-label="Day">'), frame);
    const ref = /- Date "Day" (@\d+)/.exec(await A.call('browser_snapshot', { tabId, scope: 'full_page' }))![1];
    for (const target of ['#f', ref]) await assert.rejects(type(target, '2026-01-15'), refused('date', /browser_evaluate/), src);
    assert.equal(await js('log.join()', frame), '', src);
  }
});

test('what typing fills still works', async () => {
  for (const [kind, text] of [['text', 'abc'], ['search', 'abc'], ['email', 'a@b.co'], ['url', 'http://a.b'], ['tel', '123'], ['number', '42']]) {
    await page(`<input id="f" type="${kind}">`);
    for (const slowly of [false, true]) assert.equal((await type('#f', text, { slowly, clear: true })).value, text, kind);
  }
  // Key presses do fill these (a list: a dropdown opens a native menu). The wide field gets the click after its last part, which focuses
  // the first one; 02 02 is the same day in every order.
  await page(`<input id="d" type="date" style="width:600px"><select id="s" size="3">${SIZES}</select>`);
  assert.match((await type('#d', '02022026', { slowly: true })).value, /-02-02$/);
  await type('#d', '', { clear: true });
  assert.equal(await js('d.value'), '');
  await type('#s', 'Large', { slowly: true });
  assert.equal(await js('s.value'), 'Large');
  // A role that only sounds like one of the refused types, and a button, may open a field that takes the text.
  for (const b of ['<input id="b" type="button" value="Find">', '<div id="b" role="time" tabindex="0">09:30</div>']) {
    await page(`${b}<input id="q">`);
    await js(`b.addEventListener('click', () => q.focus()); 1`);
    assert.equal((await type('#b', 'abc')).value, 'abc', b);
  }
});

// A snapshot lists the parts of a date field (month, day, year) as elements of their own, so
// agents type into them. They take key presses only; plain text was turned away as "read-only or full".
test('the parts of a date or time field take text without slowly', async () => {
  const parts = async () => {
    const snap: string = await A.call('browser_snapshot', { tabId, scope: 'full_page' });
    return (name: string) => new RegExp(`spinbutton "[^"]*${name}[^"]*" (@\\d+)`, 'i').exec(snap)?.[1] ?? assert.fail(`no ${name} in ${snap}`);
  };
  for (const src of [null, `${REMOTE_SITE}/frame.html?in`]) {
    const html = '<label>Start <input id="d" type="date"></label> <label>At <input id="t" type="time"></label>';
    let frame: string | undefined;
    if (src) {
      await page(`<iframe id="outer" src="${src}" style="width:500px;height:300px"></iframe>`);
      await A.call('browser_wait', { tabId, selector: '#inner', state: 'attached', timeoutMs: 15_000 });
      frame = (await A.call('browser_frames', { tabId })).frames.find((f: { url: string }) => f.url === src).frameId;
      await js(SET(html), frame);
    } else await page(html);
    let at = await parts();
    // One part at a time, in any order.
    await type(at('year'), '2027');
    assert.equal((await type(at('month'), '03')).partShows, '03');
    assert.equal((await type(at('day'), '14')).value, '2027-03-14');
    assert.equal(await js('d.value', frame), '2027-03-14');
    // Over a value that is there, with and without clear.
    await type(at('day'), '21', { clear: true });
    assert.equal(await js('d.value', frame), '2027-03-21');
    await type(at('month'), '11');
    assert.equal(await js('d.value', frame), '2027-11-21');
    await type(at('hour'), '09');
    await type(at('minute'), '45');
    if (/spinbutton "[^"]*AM/.test(await A.call('browser_snapshot', { tabId, scope: 'full_page' }))) await type(at('AM/PM'), 'AM');
    assert.equal(await js('t.value', frame), '09:45');
  }
});

test('a part of a date field: what it does not take is an error, and Enter waits for the text', async () => {
  const part = async (attrs: string, script = '', label = 'Start') => {
    await page(`<label>${label} <input id="d" type="date" ${attrs}></label><input id="o"><button>Go</button>`);
    if (script) await js(`${script}; 1`);
    const snap: string = await A.call('browser_snapshot', { tabId, scope: 'full_page' });
    return (name: string) => new RegExp(`spinbutton "[^"]*${name}[^"]*" (@\\d+)`).exec(snap)?.[1] ?? assert.fail(`no ${name} in ${snap}`);
  };
  const state = () => js(`[d.value, o.value, log.includes('submit')].join('|')`);
  const fails = (code: string, says: RegExp) => (e: Error & { code?: string }) => { assert.equal(e.code, code, e.message); assert.match(e.message, says); return true; };
  const notTaken = fails('INPUT_INTERRUPTED', /one part of a date field and took none of the text: type its digits.*Check the page/);

  let at = await part('');
  await assert.rejects(type(at('Day'), 'Monday', { submit: true }), notTaken);
  assert.equal(await state(), '||false');
  // A value that stays as it was is not a success.
  at = await part('value="2027-03-14"');
  await assert.rejects(type(at('Day'), 'Monday', { submit: true }), notTaken);
  assert.equal(await state(), '2027-03-14||false');
  assert.equal((await type(at('Day'), '14')).partShows, '14');
  assert.equal((await type(at('Day'), '15', { submit: true })).value, '2027-03-15');
  assert.equal(await state(), '2027-03-15||true');
  at = await part('value="2027-03-14" readonly');
  await assert.rejects(type(at('Day'), '15'), notTaken);

  // Partly filled, the field has no value: clear works on the part all the same.
  at = await part('');
  await type(at('Month'), '03');
  const typed = await type(at('Day'), '14');
  assert.deepEqual([typed.partShows, typed.value, typed.note], ['14', '', undefined]);
  assert.equal((await type(at('Day'), '15', { clear: true })).partShows, '15');
  assert.doesNotMatch((await type(at('Day'), '', { clear: true })).partShows, /\d/);

  // A whole date typed into one part goes on in the parts after it: no Enter on what came of it.
  at = await part('value="2027-03-14"');
  await assert.rejects(type(at('Month'), '2028-11-05', { submit: true }), fails('INPUT_INTERRUPTED', /the part does not show that text, so Enter was not pressed/));
  assert.match(await state(), /\|\|false$/);
  // A line break is an Enter: refused before the click.
  at = await part('value="2027-03-14"');
  await assert.rejects(type(at('Day'), '15\n'), fails('BAD_REQUEST', /Nothing was clicked or typed/));
  assert.equal(await state(), '2027-03-14||false');
  // A part that cannot be read back (the page took the field away) gets no Enter.
  at = await part('value="2027-03-14"', `d.addEventListener('input', () => { d.type = 'text'; d.focus(); })`);
  await assert.rejects(type(at('Day'), '15', { submit: true }), fails('INPUT_INTERRUPTED', /Enter was not pressed/));
  assert.match(await state(), /false$/);
  // The month of a month field shows its name.
  await page('<label>Start <input id="d" type="month" value="2027-01"></label><input id="o"><button>Go</button>');
  const month = /spinbutton "[^"]*Month[^"]*" (@\d+)/.exec(await A.call('browser_snapshot', { tabId, scope: 'full_page' }))?.[1] ?? assert.fail('no month');
  assert.equal((await type(month, '03', { submit: true })).value, '2027-03');
  assert.match(await state(), /true$/);

  // The page moves the focus: on the click nothing is typed elsewhere, after the text Enter is not pressed.
  at = await part('', `d.addEventListener('focusin', () => setTimeout(() => o.focus(), 0))`);
  await assert.rejects(type(at('Day'), '15', { submit: true }), fails('ELEMENT_NOT_ACTIONABLE', /nothing was typed/));
  assert.equal(await state(), '||false');
  at = await part('', `d.addEventListener('keyup', () => o.focus())`);
  await assert.rejects(type(at('Year'), '2', { submit: true }), fails('INPUT_INTERRUPTED', /Enter was not pressed/));
  assert.equal(await state(), '||false');

  at = await part('', '', 'Security code');
  assert.equal('partShows' in (await type(at('Day'), '14')), false);
});

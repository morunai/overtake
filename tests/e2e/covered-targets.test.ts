// Targets in view but under something: a sticky header or a cookie bar (the page is scrolled so
// that the target is in the middle, once), and links wrapped over two lines (the click goes to a
// line). What stays covered is refused, and nothing covered ever gets the click.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, REMOTE_SITE, SITE, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let tabId: number;

const code = (e: unknown) => (e as { code?: string }).code;
const js = (expression: string, frameId?: string) => A.call('browser_evaluate', { tabId, expression, ...(frameId ? { frameId } : {}) }).then((r) => r.value);
const click = (target: string, more = {}) => A.call('browser_click', { tabId, target, ...more });
const covered = (by: RegExp) => (e: Error) => code(e) === 'ELEMENT_NOT_ACTIONABLE' && /covered by/.test(e.message) && by.test(e.message);

/** Replaces the document; every real press and click is logged with the id of what got it. */
const SET = (html: string) => `(() => {
  document.body.style.cssText = 'margin:0;font:16px/20px monospace';
  document.body.innerHTML = ${JSON.stringify(html)};
  window.log = [];
  // What the page has at the middle of an element, the Overtake overlay aside.
  window.middle = (e) => { const r = e.getBoundingClientRect(); return document.elementsFromPoint(r.x + r.width / 2, r.y + r.height / 2).find((x) => x.localName !== 'overtake-overlay').id; };
  for (const type of ['mousedown', 'click']) addEventListener(type, (e) => { if (e.isTrusted) log.push(type + ' ' + (e.target.id || e.target.localName)); }, { capture: true });
  return true;
})()`;
const page = async (html: string) => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/frame.html` });
  await js(SET(html));
};
const HEADER = '<div id="hd" style="position:sticky;top:0;height:80px;background:#fc0;z-index:9">header</div>';
const FOOTER = '<div id="ck" style="position:fixed;left:0;right:0;bottom:0;height:120px;background:#0cf;z-index:9">cookies</div>';
const GAP = '<div style="height:3000px"></div>';
/** 20 characters a line at most: the link takes two lines, and its middle is outside both. */
const WRAPPED = '<div style="width:200px"><span>xxxxxxxxxxxxxxx</span> <a id="link" href="#x">one two</a></div>';

before(async () => {
  await h.start();
  A = await h.agent('covered-targets');
  ({ tabId } = await A.call('spaces_create', { name: 'covered', url: `${SITE}/frame.html` }));
});
after(() => h.stop());

test('a target under a sticky header or a fixed bar is scrolled to the middle and gets the click', async () => {
  const body = `${HEADER}${GAP}<button id="go">Go</button> <input id="field"><select id="pick"><option>a</option><option>b</option></select>${GAP}${FOOTER}`;
  for (const [what, scroll] of [
    ['under the header', 'scrollTo(0, go.getBoundingClientRect().top + scrollY - 20)'],
    ['under the bar', 'scrollTo(0, go.getBoundingClientRect().bottom + scrollY - innerHeight + 20)'],
    ['on a page that scrolls smoothly', `scrollTo(0, go.getBoundingClientRect().top + scrollY - 20); document.documentElement.style.scrollBehavior = 'smooth'`],
  ]) {
    const put = `(() => { document.documentElement.style.scrollBehavior = ''; ${scroll}; return middle(go); })()`;
    await page(body);
    assert.match(await js(put), /^(hd|ck)$/, what);
    await click('#go');
    assert.equal(await js('log.join()'), 'mousedown go,click go', what);
    await js(put);
    assert.equal((await A.call('browser_type', { tabId, target: '#field', text: 'abc' })).value, 'abc', what);
    await js(put);
    assert.deepEqual((await A.call('browser_select', { tabId, target: '#pick', values: 'b' })).selected, [{ value: 'b', label: 'b' }], what);
  }
});

test('a target that stays covered is refused, and force still clicks as before', async () => {
  await page(`${GAP}<button id="go">Go</button>${GAP}<div id="veil" style="position:fixed;inset:0;background:#0008">wait</div>`);
  const t0 = Date.now();
  await assert.rejects(click('#go'), covered(/div#veil/));
  assert.ok(Date.now() - t0 < 3000, 'one more look, not a wait');
  await assert.rejects(A.call('browser_type', { tabId, target: '#go', text: 'x' }), covered(/div#veil/));
  assert.equal(await js('log.join()'), '');
  await click('#go', { force: true });
  assert.equal(await js('log.join()'), 'mousedown veil,click veil');
});

test('a target that keeps moving after the scroll gets no click', async () => {
  await page(`${HEADER}${GAP}<button id="go">Go</button>${GAP}`);
  await js(`(() => {
    scrollTo(0, go.getBoundingClientRect().top + scrollY - 20);
    go.style.position = 'relative';
    let n = 0;
    setTimeout(() => addEventListener('scroll', () => setInterval(() => { go.style.left = (n = (n + 1) % 200) + 'px'; }, 5), { once: true }), 100);
    return new Promise((r) => setTimeout(r, 200));
  })()`);
  await assert.rejects(click('#go'), (e: Error) => code(e) === 'ELEMENT_NOT_ACTIONABLE' && /keeps moving/.test(e.message));
  assert.equal(await js('log.join()'), '');
});

test('a wrapped link is clicked on a line of it that is on top', async () => {
  await page(`${WRAPPED}<p id="p">text</p>`);
  assert.equal(await js('link.getClientRects().length'), 2);
  assert.notEqual(await js('middle(link)'), 'link', 'its middle is outside both lines');
  const first = await click('#link');
  assert.equal(await js('log.join()'), 'mousedown link,click link');
  // The first line covered: the second one gets it.
  await js(`(() => { const r = link.getClientRects()[0]; log.length = 0; const d = document.createElement('div'); d.id = 'lid'; d.style.cssText = 'position:fixed;background:red;left:' + r.x + 'px;top:' + r.y + 'px;width:' + r.width + 'px;height:' + r.height + 'px'; document.body.append(d); return 1; })()`);
  const second = await click('#link');
  assert.ok(second.at.y > first.at.y + 10, JSON.stringify([first.at, second.at]));
  assert.equal(await js('log.join()'), 'mousedown link,click link');
  // Both covered.
  await js(`lid.style.inset = '0'; lid.style.width = lid.style.height = 'auto'; log.length = 0`);
  await assert.rejects(click('#link'), covered(/div#lid/));
  assert.equal(await js('log.join()'), '');

  // Three lines with the first under a header: the middle of the box is on the link, and the
  // click must still not go to the first line.
  await page(`<div style="width:100px"><a id="link" href="#x">aaaaaaaaa bbbbbbbbb ccccccccc</a></div><div id="lid" style="position:fixed;left:0;top:0;width:300px;height:19px;background:red"></div>`);
  await click('#link');
  assert.equal(await js('log.join()'), 'mousedown link,click link');
});

test('a link or another control in the text of a wrapped label is not clicked in place of the label', async () => {
  // The first line of the label is covered; its second line is a link of its own.
  await page(`<div style="width:200px"><span>xxxxxxxxxxxxxxx</span> <label id="lab">yes <a id="terms" href="#t">terms</a><input type="checkbox" hidden></label></div>
    <div id="lid" style="position:fixed;left:140px;top:0;width:300px;height:19px;background:red"></div>`);
  await assert.rejects(click('#lab'), covered(/./));
  assert.equal(await js('log.join()'), '');
  // The same with other controls there.
  for (const attrs of ['role="radio"', 'role="tab"', 'role="menuitem"', 'role="option"', 'contenteditable']) {
    await page(`<div style="width:200px"><span>xxxxxxxxxxxxxxx</span> <label id="lab">yes <span id="terms" tabindex="0" ${attrs}>terms</span></label></div>
      <div id="lid" style="position:fixed;left:140px;top:0;width:300px;height:19px;background:red"></div>`);
    await assert.rejects(click('#lab'), covered(/./), attrs);
    assert.equal(await js('log.join()'), '', attrs);
  }
  // The link in the middle of three lines, the other two covered: neither the link nor a cover.
  const lid = (y: number) => `<div id="lid${y}" style="position:fixed;left:0;top:${y}px;width:300px;height:19px;background:red"></div>`;
  await page(`<div style="width:100px"><label id="lab">aaaaaaaaa <a id="terms" href="#t">bbbbbbbbb</a> ccccccccc<input type="checkbox" hidden></label></div>${lid(0)}${lid(41)}`);
  assert.equal(await js('middle(lab)'), 'terms');
  await assert.rejects(click('#lab'), covered(/div#lid0/));
  assert.equal(await js('log.join()'), '');
  // With the last line free, the label is clicked there.
  await js('lid41.remove()');
  await click('#lab');
  assert.equal(await js('log.slice(0, 2).join()'), 'mousedown lab,click lab');
});

test('inside iframes: a bar of the page over the frame, and wrapped links, checked at each level', async () => {
  for (const [what, src] of [['same origin', `${SITE}/frame.html?in`], ['cross-site', `${REMOTE_SITE}/frame.html?in`]]) {
    await page(`${GAP}<iframe id="f" src="${src}" style="margin-left:30px;width:500px;height:400px;border:5px solid;transform:scale(.9)"></iframe>${GAP}${FOOTER}`);
    await A.call('browser_wait', { tabId, selector: '#inner', state: 'attached', timeoutMs: 15_000 });
    const frame = (await A.call('browser_frames', { tabId })).frames.find((f: { url: string }) => f.url === src).frameId;
    await js(SET(`<div style="height:100px"></div><button id="go">Go</button>${WRAPPED}`), frame);
    // The button in the frame is under the bar of the page.
    const put = 'scrollTo(0, f.getBoundingClientRect().top + scrollY + 150 - innerHeight); 1';
    await js(put);
    await click('#go');
    assert.equal(await js('log.join()', frame), 'mousedown go,click go', what);
    await js(put);
    assert.equal(await js('link.getClientRects().length', frame), 2);
    await click('#link');
    assert.equal(await js('log.slice(2).join()', frame), 'mousedown link,click link', what);
    const ref = /link "one two" (@\d+)/.exec(await A.call('browser_snapshot', { tabId, scope: 'full_page' }))![1];
    await js(put);
    await click(ref);
    assert.equal(await js('log.slice(4).join()', frame), 'mousedown link,click link', `${what}, by ref`);
    assert.equal(await js('log.join()'), '', what);
    // The page covers the whole frame.
    await js(`ck.style.height = '100%'; 1`);
    for (const target of ['#go', '#link', ref]) await assert.rejects(click(target), covered(/div#ck/), what);
    assert.equal(await js('log.length', frame), 6, what);
    assert.equal(await js('log.join()'), '', what);
  }
});

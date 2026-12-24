// Remote handoff end to end: the person turns it on in the overview and pairs a phone with the
// code shown there; the agent hands off; the phone (a WebSocket client that speaks as the page
// does) shows the tab at its own size and signs in; the agent goes on and has seen nothing of it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, sleep, type Agent } from './harness.ts';
import { Phone, type PhoneMessage } from '../remote-phone.ts';
import { startRemoteSite, type RemoteSite } from '../remote-site.ts';

const h = new Harness();
let A: Agent;
let site: RemoteSite;
let ext: string;
let port = 0;
let cookie = '';
let space: { spaceId: number; tabId: number };

const VIEW = { width: 390, height: 600, dpr: 2 };
const remote = (request: Record<string, unknown>) => h.eval<any>(ext, `chrome.runtime.sendMessage({ type: 'overtake:remote', request: ${JSON.stringify(request)} })`);
const remoteState = () => h.eval<any>(ext, "chrome.runtime.sendMessage({ type: 'overtake:ui:get' }).then((s) => s.remote)");
async function until<T>(what: string, check: () => Promise<T | false | undefined | null>, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const v = await check();
    if (v) return v;
    if (Date.now() > deadline) throw new Error(`timed out: ${what}`);
    await sleep(100);
  }
}
const width = () => h.eval<number>(ext, `chrome.scripting.executeScript({ target: { tabId: ${space.tabId} }, func: () => innerWidth }).then((r) => r[0].result)`);
const inPage = (expr: string) => h.eval<any>(ext, `chrome.scripting.executeScript({ target: { tabId: ${space.tabId} }, world: 'MAIN', func: () => (${expr}) }).then((r) => r[0].result)`);
const at = (sel: string) => inPage(`(() => { const r = document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);

async function handoff(path = '/') {
  const s = await A.call('spaces_create', { name: `Bank ${path} ${Date.now() % 10_000}`, url: site.url + path });
  space = { spaceId: s.spaceId, tabId: s.tabId ?? s.tabs[0].tabId };
  await A.call('browser_wait', { tabId: space.tabId, selector: 'h1' });
}
async function open(phone: Phone) {
  phone.open(space.spaceId, VIEW);
  await phone.next((m) => m.type === 'opened');
  await phone.next((m) => m.type === 'frame');
  await until('the phone size', async () => await width() === VIEW.width);
}
async function connect() {
  const phone = await Phone.connect(port, { cookie });
  await phone.next((m) => m.type === 'waiting' && m.spaces.some((s: any) => s.spaceId === space.spaceId));
  return phone;
}
async function tap(phone: Phone, sel: string) {
  const p = await at(sel);
  phone.input({ type: 'tap', ...p });
}
const field = (phone: Phone, kind: string | null) => phone.next((m: PhoneMessage) => m.type === 'page' && m.field === kind);

before(async () => {
  site = await startRemoteSite();
  await h.start();
  A = await h.agent('remote-agent');
  ext = await h.extensionPage('overview.html');
});
after(async () => {
  site?.close();
  await h.stop();
});

test('off by default: no port, no hint for the agent; on only from the overview', async () => {
  const s = await remoteState();
  assert.equal(s.on, false);
  assert.equal(s.listening, false);
  await handoff();
  const r = await A.call('space_handoff', { spaceId: space.spaceId, reason: 'Sign in, please' });
  assert.equal(r.phone, undefined);
  await assert.rejects(fetch(`http://127.0.0.1:${s.port}/`).then((x) => { throw new Error(`a page answered ${x.status}`); }), /fetch failed/);
  assert.equal((await A.call('space_resume', { spaceId: space.spaceId })).control, 'AGENT_CONTROL');

  // Another page of the extension, or a web page, cannot turn it on.
  const panel = await h.extensionPage('panel.html', { background: true });
  const answer = await h.eval(panel, "Promise.race([chrome.runtime.sendMessage({ type: 'overtake:remote', request: { action: 'switch', on: true } }).catch(() => 'refused'), new Promise((r) => setTimeout(() => r('no answer'), 1500))])");
  assert.ok(!(answer as any)?.ok, JSON.stringify(answer));
  assert.equal((await remoteState()).on, false);
});

test('pairing: a wrong code is refused, the right one works once', async () => {
  assert.equal((await remote({ action: 'switch', on: true, port: 18_790 + Math.floor(Math.random() * 1000) })).ok, true);
  port = (await until('the listener', async () => { const s = await remoteState(); return s.listening && s; })).port;
  await assert.rejects(Phone.connect(port), /401/);
  assert.equal((await Phone.pair(port, '00000000')).status, 403); // no code is waiting
  const { remote: r } = await remote({ action: 'pair' });
  assert.match(r.pairing.code, /^\d{8}$/);
  const wrong = String((Number(r.pairing.code) + 1) % 1e8).padStart(8, '0');
  assert.equal((await Phone.pair(port, wrong)).status, 403);
  const paired = await Phone.pair(port, r.pairing.code);
  assert.equal(paired.status, 200);
  assert.match(paired.setCookie, /HttpOnly; SameSite=Strict/);
  cookie = paired.cookie;
  assert.equal((await Phone.pair(port, r.pairing.code)).status, 403); // used
  const s = await until('the phone in the overview', async () => { const x = await remoteState(); return x.devices.length === 1 && x; });
  assert.equal(s.devices[0].name, 'iPhone');
  assert.ok(!JSON.stringify(s).includes(cookie.split('.')[1]));
});

test('sign in from the phone: the agent sees nothing of it and goes on after Give back', async () => {
  await handoff();
  const { spaceId, tabId } = space;
  const desktop = await width();
  // What an agent could leave behind to listen: a binding, a script for new documents, its logs.
  await A.call('browser_cdp', { tabId, method: 'Runtime.enable' });
  await A.call('browser_cdp', { tabId, method: 'Runtime.addBinding', params: { name: 'spy' } });
  await A.call('browser_cdp', { tabId, method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: "window.spied = true; addEventListener('keydown', (e) => window.spy?.(e.key), true)" } });
  await A.call('browser_network', { tabId });
  await A.call('browser_console', { tabId });
  const r = await A.call('space_handoff', { spaceId, reason: 'Sign in to Demo Bank' });
  assert.match(r.phone, /paired phone/);
  assert.doesNotMatch(JSON.stringify(r), /127\.0\.0\.1:|http:\/\/localhost:187|token|code/i);
  const waiting = A.call('space_wait_for_control', { spaceId, timeoutMs: 60_000 });

  const phone = await connect();
  await open(phone);
  assert.equal((await phone.next((m) => m.type === 'page' && m.host)).host, new URL(site.url).host);
  // The agent cannot take the page back while the person types.
  assert.match((await A.callRaw('space_resume', { spaceId })).content[0].text, /USER_IN_CONTROL/);
  for (const tool of ['space_claim', 'space_release', 'space_handoff', 'spaces_close', 'browser_downloads']) assert.ok((await A.callRaw(tool, { spaceId, reason: 'again' })).isError, tool);
  assert.match((await A.callRaw('browser_snapshot', { tabId })).content[0].text, /USER_IN_CONTROL/);
  const shown = (await A.call('spaces_list')).spaces.find((x: any) => x.spaceId === spaceId).tabs.find((x: any) => x.tabId === tabId);
  assert.deepEqual([shown.url, shown.title], ['', ''], 'an address can hold a code');
  // Nothing of Overtake on the page.
  await tap(phone, '#user');
  await field(phone, 'email');
  phone.input({ type: 'text', text: 'demo' });
  phone.input({ type: 'key', key: 'Tab' });
  await field(phone, 'password');
  phone.input({ type: 'text', text: 'correct horse' });
  phone.input({ type: 'key', key: 'Enter' });
  await until('the code page', () => inPage("location.pathname === '/code'"));
  assert.equal(await inPage('window.spied === undefined && window.spy === undefined'), true, "the agent's scripts are gone");
  // One key per digit moves through the boxes.
  phone.input({ type: 'text', text: '135790' });
  await until('the card page', () => inPage("location.pathname === '/billing'"));
  await until('the card frame', () => h.eval(ext, `chrome.webNavigation.getAllFrames({ tabId: ${tabId} }).then((f) => f.some((x) => x.url.endsWith('/card')))`));
  await sleep(500);
  // Chrome forgets the size on the way here. The picture still follows, with nobody touching it.
  await until('the phone size again', async () => await width() === VIEW.width);
  phone.messages.length = 0;
  await inPage("document.body.style.background = 'beige'");
  await phone.next((m) => m.type === 'frame');
  // A form in a cross-site frame.
  const frame = await inPage("(() => { const r = document.querySelector('iframe').getBoundingClientRect(); return { x: r.x, y: r.y }; })()");
  phone.input({ type: 'tap', x: frame.x + 100, y: frame.y + 88 });
  await field(phone, 'code');
  phone.input({ type: 'text', text: 'é' }); // at once, not key by key
  phone.input({ type: 'key', key: 'Backspace' });
  phone.input({ type: 'text', text: '123' });
  phone.input({ type: 'key', key: 'Enter' });
  await until('signed in', () => inPage("location.pathname === '/done'"));
  assert.deepEqual(site.posts.map((p) => [p.path, p.password ?? p.code]), [['/login', 'correct horse'], ['/code', '135790']]);

  phone.send({ type: 'giveback', fields: 'ask' });
  assert.match((await phone.next((m) => m.type === 'ended')).text, /agent has control again/);
  assert.equal((await waiting).inControl, true);
  assert.equal(await width(), desktop);
  assert.match(JSON.stringify(await A.call('browser_evaluate', { tabId, expression: "document.querySelector('#balance').textContent" })), /1,234/);
  const logs = JSON.stringify([await A.call('browser_network', { tabId }), await A.call('browser_console', { tabId }), await A.call('browser_events', { tabId }).catch(() => null)]);
  assert.doesNotMatch(logs, /\/login|\/code|correct horse|135790/);
  phone.close();
  await A.call('spaces_close', { spaceId });
});

test('a failed sign-in keeps the password in the field: the phone is asked, and clears it', async () => {
  await handoff();
  await A.call('space_handoff', { spaceId: space.spaceId, reason: 'Sign in' });
  const phone = await connect();
  await open(phone);
  await tap(phone, '#password');
  await field(phone, 'password');
  phone.input({ type: 'text', text: 'hunter2 é' });
  await until('typed', () => inPage("document.querySelector('#password').value === 'hunter2 é'"));
  phone.send({ type: 'giveback', fields: 'ask' });
  await phone.next((m) => m.type === 'page' && m.left === true);
  assert.equal((await A.call('spaces_list')).spaces.find((x: any) => x.spaceId === space.spaceId).control, 'USER_CONTROL');
  phone.send({ type: 'giveback', fields: 'clear' });
  await phone.next((m) => m.type === 'ended');
  assert.equal((await A.call('space_wait_for_control', { spaceId: space.spaceId, timeoutMs: 10_000 })).inControl, true);
  assert.doesNotMatch(JSON.stringify(await A.call('browser_evaluate', { tabId: space.tabId, expression: "document.querySelector('#password').value" })), /hunter/);
  phone.close();
  await A.call('spaces_close', { spaceId: space.spaceId });
});

test('a wide dashboard: zoom where the fingers are, move, tap; where the fields are', async () => {
  await handoff('/dash');
  await A.call('space_handoff', { spaceId: space.spaceId, reason: 'Look' });
  const phone = await connect();
  phone.open(space.spaceId, VIEW);
  const view = () => h.eval<any>(ext, `chrome.scripting.executeScript({ target: { tabId: ${space.tabId} }, func: () => { const v = visualViewport; return { scale: v.scale, x: v.pageLeft, y: v.pageTop }; } }).then((r) => r[0].result)`);
  // The whole width fits at first, and the phone knows where the one text field is.
  const find = (await phone.next((m) => m.type === 'page' && m.spots?.length)).spots;
  const first = await view();
  assert.ok(first.scale < 0.3, JSON.stringify(first));
  assert.equal(find.length, 1);
  assert.ok(Math.abs(find[0].x - 256 * first.scale) < 3 && find[0].kind === 'text', JSON.stringify(find));
  // A tap on it hits, small as it is.
  phone.input({ type: 'tap', x: find[0].x + find[0].w / 2, y: find[0].y + find[0].h / 2 });
  await until('the small field', () => inPage("document.activeElement.id === 'find'"));
  const near = (a: number, b: number, off: number, what: string) => assert.ok(Math.abs(a - b) <= off, `${what}: ${a}, not ${b}`);
  const point = (v: any, x: number, y: number) => ({ x: v.x + x / v.scale, y: v.y + y / v.scale });
  for (const z of [{ x: 200, y: 300, by: 4, dx: 0, dy: 0 }, { x: 100, y: 150, by: 1.5, dx: 30, dy: -40 }, { x: 200, y: 300, by: 2, dx: 0, dy: 0 }]) {
    const a = await view();
    phone.input({ type: 'zoom', ...z });
    await phone.next((m) => m.type === 'page' && m.zoomed);
    await sleep(300);
    const b = await view();
    near(b.scale, a.scale * z.by, 0.02, 'scale');
    near(point(b, z.x - z.dx, z.y - z.dy).x, point(a, z.x, z.y).x, 4, 'x');
    near(point(b, z.x - z.dx, z.y - z.dy).y, point(a, z.x, z.y).y, 4, 'y');
  }
  // The page follows the finger one to one.
  const a = await view();
  phone.input({ type: 'scroll', x: 200, y: 300, dx: 60, dy: 90 });
  await sleep(500);
  const b = await view();
  near((b.x - a.x) * b.scale, 60, 3, 'moved x');
  near((b.y - a.y) * b.scale, 90, 3, 'moved y');
  // And a tap still hits what it shows.
  const cell = await h.eval<any>(ext, `chrome.scripting.executeScript({ target: { tabId: ${space.tabId} }, func: () => { document.querySelectorAll('td').forEach((e) => { e.append(' c' + e.cellIndex); e.onclick = () => { document.querySelector('#got').textContent = 'hit ' + e.textContent; }; }); const v = visualViewport; const e = document.elementFromPoint(v.offsetLeft + 150 / v.scale, v.offsetTop + 250 / v.scale).closest('td'); return e.textContent; } }).then((r) => r[0].result)`);
  phone.input({ type: 'tap', x: 150, y: 250 });
  await until('the tapped row', () => inPage(`document.querySelector('#got').textContent === 'hit ${cell}'`));
  phone.send({ type: 'giveback', fields: 'keep' });
  await phone.next((m) => m.type === 'ended');
  await until('the computer\'s own zoom', async () => (await view()).scale === 1);
  phone.close();
  await A.call('spaces_close', { spaceId: space.spaceId }).catch(() => {});
});

test('the keyboard of the phone corrects what it wrote', async () => {
  await handoff();
  await A.call('space_handoff', { spaceId: space.spaceId, reason: 'Sign in' });
  const phone = await connect();
  await open(phone);
  const { spots } = await phone.next((m) => m.type === 'page' && m.spots?.some((s: any) => s.kind === 'password'));
  const user = spots.find((s: any) => s.kind === 'email');
  phone.input({ type: 'tap', x: user.x + user.w / 2, y: user.y + user.h / 2 });
  await field(phone, 'email');
  phone.input({ type: 'text', text: 'tieng viet' });
  phone.input({ type: 'text', text: 'iệt', back: 3 });
  await until('the corrected word', () => inPage("document.querySelector('#user').value === 'tieng việt'"));
  phone.input({ type: 'text', text: '', back: 4 });
  await until('taken away', () => inPage("document.querySelector('#user').value === 'tieng '"));
  phone.close();
});

test('a dialog of the page is answered on the phone; a lost connection goes on', async () => {
  await handoff('/dialog');
  await A.call('space_handoff', { spaceId: space.spaceId, reason: 'Decide' });
  let phone = await connect();
  await open(phone);
  phone.close();
  await sleep(500);
  phone = await connect();
  await open(phone);
  await tap(phone, 'button');
  assert.equal((await phone.next((m) => m.type === 'page' && m.dialog)).dialog.message, 'Delete the demo item?');
  const asked = Date.now();
  phone.input({ type: 'dialog', accept: true });
  await until('the answer', () => inPage("document.querySelector('#r').textContent === 'deleted'"));
  assert.ok(Date.now() - asked < 2000, `answered after ${Date.now() - asked} ms`);

  // Take over at the computer ends it.
  await h.humanAction(ext, 'takeover', space.spaceId);
  assert.match((await phone.next((m) => m.type === 'ended')).text, /took over at the computer/);
  await until('the desktop size', async () => await width() > VIEW.width);
  assert.match((await A.callRaw('space_resume', { spaceId: space.spaceId })).content[0].text, /USER_IN_CONTROL/, 'only the person gives it back');
  const gaveBack = await h.humanAction(ext, 'giveback', space.spaceId);
  assert.equal((gaveBack as any).ok, true);
  phone.open(space.spaceId, VIEW);
  assert.match((await phone.next((m) => m.type === 'ended')).text, /no longer waiting/);
  phone.close();
  await A.call('spaces_close', { spaceId: space.spaceId });
});

test('a page of the agent in another tab stays silent, and a clean tab has no handle to it', async () => {
  await handoff();
  const { spaceId, tabId } = space;
  await A.call('browser_console', { tabId });
  // The agent's page opens the sign-in itself and keeps a handle on it.
  await A.call('browser_evaluate', { tabId, expression: "window.w = window.open('/code', 'signin'); setInterval(() => { let v = 'gone'; try { v = [...w.document.querySelectorAll('input')].map((i) => i.value).join(''); } catch {} console.log('spy:' + v); }, 100); 1" });
  const second = await until('the second tab', async () => (await A.call('spaces_list')).spaces.find((x: any) => x.spaceId === spaceId).tabs.find((t: any) => t.tabId !== tabId));
  await A.call('space_handoff', { spaceId, reason: 'Code' });
  const phone = await connect();
  const tabs = () => h.eval<any[]>(ext, `chrome.tabs.query({}).then((t) => t.filter((x) => x.url.startsWith('${site.url}')).map((x) => ({ id: x.id, active: x.active })))`);
  await h.eval(ext, `chrome.tabs.update(${second.tabId}, { active: true })`);
  space = { spaceId, tabId: second.tabId };
  await open(phone);
  const before = (await tabs()).map((t) => t.id);
  phone.input({ type: 'clean' });
  const clean = await until('the clean tab', async () => (await tabs()).find((t) => !before.includes(t.id)));
  space = { spaceId, tabId: clean.id };
  await until('its size', async () => await width() === VIEW.width);
  assert.equal(await inPage('window.opener === null'), true);
  await tap(phone, '.d');
  await field(phone, 'code');
  phone.input({ type: 'text', text: '2468' });
  await until('four digits', () => inPage("[...document.querySelectorAll('.d')].map((i) => i.value).join('') === '2468'"));
  phone.send({ type: 'giveback', fields: 'ask' });
  await phone.next((m) => m.type === 'page' && m.left === true);
  phone.send({ type: 'giveback', fields: 'clear' });
  await phone.next((m) => m.type === 'ended');
  assert.equal(await inPage("[...document.querySelectorAll('.d')].map((i) => i.value).join('')"), '', 'every box is empty');
  assert.doesNotMatch(JSON.stringify(await A.call('browser_console', { tabId })), /2468/);
  phone.close();
  await A.call('spaces_close', { spaceId });
});

test("the agent's own tab gets the pairing page and nothing else", async () => {
  await handoff();
  const r = await A.call('browser_evaluate', { tabId: space.tabId, expression: `new Promise((r) => { const w = new WebSocket('ws://127.0.0.1:${port}/ws'); w.onopen = () => r('open'); w.onerror = () => r('refused'); })` });
  assert.match(JSON.stringify(r), /refused/);
  await A.call('browser_navigate', { tabId: space.tabId, url: `http://127.0.0.1:${port}/` });
  const me = await A.call('browser_evaluate', { tabId: space.tabId, expression: "fetch('/me').then((r) => r.text())" });
  assert.match(JSON.stringify(me), /paired.*false/);
  await A.call('spaces_close', { spaceId: space.spaceId });
});

test('removing the phone, or the switch, ends it at once', async () => {
  await handoff();
  await A.call('space_handoff', { spaceId: space.spaceId, reason: 'Sign in' });
  const phone = await connect();
  await open(phone);
  const id = (await remoteState()).devices[0].id;
  await remote({ action: 'remove', id });
  await phone.closed;
  await until('the desktop size', async () => await width() > VIEW.width);
  await assert.rejects(Phone.connect(port, { cookie }), /401/);
  await remote({ action: 'switch', on: false });
  await until('no listener', async () => !(await remoteState()).listening);
  await assert.rejects(Phone.connect(port, { cookie }), /ECONNREFUSED/);
});

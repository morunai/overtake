import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { runInNewContext } from 'node:vm';
import type { BrokerClient } from '../../mcp/broker-client.ts';
import { Engine, FIND_ELEMENT, isTelemetry } from '../../mcp/engine.ts';
import { matchesDownload } from '../../extension/src/background/download-close.ts';

test('telemetry recognizes collectors on shared hosts and first-party endpoints', () => {
  for (const url of [
    'https://play.google.com/log?format=json', 'https://www.google-analytics.com/g/collect',
    'https://region1.google-analytics.com', 'https://analytics.google.com/g/collect?v=2&tid=G-1', 'https://www.googletagmanager.com/gtm.js',
    'https://stats.g.doubleclick.net', 'https://o123.ingest.sentry.io/api/4/envelope/', 'https://o123.ingest.sentry.io/foo',
    'https://o123.ingest.us.sentry.io/api/4/envelope/?sentry_version=7',
    'https://sentry.io/api/9/store/', 'https://api.segment.io/v1/t', 'https://cdn.segment.com',
    'https://api.mixpanel.com', 'https://api-js.mixpanel.com/track', 'https://api.amplitude.com',
    'https://api2.amplitude.com/2/httpapi', 'https://browser-intake-datadoghq.com/api/v2/rum',
    'https://rum.browser-intake-datadoghq.eu', 'https://browser-intake-us3.datadoghq.com',
    'https://in.hotjar.com/api/v2/client', 'https://vars.hotjar.com/box.html', 'https://static.hotjar.io', 'https://y.clarity.ms/collect',
    'http://127.0.0.1:8765/api/1/envelope/?sentry_key=k&sentry_version=7', 'https://app.test/errors/api/2/store/?sentry_key=k',
    'https://app.test/g/collect?v=2', 'https://app.test/g/collect?tid=G-1',
  ]) assert.ok(isTelemetry(url), url);
  for (const url of [
    'https://play.google.com/store/apps', 'https://play.google.com/login', 'https://www.google.com/search',
    'https://api.example.com/v1/tasks', 'http://127.0.0.1:8765/api/data', 'not a URL',
    'https://fakegoogle-analytics.com', 'https://google-analytics.com.example.com', 'https://sentry.io/issues',
    'https://app.datadoghq.eu', 'https://app.test/g/collect?v=20', 'https://app.test/api/orders/store/',
    // The products' own web apps, and an app API on Sentry's path without its key.
    'https://analytics.google.com/analytics/app/data/v2/save', 'https://insights.hotjar.com/api/v2/sites/1',
    'https://www.hotjar.com/pricing', 'https://shop.example/api/2/store/', 'http://127.0.0.1:8765/api/1/envelope/',
    'https://sentry.io/api/0/organizations/acme/issues/',
  ]) assert.equal(isTelemetry(url), false, url);
});

function button(innerText: string, aria = '', visible = true, localName = 'button') {
  return { localName, innerText, getAttribute: (key: string) => key === 'aria-label' ? aria : null, contains: (_o: unknown) => false, checkVisibility: () => visible };
}

function finder(...pages: ReturnType<typeof button>[][]) {
  const docs = pages.map((buttons) => {
    const doc = { querySelectorAll: () => buttons };
    for (const e of buttons) Object.assign(e, { ownerDocument: doc });
    return doc;
  });
  const find = runInNewContext('(' + FIND_ELEMENT + ')', { document: docs[0] });
  return (sel: string, probe = false, kind = 'text') => find(sel, kind, probe, docs);
}

test('loose text prefers one whole label at the current visibility tier', () => {
  const longer = button('New folder');
  const whole = button(' New ');
  const hidden = button('New', '', false);
  const find = finder([longer, whole, hidden]);
  assert.equal(find(' NEW '), whole);
  assert.equal(find('"new"').count, 0);
  assert.equal(find('"New"'), whole);
  assert.equal(find('button', false, 'css').count, 2);
  assert.equal(finder([longer, whole, button('NEW')])('new').count, 3);
  assert.equal(finder([longer], [whole])('new'), longer);
  assert.equal(finder([hidden], [longer], [whole])('new'), whole);
  assert.equal(finder([button('New folder', '', false), hidden])('new'), hidden);
  const icon = button('', ' New \n item ');
  assert.equal(finder([button('New item details'), icon])('new item'), icon);
});

test('loose text takes an ancestor named exactly that, unless it holds other matches too', () => {
  const nest = (outer: ReturnType<typeof button>, ...inner: ReturnType<typeof button>[]) => {
    for (const e of inner) Object.assign(e, { parentElement: outer });
    outer.contains = (o: unknown) => o === outer || inner.some((i) => i === o || i.contains(o));
    return [outer, ...inner];
  };
  const named = button('New document', 'New');
  assert.equal(finder([...nest(named, button('New document')), button('New folder')])('new'), named);
  const section = button('New folder New file', 'New');
  assert.equal(finder(nest(section, button('New folder'), button('New file')))('new').count, 2);
  // Through wrappers to the nearest control, and only a control: not a landmark around it.
  const wrapper = button('New document', '', true, 'div');
  const deep = button('New document', 'New');
  assert.equal(finder([...nest(deep, wrapper), ...nest(wrapper, button('New document')).slice(1), button('New folder')])('new'), deep);
  const main = button('Upload files', 'Files', true, 'main');
  assert.equal(finder([...nest(main, button('Upload files')), button('Shared files', '', true, 'a')])('files').count, 2);
  const other = button('New doc', 'Other');
  const region = button('New doc', 'New', true, 'div');
  assert.equal(finder([...nest(other, region), ...nest(region, button('New doc')).slice(1), button('New folder')])('new').count, 2, 'the control decides, not a named box inside it');
});

test('a field matched by its value is named by it; a numeric value is no name', () => {
  const submit = Object.assign(button('', '', true, 'input'), { type: 'submit', value: 'File' });
  assert.equal(finder([submit])('"File"'), submit);
  assert.equal(finder([submit])('"File"', true).m, 'File');
  const item = Object.assign(button('Step one'), { value: 3 });
  assert.equal(finder([item])('step'), item);
  assert.equal(finder([item])('3').count, 0);
});

test('only a button-like input is named by its value: no checkbox "on", password or token', () => {
  const box = Object.assign(button('', '', true, 'input'), { type: 'checkbox', value: 'on' });
  assert.equal(finder([box, button('Continue')])('on').count, 2, 'a checkbox value is not a whole label');
  const password = Object.assign(button('', '', true, 'input'), { type: 'password', value: 'hunter2' });
  const token = Object.assign(button('', '', false, 'input'), { type: 'hidden', value: 'csrf-123' });
  assert.equal(finder([password])('#password', true, 'css').m, null);
  assert.equal(finder([token])('input', true, 'css').m, null);
  const reset = Object.assign(button('', '', true, 'input'), { type: 'RESET', value: 'Clear' });
  assert.equal(finder([reset])('input', true, 'css').m, 'Clear');
});

test('waits count all matches and describe the one an action would pick', () => {
  const find = finder([button('New folder'), button(' New \n item ')], [button('New')]);
  assert.equal(find('new', true).m, 'New folder');
  assert.equal(find('new item', true).m, 'New item');
  const r = finder([button('New folder'), button('', ' NEW '), button('New', '', false)])('new', true);
  assert.equal(r.n, 3);
  assert.equal(r.vis, 2);
  assert.equal(r.m, 'NEW');
  assert.equal(finder([button('x'.repeat(81))])('button', true, 'css').m, 'x'.repeat(79) + '…');
  assert.equal(finder([button('')])('button', true, 'css').m, null);
  // As an action picks: frames together when the top has no visible match, then hidden ones.
  assert.equal(finder([button('New', '', false)], [button('New folder')], [button('New')])('new', true).m, 'New');
  const hidden = finder([button('New folder', '', false)], [button('New', '', false)])('new', true);
  assert.deepEqual([hidden.n, hidden.vis, hidden.m], [2, 0, 'New']);
});

test('modal checks report the last newly visible dialog once and ignore a new document', async () => {
  const doc = { querySelectorAll: () => dialogs, getElementById: () => ({ textContent: ' Move   to trash? ' }), defaultView: null };
  const box = { ownerDocument: doc, getBoundingClientRect: () => ({ width: 10, height: 10 }) };
  const buttons = ['Hidden', 'Cancel', 'Move', 'A', 'B', 'C'.repeat(41), 'D'].map((s) => ({ ...box, ...button(s, '', s !== 'Hidden') }));
  const dialog = {
    ...box, getRootNode: () => doc, checkVisibility: () => true, getAttribute: (key: string) => key === 'aria-labelledby' ? 'title' : null,
    querySelectorAll: () => buttons,
  };
  let open = false;
  const other = { ...dialog, getAttribute: (key: string) => key === 'aria-label' ? 'Other' : null };
  // The new dialog was there before, at opacity 0: not open yet.
  const faded = (o?: { opacityProperty?: boolean }) => open || !o?.opacityProperty;
  const dialogs = [{ ...other, checkVisibility: () => open }, { ...dialog, checkVisibility: faded }, other];
  const page = { window: {}, document: doc };
  const client = Object.assign(new EventEmitter(), {
    async request(_op: string, args: { params: { expression: string } }) {
      return { result: { value: structuredClone(runInNewContext(args.params.expression, page)) } };
    },
  });
  const engine = new Engine(client as unknown as BrokerClient);
  const token = await engine.markModals(1);
  assert.ok(token);
  open = true;
  assert.deepEqual(await engine.openedModal(1, token), { name: 'Move to trash?', buttons: ['Cancel', 'Move', 'A', 'B', 'C'.repeat(39) + '…'] });
  assert.equal(await engine.openedModal(1, (await engine.markModals(1))!), undefined);
  const old = await engine.markModals(1);
  page.window = {};
  assert.equal(await engine.openedModal(1, old!), undefined);
  // One that opens a moment after the action counts until the settle time has passed.
  open = false;
  let late = await engine.markModals(1);
  setTimeout(() => { open = true; }, 20);
  assert.equal((await engine.openedModal(1, late!, Date.now() + 200))?.name, 'Move to trash?');
  open = false;
  late = await engine.markModals(1);
  setTimeout(() => { open = true; }, 20);
  assert.equal(await engine.openedModal(1, late!), undefined, 'no settle time: checked once');
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(await engine.openedModal(1, late!), undefined, 'and the mark is gone');
});

test('a modal in an open shadow root is found and named from its own tree', async () => {
  let open = false;
  const shadow: { querySelectorAll: (css: string) => unknown[]; getElementById: (id: string) => unknown } = {
    querySelectorAll: (css) => css === '*' ? [] : [dialog],
    getElementById: (id) => id === 'title' ? { textContent: 'Pick a color' } : null,
  };
  const doc = { querySelectorAll: (css: string) => css === '*' ? [{ shadowRoot: shadow }] : [], getElementById: () => null, defaultView: null };
  const box = { ownerDocument: doc, getBoundingClientRect: () => ({ width: 10, height: 10 }) };
  const dialog = {
    ...box, getRootNode: () => shadow, checkVisibility: () => open,
    getAttribute: (key: string) => key === 'aria-labelledby' ? 'title' : null,
    querySelectorAll: () => [{ ...box, ...button('Apply') }],
  };
  const page = { window: {}, document: doc };
  const client = Object.assign(new EventEmitter(), {
    async request(_op: string, args: { params: { expression: string } }) {
      return { result: { value: structuredClone(runInNewContext(args.params.expression, page)) } };
    },
  });
  const engine = new Engine(client as unknown as BrokerClient);
  const token = await engine.markModals(1);
  open = true;
  assert.deepEqual(await engine.openedModal(1, token!), { name: 'Pick a color', buttons: ['Apply'] });
});

test('a modal and its buttons are named by aria-labelledby before aria-label', async () => {
  let open = false;
  const texts: Record<string, string> = { title: 'Delete account?', yes: 'Delete it' };
  const doc: Record<string, unknown> = { querySelectorAll: (css: string) => css === '*' ? [] : [dialog], getElementById: (id: string) => id in texts ? { textContent: texts[id] } : null, defaultView: null };
  const box = { ownerDocument: doc, getBoundingClientRect: () => ({ width: 10, height: 10 }), getRootNode: () => doc, checkVisibility: () => true };
  const attrs = (a: Record<string, string>) => (key: string) => a[key] ?? null;
  const dialog = {
    ...box, checkVisibility: () => open, getAttribute: attrs({ 'aria-label': 'Confirmation', 'aria-labelledby': 'title' }),
    querySelectorAll: () => [
      { ...box, innerText: 'Yes', getAttribute: attrs({ 'aria-label': 'Confirm', 'aria-labelledby': 'yes' }) },
      { ...box, innerText: 'No', getAttribute: attrs({ 'aria-label': 'Keep account', 'aria-labelledby': 'missing' }) },
    ],
  };
  const page = { window: {}, document: doc };
  const client = Object.assign(new EventEmitter(), {
    async request(_op: string, args: { params: { expression: string } }) {
      return { result: { value: structuredClone(runInNewContext(args.params.expression, page)) } };
    },
  });
  const engine = new Engine(client as unknown as BrokerClient);
  const token = await engine.markModals(1);
  open = true;
  assert.deepEqual(await engine.openedModal(1, token!), { name: 'Delete account?', buttons: ['Delete it', 'Keep account'] });
});

test('the ten request limit applies after filtering and report ids survive', async () => {
  const client = new EventEmitter();
  const engine = new Engine(client as BrokerClient);
  const urls = ['https://api.segment.io/v1/t', ...Array.from({ length: 12 }, (_, i) => 'https://app.test/' + i), 'https://app.test/api/1/store/?sentry_key=k'];
  urls.forEach((url, i) => client.emit('event', {
    type: 'cdp', tabId: 1, method: 'Network.requestWillBeSent', params: { requestId: String(i), request: { method: 'GET', url } },
  }));
  const { requests, telemetry } = await engine.requestsSince(1, 0, 0, true);
  assert.equal(telemetry, 2);
  assert.deepEqual(requests.map((r) => r.url), urls.slice(1, 11));
  assert.equal(requests[0].requestId, '1');
});

test('a download can precede the tab close or arrive just after it', () => {
  const d = { url: 'https://example.com/export', finalUrl: 'https://cdn.example.com/file.csv', at: 20_000 };
  for (const url of [d.url, d.finalUrl]) {
    assert.ok(matchesDownload(url, 30_000, d));
    assert.ok(matchesDownload(url, 17_000, d));
    assert.equal(matchesDownload(url, 30_001, d), false);
    assert.equal(matchesDownload(url, 16_999, d), false);
  }
  assert.equal(matchesDownload(d.url + '?other', d.at, d), false);
  assert.equal(matchesDownload('', d.at, { ...d, finalUrl: '' }), false);
});

test('a close after downloadWillBegin gets a hint until the extension supplies a better reason', async () => {
  const client = Object.assign(new EventEmitter(), { request: async () => ({ spaces: [] }) });
  const engine = new Engine(client as unknown as BrokerClient);
  client.emit('event', { type: 'cdp', tabId: 1, method: 'Page.downloadWillBegin', params: {} });
  client.emit('event', { type: 'tab-closed', tabId: 1, spaceId: 2 });
  await assert.rejects(engine.spaceOf(1), /just started a download; use browser_downloads/);
  client.emit('event', { type: 'tab-closed', tabId: 1, spaceId: 2, reason: 'Closed itself after a download.' });
  await assert.rejects(engine.spaceOf(1), /Closed itself after a download\. Tab 1 is gone/);
});

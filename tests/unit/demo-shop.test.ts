// The Fernway demo shop: its bugs reproduce over plain HTTP, and each can be switched off.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { startShop } from '../../demo/shop/server.mjs';

process.env.FERNWAY_QUIET = '1';
let server: Server;
let base: string;
before(async () => {
  server = await startShop(0, '127.0.0.1');
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});
after(() => server.close());

/** A browser-ish client: keeps cookies, does not follow redirects. */
function client() {
  const jar = new Map<string, string>();
  const go = async (path: string, init: RequestInit & { json?: unknown; form?: Record<string, string> } = {}) => {
    const headers: Record<string, string> = { cookie: [...jar].map(([k, v]) => `${k}=${v}`).join('; ') };
    let body: string | undefined;
    if (init.json !== undefined) { headers['content-type'] = 'application/json'; body = JSON.stringify(init.json); }
    if (init.form) { headers['content-type'] = 'application/x-www-form-urlencoded'; body = new URLSearchParams(init.form).toString(); }
    const r = await fetch(base + path, { method: init.method ?? (body !== undefined ? 'POST' : 'GET'), headers, body, redirect: 'manual' });
    for (const c of r.headers.getSetCookie()) { const [kv] = c.split(';'); const i = kv.indexOf('='); jar.set(kv.slice(0, i), kv.slice(i + 1)); }
    return r;
  };
  const formKey = async (slug = 'ceramic-mugs') => /name="form_key" value="([^"]+)"/.exec(await (await go(`/p/${slug}`)).text())![1];
  const add = async (key: string, slug = 'ceramic-mugs', qty = '1') => go('/api/cart/add', { json: { form_key: key, slug, qty, color: 'Moss' } });
  const cart = async () => (await go('/api/cart')).json();
  const bugs = (on: string[]) => go('/bugs', { form: Object.fromEntries(on.map((b) => [b, 'on'])) });
  return { go, jar, formKey, add, cart, bugs };
}

test('pages render and the static files load', async () => {
  const c = client();
  for (const p of ['/', '/c/kitchen', '/p/dutch-oven', '/search?q=mug', '/cart', '/bugs', '/account/login', '/help/shipping', '/admin/logs']) {
    const r = await c.go(p);
    assert.equal(r.status, 200, p);
  }
  assert.match(await (await c.go('/search?q=salt %26 pepper')).text(), /Salt &amp; Pepper Mills/);
  assert.equal((await c.go('/static/style.css')).status, 200);
  assert.equal((await c.go('/static/../server.mjs')).status, 404);
});

test('SHOP-12: a stale form key makes add to cart fail with a 500 and a TypeError in the log', async () => {
  const c = client();
  const key = await c.formKey();
  const ok = await (await c.add(key)).json();
  assert.equal(ok.count, 1);
  assert.deepEqual(ok.sections, { cart: { count: 1 } }, 'the plugin adds the cart section');
  assert.equal((await c.go('/account/login', { form: { email: 'demo@fernway.test', password: 'demo1234' } })).status, 302);
  const broken = await c.add(key);
  assert.equal(broken.status, 500);
  assert.match(await broken.text(), /Error log record #\d+/);
  const log = (await (await c.go('/api/logs')).json()).entries;
  assert.ok(log.some((e: { level: string; message: string }) => e.level === 'WARNING' && e.message === 'Invalid form key: replaced (signed in)'), JSON.stringify(log));
  const crit = log.find((e: { level: string }) => e.level === 'CRITICAL');
  assert.equal(crit.message, 'TypeError: CartAddPlugin.afterExecute(): Argument #2 ($result) must be of type JsonResult, RedirectResult given');
  assert.match(crit.stack, /app\/plugins\/cart-add\.mjs:\d+/);
  assert.doesNotMatch(crit.stack, /\/Users\/|file:/, 'paths are relative to the shop');

  // Fixed: the notice comes back as JSON and nothing is logged as critical.
  await c.bugs(['SHOP-31', 'SHOP-44', 'SHOP-57']);
  await c.go('/admin/logs/clear', { form: {} });
  await c.go('/bugs/expire', { form: {} });
  await c.go('/'); // any request replaces the expired key
  const fixed = await (await c.add(await c.formKey().then(() => key))).json();
  assert.equal(fixed.messages[0].text, 'Your session has expired. Reload the page and try again.');
  assert.equal((await c.cart()).count, 1);
  const after = (await (await c.go('/api/logs')).json()).entries;
  assert.ok(after.every((e: { level: string }) => e.level !== 'CRITICAL'));
});

test('an expired form key is logged as expired', async () => {
  const c = client();
  await c.bugs([]);
  const key = await c.formKey();
  await c.go('/bugs/expire', { form: {} });
  await c.go('/');
  await c.add(key);
  const w = (await (await c.go('/api/logs')).json()).entries.find((e: { level: string }) => e.level === 'WARNING');
  assert.equal(w.message, 'Invalid form key: expired');
  assert.equal(w.context.ttlMinutes, 20);
});

test('SHOP-31: the coupon discount grows with each quantity change, unless fixed', async () => {
  for (const on of [true, false]) {
    const c = client();
    if (!on) await c.bugs(['SHOP-12', 'SHOP-44', 'SHOP-57']);
    const key = await c.formKey('dutch-oven');
    await c.add(key, 'dutch-oven');
    const applied = await (await c.go('/api/coupon', { json: { code: 'welcome10' } })).json();
    assert.equal(applied.discount, 1490);
    const lineKey = applied.lines[0].key;
    await c.go('/api/cart/update', { json: { key: lineKey, qty: 2 } });
    const after = await (await c.go('/api/cart/update', { json: { key: lineKey, qty: 1 } })).json();
    assert.equal(after.discount, on ? 1490 + 2980 + 1490 : 1490, on ? 'bug on' : 'bug off');
  }
});

test('SHOP-44: a ZIP code with a leading zero breaks the shipping quote, unless fixed', async () => {
  const c = client();
  await c.add(await c.formKey());
  assert.equal((await c.go('/api/shipping?zip=94107')).status, 200);
  const broken = await c.go('/api/shipping?zip=02134');
  assert.equal(broken.status, 500);
  const crit = (await (await c.go('/api/logs')).json()).entries.find((e: { level: string }) => e.level === 'CRITICAL');
  assert.equal(crit.message, 'RangeError: ZIP code must have 5 digits, got "2134"');
  assert.match(crit.stack, /app\/services\/shipping\.mjs/);
  await c.bugs([]);
  const ok = await (await c.go('/api/shipping?zip=02134')).json();
  assert.equal(ok.zone, 'Northeast');
});

test('checkout places an order with the test card and empties the cart', async () => {
  const c = client();
  await c.bugs([]);
  await c.add(await c.formKey('brass-lamp'), 'brass-lamp');
  const order = { email: 'a@b.test', first: 'Alex', last: 'Morgan', address: '1 Main St', city: 'Boston', state: 'MA', zip: '02134', shipping: 'standard' };
  assert.equal((await c.go('/api/orders', { json: { ...order, card: '4000 0000 0000 0002' } })).status, 402, 'declined card');
  const r = await c.go('/api/orders', { json: { ...order, card: '4242 4242 4242 4242' } });
  assert.equal(r.status, 201);
  const { url } = await r.json();
  assert.match(await (await c.go(url)).text(), /Thank you, Alex!/);
  assert.equal((await c.cart()).count, 0);
});

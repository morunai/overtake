// The Fernway demo shop: its bugs reproduce over plain HTTP, and each can be switched off.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { Server } from 'node:http';
import { startShop } from '../../demo/shop/server.mjs';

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
  for (const p of ['/', '/c/kitchen', '/p/dutch-oven', '/search?q=mug', '/cart', '/bugs', '/account/login', '/help/shipping']) {
    const r = await c.go(p);
    assert.equal(r.status, 200, p);
  }
  assert.match(await (await c.go('/search?q=salt %26 pepper')).text(), /Salt &amp; Pepper Mills/);
  assert.equal((await c.go('/static/style.css')).status, 200);
  assert.equal((await c.go('/static/../server.mjs')).status, 404);
});

test('SHOP-12: after signing in elsewhere, add to cart answers ok but adds nothing', async () => {
  const c = client();
  const key = await c.formKey();
  assert.equal((await (await c.add(key)).json()).count, 1);
  assert.equal((await c.go('/account/login', { form: { email: 'demo@fernway.test', password: 'demo1234' } })).status, 302);
  const r = await c.add(key);
  assert.equal(r.status, 200);
  assert.equal((await c.cart()).count, 1, 'the stale key is dropped silently');
  await c.bugs(['SHOP-31', 'SHOP-44', 'SHOP-57']);
  const fixed = await c.add(key);
  assert.equal(fixed.status, 409);
  assert.match((await fixed.json()).error, /Reload the page/);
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

#!/usr/bin/env node
// Fernway: a demo home and kitchen store for trying Overtake (repro reports, recordings, the side
// panel). It looks like a real shop and carries a few real-looking bugs, listed and switchable at
// /bugs. Everything lives in memory and resets on restart. No real payments, no real accounts.
//
//   node demo/shop/server.mjs            http://127.0.0.1:8790
//   PORT=8080 HOST=0.0.0.0 node demo/shop/server.mjs   (to host it; see demo/README.md)
//   DEMO_BUGS=off                         start with every bug fixed

import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { extname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { CATEGORIES, PRODUCTS, COUPONS, TAX_RATE, TEST_USER, money, product } from './catalog.mjs';
import { art, swatch } from './art.mjs';
import { JsonResult, RedirectResult, addPlugin, checkFormKey, dispatch, issueFormKey, logger, refreshFormKey, FORM_KEY_TTL } from './app/framework.mjs';
import { CartAddPlugin } from './app/plugins/cart-add.mjs';
import { quote as shippingOptions } from './app/services/shipping.mjs';

const root = fileURLToPath(new URL('.', import.meta.url));
const PORT = Number(process.env.PORT || 8790);
const HOST = process.env.HOST || '127.0.0.1';
const BUGS_DEFAULT = process.env.DEMO_BUGS !== 'off';
const MAX_SESSIONS = 5000;
const SESSION_TTL = 3 * 60 * 60 * 1000;
const MAX_BODY = 16 * 1024;

// ---------------------------------------------------------------------------
// Bugs: each is on by default and can be switched per session at /bugs.

export const BUGS = [
  { id: 'SHOP-12', title: 'Add to cart fails with a 500 and leaves the buttons disabled when the form key is stale',
    how: 'Open a product page. Then either sign in in another tab (demo@fernway.test / demo1234) or press "Expire my form key now" on this page (a key also expires by itself after 20 minutes, like an old tab). Back on the product page, without reloading, click Add to cart.',
    expected: 'A "Your session has expired" notice; after a reload, Add to cart works.',
    actual: 'The request answers 500, no message is shown, and Add to cart and Buy now stay disabled until a reload. The error log has a TypeError.',
    cause: 'With a stale form key the core answers a redirect, to show the session notice. CartAddPlugin, which adds the cart badge to the answer, only accepts a JSON result and throws a TypeError. The page script then fails on the HTML error page before it enables the buttons again.' },
  { id: 'SHOP-31', title: 'The WELCOME10 discount grows every time a quantity changes',
    how: 'Add two items, open the cart, apply WELCOME10, then change a quantity a few times.',
    expected: 'The discount stays 10% of the subtotal.', actual: 'The discount is added again on each change, so the total keeps dropping.',
    cause: 'The cart update adds the new discount to the stored one instead of recomputing it.' },
  { id: 'SHOP-44', title: 'Checkout hangs on "Calculating shipping" for ZIP codes starting with 0',
    how: 'Go to checkout and enter a ZIP code such as 02134 (Boston) or 07030 (Hoboken).',
    expected: 'Shipping options appear, as for 94107.', actual: 'The shipping box spins forever. The shipping API answers 500 and the page never shows an error.',
    cause: 'The server turns the ZIP into a number, losing the leading zero, then rejects it; the page ignores the error status.' },
  { id: 'SHOP-57', title: 'The cart badge keeps the old count after removing an item',
    how: 'Add an item, open the cart, remove it, then go back to any page.',
    expected: 'The badge shows the new count.', actual: 'The badge still shows the old count until you add something else.',
    cause: 'The header caches the count in sessionStorage and only updates it when adding.' },
];

// ---------------------------------------------------------------------------
// Sessions

const sessions = new Map();
const token = (n = 12) => randomBytes(n).toString('base64url');

function cookies(req) {
  const out = {};
  for (const part of (req.headers.cookie || '').split(/;\s*/)) {
    const i = part.indexOf('=');
    if (i > 0) out[part.slice(0, i)] = decodeURIComponent(part.slice(i + 1));
  }
  return out;
}

function session(req, res) {
  const c = cookies(req);
  let s = c.sid && sessions.get(c.sid);
  const now = Date.now();
  if (!s || now - s.seen > SESSION_TTL) {
    s = { id: token(), seen: now, fk: null, fkAt: 0, cart: [], coupon: null, discount: 0, user: null, orders: [], log: [], messages: [], bugs: Object.fromEntries(BUGS.map((b) => [b.id, BUGS_DEFAULT])) };
    sessions.set(s.id, s);
    if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.keys().next().value);
  }
  s.seen = now;
  refreshFormKey(s);
  // The session id is HttpOnly; the form key is readable by the page, like many classic shops.
  const set = [`sid=${s.id}; Path=/; HttpOnly; SameSite=Lax`];
  if (c.fk !== s.fk) set.push(`fk=${s.fk}; Path=/; SameSite=Lax`);
  res.setHeader('Set-Cookie', set);
  return s;
}
const bug = (s, id) => !!s.bugs[id];

// ---------------------------------------------------------------------------
// Cart math

function lines(s) {
  return s.cart.map((l) => ({ ...l, p: product(l.slug) })).filter((l) => l.p);
}
const count = (s) => s.cart.reduce((n, l) => n + l.qty, 0);
const subtotal = (s) => lines(s).reduce((n, l) => n + l.p.price * l.qty, 0);

function discountFor(s) {
  const c = s.coupon && COUPONS[s.coupon];
  return c?.kind === 'percent' ? Math.round((subtotal(s) * c.value) / 100) : 0;
}

function totals(s, shipping = null) {
  const sub = subtotal(s);
  const discount = Math.min(s.discount, sub);
  const ship = shipping ?? (sub === 0 ? 0 : s.coupon === 'FREESHIP' || sub >= 7500 ? 0 : 695);
  const tax = Math.round((sub - discount) * TAX_RATE);
  return { count: count(s), subtotal: sub, discount, shipping: ship, tax, total: sub - discount + ship + tax };
}

function cartJson(s) {
  return {
    lines: lines(s).map((l) => ({ key: l.key, slug: l.slug, name: l.p.name, color: l.color, qty: l.qty, price: l.p.price, line: l.p.price * l.qty })),
    coupon: s.coupon, ...totals(s),
  };
}

// ---------------------------------------------------------------------------
// HTML

const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);
const LOGO = `<svg class="mark" viewBox="0 0 32 32" aria-hidden="true"><circle cx="16" cy="16" r="15" fill="#0f4a37"/><path d="M16 25c0-8 2-13 8-16-7 0-11 4-12 9-1-3-3-5-6-6 2 4 4 8 4 13z" fill="#f3eee5"/></svg>`;
const ICON = {
  search: '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="9" cy="9" r="6" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="m14 14 4 4" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>',
  bag: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="M4 7h12l-1 10H5z" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linejoin="round"/><path d="M7 7V6a3 3 0 0 1 6 0v1" fill="none" stroke="currentColor" stroke-width="1.6"/></svg>',
  user: '<svg viewBox="0 0 20 20" aria-hidden="true"><circle cx="10" cy="7" r="3.2" fill="none" stroke="currentColor" stroke-width="1.6"/><path d="M4 17c1-3.5 3.4-5 6-5s5 1.5 6 5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  star: '<svg viewBox="0 0 20 20" aria-hidden="true"><path d="m10 2 2.4 5 5.4.7-4 3.8 1 5.4L10 14.3 5.2 17l1-5.4-4-3.8 5.4-.7z" fill="currentColor"/></svg>',
};
const stars = (r) => `<span class="stars" aria-label="${r} out of 5">${ICON.star.repeat(Math.round(r))}</span>`;

function layout(s, { title, body, active = '' }) {
  const c = count(s);
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow"><title>${esc(title)} · Fernway</title><link rel="stylesheet" href="/static/style.css"><link rel="icon" href="data:image/svg+xml,${encodeURIComponent(LOGO.replace('class="mark" ', 'xmlns="http://www.w3.org/2000/svg" '))}"></head>
<body data-bugs="${esc(Object.entries(s.bugs).filter(([, v]) => v).map(([k]) => k).join(' '))}">
<div class="promo"><div class="promo-track"><span>Free shipping on orders over $75 · New customers: <b>WELCOME10</b> for 10% off</span><span>60-day returns, no questions asked</span><span>The Copper Gooseneck Kettle is back in stock</span><span>Made to last, from makers we know</span><span aria-hidden="true">Free shipping on orders over $75 · New customers: <b>WELCOME10</b> for 10% off</span><span aria-hidden="true">60-day returns, no questions asked</span><span aria-hidden="true">The Copper Gooseneck Kettle is back in stock</span><span aria-hidden="true">Made to last, from makers we know</span></div></div>
<header class="site"><div class="wrap head">
  <a class="brand" href="/">${LOGO}<span>Fernway</span></a>
  <nav class="cats">${CATEGORIES.map((k) => `<a href="/c/${k.slug}"${active === k.slug ? ' aria-current="page"' : ''}>${esc(k.name)}</a>`).join('')}</nav>
  <form class="search" action="/search" role="search"><label class="sr" for="q">Search</label>${ICON.search}<input id="q" name="q" placeholder="Search the shop" value="${esc(active === 'search' ? title.replace(/^Search: /, '') : '')}"></form>
  <a class="icon-link" href="${s.user ? '/account' : '/account/login'}">${ICON.user}<span>${s.user ? esc(s.user.name.split(' ')[0]) : 'Sign in'}</span></a>
  <a class="icon-link cart-link" href="/cart">${ICON.bag}<span>Cart</span><b class="badge" id="cartCount" data-server="${c}">${c}</b></a>
</div></header>
<div id="notices" class="wrap notices">${s.messages.splice(0).map((n) => `<div class="notice ${n.type === 'error' ? 'error' : 'info'}">${esc(n.text)}</div>`).join('')}</div>
<main>${body}</main>
<footer class="site"><div class="wrap foot">
  <div><a class="brand" href="/">${LOGO}<span>Fernway</span></a><p>Home and kitchen goods, made to be used every day.</p></div>
  <div><h4>Shop</h4>${CATEGORIES.map((k) => `<a href="/c/${k.slug}">${esc(k.name)}</a>`).join('')}</div>
  <div><h4>Help</h4><a href="/help/shipping">Shipping &amp; returns</a><a href="/account">Your orders</a><a href="/bugs">Demo bugs</a><a href="/admin/logs">Error log</a></div>
  <div class="note"><h4>A demo store</h4><p>Fernway is not a real shop. It exists to try browser agents on: nothing is sold, no card is charged, and everything resets when the server restarts.</p></div>
</div></footer>
<div class="toast" id="toast" role="status" hidden></div>
<script src="/static/app.js" defer></script></body></html>`;
}

function card(p, i) {
  return `<a class="card" href="/p/${p.slug}"><div class="pic">${art(p.art, p.colors[0], i)}${p.badge ? `<span class="tag">${esc(p.badge)}</span>` : ''}</div>
    <div class="info"><h3>${esc(p.name)}</h3><div class="row">${stars(p.rating)}<small>${p.reviews}</small></div><b>${money(p.price)}</b></div></a>`;
}

function home(s) {
  const featured = ['pour-over-set', 'dutch-oven', 'ceramic-mugs', 'cast-iron-skillet', 'brass-lamp', 'oak-board', 'copper-kettle', 'linen-runner'].map(product);
  return layout(s, { title: 'Home and kitchen goods', body: `
  <section class="hero"><div class="wrap hero-in">
    <div class="copy"><p class="kicker">The slow morning collection</p><h1>Good things for <em>slow</em> mornings.</h1>
      <p>Stoneware, cast iron and oak for the kitchen and the table, chosen to be used every day and to last for years.</p>
      <div class="cta"><a class="btn primary" href="/c/coffee">Shop coffee &amp; tea</a><a class="btn ghost" href="/c/kitchen">Explore the kitchen</a></div></div>
    <div class="hero-art"><a class="pic p1" href="/p/pour-over-set">${art('pourover', 'Sand', 0)}</a><a class="pic p2" href="/p/ceramic-mugs">${art('mug', 'Moss', 2)}</a><a class="pic p3" href="/p/copper-kettle">${art('kettle', 'Copper', 1)}</a>
      <a class="sticker" href="/p/copper-kettle"><span><b>Back</b>in stock</span></a></div>
  </div></section>
  <section class="wrap"><div class="tiles">${CATEGORIES.map((k, i) => `<a class="tile" href="/c/${k.slug}"><div class="pic">${art(PRODUCTS.find((p) => p.category === k.slug).art, PRODUCTS.find((p) => p.category === k.slug).colors[0], i + 1)}</div><div><h3>${esc(k.name)}</h3><p>${esc(k.blurb)}</p></div></a>`).join('')}</div></section>
  <section class="wrap"><div class="section-head"><h2>Customer favourites</h2><a href="/c/kitchen">View all</a></div><div class="grid">${featured.map(card).join('')}</div></section>
  <section class="wrap perks">
    <div><h4>Free shipping over $75</h4><p>Standard delivery in 3 to 5 business days.</p></div>
    <div><h4>60-day returns</h4><p>Changed your mind? Send it back, no questions.</p></div>
    <div><h4>Made to last</h4><p>Materials that age well, from makers we know.</p></div>
  </section>` });
}

function listing(s, { title, items, active, intro }) {
  return layout(s, { title, active, body: `<section class="wrap"><nav class="crumbs"><a href="/">Home</a><span>${esc(title)}</span></nav>
    <div class="section-head"><div><h1>${esc(title)}</h1>${intro ? `<p class="muted">${esc(intro)}</p>` : ''}</div><span class="muted">${items.length} item${items.length === 1 ? '' : 's'}</span></div>
    ${items.length ? `<div class="grid">${items.map(card).join('')}</div>` : `<div class="empty"><h3>No results</h3><p>Try another word, or browse a category.</p></div>`}</section>` });
}

function productPage(s, p) {
  const related = PRODUCTS.filter((x) => x.category === p.category && x.slug !== p.slug).slice(0, 4);
  return layout(s, { title: p.name, active: p.category, body: `<section class="wrap"><nav class="crumbs"><a href="/">Home</a><a href="/c/${p.category}">${esc(CATEGORIES.find((k) => k.slug === p.category).name)}</a><span>${esc(p.name)}</span></nav>
  <div class="pdp">
    <div class="gallery"><div class="main-pic" id="mainPic">${art(p.art, p.colors[0], 0)}</div>
      <div class="thumbs">${p.colors.map((c, i) => `<button type="button" class="thumb${i ? '' : ' on'}" data-color="${esc(c)}" aria-label="${esc(c)}">${art(p.art, c, i)}</button>`).join('')}</div></div>
    <div class="buy">
      ${p.badge ? `<span class="tag inline">${esc(p.badge)}</span>` : ''}<h1>${esc(p.name)}</h1>
      <div class="row">${stars(p.rating)}<a href="#reviews" class="muted">${p.rating} · ${p.reviews} reviews</a></div>
      <p class="price">${money(p.price)}</p><p>${esc(p.blurb)}</p>
      <form id="addForm" method="post" action="/cart/add">
        <input type="hidden" name="form_key" value="${esc(s.fk)}"><input type="hidden" name="slug" value="${p.slug}">
        <fieldset class="colors"><legend>Color: <b id="colorName">${esc(p.colors[0])}</b></legend>
          ${p.colors.map((c, i) => `<label class="sw"><input type="radio" name="color" value="${esc(c)}"${i ? '' : ' checked'}><span style="background:${swatch(c)}" title="${esc(c)}"></span></label>`).join('')}</fieldset>
        <div class="qty-row"><label class="qty"><span class="sr">Quantity</span><button type="button" data-step="-1" aria-label="Fewer">−</button><input name="qty" value="1" inputmode="numeric" aria-label="Quantity"><button type="button" data-step="1" aria-label="More">+</button></label>
          <button class="btn primary wide" id="addBtn">Add to cart</button></div>
        <button type="button" class="btn wide buy-now" id="buyNow">Buy now</button>
      </form>
      <ul class="facts">${p.details.map((d) => `<li>${esc(d)}</li>`).join('')}</ul>
      <div class="assure"><span>Free shipping over $75</span><span>60-day returns</span></div>
    </div>
  </div>
  <section id="reviews" class="reviews"><h2>Reviews</h2><div class="rv-grid">
    <blockquote><div class="row">${stars(5)}</div><p>Exactly as pictured and better in the hand. I use it every single day.</p><cite>Jordan, verified buyer</cite></blockquote>
    <blockquote><div class="row">${stars(5)}</div><p>Feels solid and well made. Arrived quickly and nicely packed.</p><cite>Priya, verified buyer</cite></blockquote>
    <blockquote><div class="row">${stars(4)}</div><p>Lovely piece. Slightly smaller than I expected, but I would buy it again.</p><cite>Sam, verified buyer</cite></blockquote>
  </div></section>
  ${related.length ? `<section><div class="section-head"><h2>You may also like</h2></div><div class="grid">${related.map(card).join('')}</div></section>` : ''}
  </section>` });
}

function cartPage(s) {
  const c = cartJson(s);
  const body = !c.lines.length
    ? `<div class="empty big"><h1>Your cart is empty</h1><p>Find something you will use every day.</p><a class="btn primary" href="/">Continue shopping</a></div>`
    : `<h1>Your cart</h1><div class="cart">
      <div class="lines">${c.lines.map((l) => `<div class="line" data-key="${esc(l.key)}"><a class="pic" href="/p/${l.slug}">${art(product(l.slug).art, l.color, 0)}</a>
        <div class="li-main"><a href="/p/${l.slug}"><b>${esc(l.name)}</b></a><small class="muted">${esc(l.color)}</small>
          <div class="li-ctl"><label class="qty small"><button type="button" data-q="-1" aria-label="Fewer">−</button><input value="${l.qty}" aria-label="Quantity" readonly><button type="button" data-q="1" aria-label="More">+</button></label>
          <button type="button" class="link remove">Remove</button></div></div><b class="li-price">${money(l.line)}</b></div>`).join('')}</div>
      <aside class="summary"><h2>Order summary</h2>
        <form id="couponForm" class="coupon"><input name="code" placeholder="Discount code" value="${esc(c.coupon ?? '')}" autocomplete="off"><button class="btn">Apply</button></form>
        <p class="coupon-msg" id="couponMsg">${c.coupon ? esc(COUPONS[c.coupon].label) : ''}</p>
        <dl id="totals">${totalsHtml(c)}</dl>
        <a class="btn primary wide" href="/checkout">Checkout</a><p class="muted small">Taxes are estimated. Shipping is final at checkout.</p></aside></div>`;
  return layout(s, { title: 'Cart', body: `<section class="wrap">${body}</section>` });
}

const totalsHtml = (t) => `<dt>Subtotal</dt><dd>${money(t.subtotal)}</dd>${t.discount ? `<dt>Discount</dt><dd class="save">−${money(t.discount)}</dd>` : ''}
  <dt>Shipping</dt><dd>${t.shipping ? money(t.shipping) : 'Free'}</dd><dt>Estimated tax</dt><dd>${money(t.tax)}</dd><dt class="total">Total</dt><dd class="total">${money(t.total)}</dd>`;

function checkoutPage(s) {
  const c = cartJson(s);
  if (!c.lines.length) return null;
  const u = s.user;
  return layout(s, { title: 'Checkout', body: `<section class="wrap"><h1>Checkout</h1><div class="checkout">
    <form id="checkoutForm" class="steps" novalidate>
      <fieldset><legend>1. Contact</legend><label>Email<input name="email" type="email" required value="${esc(u?.email ?? '')}" autocomplete="email"></label></fieldset>
      <fieldset><legend>2. Shipping address</legend>
        <div class="two"><label>First name<input name="first" required value="${esc(u?.name.split(' ')[0] ?? '')}"></label><label>Last name<input name="last" required value="${esc(u?.name.split(' ')[1] ?? '')}"></label></div>
        <label>Address<input name="address" required autocomplete="street-address"></label>
        <div class="three"><label>City<input name="city" required></label><label>State<select name="state">${['CA', 'MA', 'NJ', 'NY', 'TX', 'WA', 'IL', 'CO'].map((x) => `<option>${x}</option>`).join('')}</select></label><label>ZIP code<input name="zip" id="zip" required inputmode="numeric" maxlength="5" placeholder="94107"></label></div>
      </fieldset>
      <fieldset><legend>3. Shipping method</legend><div id="shipping" class="ship-box muted">Enter your ZIP code to see options.</div></fieldset>
      <fieldset><legend>4. Payment</legend><p class="muted small">This is a demo store: never enter a real card. Use the test card 4242 4242 4242 4242, any future date, any CVC. Nothing is charged or stored.</p>
        <label>Card number<input name="card" inputmode="numeric" autocomplete="off" placeholder="4242 4242 4242 4242"></label>
        <div class="two"><label>Expiry<input name="exp" placeholder="MM / YY" autocomplete="off"></label><label>CVC<input name="cvc" inputmode="numeric" autocomplete="off" placeholder="123"></label></div></fieldset>
      <p class="form-error" id="formError" hidden></p>
      <button class="btn primary wide" id="placeOrder">Place order</button>
    </form>
    <aside class="summary"><h2>${c.count} item${c.count === 1 ? '' : 's'}</h2>${c.lines.map((l) => `<div class="mini"><span>${l.qty} × ${esc(l.name)}<small>${esc(l.color)}</small></span><b>${money(l.line)}</b></div>`).join('')}
      <dl id="totals">${totalsHtml(c)}</dl></aside></div></section>` });
}

function loginPage(s, error = '') {
  return layout(s, { title: 'Sign in', body: `<section class="wrap auth"><div class="auth-card">
    <div class="auth-form"><p class="kicker">Members get early access</p><h1>Welcome back.</h1><p class="muted">Sign in to see your orders and member prices.</p>
    <form method="post" action="/account/login" class="stack">${error ? `<p class="form-error">${esc(error)}</p>` : ''}
      <label>Email<input name="email" type="email" required autocomplete="username"></label>
      <label>Password<input name="password" type="password" required autocomplete="current-password"></label>
      <button class="btn primary wide">Sign in</button>
      <p class="muted small">Demo account: <code>${TEST_USER.email}</code> / <code>${TEST_USER.password}</code></p></form></div>
    <div class="auth-art">${art('pot', 'Terracotta', 1)}<div class="auth-quote"><p>"The Dutch oven I will hand down to my kids."</p><cite>Maya, member since 2021</cite></div></div>
  </div></section>` });
}

function accountPage(s) {
  return layout(s, { title: 'Your account', body: `<section class="wrap narrow"><h1>Hello, ${esc(s.user.name.split(' ')[0])}</h1><p class="muted">${esc(s.user.email)}</p>
    <h2>Your orders</h2>${s.orders.length ? s.orders.map((o) => `<a class="order-row" href="/order/${o.id}"><b>${o.id}</b><span>${new Date(o.at).toLocaleDateString('en-US')}</span><span>${o.count} item${o.count === 1 ? '' : 's'}</span><b>${money(o.total)}</b></a>`).join('') : '<p class="muted">No orders yet.</p>'}
    <form method="post" action="/account/logout"><button class="btn">Sign out</button></form></section>` });
}

function orderPage(s, o) {
  return layout(s, { title: `Order ${o.id}`, body: `<section class="wrap narrow done"><div class="check">✓</div><h1>Thank you, ${esc(o.first)}!</h1>
    <p>Your order <b>${o.id}</b> is confirmed. A receipt is on its way to ${esc(o.email)} (not really: this is a demo).</p>
    <div class="summary flat">${o.lines.map((l) => `<div class="mini"><span>${l.qty} × ${esc(l.name)}<small>${esc(l.color)}</small></span><b>${money(l.line)}</b></div>`).join('')}<dl>${totalsHtml(o)}</dl>
    <p class="muted small">Ships to ${esc(o.city)}, ${esc(o.state)} ${esc(o.zip)} · ${esc(o.shippingName)} · Card ending ${esc(o.last4)}</p></div>
    <a class="btn primary" href="/">Continue shopping</a></section>` });
}

function bugsPage(s) {
  return layout(s, { title: 'Demo bugs', body: `<section class="wrap narrow"><h1>Demo bugs</h1>
    <p>Fernway ships with these bugs so there is something to reproduce. Each can be switched off for your session, to see the intended behavior. Switching affects only your browser.</p>
    <form method="post" action="/bugs" class="bugs">${BUGS.map((b) => `<div class="bug"><label class="switch"><input type="checkbox" name="${b.id}"${bug(s, b.id) ? ' checked' : ''}><span></span></label>
      <div><h3><code>${b.id}</code> ${esc(b.title)}</h3><p><b>Steps:</b> ${esc(b.how)}</p><p><b>Expected:</b> ${esc(b.expected)}</p><p><b>Actual:</b> ${esc(b.actual)}</p>
      <details><summary>Cause (spoiler)</summary><p>${esc(b.cause)}</p></details></div></div>`).join('')}
      <button class="btn primary">Save</button></form>
    <h2>Make a form key stale</h2>
    <p>Each session has a form key that every form sends; it is replaced when you sign in and when it is older than ${FORM_KEY_TTL / 60_000} minutes. To try SHOP-12 without waiting, open a product page, expire the key here, then go back to the product page and click Add to cart without reloading.</p>
    <form method="post" action="/bugs/expire"><button class="btn">Expire my form key now</button></form>
    <p class="muted small">What went wrong on the server is in the <a href="/admin/logs">error log</a>.</p></section>` });
}

const LEVELS = ['INFO', 'WARNING', 'ERROR', 'CRITICAL'];

function logsPage(s) {
  const rows = s.log.slice().reverse();
  return layout(s, { title: 'Error log', body: `<section class="wrap logs"><div class="section-head"><div><h1>Error log</h1>
    <p class="muted">What the server logged for your session, newest first, like a shop's <code>exception.log</code> and <code>system.log</code>. Other visitors' entries are not shown.</p></div>
    <form method="post" action="/admin/logs/clear"><button class="btn">Clear</button></form></div>
    <div class="log-filter" id="logFilter">${['ALL', ...LEVELS].map((l, i) => `<button type="button" data-level="${l}"${i ? '' : ' class="on"'}>${l === 'ALL' ? 'All' : l[0] + l.slice(1).toLowerCase()}</button>`).join('')}</div>
    <div class="log-list" id="logList" data-after="${s.log.at(-1)?.seq ?? 0}">${rows.length ? rows.map(logRow).join('') : '<p class="muted empty-log">Nothing logged yet. Try a demo bug from the <a href="/bugs">bugs page</a>.</p>'}</div></section>` });
}

export function logRow(e) {
  const ctx = Object.keys(e.context).length ? `<code class="ctx">${esc(JSON.stringify(e.context))}</code>` : '';
  return `<article class="log ${e.level.toLowerCase()}" data-level="${e.level}"><header><span class="lvl">${e.level}</span><b>#${e.seq}</b><time>${esc(e.at.replace('T', ' ').replace(/\.\d+Z$/, ' UTC'))}</time><span class="ch">${esc(e.channel)}</span></header>
    <p class="msg">${esc(e.message)}</p>${ctx}${e.stack ? `<details><summary>Stack trace</summary><pre>${esc(e.stack)}</pre></details>` : ''}</article>`;
}

function helpPage(s) {
  return layout(s, { title: 'Shipping & returns', body: `<section class="wrap narrow help"><p class="kicker">Help</p><h1>Shipping &amp; returns</h1>
    <div class="help-cards">
      <div><h4>Standard</h4><b>$6.95</b><p>3 to 5 business days. Free on orders over $75.</p></div>
      <div><h4>Express</h4><b>$14.95</b><p>1 to 2 business days, chosen at checkout.</p></div>
      <div><h4>Returns</h4><b>60 days</b><p>Not happy? Send it back for a full refund.</p></div>
    </div>
    <p>Standard shipping is $6.95, free on orders over $75. Express (1 to 2 business days) is available at checkout.</p>
    <p>Not happy? Return anything within 60 days for a full refund.</p><p class="muted">Fernway is a demo store: nothing ships.</p></section>` });
}

// ---------------------------------------------------------------------------
// Request handling

async function body(req) {
  let raw = '';
  for await (const chunk of req) {
    raw += chunk;
    if (raw.length > MAX_BODY) throw Object.assign(new Error('too large'), { status: 413 });
  }
  if ((req.headers['content-type'] || '').includes('application/json')) {
    try {
      return JSON.parse(raw || '{}');
    } catch {
      return {};
    }
  }
  return Object.fromEntries(new URLSearchParams(raw));
}

const send = (res, status, html, type = 'text/html; charset=utf-8') => {
  res.writeHead(status, { 'content-type': type });
  res.end(html);
};
const json = (res, status, v) => send(res, status, JSON.stringify(v), 'application/json');
const redirect = (res, to) => {
  res.writeHead(302, { location: to });
  res.end();
};

// Controllers

/** Add to cart. With a bad form key the core answers a redirect with the session notice. */
function cartAdd(ctx) {
  const { s, body: b } = ctx;
  const bad = checkFormKey(s, b.form_key);
  if (bad) {
    ctx.log.warning(`Invalid form key: ${bad.reason}`, bad.detail);
    ctx.message('error', 'Your session has expired. Reload the page and try again.');
    return new RedirectResult(ctx.referer);
  }
  const p = product(String(b.slug));
  if (!p) return new JsonResult({ error: 'Unknown product' }, 404);
  const qty = Math.max(1, Math.min(20, Number.parseInt(b.qty, 10) || 1));
  const color = p.colors.includes(b.color) ? b.color : p.colors[0];
  const key = `${p.slug}:${color}`;
  const line = s.cart.find((l) => l.key === key);
  if (line) line.qty = Math.min(20, line.qty + qty);
  else s.cart.push({ key, slug: p.slug, color, qty });
  if (s.coupon) s.discount = discountFor(s);
  return new JsonResult({ ok: true, added: { name: p.name, color, qty }, count: count(s) });
}
addPlugin('cart/add', CartAddPlugin);

function context(req, s, path, b = {}) {
  let referer = '/';
  try {
    const r = new URL(req.headers.referer || '', 'http://x');
    if (r.host === req.headers.host) referer = r.pathname + r.search;
  } catch {
    /* keep / */
  }
  return {
    s, body: b, referer, bug: (id) => bug(s, id), cartCount: () => count(s), log: logger(s, { route: path, method: req.method }),
    message: (type, text) => s.messages.push({ type, text }),
  };
}

function shippingQuote(s, zip) {
  if (!/^\d{5}$/.test(zip)) return { status: 400, error: 'Enter a 5-digit ZIP code.' };
  const t = totals(s);
  return { status: 200, ...shippingOptions(zip, { subtotal: t.subtotal, freeShipping: s.coupon === 'FREESHIP', bugged: bug(s, 'SHOP-44') }) };
}

/** Our 500 page, with the log record number to look up at /admin/logs. */
function serverError(res, s, ctx, err) {
  const e = ctx.log.critical(`${err.name}: ${err.message}`, {}, err);
  send(res, 500, `<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Error</title><meta name="robots" content="noindex"></head>
<body style="font:15px/1.5 system-ui;padding:40px;max-width:640px"><h1 style="font-size:20px">Something went wrong while processing your request.</h1>
<p>Error log record #${e.seq}. Details are hidden from visitors for security reasons; see <a href="/admin/logs">the error log</a>.</p></body></html>`);
}

async function runCartAdd(req, res, s, path, ajax) {
  const ctx = context(req, s, path, await body(req));
  let result;
  try {
    result = await dispatch('cart/add', cartAdd, ctx);
  } catch (err) {
    return serverError(res, s, ctx, err);
  }
  if (result instanceof RedirectResult) {
    // An AJAX caller gets the redirect and the notices as JSON, so the page can show them.
    if (ajax) return json(res, 200, { redirect: result.url, messages: s.messages.splice(0) });
    return redirect(res, result.url);
  }
  if (!ajax) return redirect(res, '/cart');
  return json(res, result.status, result.data);
}

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const path = url.pathname;
  res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; form-action 'self'; frame-ancestors 'none'");
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'same-origin');

  if (path.startsWith('/static/')) {
    const name = path.slice(8);
    if (!/^[\w.-]+$/.test(name)) return send(res, 404, 'not found', 'text/plain');
    try {
      const data = await readFile(join(root, 'public', name));
      res.writeHead(200, { 'content-type': { '.css': 'text/css', '.js': 'text/javascript' }[extname(name)] || 'application/octet-stream', 'cache-control': 'no-cache' });
      return res.end(data);
    } catch {
      return send(res, 404, 'not found', 'text/plain');
    }
  }
  if (path === '/healthz') return send(res, 200, 'ok', 'text/plain');
  if (path === '/robots.txt') return send(res, 200, 'User-agent: *\nDisallow: /\n', 'text/plain');

  const s = session(req, res);
  const m = req.method;

  if (m === 'GET' && path === '/') return send(res, 200, home(s));
  if (m === 'GET' && path.startsWith('/c/')) {
    const k = CATEGORIES.find((x) => x.slug === path.slice(3));
    if (!k) return send(res, 404, listing(s, { title: 'Not found', items: [] }));
    return send(res, 200, listing(s, { title: k.name, active: k.slug, intro: k.blurb, items: PRODUCTS.filter((p) => p.category === k.slug) }));
  }
  if (m === 'GET' && path === '/search') {
    const q = (url.searchParams.get('q') || '').trim().slice(0, 80);
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const items = words.length ? PRODUCTS.filter((p) => words.every((w) => `${p.name} ${p.blurb} ${p.category}`.toLowerCase().includes(w))) : [];
    return send(res, 200, listing(s, { title: `Search: ${q}`, active: 'search', items }));
  }
  if (m === 'GET' && path.startsWith('/p/')) {
    const p = product(path.slice(3));
    return p ? send(res, 200, productPage(s, p)) : send(res, 404, listing(s, { title: 'Not found', items: [] }));
  }
  if (m === 'POST' && path === '/cart/add') return runCartAdd(req, res, s, path, false);
  if (m === 'GET' && path === '/cart') return send(res, 200, cartPage(s));
  if (m === 'GET' && path === '/checkout') {
    const html = checkoutPage(s);
    return html ? send(res, 200, html) : redirect(res, '/cart');
  }
  if (m === 'GET' && path === '/account/login') return send(res, 200, loginPage(s));
  if (m === 'POST' && path === '/account/login') {
    const b = await body(req);
    if (String(b.email).toLowerCase() !== TEST_USER.email || b.password !== TEST_USER.password) return send(res, 401, loginPage(s, 'That email and password do not match. Try the demo account below.'));
    s.user = { email: TEST_USER.email, name: TEST_USER.name };
    issueFormKey(s, 'signed in'); // a new form key on sign-in, as real shops do
    logger(s, { route: path }).info(`Signed in as ${TEST_USER.email}; form key replaced`);
    res.setHeader('Set-Cookie', [`sid=${s.id}; Path=/; HttpOnly; SameSite=Lax`, `fk=${s.fk}; Path=/; SameSite=Lax`]);
    return redirect(res, '/account');
  }
  if (m === 'POST' && path === '/account/logout') {
    s.user = null;
    return redirect(res, '/');
  }
  if (m === 'GET' && path === '/account') return s.user ? send(res, 200, accountPage(s)) : redirect(res, '/account/login');
  if (m === 'GET' && path.startsWith('/order/')) {
    const o = s.orders.find((x) => x.id === path.slice(7));
    return o ? send(res, 200, orderPage(s, o)) : redirect(res, '/');
  }
  if (m === 'GET' && path === '/bugs') return send(res, 200, bugsPage(s));
  if (m === 'POST' && path === '/bugs') {
    const b = await body(req);
    for (const x of BUGS) s.bugs[x.id] = b[x.id] === 'on';
    return redirect(res, '/bugs');
  }
  if (m === 'POST' && path === '/bugs/expire') {
    s.fkAt = Date.now() - FORM_KEY_TTL - 60_000; // the next request replaces it, as if the tab had been open too long
    s.messages.push({ type: 'info', text: 'Your form key is now expired. Pages you open from now on get a new one; product pages already open keep the old one.' });
    return redirect(res, '/bugs');
  }
  if (m === 'GET' && path === '/admin/logs') return send(res, 200, logsPage(s));
  if (m === 'GET' && path === '/api/logs') {
    const after = Number(url.searchParams.get('after')) || 0;
    return json(res, 200, { entries: s.log.filter((e) => e.seq > after) });
  }
  if (m === 'POST' && path === '/admin/logs/clear') {
    s.log = [];
    return redirect(res, '/admin/logs');
  }
  if (m === 'GET' && path === '/help/shipping') return send(res, 200, helpPage(s));

  // JSON API (used by the page script)
  if (m === 'GET' && path === '/api/cart') return json(res, 200, cartJson(s));
  if (m === 'POST' && path === '/api/cart/add') return runCartAdd(req, res, s, path, true);
  if (m === 'POST' && path === '/api/cart/update') {
    const b = await body(req);
    const line = s.cart.find((l) => l.key === b.key);
    if (!line) return json(res, 404, { error: 'That item is no longer in your cart.' });
    const qty = Math.max(0, Math.min(20, Number.parseInt(b.qty, 10) || 0));
    if (qty === 0) s.cart = s.cart.filter((l) => l !== line);
    else line.qty = qty;
    // SHOP-31: the new discount is added to the old one instead of replacing it.
    if (s.coupon) s.discount = bug(s, 'SHOP-31') ? s.discount + discountFor(s) : discountFor(s);
    if (!s.cart.length) {
      s.coupon = null;
      s.discount = 0;
    }
    return json(res, 200, cartJson(s));
  }
  if (m === 'POST' && path === '/api/coupon') {
    const code = String((await body(req)).code || '').trim().toUpperCase();
    if (!code) {
      s.coupon = null;
      s.discount = 0;
      return json(res, 200, cartJson(s));
    }
    if (!COUPONS[code]) return json(res, 422, { error: `"${code.slice(0, 20)}" is not a valid code.` });
    s.coupon = code;
    s.discount = discountFor(s);
    return json(res, 200, { ...cartJson(s), message: COUPONS[code].label });
  }
  if (m === 'GET' && path === '/api/shipping') {
    try {
      const r = shippingQuote(s, String(url.searchParams.get('zip') || ''));
      return json(res, r.status, r.error ? { error: r.error } : { zone: r.zone, options: r.options });
    } catch (err) {
      const e = context(req, s, path).log.critical(`${err.name}: ${err.message}`, { zip: String(url.searchParams.get('zip')).slice(0, 10) }, err);
      return json(res, 500, { error: 'Internal Server Error', record: e.seq });
    }
  }
  if (m === 'POST' && path === '/api/orders') {
    const b = await body(req);
    if (!s.cart.length) return json(res, 400, { error: 'Your cart is empty.' });
    const missing = ['email', 'first', 'last', 'address', 'city', 'zip'].filter((k) => !String(b[k] || '').trim());
    if (missing.length) return json(res, 422, { error: 'Please fill in every field.', fields: missing });
    const card = String(b.card || '').replace(/\D/g, '');
    if (card === '4000000000000002') return json(res, 402, { error: 'Your card was declined. Try another card.' });
    if (card !== '4242424242424242') return json(res, 422, { error: 'Use the test card 4242 4242 4242 4242.', fields: ['card'] });
    let quote;
    try {
      quote = shippingQuote(s, String(b.zip));
    } catch (err) {
      const e = context(req, s, path).log.critical(`${err.name}: ${err.message}`, { zip: String(b.zip).slice(0, 10) }, err);
      return json(res, 500, { error: 'Something went wrong. Please try again.', record: e.seq });
    }
    const opt = quote.options?.find((o) => o.id === b.shipping) ?? quote.options?.[0];
    if (!opt) return json(res, 422, { error: quote.error || 'Choose a shipping method.' });
    const t = totals(s, opt.price);
    const o = {
      id: `FW-${String(10000 + Math.floor(Math.random() * 89999))}`, at: Date.now(), email: String(b.email).slice(0, 120), first: String(b.first).slice(0, 60),
      city: String(b.city).slice(0, 60), state: String(b.state || '').slice(0, 2), zip: String(b.zip).slice(0, 5), shippingName: opt.name, last4: card.slice(-4),
      lines: cartJson(s).lines, ...t,
    };
    s.orders.unshift(o);
    context(req, s, path).log.info(`Order ${o.id} placed: ${o.count} item${o.count === 1 ? '' : 's'}, ${money(o.total)}`);
    s.orders.length = Math.min(s.orders.length, 20);
    s.cart = [];
    s.coupon = null;
    s.discount = 0;
    return json(res, 201, { id: o.id, url: `/order/${o.id}` });
  }
  return send(res, 404, listing(s, { title: 'Page not found', items: [] }));
}

export function startShop(port = PORT, host = HOST) {
  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      if (!res.headersSent) send(res, e.status || 500, e.status === 413 ? 'Request too large' : 'Internal Server Error', 'text/plain');
      else res.end();
    });
  });
  // Drop idle sessions now and then.
  setInterval(() => {
    const cut = Date.now() - SESSION_TTL;
    for (const [k, v] of sessions) if (v.seen < cut) sessions.delete(k);
  }, 10 * 60 * 1000).unref();
  return new Promise((resolve) => server.listen(port, host, () => resolve(server)));
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startShop().then(() => console.log(`Fernway demo shop on http://${HOST === '0.0.0.0' ? 'localhost' : HOST}:${PORT}  (bugs ${BUGS_DEFAULT ? 'on' : 'off'}; see /bugs)`));
}

// Fernway page script: add to cart without leaving the page, the cart and checkout. The demo
// bugs listed at /bugs live partly here, as they would in a real shop.
(() => {
  'use strict';
  const $ = (s, r = document) => r.querySelector(s);
  const $$ = (s, r = document) => [...r.querySelectorAll(s)];
  const money = (c) => `$${(c / 100).toFixed(2)}`;
  const bugs = new Set((document.body.dataset.bugs || '').split(' ').filter(Boolean));

  // Toast
  let toastTimer;
  function toast(text, kind = '') {
    const t = $('#toast');
    t.textContent = text;
    t.className = `toast ${kind}`;
    t.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => (t.hidden = true), 2600);
  }

  // Cart badge. SHOP-57: the count is cached for speed and only refreshed when adding.
  const badge = $('#cartCount');
  function setBadge(n, fromAdd) {
    if (!badge) return;
    if (bugs.has('SHOP-57') && !fromAdd) return;
    badge.textContent = n;
    badge.classList.toggle('zero', !n);
    sessionStorage.setItem('fw.cartCount', String(n));
  }
  if (badge) {
    const cached = sessionStorage.getItem('fw.cartCount');
    const n = bugs.has('SHOP-57') && cached !== null ? Number(cached) : Number(badge.dataset.server);
    badge.textContent = n;
    badge.classList.toggle('zero', !n);
    sessionStorage.setItem('fw.cartCount', String(n));
  }

  async function post(url, data) {
    const r = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(data) });
    const j = await r.json().catch(() => ({}));
    return { ok: r.ok, status: r.status, ...j };
  }

  // -------------------------------------------------------------------------
  // Product page

  const addForm = $('#addForm');
  if (addForm) {
    const colorName = $('#colorName');
    const pick = (color) => {
      const radio = $$('input[name=color]', addForm).find((r) => r.value === color);
      if (radio) radio.checked = true;
      colorName.textContent = color;
      const thumb = $$('.thumb').find((t) => t.dataset.color === color);
      $$('.thumb').forEach((t) => t.classList.toggle('on', t === thumb));
      if (thumb) $('#mainPic').innerHTML = thumb.innerHTML;
    };
    $$('.thumb').forEach((t) => t.addEventListener('click', () => pick(t.dataset.color)));
    $$('input[name=color]', addForm).forEach((r) => r.addEventListener('change', () => pick(r.value)));
    const qty = $('input[name=qty]', addForm);
    $$('[data-step]', addForm).forEach((b) => b.addEventListener('click', () => {
      qty.value = String(Math.max(1, Math.min(20, (Number.parseInt(qty.value, 10) || 1) + Number(b.dataset.step))));
    }));
    const addBtn = $('#addBtn');
    const buyNow = $('#buyNow');
    // Both buttons are disabled while the request runs and enabled again after it.
    async function add(thenCheckout) {
      addBtn.disabled = buyNow.disabled = true;
      addBtn.textContent = 'Adding...';
      const r = await fetch('/api/cart/add', {
        method: 'POST', headers: { 'content-type': 'application/json', 'x-requested-with': 'XMLHttpRequest' },
        body: JSON.stringify(Object.fromEntries(new FormData(addForm))),
      });
      const data = await r.json(); // an error page is HTML: this throws, and nothing below runs
      if (data.redirect) notices(data.messages);
      else if (data.error) toast(data.error, 'bad');
      else {
        toast(`Added to cart: ${$('h1').textContent}`, 'ok');
        setBadge(data.sections?.cart?.count ?? data.count, true);
        if (thenCheckout) location.href = '/checkout';
      }
      addBtn.disabled = buyNow.disabled = false;
      addBtn.textContent = 'Add to cart';
    }
    addForm.addEventListener('submit', (e) => {
      e.preventDefault();
      add(false);
    });
    buyNow.addEventListener('click', () => add(true));
  }

  /** Notices from the server (for example "Your session has expired"), with a reload button. */
  function notices(list) {
    const box = $('#notices');
    if (!box || !list?.length) return;
    box.replaceChildren(...list.map((n) => {
      const d = document.createElement('div');
      d.className = `notice ${n.type === 'error' ? 'error' : 'info'}`;
      d.textContent = n.text;
      const b = document.createElement('button');
      b.className = 'link';
      b.textContent = 'Reload the page';
      b.addEventListener('click', () => location.reload());
      d.append(' ', b);
      return d;
    }));
    box.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }

  // -------------------------------------------------------------------------
  // Cart page

  function renderTotals(c) {
    const box = $('#totals');
    if (!box) return;
    box.innerHTML = `<dt>Subtotal</dt><dd>${money(c.subtotal)}</dd>${c.discount ? `<dt>Discount</dt><dd class="save">−${money(c.discount)}</dd>` : ''}
      <dt>Shipping</dt><dd>${c.shipping ? money(c.shipping) : 'Free'}</dd><dt>Estimated tax</dt><dd>${money(c.tax)}</dd><dt class="total">Total</dt><dd class="total">${money(c.total)}</dd>`;
  }

  $$('.line').forEach((line) => {
    const key = line.dataset.key;
    const input = $('input', line);
    const update = async (qty) => {
      line.classList.add('busy');
      const c = await post('/api/cart/update', { key, qty });
      line.classList.remove('busy');
      if (!c.ok) return toast(c.error || 'Could not update the cart.', 'bad');
      if (!c.lines.length) return location.reload();
      const l = c.lines.find((x) => x.key === key);
      if (!l) line.remove();
      else {
        input.value = l.qty;
        $('.li-price', line).textContent = money(l.line);
      }
      renderTotals(c);
      setBadge(c.count, false);
    };
    $$('[data-q]', line).forEach((b) => b.addEventListener('click', () => update(Math.max(0, Number(input.value) + Number(b.dataset.q)))));
    $('.remove', line).addEventListener('click', () => update(0));
  });

  const couponForm = $('#couponForm');
  if (couponForm) {
    couponForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      const c = await post('/api/coupon', { code: couponForm.code.value });
      const msg = $('#couponMsg');
      msg.textContent = c.ok ? c.message || '' : c.error;
      msg.className = `coupon-msg ${c.ok ? 'ok' : 'bad'}`;
      if (c.ok) renderTotals(c);
    });
  }

  // -------------------------------------------------------------------------
  // Error log: filter by level, new entries appear as they are logged.

  const logList = $('#logList');
  if (logList) {
    let level = 'ALL';
    const apply = () => $$('.log', logList).forEach((x) => (x.hidden = level !== 'ALL' && x.dataset.level !== level));
    $$('#logFilter button').forEach((b) => b.addEventListener('click', () => {
      level = b.dataset.level;
      $$('#logFilter button').forEach((x) => x.classList.toggle('on', x === b));
      apply();
    }));
    const el = (tag, cls, text) => {
      const n = document.createElement(tag);
      if (cls) n.className = cls;
      if (text !== undefined) n.textContent = text;
      return n;
    };
    const row = (e) => {
      const a = el('article', `log ${e.level.toLowerCase()} fresh`);
      a.dataset.level = e.level;
      const h = el('header');
      h.append(el('span', 'lvl', e.level), el('b', '', `#${e.seq}`), el('time', '', e.at.replace('T', ' ').replace(/\.\d+Z$/, ' UTC')), el('span', 'ch', e.channel));
      a.append(h, el('p', 'msg', e.message));
      if (Object.keys(e.context).length) a.append(el('code', 'ctx', JSON.stringify(e.context)));
      if (e.stack) {
        const d = el('details');
        d.append(el('summary', '', 'Stack trace'), el('pre', '', e.stack));
        a.append(d);
      }
      return a;
    };
    setInterval(async () => {
      const r = await fetch(`/api/logs?after=${logList.dataset.after}`).then((x) => x.json()).catch(() => null);
      if (!r?.entries.length) return;
      $('.empty-log', logList)?.remove();
      for (const e of r.entries) logList.prepend(row(e));
      logList.dataset.after = r.entries.at(-1).seq;
      apply();
    }, 2000);
  }

  // -------------------------------------------------------------------------
  // Checkout

  const form = $('#checkoutForm');
  if (form) {
    const box = $('#shipping');
    let cart = null;
    let quoted = '';
    fetch('/api/cart').then((r) => r.json()).then((c) => (cart = c));
    const showTotals = () => {
      const opt = $('input[name=shipping]:checked', form);
      if (!cart || !opt) return;
      const ship = Number(opt.dataset.price);
      renderTotals({ ...cart, shipping: ship, total: cart.subtotal - cart.discount + ship + cart.tax });
    };
    async function quote(zip) {
      quoted = zip;
      box.className = 'ship-box loading';
      box.textContent = 'Calculating shipping...';
      const r = await fetch(`/api/shipping?zip=${encodeURIComponent(zip)}`);
      const j = await r.json();
      if (quoted !== zip) return;
      // SHOP-44 (page side): the status is never checked, so a 500 leaves the spinner up.
      box.className = 'ship-box';
      box.innerHTML = j.options.map((o, i) => `<label class="ship-opt"><input type="radio" name="shipping" value="${o.id}" data-price="${o.price}"${i ? '' : ' checked'}>
        <span><b>${o.name}</b><small>${o.eta}</small></span><b>${o.price ? money(o.price) : 'Free'}</b></label>`).join('') + `<p class="muted small">Ships from our ${j.zone} warehouse partner.</p>`;
      $$('input[name=shipping]', box).forEach((x) => x.addEventListener('change', showTotals));
      showTotals();
    }
    const zip = $('#zip');
    zip.addEventListener('input', () => {
      const v = zip.value.replace(/\D/g, '').slice(0, 5);
      zip.value = v;
      if (v.length === 5 && v !== quoted) quote(v);
    });
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      const err = $('#formError');
      $$('.invalid', form).forEach((x) => x.classList.remove('invalid'));
      const btn = $('#placeOrder');
      btn.disabled = true;
      btn.textContent = 'Placing order...';
      const r = await post('/api/orders', Object.fromEntries(new FormData(form)));
      btn.disabled = false;
      btn.textContent = 'Place order';
      if (r.ok) {
        sessionStorage.setItem('fw.cartCount', '0');
        location.href = r.url;
        return;
      }
      err.textContent = r.error || 'Something went wrong. Please try again.';
      err.hidden = false;
      for (const f of r.fields || []) form.elements[f]?.classList.add('invalid');
    });
  }
})();

// The page a paired phone uses for a remote handoff, served by bridge/remote.ts. Plain HTML,
// CSS and script with no third-party code, under a strict Content-Security-Policy.

export const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, viewport-fit=cover, interactive-widget=resizes-content">
<meta name="referrer" content="no-referrer">
<meta name="theme-color" content="#0f0f10">
<meta name="apple-mobile-web-app-title" content="Overtake">
<title>Overtake</title>
<link rel="stylesheet" href="/app.css">
</head>
<body data-view="wait">
<section id="wait"><p id="waitText">Connecting...</p></section>
<section id="pair">
  <h1>Pair this phone</h1>
  <p>On your computer, open Overtake's Spaces page, Details, Phone, and press Pair a phone.</p>
  <form id="pairForm"><input id="code" inputmode="numeric" autocomplete="off" maxlength="9" placeholder="0000 0000" aria-label="Pairing code"><button class="main" type="submit">Pair</button></form>
  <p id="pairText" role="status"></p>
</section>
<section id="list"><h1>Waiting for you</h1><p id="note" role="status"></p><div id="spaces"></div></section>
<section id="tab">
  <header><div id="where"><b id="host">...</b><span id="why"></span></div><button id="more" aria-label="More">&middot;&middot;&middot;</button><button id="giveback" class="main">Give back</button></header>
  <div id="menu" hidden><button id="clean">Open in a clean tab</button><button id="leave">Back to the list</button></div>
  <div id="screen"><input id="text" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="go" tabindex="-1" aria-label="Text for the page"><img id="frame" alt="The tab on your computer" draggable="false"><p id="busy">Opening the tab...</p></div>
  <footer>
    <div class="keys"><button id="keyboard">Keyboard</button><button data-key="Tab">Next field</button><button data-key="Backspace">Delete</button><button data-key="Enter">Enter</button></div>
  </footer>
</section>
<div id="ask" role="alertdialog" aria-modal="true" aria-labelledby="askTitle" hidden><div><b id="askTitle"></b><p id="askText"></p><div id="askButtons"></div></div></div>
<script src="/app.js"></script>
</body>
</html>
`;

export const PAGE_CSS = `
* { box-sizing: border-box; }
html, body { margin: 0; background: #0f0f10; color: #f2f2f3; font: 16px/1.4 -apple-system, system-ui, sans-serif; -webkit-text-size-adjust: 100%; }
body { position: fixed; inset: 0; height: var(--h, 100dvh); overflow: hidden; }
body > section { display: none; height: 100%; padding: max(20px, env(safe-area-inset-top)) 20px max(20px, env(safe-area-inset-bottom)); }
body[data-view=wait] #wait, body[data-view=pair] #pair, body[data-view=list] #list { display: block; overflow: auto; }
body[data-view=tab] #tab { display: flex; flex-direction: column; padding: env(safe-area-inset-top) 0 0; }
#wait { padding-top: 35vh; text-align: center; color: #a5a5ab; }
h1 { font-size: 24px; margin: 24px 0 8px; }
p { margin: 0 0 16px; color: #a5a5ab; }
button { font: inherit; font-weight: 600; min-height: 44px; padding: 8px 14px; border-radius: 12px; border: 1px solid #3a3a3e; background: #232326; color: #f2f2f3; touch-action: manipulation; }
button.main { background: #e5243b; border-color: #e5243b; color: #fff; }
button:disabled { opacity: .45; }
input { font: inherit; min-width: 0; min-height: 44px; flex: 1; padding: 8px 12px; border-radius: 12px; border: 1px solid #3a3a3e; background: #000; color: #fff; }
form { display: flex; gap: 8px; margin: 0; }
#code { font-size: 22px; letter-spacing: 2px; text-align: center; }
#pairText { margin-top: 16px; color: #ff8b98; }
#spaces button { display: block; width: 100%; text-align: left; padding: 14px 16px; margin-bottom: 12px; }
#spaces span { display: block; font-weight: 400; color: #a5a5ab; overflow-wrap: anywhere; }
header { display: flex; align-items: center; gap: 8px; padding: 8px 10px; background: #1a1a1c; }
#where { flex: 1; min-width: 0; line-height: 1.25; }
#host, #why { display: block; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
#host { direction: rtl; text-align: left; }
#host.open { color: #ffb454; }
#why { font-size: 13px; color: #a5a5ab; }
#menu { display: flex; gap: 8px; padding: 0 10px 8px; background: #1a1a1c; }
#menu button { flex: 1; font-size: 15px; }
[hidden] { display: none !important; }
#screen { flex: 1; min-height: 0; position: relative; overflow: hidden; background: #000; touch-action: none; }
/* Takes the phone's keyboard. What it gets shows up in the picture, in the page's own field. */
#text { position: absolute; top: 0; left: 0; width: 100%; height: 44px; opacity: 0; pointer-events: none; }
#frame { display: block; width: 100%; transform-origin: 0 0; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
#frame:not([src]) { visibility: hidden; }
#busy { position: absolute; inset: 40% 0 auto; text-align: center; margin: 0; }
footer { padding: 8px 10px max(8px, env(safe-area-inset-bottom)); background: #1a1a1c; }
.keys { display: flex; gap: 8px; }
.keys button { flex: 1; font-size: 14px; padding: 6px 2px; }
#ask { position: fixed; inset: 0; background: rgb(0 0 0 / .6); display: grid; place-items: center; padding: 24px; }
#ask > div { background: #232326; border-radius: 18px; padding: 20px; max-width: 360px; }
#askText { margin: 8px 0 16px; overflow-wrap: anywhere; }
#askButtons button { width: 100%; margin-top: 8px; }
.dot { position: fixed; width: 34px; height: 34px; margin: -17px 0 0 -17px; border-radius: 50%; border: 2px solid #e5243b; pointer-events: none; animation: dot .45s ease-out forwards; }
@keyframes dot { from { transform: scale(.4); } to { transform: scale(1.2); opacity: 0; } }
`;

export const PAGE_JS = `(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const img = $('frame');
  let ws = null, meta = null, url = null, spaceId = null, spaces = [], stopped = false, retry = 0, timer = null;

  const view = (v) => { document.body.dataset.view = v; };
  const send = (msg) => { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); };
  const input = (i) => send({ type: 'input', input: i });

  // The picture: how far it is moved up, for the field above the keyboard.
  let up = 0, room = 0;
  // Between the fingers' zoom and Chrome's, the picture stands still: one would show on top of the
  // other. held: the latest picture meanwhile.
  let zooming = false, held = null, giveUp = null;
  let tapped = 0; // where in the picture the person tapped last, from its top
  const clamp = (v, min, max) => Math.min(max, Math.max(min, v));
  function place(y) {
    up = clamp(y, Math.min(0, $('screen').clientHeight - img.clientHeight), 0);
    img.style.transform = 'translateY(' + up + 'px)';
  }
  // The visible part of the page, without the keyboard.
  const fit = () => {
    if (window.visualViewport) document.body.style.setProperty('--h', visualViewport.height + 'px');
    window.scrollTo(0, 0);
    const now = $('screen').clientHeight;
    // The keyboard came: keep the tapped field in view.
    const y = now < room - 50 && tapped + up > now * 0.7 ? now * 0.5 - tapped : up;
    room = now;
    if (!zooming) place(y);
  };
  if (window.visualViewport) {
    visualViewport.addEventListener('resize', fit);
    visualViewport.addEventListener('scroll', fit);
  }
  fit();

  // The size the tab gets. It is taken when a tab opens and when the phone turns: not when the
  // keyboard or the address bar comes and goes, or the page would jump around.
  let size = null;
  function viewport() {
    const r = $('screen').getBoundingClientRect();
    if (!size || size.width !== Math.round(r.width)) size = { width: Math.round(r.width), height: Math.round(r.height), dpr: window.devicePixelRatio || 2 };
    return size;
  }

  function ask(title, text, buttons) {
    $('askTitle').textContent = title;
    $('askText').textContent = text;
    $('askButtons').replaceChildren(...buttons.map(([label, run, main]) => {
      const b = document.createElement('button');
      b.textContent = label;
      if (main) b.className = 'main';
      b.onclick = () => { $('ask').hidden = true; run(); };
      return b;
    }));
    $('ask').hidden = false;
  }

  let note = ''; // how the last session ended, until another one opens
  function showList(text) {
    if (text) note = text;
    spaceId = null;
    $('ask').hidden = true;
    img.removeAttribute('src');
    meta = null;
    setField(null);
    tapped = 0;
    spots = [];
    zoomDone();
    place(0);
    $('text').blur();
    $('note').textContent = note || (spaces.length ? '' : 'Nothing right now. This page updates by itself.');
    $('spaces').replaceChildren(...spaces.map((s) => {
      const b = document.createElement('button');
      b.textContent = s.name;
      const why = document.createElement('span');
      why.textContent = (s.agent ? s.agent + ': ' : '') + (s.reason || 'needs you');
      b.append(why);
      b.onclick = () => open(s.spaceId);
      return b;
    }));
    view('list');
  }

  function open(id) {
    const s = spaces.find((x) => x.spaceId === id);
    spaceId = id;
    note = '';
    view('tab');
    $('host').textContent = '...';
    $('why').textContent = s ? s.reason : '';
    $('menu').hidden = true;
    $('giveback').disabled = false;
    $('busy').hidden = false;
    fit();
    send({ type: 'open', spaceId: id, viewport: viewport() });
  }

  // The keyboard. The hidden input takes what it writes, and each change goes to the page at once:
  // the person sees it in the page's own field. sent: what of it the page has.
  const text = $('text');
  let field = null, spots = [], sent = [], flushing = null, closing = null;
  const typing = () => document.activeElement === text;
  function flush() {
    clearTimeout(flushing);
    flushing = null;
    const now = [...text.value.normalize('NFC')];
    let same = 0;
    while (same < now.length && same < sent.length && now[same] === sent[same]) same++;
    const back = sent.length - same, more = now.slice(same).join('');
    sent = now;
    if (back || more) input({ type: 'text', text: more, back });
  }
  function startOver() {
    flush();
    text.value = '';
    sent = [];
  }
  function setField(kind) {
    const next = { password: ['password', 'off', 'text'], code: ['text', 'one-time-code', 'numeric'], email: ['text', 'off', 'email'] }[kind] || ['text', 'off', 'text'];
    clearTimeout(closing);
    // Nothing has the caret: the keyboard goes, unless the page is just moving on.
    if (kind === null && typing()) closing = setTimeout(() => text.blur(), 700);
    if (kind !== field && kind !== null) {
      startOver();
      text.type = next[0];
      text.autocomplete = next[1];
      text.inputMode = next[2];
    }
    field = kind;
    waits();
  }
  // A field waits for text and the keyboard is down: only a tap may open it.
  const waits = () => { $('keyboard').className = field && !typing() ? 'main' : ''; };

  let dialog = null;
  function onPage(p) {
    if (p.host !== undefined) {
      $('host').textContent = p.secure ? p.host : 'Not secure: ' + p.host;
      $('host').className = p.secure ? '' : 'open';
    }
    if (p.field !== undefined) setField(p.field);
    if (p.spots) spots = p.spots;
    // The picture of it is on its way.
    if (p.zoomed) { clearTimeout(giveUp); giveUp = setTimeout(zoomDone, 200); }
    if (p.notice) { $('why').textContent = p.notice; $('giveback').disabled = false; }
    if (p.left) {
      $('giveback').disabled = false;
      const unknown = p.left === 'unknown';
      ask(unknown ? 'The page does not answer' : 'A field still holds what you typed', unknown ? 'Overtake cannot check its fields. The agent could read what you typed there.' : 'The agent could read it. Clear it first?', [
        ['Clear, then give back', () => giveBack('clear'), true], ['Give back as it is', () => giveBack('keep')], ['Cancel', () => {}]]);
    }
    if (p.dialog !== undefined) {
      if (!p.dialog && dialog) $('ask').hidden = true;
      dialog = p.dialog;
      if (dialog) ask('The page says', dialog.message, dialog.type === 'alert' ? [['OK', () => input({ type: 'dialog', accept: true }), true]]
        : [['OK', () => input({ type: 'dialog', accept: true }), true], ['Cancel', () => input({ type: 'dialog', accept: false })]]);
    }
  }

  function show() {
    if (!held) return;
    if (url) URL.revokeObjectURL(url);
    url = URL.createObjectURL(held);
    held = null;
    img.onload = () => { if (!zooming) place(up); };
    img.src = url;
    $('busy').hidden = true;
  }
  function zoomDone() {
    clearTimeout(giveUp);
    if (!zooming) return;
    zooming = false;
    place(up);
    show();
  }

  function connect() {
    clearTimeout(timer);
    if (ws || stopped) return;
    const mine = ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws.binaryType = 'blob';
    ws.onopen = () => { retry = 0; };
    ws.onmessage = (e) => {
      if (mine !== ws) return;
      if (typeof e.data !== 'string') {
        held = e.data;
        if (!zooming) show();
        return;
      }
      const m = JSON.parse(e.data);
      if (m.type === 'meta') meta = m;
      else if (m.type === 'page') onPage(m);
      else if (m.type === 'waiting') {
        spaces = m.spaces;
        if (spaceId === null) showList();
        else if (!mine.opened) open(spaceId); // connected again: go on where it was
      } else if (m.type === 'opened') mine.opened = true;
      else if (m.type === 'ended') { spaceId = null; showList(m.text); }
      else if (m.type === 'closed') { stopped = true; view('wait'); $('waitText').textContent = m.text; }
    };
    ws.onclose = () => {
      if (mine !== ws) return;
      ws = null;
      if (stopped) return;
      if (spaceId !== null) { $('busy').hidden = false; $('busy').textContent = 'Connecting again...'; }
      else { view('wait'); $('waitText').textContent = 'Connecting again...'; }
      timer = setTimeout(start, Math.min(1000 * 2 ** retry++, 15000));
    };
  }

  async function start() {
    clearTimeout(timer);
    if (ws || stopped) return;
    let me;
    try { me = await (await fetch('/me')).json(); } catch { timer = setTimeout(start, 3000); $('waitText').textContent = 'Your computer does not answer. Trying again...'; return; }
    if (!me.paired) return view('pair');
    $('busy').textContent = 'Opening the tab...';
    connect();
  }

  // Back from another app: iOS dropped the connection, often without saying so.
  const back = () => {
    if (document.hidden || stopped) return;
    if (ws && ws.readyState === 1 && !hiddenAt) return;
    if (hiddenAt && Date.now() - hiddenAt > 1000 && ws) { const old = ws; ws = null; old.close(); }
    hiddenAt = 0;
    if (!ws) { retry = 0; start(); }
  };
  let hiddenAt = 0;
  document.addEventListener('visibilitychange', () => { if (document.hidden) hiddenAt = Date.now(); else back(); });
  window.addEventListener('pageshow', (e) => { if (e.persisted) back(); });

  $('pairForm').addEventListener('submit', async (e) => {
    e.preventDefault();
    const code = $('code').value.replace(/\\D/g, '');
    const r = await fetch('/pair', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ code }) }).catch(() => null);
    if (r && r.ok) { $('code').value = ''; $('pairText').textContent = ''; view('wait'); start(); return; }
    const why = r ? await r.text() : '';
    $('code').value = '';
    $('pairText').textContent = why === 'Wrong code' ? 'That code is not right.' : why === 'Not pairing' ? 'No code is waiting. Press Pair a phone on your computer.' : 'That did not work. Try again.';
  });

  // Page coordinates (CSS pixels of the shown tab) for a point on the picture.
  function toPage(clientX, clientY) {
    const r = img.getBoundingClientRect();
    if (!meta || !r.width || !r.height) return null;
    const x = (clientX - r.left) * (meta.width / r.width), y = (clientY - r.top) * (meta.height / r.height);
    return x < 0 || y < 0 || x > meta.width || y > meta.height ? null : { x, y };
  }
  const fingers = new Map();
  let down = null, moved = false, last = null, pending = null, pinch = null, speed = null, glide = 0;
  // One finger moves the picture as far as it goes, and then the page.
  function drag(dx, dy) {
    const y = up;
    place(y + dy);
    const p = toPage(clamp(down.x, 1, innerWidth - 1), down.y);
    if (!p) return;
    const scale = meta.width / img.getBoundingClientRect().width;
    if (!pending) { pending = { type: 'scroll', x: p.x, y: p.y, dx: 0, dy: 0 }; setTimeout(() => { if (pending.dx || pending.dy) input(pending); pending = null; }, 50); }
    pending.dx -= dx * scale;
    pending.dy -= (dy - (up - y)) * scale;
  }
  const spread = () => {
    const [a, b] = [...fingers.values()], r = $('screen').getBoundingClientRect();
    return { far: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)), x: (a.x + b.x) / 2 - r.left, y: (a.y + b.y) / 2 - r.top };
  };
  img.addEventListener('pointerdown', (e) => {
    cancelAnimationFrame(glide);
    if (e.isPrimary) fingers.clear();
    if (fingers.size === 2 || zooming) return;
    try { img.setPointerCapture(e.pointerId); } catch {}
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (fingers.size === 2) {
      moved = true;
      pinch = { ...spread(), up, by: 1, dx: 0, dy: 0, page: null };
      pinch.page = toPage(pinch.x, pinch.y + $('screen').getBoundingClientRect().top);
      zooming = true;
      return;
    }
    down = last = { x: e.clientX, y: e.clientY };
    speed = { x: 0, y: 0, t: e.timeStamp };
    moved = false;
    pinch = null;
  });
  img.addEventListener('pointermove', (e) => {
    if (!down || !fingers.has(e.pointerId)) return;
    fingers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pinch) {
      if (fingers.size < 2) return;
      const now = spread();
      pinch.by = clamp(now.far / pinch.far, 0.1, 10);
      pinch.dx = now.x - pinch.x;
      pinch.dy = now.y - pinch.y;
      img.style.transform = 'translate(' + (now.x - pinch.x * pinch.by) + 'px,' + (now.y - (pinch.y - pinch.up) * pinch.by) + 'px) scale(' + pinch.by + ')';
      return;
    }
    if (!moved && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 10) moved = true;
    if (!moved) return;
    const dx = e.clientX - last.x, dy = e.clientY - last.y, dt = Math.max(1, e.timeStamp - speed.t);
    speed = { x: speed.x * 0.6 + dx / dt * 0.4, y: speed.y * 0.6 + dy / dt * 0.4, t: e.timeStamp };
    drag(dx, dy);
    last = { x: e.clientX, y: e.clientY };
  });
  const tapAt = (x, y) => {
    const p = toPage(x, y);
    if (!p) return;
    startOver();
    input({ type: 'tap', x: p.x, y: p.y });
    tapped = y - img.getBoundingClientRect().top;
    const d = document.createElement('i');
    d.className = 'dot';
    d.style.left = x + 'px';
    d.style.top = y + 'px';
    document.body.append(d);
    setTimeout(() => d.remove(), 500);
  };
  const lift = (e) => {
    if (!fingers.delete(e.pointerId) || !down) return;
    // After a pinch the finger that stays does nothing.
    if (pinch) {
      if (fingers.size === 1) {
        if (pinch.page && Math.abs(pinch.by - 1) > 0.03) input({ type: 'zoom', x: pinch.page.x, y: pinch.page.y, by: pinch.by, dx: -pinch.dx, dy: -pinch.dy });
        giveUp = setTimeout(zoomDone, pinch.page && Math.abs(pinch.by - 1) > 0.03 ? 3000 : 0);
      } else down = pinch = null;
      return;
    }
    if (e.type === 'pointerup' && moved && e.timeStamp - speed.t < 60) {
      let { x, y } = speed, before = performance.now();
      const step = (now) => {
        const dt = Math.min(50, now - before), slower = Math.pow(0.996, dt);
        before = now;
        x *= slower; y *= slower;
        if (Math.hypot(x, y) < 0.05 || spaceId === null) return;
        drag(x * dt, y * dt);
        glide = requestAnimationFrame(step);
      };
      glide = requestAnimationFrame(step);
    }
  };
  img.addEventListener('pointerup', lift);
  img.addEventListener('pointercancel', lift);
  // iOS opens the keyboard only from within a click, before the computer can say what was tapped.
  img.addEventListener('mousedown', (e) => e.preventDefault());
  img.addEventListener('click', (e) => {
    if (moved) return;
    const p = toPage(e.clientX, e.clientY);
    tapAt(e.clientX, e.clientY);
    // The last one is on top, more often than not.
    const spot = p && spots.filter((s) => p.x >= s.x && p.y >= s.y && p.x <= s.x + s.w && p.y <= s.y + s.h).pop();
    if (!spot) return;
    setField(spot.kind === 'frame' ? 'text' : spot.kind);
    text.focus({ preventScroll: true });
  });
  document.addEventListener('gesturestart', (e) => e.preventDefault());

  text.addEventListener('focus', waits);
  text.addEventListener('blur', () => { startOver(); waits(); });
  text.addEventListener('input', () => { if (!flushing) flushing = setTimeout(flush, 40); });
  text.addEventListener('keydown', (e) => {
    if (e.isComposing) return;
    if (e.key === 'Enter' || e.key === 'Tab') { e.preventDefault(); press(e.key); }
    else if (e.key === 'Backspace' && !text.value) press('Backspace');
  });
  function press(key) {
    if (key === 'Backspace' && text.value) { flush(); text.value = [...text.value].slice(0, -1).join(''); flush(); return; }
    startOver(); // what was typed goes first
    input({ type: 'key', key });
  }
  // The keyboard stays open while the buttons under the picture are used.
  for (const b of document.querySelectorAll('.keys button')) {
    b.addEventListener('pointerdown', (e) => e.preventDefault());
    b.addEventListener('mousedown', (e) => e.preventDefault());
  }
  for (const b of document.querySelectorAll('[data-key]')) b.addEventListener('click', () => press(b.dataset.key));
  $('keyboard').addEventListener('click', () => { typing() ? text.blur() : text.focus({ preventScroll: true }); });
  function giveBack(fields) {
    startOver();
    $('giveback').disabled = true;
    send({ type: 'giveback', fields });
  }
  $('giveback').addEventListener('click', () => giveBack('ask'));
  $('more').addEventListener('click', () => { $('menu').hidden = !$('menu').hidden; });
  $('clean').addEventListener('click', () => { $('menu').hidden = true; $('busy').hidden = false; input({ type: 'clean' }); });
  $('leave').addEventListener('click', () => { send({ type: 'leave' }); showList(); });
  window.addEventListener('resize', () => setTimeout(() => {
    if (spaceId === null || (size && size.width === Math.round($('screen').getBoundingClientRect().width))) return;
    $('text').blur();
    // Turned. The size without the keyboard, which goes first.
    setTimeout(() => {
      const before = size;
      place(0);
      if (viewport() !== before) send({ type: 'viewport', viewport: size });
    }, 400);
  }, 300));

  start();
})();
`;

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
  <div id="screen"><img id="frame" alt="The tab on your computer" draggable="false"><p id="busy">Opening the tab...</p></div>
  <footer>
    <form id="send"><input id="text" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="send" placeholder="Tap a field above, then type here" aria-label="Text for the page"><button type="submit">Send</button></form>
    <div class="keys"><button data-key="Tab">Next field</button><button data-key="Backspace">Delete</button><button data-key="Enter">Enter</button></div>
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
#screen { flex: 1; min-height: 0; position: relative; overflow: hidden; background: #000; }
#frame { display: block; width: 100%; touch-action: none; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
#frame:not([src]) { visibility: hidden; }
#busy { position: absolute; inset: 40% 0 auto; text-align: center; margin: 0; }
footer { padding: 8px 10px max(8px, env(safe-area-inset-bottom)); background: #1a1a1c; }
.keys { display: flex; gap: 8px; margin-top: 8px; }
.keys button { flex: 1; font-size: 15px; padding: 6px; }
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

  // The visible part of the page, without the keyboard.
  let tapped = 0; // where in the picture the person tapped last, from its top
  const fit = () => {
    if (window.visualViewport) document.body.style.setProperty('--h', visualViewport.height + 'px');
    window.scrollTo(0, 0);
    // With the keyboard up only the top of the picture is left: keep the tapped field in view.
    const room = $('screen').clientHeight;
    img.style.marginTop = -Math.max(0, Math.min(tapped - room * 0.6, img.clientHeight - room)) + 'px';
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

  function setField(kind) {
    const t = $('text');
    const next = { password: ['password', 'off', 'text', 'Password'], code: ['text', 'one-time-code', 'numeric', 'Code'], email: ['text', 'off', 'email', 'Email or user name'] }[kind]
      || ['text', 'off', 'text', kind === 'text' ? 'Text for the field' : 'Tap a field above, then type here'];
    // Never shown in the open: what was typed as a password.
    if (t.type === 'password' && next[0] !== 'password') t.value = '';
    t.type = next[0];
    t.autocomplete = next[1];
    t.inputMode = next[2];
    t.placeholder = next[3];
  }

  let dialog = null;
  function onPage(p) {
    if (p.host !== undefined) {
      $('host').textContent = p.secure ? p.host : 'Not secure: ' + p.host;
      $('host').className = p.secure ? '' : 'open';
    }
    if (p.field !== undefined) setField(p.field);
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

  function connect() {
    clearTimeout(timer);
    if (ws || stopped) return;
    const mine = ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws.binaryType = 'blob';
    ws.onopen = () => { retry = 0; };
    ws.onmessage = (e) => {
      if (mine !== ws) return;
      if (typeof e.data !== 'string') {
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(e.data);
        img.src = url;
        $('busy').hidden = true;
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
  let down = null, moved = false, last = null, pending = null;
  img.addEventListener('pointerdown', (e) => {
    if (!e.isPrimary) return;
    e.preventDefault();
    img.setPointerCapture(e.pointerId);
    down = last = { x: e.clientX, y: e.clientY };
    moved = false;
  });
  img.addEventListener('pointermove', (e) => {
    if (!down || !e.isPrimary) return;
    if (!moved && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 10) moved = true;
    if (!moved) return;
    const at = toPage(down.x, down.y);
    const r = img.getBoundingClientRect();
    const scale = meta && r.width ? meta.width / r.width : 1;
    if (at) {
      if (!pending) { pending = { type: 'scroll', x: at.x, y: at.y, dx: 0, dy: 0 }; setTimeout(() => { input(pending); pending = null; }, 50); }
      pending.dx += (last.x - e.clientX) * scale;
      pending.dy += (last.y - e.clientY) * scale;
    }
    last = { x: e.clientX, y: e.clientY };
  });
  img.addEventListener('pointerup', (e) => {
    if (down && !moved) {
      const at = toPage(e.clientX, e.clientY);
      if (at) {
        input({ type: 'tap', x: at.x, y: at.y });
        tapped = e.clientY - img.getBoundingClientRect().top;
        const d = document.createElement('i');
        d.className = 'dot';
        d.style.left = e.clientX + 'px';
        d.style.top = e.clientY + 'px';
        document.body.append(d);
        setTimeout(() => d.remove(), 500);
      }
    }
    down = null;
  });
  img.addEventListener('pointercancel', () => { down = null; });

  $('send').addEventListener('submit', (e) => {
    e.preventDefault();
    const t = $('text').value;
    if (t) input({ type: 'text', text: t });
    $('text').value = '';
  });
  // The keyboard stays open while the buttons under the text are used.
  for (const b of document.querySelectorAll('[data-key], #send button')) b.addEventListener('pointerdown', (e) => e.preventDefault());
  for (const b of document.querySelectorAll('[data-key]')) b.addEventListener('click', () => {
    const t = $('text');
    // Text not sent yet goes first: Enter after a password should send both.
    if (t.value && b.dataset.key !== 'Backspace') { input({ type: 'text', text: t.value }); t.value = ''; }
    else if (t.value) { t.value = t.value.slice(0, -1); return; }
    input({ type: 'key', key: b.dataset.key });
  });
  function giveBack(fields) {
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
      if (viewport() !== before) send({ type: 'viewport', viewport: size });
    }, 400);
  }, 300));

  start();
})();
`;

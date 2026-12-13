// The one-time handoff page served by bridge/remote.ts. Plain HTML, CSS and script with no
// third-party code, served under a strict Content-Security-Policy.

export const PAGE_HTML = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover">
<meta name="referrer" content="no-referrer">
<title>Overtake handoff</title>
<link rel="stylesheet" href="/r/app.css">
</head>
<body>
<header><span id="status">Connecting...</span><button id="giveback" type="button" disabled>Give back</button></header>
<main id="screen"><img id="frame" alt="The handed-off tab"></main>
<footer>
  <form id="send"><input id="text" type="text" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" enterkeyhint="send" placeholder="Type, then Send"><button type="submit">Send</button></form>
  <div class="keys"><button type="button" data-key="Enter">Enter</button><button type="button" data-key="Backspace">Delete</button><button type="button" data-key="Tab">Tab</button><button type="button" data-key="Escape">Esc</button></div>
</footer>
<script src="/r/app.js"></script>
</body>
</html>
`;

export const PAGE_CSS = `
html, body { margin: 0; height: 100%; background: #111; color: #eee; font: 15px/1.3 -apple-system, system-ui, sans-serif; }
body { display: flex; flex-direction: column; }
header, footer { flex: none; padding: 8px; background: #1c1c1e; }
header { display: flex; align-items: center; gap: 8px; }
#status { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
main { flex: 1; overflow: hidden; touch-action: none; display: flex; justify-content: center; align-items: flex-start; }
#frame { max-width: 100%; max-height: 100%; user-select: none; -webkit-user-select: none; -webkit-touch-callout: none; }
form { display: flex; gap: 6px; }
input { flex: 1; min-width: 0; font-size: 16px; padding: 8px; border-radius: 8px; border: 1px solid #444; background: #000; color: #fff; }
button { font-size: 15px; padding: 8px 12px; border-radius: 8px; border: 1px solid #444; background: #2c2c2e; color: #fff; }
#giveback { background: #0a84ff; border-color: #0a84ff; }
button:disabled { opacity: 0.4; }
.keys { display: flex; gap: 6px; margin-top: 6px; }
.keys button { flex: 1; }
`;

export const PAGE_JS = `(() => {
  'use strict';
  const $ = (id) => document.getElementById(id);
  const status = (t) => { $('status').textContent = t; };
  const img = $('frame');
  let ws = null, meta = null, url = null, done = false, sid = null;

  // Take the token out of the address bar and history once it has been read.
  const m = /^\\/h\\/([A-Za-z0-9_-]{43})$/.exec(location.pathname);
  const token = m ? m[1] : null;
  if (token) history.replaceState(null, '', '/h/');

  function viewport() {
    const r = $('screen').getBoundingClientRect();
    return { width: Math.round(r.width), height: Math.round(r.height), dpr: window.devicePixelRatio || 2 };
  }

  function send(msg) { if (ws && ws.readyState === 1) ws.send(JSON.stringify(msg)); }

  function connect(first) {
    ws = new WebSocket((location.protocol === 'https:' ? 'wss://' : 'ws://') + location.host + '/ws');
    ws.binaryType = 'blob';
    ws.onopen = () => {
      const saved = JSON.parse(sessionStorage.getItem('overtake-remote') || 'null');
      if (first && token) send({ type: 'hello', token, viewport: viewport() });
      else if (saved) send({ type: 'resume', sid: saved.sid, resumeKey: saved.resumeKey, viewport: viewport() });
      else { status('This link has no session. Ask the agent for a new one.'); ws.close(); }
    };
    ws.onmessage = (e) => {
      if (typeof e.data !== 'string') {
        if (url) URL.revokeObjectURL(url);
        url = URL.createObjectURL(e.data);
        img.src = url;
        return;
      }
      const msg = JSON.parse(e.data);
      if (msg.type === 'session') {
        sid = msg.sid;
        if (msg.resumeKey) sessionStorage.setItem('overtake-remote', JSON.stringify({ sid: msg.sid, resumeKey: msg.resumeKey }));
        $('giveback').disabled = false;
        status('Connected. Tap the page, type below, then Give back.');
      } else if (msg.type === 'meta') {
        meta = msg;
      } else if (msg.type === 'notice') {
        status(msg.text);
      } else if (msg.type === 'closed') {
        done = true;
        sessionStorage.removeItem('overtake-remote');
        $('giveback').disabled = true;
        status(msg.reason);
      }
    };
    ws.onclose = () => {
      ws = null;
      if (done) return;
      if (!sid) { status('Could not connect.'); return; }
      status('Reconnecting...');
      setTimeout(() => connect(false), 1500);
    };
  }

  // Page coordinates (CSS pixels of the shown tab) for a point on the image.
  function toPage(clientX, clientY) {
    const r = img.getBoundingClientRect();
    if (!meta || !r.width || !r.height) return null;
    const x = (clientX - r.left) * (meta.width / r.width);
    const y = (clientY - r.top) * (meta.height / r.height);
    if (x < 0 || y < 0 || x > meta.width || y > meta.height) return null;
    return { x, y };
  }

  let down = null, moved = false, last = null, pendingScroll = null;
  img.addEventListener('pointerdown', (e) => {
    e.preventDefault();
    img.setPointerCapture(e.pointerId);
    down = { x: e.clientX, y: e.clientY };
    last = down;
    moved = false;
  });
  img.addEventListener('pointermove', (e) => {
    if (!down) return;
    if (!moved && Math.hypot(e.clientX - down.x, e.clientY - down.y) > 10) moved = true;
    if (!moved) return;
    const at = toPage(down.x, down.y);
    const r = img.getBoundingClientRect();
    const scale = meta && r.width ? meta.width / r.width : 1;
    if (at) {
      const dx = (last.x - e.clientX) * scale, dy = (last.y - e.clientY) * scale;
      if (pendingScroll) { pendingScroll.dx += dx; pendingScroll.dy += dy; }
      else {
        pendingScroll = { type: 'scroll', x: at.x, y: at.y, dx, dy };
        setTimeout(() => { send({ type: 'input', input: pendingScroll }); pendingScroll = null; }, 50);
      }
    }
    last = { x: e.clientX, y: e.clientY };
  });
  const up = (e) => {
    if (down && !moved) {
      const at = toPage(e.clientX, e.clientY);
      if (at) send({ type: 'input', input: { type: 'tap', x: at.x, y: at.y } });
    }
    down = null;
  };
  img.addEventListener('pointerup', up);
  img.addEventListener('pointercancel', () => { down = null; });

  $('send').addEventListener('submit', (e) => {
    e.preventDefault();
    const t = $('text').value;
    if (t) send({ type: 'input', input: { type: 'text', text: t } });
    $('text').value = '';
  });
  for (const b of document.querySelectorAll('[data-key]')) {
    b.addEventListener('click', () => send({ type: 'input', input: { type: 'key', key: b.dataset.key } }));
  }
  $('giveback').addEventListener('click', () => {
    $('giveback').disabled = true;
    send({ type: 'giveback' });
    status('Giving control back...');
  });

  let resizeTimer = null;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => send({ type: 'viewport', viewport: viewport() }), 300);
  });

  connect(true);
})();
`;

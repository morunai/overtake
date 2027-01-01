// Minimal local test server: static files + JSON API, loopback only.
import http from 'node:http';
import { readFile } from 'node:fs/promises';
import { extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('.', import.meta.url));
// `npm run test-site` listens on E2E_SITE_PORT (the port the e2e tests look for), else PORT.
const port = Number(process.env.E2E_SITE_PORT || process.env.PORT || 8765);
// Pages embed cross-site frames as http://localhost:__SITE_PORT__/...: the same server under
// another host name, so another site to the browser. The placeholder is replaced when a page
// is served, so the frames follow the port the main test site runs on.
const SITE_PORT_PLACEHOLDER = /__SITE_PORT__/g;
const types = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' };

// A tiny shop for the repro report test: the product page puts the session's form key in its
// form; adding to the cart posts the form and is answered by a redirect back to the page, like
// classic server-rendered shops. A wrong form key is dropped without an error.
let cartCount = 0;
const cookieOf = (req, name) => (req.headers.cookie || '').split(/;\s*/).map((c) => c.split('=')).find(([k]) => k === name)?.[1];
async function shop(req, res, url) {
  if (url.pathname === '/api/cart') {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ count: cartCount }));
    return;
  }
  if (url.pathname === '/shop/cart/add' && req.method === 'POST') {
    let body = '';
    for await (const chunk of req) body += chunk;
    const form = new URLSearchParams(body);
    if (form.get('form_key') && form.get('form_key') === cookieOf(req, 'fk')) cartCount += Number(form.get('qty') || 1);
    res.writeHead(302, { location: '/shop' });
    res.end();
    return;
  }
  const fk = cookieOf(req, 'fk') || Math.random().toString(36).slice(2, 10) + Date.now().toString(36);
  res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'set-cookie': `fk=${fk}; Path=/` });
  res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><title>Test Shop</title></head>
<body style="font:16px system-ui;padding:24px"><h1>Desk lamp</h1><p>Cart: <span id="count">...</span></p>
<form method="post" action="/shop/cart/add"><input type="hidden" name="form_key" value="${fk}"><input type="hidden" name="product" value="42">
<label>Qty <input name="qty" value="1" size="2"></label> <button id="add">Add to cart</button></form>
<script>fetch('/api/cart').then((r) => r.json()).then((j) => { document.getElementById('count').textContent = j.count; });</script></body></html>`);
}

function onePagePdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 300 200] /Contents 4 0 R /Resources << /Font << /F1 5 0 R >> >> >>',
    '<< /Length 38 >>\nstream\nBT /F1 24 Tf 40 90 Td (Test PDF) Tj ET\nendstream',
    '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
  ];
  let pdf = '%PDF-1.4\n';
  const offsets = objects.map((body, i) => {
    const at = pdf.length;
    pdf += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = pdf.length;
  pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return pdf;
}

/**
 * Start the test site on 127.0.0.1:p. sitePort is the port of the main test site, which the
 * pages' cross-site frames point at; it defaults to p. Copies on other ports (a second origin
 * for iframe tests) pass the main site's port.
 */
export function startTestServer(p = port, { sitePort = p } = {}) {
  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    if (url.pathname === '/api/1/envelope/') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
      return;
    }
    if (url.pathname === '/api/data') {
      // ?delay=ms answers late, like a real API, for the snapshot-after-action test.
      const delay = Math.min(Number(url.searchParams.get('delay')) || 0, 5000);
      if (delay) await new Promise((r) => setTimeout(r, delay));
      res.writeHead(200, { 'content-type': 'application/json', 'x-test-header': 'overtake' });
      res.end(JSON.stringify({ message: 'hello from api', query: Object.fromEntries(url.searchParams) }));
      return;
    }
    if (url.pathname === '/api/echo-header') {
      res.writeHead(200, { 'content-type': 'text/plain', 'cache-control': 'no-store' });
      res.end(String(req.headers['x-from-agent'] ?? ''));
      return;
    }
    if (url.pathname === '/api/auth-required') {
      // HTTP authentication: Chrome answers with its sign-in dialog over the tab.
      res.writeHead(401, { 'content-type': 'text/plain', 'www-authenticate': 'Basic realm="Overtake test"' });
      res.end('sign in');
      return;
    }
    if (url.pathname === '/slow.css') {
      // ?delay=ms: a render-blocking stylesheet that arrives late, so the page does not render
      // (and Chrome drops input to it) until then.
      const delay = Math.min(Number(url.searchParams.get('delay')) || 0, 10000);
      if (delay) await new Promise((r) => setTimeout(r, delay));
      res.writeHead(200, { 'content-type': 'text/css', 'cache-control': 'no-store' });
      res.end('body { outline: 0 }');
      return;
    }
    if (url.pathname === '/doc.pdf') {
      // A one-page PDF, for Chrome's PDF viewer in an <embed>.
      res.writeHead(200, { 'content-type': 'application/pdf' });
      res.end(onePagePdf());
      return;
    }
    if (url.pathname === '/late') {
      // Loads, then replaces itself with the main page a moment later, like an app
      // that redirects after its own load (auth checks, client routing).
      res.writeHead(200, { 'content-type': 'text/html' });
      res.end(`<!doctype html><title>Loading</title><p>Loading...</p><script>setTimeout(() => location.replace('/?from=late'), 400)</script>`);
      return;
    }
    if (url.pathname === '/moved') {
      // The server answers with another address.
      res.writeHead(302, { location: '/?from=moved' });
      res.end();
      return;
    }
    if (url.pathname === '/api/session') {
      // Fake login endpoint for the redaction test: a session cookie and a token in the body.
      res.writeHead(200, { 'content-type': 'application/json', 'set-cookie': 'sid=test-session-secret; Path=/; HttpOnly' });
      res.end(JSON.stringify({ ok: true, user: 'tester', access_token: 'test-access-secret' }));
      return;
    }
    if (url.pathname === '/shop' || url.pathname === '/shop/cart/add' || url.pathname === '/api/cart') return shop(req, res, url);
    if (url.pathname === '/download') {
      // ?delay=ms answers late, like an export the server builds first. ?moved=1 redirects first
      // (an app address that leads to a file server). ?file= names the file, percent-encoded as is.
      if (url.searchParams.get('moved')) {
        url.searchParams.delete('moved');
        res.writeHead(302, { location: `${url.pathname}${url.search}` });
        res.end();
        return;
      }
      const delay = Math.min(Number(url.searchParams.get('delay')) || 0, 10000);
      if (delay) await new Promise((r) => setTimeout(r, delay));
      const body = `report generated for ${url.searchParams.get('name') || 'test'}\n`;
      res.writeHead(200, { 'content-type': 'text/plain', 'content-disposition': url.searchParams.has('file') ? `attachment; filename*=UTF-8''${encodeURIComponent(url.searchParams.get('file'))}` : 'attachment; filename="overtake-report.txt"', 'content-length': Buffer.byteLength(body) });
      // ?cut=1 breaks the connection halfway.
      if (url.searchParams.get('cut')) return void res.write(body.slice(0, 5), () => setTimeout(() => res.destroy(), 100));
      res.end(body);
      return;
    }
    const rel = normalize(url.pathname === '/' ? '/index.html' : url.pathname).replace(/^(\.\.[/\\])+/, '');
    try {
      const ext = extname(rel);
      let body = await readFile(join(root, rel));
      if (ext === '.html') body = Buffer.from(body.toString('utf8').replace(SITE_PORT_PLACEHOLDER, String(sitePort)));
      res.writeHead(200, { 'content-type': types[ext] || 'application/octet-stream' });
      res.end(body);
    } catch {
      res.writeHead(404); res.end('not found');
    }
  });
  // Reject when the port is taken: without an error listener the failed listen never settles.
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(p, '127.0.0.1', () => {
      server.off('error', reject);
      resolve(server);
    });
  });
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  startTestServer().then(() => console.log(`test site on http://127.0.0.1:${port}`));
}

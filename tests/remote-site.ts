// A made-up sign-in for the remote handoff test and its video: a password step, a code split into
// one box per digit, and a payment form in a cross-site iframe (127.0.0.1 inside localhost).
import http from 'node:http';
import type { AddressInfo } from 'node:net';

const page = (title: string, body: string, script = '') => `<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title>
<style>body{font:16px/1.5 system-ui,sans-serif;margin:0;background:#f3f4f8;color:#1b1d29}main{max-width:420px;margin:8vh auto;background:#fff;border-radius:16px;padding:28px;box-shadow:0 8px 30px #0001}
h1{font-size:22px;margin:0 0 4px}p{color:#666;margin:0 0 18px}label{display:block;font-weight:600;margin:12px 0 4px}input{font:inherit;width:100%;box-sizing:border-box;padding:11px;border:1px solid #c9ccd8;border-radius:10px}
button{font:inherit;font-weight:600;width:100%;margin-top:18px;padding:12px;border:0;border-radius:10px;background:#3451d1;color:#fff}.code{display:flex;gap:8px}.code input{text-align:center;font-size:20px;padding:10px 0}iframe{border:0;width:100%;height:210px}#error{color:#c22}</style>
<main>${body}</main><script>${script}</script></html>`;

export interface RemoteSite { url: string; port: number; posts: Record<string, string>[]; close(): void }

export async function startRemoteSite(port = 0): Promise<RemoteSite> {
  const posts: Record<string, string>[] = [];
  const server = http.createServer((req, res) => {
    const html = (body: string) => { res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' }); res.end(body); };
    const path = (req.url ?? '/').split('?')[0];
    if (req.method === 'POST') {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const form = Object.fromEntries(new URLSearchParams(body));
        posts.push({ path, ...form });
        const to = path === '/login' ? (form.password === 'correct horse' ? '/code' : '/?failed=1') : path === '/code' ? '/billing' : '/paid';
        res.writeHead(303, { location: to });
        res.end();
      });
      return;
    }
    if (path === '/code') return html(page('Demo Bank: code', `<h1>Enter your code</h1><p>We sent a 6-digit code to your phone.</p><form method="post" action="/code"><div class="code">${'<input class="d" inputmode="numeric" maxlength="1" aria-label="Code digit">'.repeat(6)}</div><input type="hidden" name="code"></form>`,
      "const d=[...document.querySelectorAll('.d')];d[0].focus();d.forEach((x,i)=>{x.oninput=()=>{if(x.value&&d[i+1])d[i+1].focus();const c=d.map(y=>y.value).join('');if(c.length===6){document.querySelector('[name=code]').value=c;document.forms[0].submit()}};x.onkeydown=e=>{if(e.key==='Backspace'&&!x.value&&d[i-1])d[i-1].focus()}})"));
    if (path === '/billing') return html(page('Demo Bank: card', `<h1>Confirm your card</h1><p>The form below comes from another site.</p><iframe src="http://127.0.0.1:${(server.address() as AddressInfo).port}/card"></iframe>`,
      "addEventListener('message',e=>{if(e.data==='ok')location='/done'})"));
    if (path === '/card') return html(page('Card', '<form><label for="cvc">Security code</label><input id="cvc" inputmode="numeric" maxlength="4"><button>Confirm</button></form>',
      "document.body.style.background='#fff';document.querySelector('main').style.margin=0;document.forms[0].onsubmit=e=>{e.preventDefault();if(cvc.value==='123')parent.postMessage('ok','*')}"));
    if (path === '/done') return html(page('Demo Bank: account', '<h1>Welcome back</h1><p>You are signed in.</p><b id="balance">Balance: 1,234.00</b>'));
    if (path === '/dialog') return html(page('Demo dialog', '<h1>Delete?</h1><p id="r">nothing yet</p><button onclick="r.textContent=confirm(\'Delete the demo item?\')?\'deleted\':\'kept\'">Delete</button>'));
    // A wide and long page that knows nothing of phones.
    if (path === '/dash') return html(`<!doctype html><html lang="en"><meta charset="utf-8"><title>Demo dashboard</title><style>body{margin:0;font:14px system-ui;width:1400px}nav{float:left;width:220px;height:2400px;background:#1b1d29;color:#fff;padding:16px;box-sizing:border-box}main{margin-left:240px;padding:16px}td,th{border-bottom:1px solid #ddd;padding:12px 24px;text-align:left}input{font:inherit;padding:8px;width:260px}</style>
<nav>Overview<br><br>Reports<br><br>Settings</nav><main><h1>Orders</h1><input id="find" placeholder="Find an order"> <b id="got"></b><table><tr>${'<th>Column</th>'.repeat(8)}</tr>${Array.from({ length: 50 }, (_, i) => `<tr>${`<td>Row ${i + 1}</td>`.repeat(7)}<td><button onclick="got.textContent='opened ${i + 1}'">Open ${i + 1}</button></td></tr>`).join('')}</table></main></html>`);
    if (path === '/') return html(page('Demo Bank: sign in', `<h1>Demo Bank</h1><p>Sign in to go on.</p>${req.url!.includes('failed') ? '<p id="error">That password is not right.</p>' : ''}<form method="post" action="/login"><label for="user">User name</label><input id="user" name="user" autocomplete="username"><label for="password">Password</label><input id="password" name="password" type="password" autocomplete="current-password"><button>Sign in</button></form>`));
    res.writeHead(404);
    res.end();
  });
  await new Promise<void>((r) => server.listen(port, '127.0.0.1', () => r()));
  const p = (server.address() as AddressInfo).port;
  return { url: `http://localhost:${p}`, port: p, posts, close: () => { server.close(); server.closeAllConnections(); } };
}

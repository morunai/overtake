import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isSensitiveName, redactBody, redactCdp, redactHeaders, redactNetworkEntry, redactUrl } from '../../mcp/redact.ts';

const SECRET = 'eyJhbGciOiJSUzI1NiJ9.payload.signature';

test('redact: auth headers keep the scheme and hide the credential', () => {
  const h = redactHeaders({ Authorization: `Bearer ${SECRET}`, 'Proxy-Authorization': 'Basic dXNlcjpwYXNz', 'Content-Type': 'application/json' }) as Record<string, string>;
  assert.equal(h.Authorization, `Bearer [redacted ${SECRET.length} chars]`);
  assert.equal(h['Proxy-Authorization'], 'Basic [redacted 12 chars]');
  assert.equal(h['Content-Type'], 'application/json');
  assert.ok(!JSON.stringify(h).includes(SECRET));
});

test('redact: cookies keep names and attributes, hide values', () => {
  const h = redactHeaders({
    cookie: 'sid=abc123; theme=dark',
    'set-cookie': 'sid=abc123; Path=/; HttpOnly\nrefresh=zzz999; Secure',
  }) as Record<string, string>;
  assert.equal(h.cookie, 'sid=[redacted 6 chars]; theme=[redacted 4 chars]');
  assert.equal(h['set-cookie'], 'sid=[redacted 6 chars]; Path=/; HttpOnly\nrefresh=[redacted 6 chars]; Secure');
});

test('redact: custom token and key headers are masked, ordinary headers are not', () => {
  const h = redactHeaders({ 'X-Api-Key': 'k-123', 'X-CSRF-Token': 'c-1', 'X-Session-Id': 's-1', 'X-Request-Id': 'r-1', Accept: '*/*' }) as Record<string, string>;
  assert.equal(h['X-Api-Key'], '[redacted 5 chars]');
  assert.equal(h['X-CSRF-Token'], '[redacted 3 chars]');
  assert.equal(h['X-Session-Id'], '[redacted 3 chars]');
  assert.equal(h['X-Request-Id'], 'r-1');
  assert.equal(h.Accept, '*/*');
});

test('redact: sensitive query parameters only', () => {
  assert.equal(
    redactUrl('https://a.test/cb?code=1&access_token=abc&state=x&page=2#frag'),
    `https://a.test/cb?code=1&access_token=${encodeURIComponent('[redacted 3 chars]')}&state=x&page=2#frag`,
  );
  assert.equal(redactUrl('https://a.test/plain'), 'https://a.test/plain');
});

test('redact: sensitive fragment parameters (OAuth implicit flow, hash routes)', () => {
  const R = (n: number) => encodeURIComponent(`[redacted ${n} chars]`);
  // Fragment with a token and no query.
  assert.equal(
    redactUrl(`https://a.test/checkout#access_token=${SECRET}&token_type=bearer&state=xyz`),
    `https://a.test/checkout#access_token=${R(SECRET.length)}&token_type=bearer&state=xyz`,
  );
  // Hash-routed app: a query after the route inside the fragment.
  assert.equal(
    redactUrl(`https://a.test/#/callback?id_token=${SECRET}&page=2`),
    `https://a.test/#/callback?id_token=${R(SECRET.length)}&page=2`,
  );
  // No fragment, no sensitive params; plain anchors and routes stay as they are.
  assert.equal(redactUrl('https://a.test/list?page=2&sort=asc'), 'https://a.test/list?page=2&sort=asc');
  assert.equal(redactUrl('https://a.test/docs#section-2'), 'https://a.test/docs#section-2');
  assert.equal(redactUrl('https://a.test/#/orders/12'), 'https://a.test/#/orders/12');
  // Query and fragment both carry secrets: both are masked, the rest is kept.
  const both = redactUrl(`https://a.test/cb?code=1&api_key=k123&page=2#access_token=${SECRET}&state=s`);
  assert.equal(both, `https://a.test/cb?code=1&api_key=${R(4)}&page=2#access_token=${R(SECRET.length)}&state=s`);
  assert.ok(!both.includes(SECRET) && !both.includes('k123'));
  // A "?" inside a fragment value is not a route: the token before it is still masked.
  assert.equal(
    redactUrl(`https://a.test/cb#access_token=${SECRET}&state=/next?tab=1`),
    `https://a.test/cb#access_token=${R(SECRET.length)}&state=/next?tab=1`,
  );
  // A value that carries its own query has its parameters masked too.
  assert.equal(
    redactUrl(`https://a.test/cb#state=/next?token=${SECRET}&page=2`),
    `https://a.test/cb#state=/next?token=${R(SECRET.length)}&page=2`,
  );
  assert.equal(
    redactUrl(`https://a.test/login?next=/cart?session=${SECRET}`),
    `https://a.test/login?next=/cart?session=${R(SECRET.length)}`,
  );
  // "?" is legal inside a query name: a sensitive name stays sensitive.
  const named = redactUrl(`https://a.test/?access_token?ignored=${SECRET}`);
  assert.ok(!named.includes(SECRET), named);
  assert.ok(!JSON.stringify(redactCdp({ url: `https://a.test/?access_token?ignored=${SECRET}` })).includes(SECRET));
  // A page-controlled chain of nested queries is handled without exhausting the stack.
  const deep = `https://a.test/#${'x=?'.repeat(20000)}token=${SECRET}`;
  const out = redactUrl(deep);
  assert.ok(!out.includes(SECRET));
  assert.ok(out.endsWith(`token=${R(SECRET.length)}`));
  // The route is not part of the name: an undecodable route does not hide an encoded name,
  // and safe names after a route stay readable.
  assert.ok(!redactUrl(`https://a.test/#/bad%FF?%74oken?x=${SECRET}`).includes(SECRET));
  assert.equal(redactUrl('https://a.test/#/callback?author=Alice'), 'https://a.test/#/callback?author=Alice');
  assert.equal(redactUrl('https://a.test/#/callback?token_type=bearer'), 'https://a.test/#/callback?token_type=bearer');
  assert.equal(redactUrl('https://a.test/#/auth/callback?code=1&page=2'), 'https://a.test/#/auth/callback?code=1&page=2');
});

test('redactCdp: page data with URL-like key names is left alone', () => {
  const r = { result: { type: 'object', value: { curl: 'curl -H "#token=example" https://a.test/', referrer: 'not a url #token=x', title: 'x' } } };
  assert.deepEqual(redactCdp(r), r);
});

test('redact: JSON bodies, nested and in arrays', () => {
  const out = JSON.parse(redactBody(JSON.stringify({ user: 'moru', password: 'hunter2', nested: { refresh_token: 'r', items: [{ apiKey: 'k', id: 1 }] }, max_tokens: 1024 }))!);
  assert.equal(out.user, 'moru');
  assert.equal(out.password, '[redacted 7 chars]');
  assert.equal(out.nested.refresh_token, '[redacted 1 chars]');
  assert.equal(out.nested.items[0].apiKey, '[redacted 1 chars]');
  assert.equal(out.nested.items[0].id, 1);
  assert.equal(out.max_tokens, 1024, 'token counts are not secrets');
});

test('redact: everything under a sensitive JSON key is masked, arrays and objects included', () => {
  const body = JSON.stringify({ token: [SECRET, 'two'], nested: { password: { value: SECRET, n: 123456 } }, session: [{ id: SECRET, active: true }], keep: 'visible' });
  const out = JSON.parse(redactBody(body, 'application/json')!);
  assert.deepEqual(out.token, [`[redacted ${SECRET.length} chars]`, '[redacted 3 chars]'], 'shape kept, every item masked');
  assert.deepEqual(out.nested.password, { value: `[redacted ${SECRET.length} chars]`, n: '[redacted 6 chars]' });
  assert.deepEqual(out.session, [{ id: `[redacted ${SECRET.length} chars]`, active: true }]);
  assert.equal(out.keep, 'visible');
  assert.ok(!JSON.stringify(out).includes(SECRET));
  assert.ok(!JSON.stringify(out).includes('123456'));
  const entry = redactNetworkEntry({ requestId: '1', url: 'https://a.test/api', method: 'POST', mimeType: 'application/json', requestHeaders: {}, postData: body, responseBody: body });
  assert.ok(!JSON.stringify(entry).includes(SECRET), 'network entries use the same masking');
});

test('redact: JSON nested deeper than the walk limit is masked, not passed through', () => {
  let deep: unknown = { secret_note: SECRET };
  for (let i = 0; i < 30; i++) deep = { level: deep };
  const out = redactBody(JSON.stringify(deep))!;
  assert.ok(!out.includes(SECRET), out.slice(0, 200));
  let underKey: unknown = SECRET;
  for (let i = 0; i < 30; i++) underKey = [underKey];
  assert.ok(!redactBody(JSON.stringify({ token: underKey }))!.includes(SECRET));
});

test('redact: form bodies with bracketed and dotted field names', () => {
  for (const ct of [undefined, 'application/x-www-form-urlencoded']) {
    for (const name of ['password[]', 'user[password]', 'user%5Bpassword%5D', 'user[pass]', 'user[token][0]', 'auth.token']) {
      const out = redactBody(`${name}=${SECRET}&page=2`, ct)!;
      assert.ok(!out.includes(SECRET), `${name} (${ct ?? 'no content type'}): ${out}`);
      assert.ok(out.startsWith(`${name}=`) && out.endsWith('&page=2'), out);
    }
  }
  assert.equal(redactBody('user[name]=alice&page=2'), 'user[name]=alice&page=2');
  assert.equal(isSensitiveName('user[pass]'), true);
  assert.equal(isSensitiveName('oauth[token_type]'), true, 'any sensitive part counts');
  assert.equal(isSensitiveName('user[author]'), false);
  assert.equal(isSensitiveName('usage.total_tokens'), false);});

test('redact: form bodies; plain text and invalid JSON pass through', () => {
  assert.equal(redactBody('username=moru&password=hunter2', 'application/x-www-form-urlencoded'), `username=moru&password=${encodeURIComponent('[redacted 7 chars]')}`);
  assert.equal(redactBody('hello world'), 'hello world');
  assert.equal(redactBody('{not json'), '{not json');
  assert.equal(redactBody(undefined), undefined);
});

test('redact: name rules avoid common false positives', () => {
  for (const n of ['password', 'passwd', 'client_secret', 'id_token', 'sessionid', 'X-Auth-Token', 'api_key', 'otp', 'mfa_otp']) assert.ok(isSensitiveName(n), n);
  for (const n of ['author', 'passenger', 'compass', 'footprint', 'max_tokens', 'maxTokens', 'token_type', 'expires_in', 'page']) assert.ok(!isSensitiveName(n), n);
});

test('redact: a whole network entry leaks nothing', () => {
  const e = redactNetworkEntry({
    requestId: '1', url: `https://api.test/v1/posts?token=${SECRET}`, method: 'POST', mimeType: 'application/json',
    requestHeaders: { Authorization: `Bearer ${SECRET}`, 'Content-Type': 'application/json' },
    responseHeaders: { 'set-cookie': `sid=${SECRET}; HttpOnly` },
    postData: JSON.stringify({ title: 'hi', session: SECRET }),
    responseBody: JSON.stringify({ ok: true, access_token: SECRET }),
  });
  assert.ok(!JSON.stringify(e).includes(SECRET), JSON.stringify(e));
  assert.equal(JSON.parse(e.postData as string).title, 'hi');
  assert.equal(JSON.parse(e.responseBody as string).ok, true);
});

test('redactCdp: Network events (headers objects, raw header text, associated cookies)', () => {
  const ev = redactCdp({
    requestId: '1',
    request: { url: `https://api.test/x?token=${SECRET}&q=1`, method: 'POST', headers: { Authorization: `Bearer ${SECRET}`, Accept: '*/*' }, postData: JSON.stringify({ password: SECRET, user: 'u' }) },
    headersText: `POST /x HTTP/1.1\r\nCookie: sid=${SECRET}\r\nAccept: */*\r\n`,
    associatedCookies: [{ cookie: { name: 'sid', value: SECRET, domain: 'api.test' }, blockedReasons: [] }],
  }) as any;
  assert.ok(!JSON.stringify(ev).includes(SECRET), JSON.stringify(ev));
  assert.equal(ev.request.headers.Accept, '*/*');
  assert.match(ev.request.url, /q=1/);
  assert.match(ev.headersText, /Accept: \*\/\*/);
  assert.equal(ev.associatedCookies[0].cookie.name, 'sid');
  assert.equal(ev.associatedCookies[0].cookie.domain, 'api.test');
});

test('redactCdp: Fetch header entries, cookies list, plain and base64 bodies', () => {
  const fetchPaused = redactCdp({ responseHeaders: [{ name: 'Set-Cookie', value: `sid=${SECRET}; HttpOnly` }, { name: 'Content-Type', value: 'text/html' }] }) as any;
  assert.equal(fetchPaused.responseHeaders[1].value, 'text/html');
  const cookies = redactCdp({ cookies: [{ name: 'sid', value: SECRET, httpOnly: true }] }) as any;
  assert.equal(cookies.cookies[0].name, 'sid');
  assert.equal(cookies.cookies[0].httpOnly, true);
  const plain = redactCdp({ body: JSON.stringify({ access_token: SECRET, ok: true }), base64Encoded: false }) as any;
  assert.equal(JSON.parse(plain.body).ok, true);
  const b64 = redactCdp({ body: Buffer.from(JSON.stringify({ refresh_token: SECRET })).toString('base64'), base64Encoded: true }) as any;
  assert.ok(!Buffer.from(b64.body, 'base64').toString().includes(SECRET));
  const binary = Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64');
  assert.equal((redactCdp({ body: binary, base64Encoded: true }) as any).body, binary, 'binary bodies untouched');
  for (const v of [fetchPaused, cookies, plain]) assert.ok(!JSON.stringify(v).includes(SECRET), JSON.stringify(v));
});

test('redactCdp: unrelated results pass through unchanged', () => {
  const r = { result: { type: 'number', value: 42 }, frameTree: { frame: { id: 'f', url: 'https://a.test/page?x=1' } } };
  assert.deepEqual(redactCdp(r), r);
});

test('redactCdp: navigation history, frames and targets mask fragment tokens', () => {
  const url = `https://a.test/checkout#access_token=${SECRET}`;
  const r = redactCdp({
    currentIndex: 1,
    entries: [
      { id: 1, url: 'https://a.test/', userTypedURL: 'https://a.test/', title: 'Home', transitionType: 'typed' },
      { id: 2, url, userTypedURL: url, title: 'Checkout', transitionType: 'link' },
    ],
    frameTree: { frame: { id: 'f', url: 'https://a.test/checkout', urlFragment: `#access_token=${SECRET}`, unreachableUrl: url } },
    targetInfos: [{ targetId: 't', type: 'page', url, title: 'Checkout' }],
    request: { url: 'https://a.test/api', urlFragment: `#token=${SECRET}`, referrer: url },
  }) as { entries: Array<{ url: string; userTypedURL: string; title: string }>; frameTree: { frame: { urlFragment: string } } };
  const s = JSON.stringify(r);
  assert.ok(!s.includes(SECRET), s);
  assert.equal(r.entries[0].url, 'https://a.test/');
  assert.equal(r.entries[1].title, 'Checkout');
  assert.ok(r.entries[1].url.startsWith('https://a.test/checkout#access_token='));
  assert.ok(r.frameTree.frame.urlFragment.startsWith('#access_token='));
});

test('redact: JSON that does not parse is masked by its names: cut, several values, or inside other text', () => {
  const secret = 'dummy-secret-1';
  const masked = `"[redacted ${secret.length} chars]"`;
  for (const [body, out] of [
    [`{"access_token":"${secret}","items":["a","b`, `{"access_token":${masked},"items":["a","b`],
    [`{"id":1,"password" : "${secret}`, `{"id":1,"password" : ${masked}`],
    [`)]}',\n{"csrf_token":"${secret}","ok":true}`, `)]}',\n{"csrf_token":${masked},"ok":true}`],
    [`data: {"token":"${secret}"}\n\ndata: {"token":"${secret}","n":1}`, `data: {"token":${masked}}\n\ndata: {"token":${masked},"n":1}`],
    [`<p>5" wide</p><script>var S={"session":"${secret}","author":"Ann"}</script>`, `<p>5" wide</p><script>var S={"session":${masked},"author":"Ann"}</script>`],
    [`{"to\\u006ben":"${secret}","x`, `{"to\\u006ben":${masked},"x`],
    ['{"secret":12345,"n":1', '{"secret":"[redacted 5 chars]","n":1'],
    ['{"token":null,"secret":true,"a', '{"token":null,"secret":true,"a'],
  ]) assert.equal(redactBody(body), out);
  // An object or an array under such a name goes as a whole, also with brackets in its strings.
  for (const value of [`{"a":"}","b":"${secret}"}`, `["]\\"",{"b":["${secret}"]}]`]) {
    const out = redactBody(`{"auth":${value},"keep":"me","cut":"`)!;
    assert.ok(!out.includes(secret) && out.includes(',"keep":"me","cut":"'), out);
  }
  assert.ok(!redactBody(`{"auth":{"a":[1,"${secret}`)!.includes(secret));
});

test('redact: multipart form fields', () => {
  const part = (name: string, value: string) => `------x\r\nContent-Disposition: form-data; name="${name}"\r\n\r\n${value}\r\n`;
  const out = redactBody(`${part('user', 'moru')}${part('password', 'line\r\n--two')}${part('note', 'hi')}------x--\r\n`, 'multipart/form-data; boundary=----x');
  assert.equal(out, `${part('user', 'moru')}${part('password', '[redacted 11 chars]')}${part('note', 'hi')}------x--\r\n`);
});

test('redact: XML, whole or cut', () => {
  const xml = 'text/xml; charset=utf-8';
  for (const [body, out] of [
    ['<login><username>bob</username><password>dummy-1</password></login>', '<login><username>bob</username><password>[redacted 7 chars]</password></login>'],
    ['<?xml version="1.0"?>\n<s:Body><w:Password Type="text">dummy-1</w:Password><w:Nonce/></s:Body>', '<?xml version="1.0"?>\n<s:Body><w:Password Type="text">[redacted 7 chars]</w:Password><w:Nonce/></s:Body>'],
    ['<a><auth><token>x</token><auth>y</auth>z</auth><b>keep</b></a>', '<a><auth>[redacted 31 chars]</auth><b>keep</b></a>'],
    ['<a><token/><password></password><b>keep</b><secret>dum', '<a><token/><password></password><b>keep</b><secret>[redacted 3 chars]'],
    [`<user name="bob" password="dummy-1" api-key = 'k' id="1"/>`, '<user name="bob" password="[redacted 7 chars]" api-key = "[redacted 1 chars]" id="1"/>'],
    ['<user id="1" password="dum', '<user id="1" password="[redacted 3 chars]"'],
  ]) {
    assert.equal(redactBody(body, xml), out);
    assert.equal(redactBody(body), out, 'also without a content type');
  }
  const page = '<!DOCTYPE html><auth-panel>Sign in</auth-panel>';
  assert.equal(redactBody(page, 'text/html'), page);
  assert.equal(redactBody(page), page);
});

test('redact: name=value pairs in plain text', () => {
  const plain = 'text/plain;charset=UTF-8';
  assert.equal(redactBody('user=bob&password=dummy one&page=2', plain), 'user=bob&password=[redacted 9 chars]&page=2');
  assert.equal(redactBody('user=bob&password=dummy one'), 'user=bob&password=[redacted 9 chars]');
  assert.equal(redactBody('# settings\r\nAPI_KEY=dummy one\r\nMODE=a b\r\n', plain), '# settings\r\nAPI_KEY=[redacted 9 chars]\r\nMODE=a b\r\n');
  assert.equal(redactBody('The token = sign is here, a=b too', plain), 'The token = sign is here, a=b too');
  const script = '\ntoken=read()\n';
  assert.equal(redactBody(script, 'text/javascript'), script);
});

test('redact: a long body takes no long time, whatever is in it', () => {
  const at = Date.now();
  for (const s of [`${'a=x&'.repeat(5000)} `, '"'.repeat(500_000), '"a":'.repeat(100_000), '{"token":['.repeat(50_000), `{"token":"${'\\n'.repeat(2_000_000)}`, `--x\n${'name="a"\n'.repeat(50_000)}`,
    `<${'a'.repeat(500_000)}`, `<doc><file>${'0a1b2c3d'.repeat(3_000_000)}</file></doc>`, '<token>'.repeat(100_000), '<a '.repeat(200_000), `<a ${' '.repeat(500_000)}`, `<a ${'b="'.repeat(200_000)}`, `<a ${"b='".repeat(200_001)}`, `a=${' b'.repeat(200_000)}${'&a'.repeat(200_000)}`]) redactBody(s);
  assert.ok(Date.now() - at < 5000, `${Date.now() - at} ms`);
});

test('a request detail is masked before its bodies are cut', async () => {
  const { EventEmitter } = await import('node:events');
  const { Engine } = await import('../../mcp/engine.ts');
  const body = JSON.stringify({ access_token: SECRET, user: { password: SECRET }, rows: 'r'.repeat(120_000) });
  const client: any = Object.assign(new EventEmitter(), {
    agentKey: 'me',
    request: async (_op: string, args: any) => (args.method === 'Network.getResponseBody' ? { body, base64Encoded: false } : args.method === 'Network.getRequestPostData' ? { postData: body } : { frameTree: { frame: { id: 'F' } }, result: {} }),
  });
  const engine = new Engine(client);
  const event = (method: string, params: unknown) => client.emit('event', { type: 'cdp', tabId: 1, method, params });
  client.emit('event', { type: 'control', space: { spaceId: 7, control: 'AGENT_CONTROL', owner: 'me', tabs: [{ tabId: 1 }] } });
  event('Network.requestWillBeSent', { requestId: 'r', type: 'Fetch', request: { url: 'https://a.test/api', method: 'POST', headers: {}, hasPostData: true } });
  event('Network.loadingFinished', { requestId: 'r' });
  const d = await engine.networkDetail(1, 'r');
  assert.ok(!JSON.stringify(d).includes(SECRET), JSON.stringify(d).slice(0, 300));
  assert.match(d.responseBody!, /^\{"access_token":"\[redacted/);
  assert.deepEqual([d.postData!.length, d.responseBody!.length, d.responseBodyTruncated], [20_000, 100_000, true]);
});

test('redact: URLs in headers and redirects are masked like the request URL', () => {
  const page = 'https://a.example/reset?token=SECRET&lang=en';
  const e = redactNetworkEntry({ url: 'https://a.example/api', redirectedTo: 'https://a.example/cb#access_token=SECRET',
    requestHeaders: { Referer: page, ':path': '/reset?token=SECRET', accept: '*/*' },
    responseHeaders: { location: '/cb?code=1&access_token=SECRET', Refresh: '0; url=/x?token=SECRET', 'x-original-url': '/y?token=SECRET', etag: '"a?token=1"' } });
  assert.doesNotMatch(JSON.stringify(e), /SECRET/);
  assert.match(String((e.requestHeaders as Record<string, string>).Referer), /^https:\/\/a\.example\/reset\?token=.*&lang=en$/);
  assert.equal((e.requestHeaders as Record<string, string>).accept, '*/*');
  assert.equal((e.responseHeaders as Record<string, string>).etag, '"a?token=1"');
  const raw = redactCdp({ headersText: `GET / HTTP/1.1\r\nReferer: ${page}\r\nAccept:  */*\r\n`, responseHeaders: [{ name: 'Location', value: page }] });
  assert.doesNotMatch(JSON.stringify(raw), /SECRET/);
  assert.match((raw as { headersText: string }).headersText, /\r\nAccept:  \*\/\*\r\n$/);
});

test('redact: JSON and URLs inside JSON strings, and multipart names without quotes', () => {
  const inner = JSON.stringify({ password: 'SECRET', user: 'ann', deep: JSON.stringify({ token: 'SECRET' }) });
  const out = redactBody(JSON.stringify({ payload: inner, url: 'https://a.example/?token=SECRET', plain: '{ "a" : 1 }', text: '[note] hi' }))!;
  assert.doesNotMatch(out, /SECRET/);
  assert.equal(JSON.parse(JSON.parse(out).payload).user, 'ann');
  assert.equal(JSON.parse(out).plain, '{ "a" : 1 }');
  assert.equal(JSON.parse(out).text, '[note] hi');
  assert.doesNotMatch(redactBody('--b\r\nContent-Disposition: form-data; name=password\r\n\r\nSECRET\r\n--b--\r\n', 'multipart/form-data; boundary=b')!, /SECRET/);
});

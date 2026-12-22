// Redacts credentials from captured network traffic before it reaches the agent.
// Tool results go into the model's context (and often into logs and transcripts), so session
// tokens, cookies, API keys and passwords must never be returned verbatim.

const SENSITIVE_HEADERS = new Set([
  'authorization',
  'proxy-authorization',
  'cookie',
  'set-cookie',
  'x-api-key',
  'api-key',
  'x-auth-token',
  'x-access-token',
  'x-refresh-token',
  'x-csrf-token',
  'x-xsrf-token',
  'x-amz-security-token',
]);

/** Names (header, query parameter, JSON or form field) whose values are treated as secrets. */
const SENSITIVE_NAME = /(passw(or)?d|passphrase|^pass$|^pwd$|secret|token|api[-_]?key|session|cookie|credential|auth|signature|private[-_]?key|(^|[-_])otp($|[-_]))/i;

/** Names that look sensitive but are routinely harmless and useful for debugging. */
const SAFE_NAME = /^(author|authors|authority|authored|token_type|expires_in|session_state)$|(^|[-_])(max|input|output|total|completion|prompt)[-_]?tokens?$/i;

const isSensitivePart = (name: string) => !SAFE_NAME.test(name) && SENSITIVE_NAME.test(name);

/**
 * Form-style nested names ("user[pass]", "auth.token") are judged part by part, so a sensitive
 * part anywhere counts and a harmless one ("user[author]") does not.
 */
export const isSensitiveName = (name: string) => {
  if (!/[[\].]/.test(name)) return isSensitivePart(name);
  const parts = name.split(/[[\].]+/).filter(Boolean);
  return parts.length ? parts.some(isSensitivePart) : isSensitivePart(name);
};

/** A request or response header whose value is a credential. */
export const isSensitiveHeader = (name: string) => SENSITIVE_HEADERS.has(name.toLowerCase()) || isSensitiveName(name.toLowerCase());

/** Text that is one URL, or a path with a query or a fragment. */
const URL_TEXT = /^(?:[a-z][a-z\d+.-]*:\/\/|\/[^\s?#]*[?#])\S*$/i;

const mask = (value: string) => `[redacted ${value.length} chars]`;

/** Keep the auth scheme ("Bearer", "Basic") so the agent can still see what kind of auth was used. */
function maskHeader(name: string, value: string): string {
  const lower = name.toLowerCase();
  if (lower === 'authorization' || lower === 'proxy-authorization') {
    const m = /^(\w+)\s+(.+)$/s.exec(value);
    if (m) return `${m[1]} ${mask(m[2])}`;
  }
  if (lower === 'cookie') {
    return value.split(/;\s*/).map((pair) => {
      const i = pair.indexOf('=');
      return i < 0 ? pair : `${pair.slice(0, i)}=${mask(pair.slice(i + 1))}`;
    }).join('; ');
  }
  if (lower === 'set-cookie') {
    // One header may carry several cookies separated by newlines; keep attributes, mask values.
    return value.split('\n').map((line) => {
      const i = line.indexOf('=');
      const end = line.indexOf(';');
      if (i < 0) return line;
      const v = line.slice(i + 1, end < 0 ? undefined : end);
      return `${line.slice(0, i)}=${mask(v)}${end < 0 ? '' : line.slice(end)}`;
    }).join('\n');
  }
  return mask(value);
}

/** Headers that hold a URL, maybe with other text around it. */
const URL_HEADERS = new Set(['referer', 'location', 'content-location', 'refresh', ':path']);

/** A header's value as it may be shown: a credential masked, and what a URL carries in its query or
 *  fragment. */
function redactHeader(name: string, value: string): string {
  const lower = name.toLowerCase();
  if (SENSITIVE_HEADERS.has(lower) || isSensitiveName(lower)) return maskHeader(name, value);
  return URL_HEADERS.has(lower) || URL_TEXT.test(value) ? redactUrl(value) : value;
}

export function redactHeaders(headers: unknown): unknown {
  if (!headers || typeof headers !== 'object') return headers;
  const out: Record<string, unknown> = {};
  for (const [name, value] of Object.entries(headers as Record<string, unknown>)) {
    out[name] = typeof value === 'string' ? redactHeader(name, value) : value;
  }
  return out;
}

/**
 * Masks the values of sensitive names in "a=1&b=2" parameter text. A pair may start with a route
 * ("/callback?token=x", in a hash-routed fragment): the name is what follows the last "?". A value
 * may itself carry a query ("next=/cart?token=x"): its parameters are masked the same way.
 */
function redactParams(params: string): string {
  const decode = (s: string) => { try { return decodeURIComponent(s); } catch { return s; } };
  // Iterative on purpose: the text is page-controlled ("x=?x=?..." must not exhaust the stack).
  return params.split('&').map((pair) => {
    let out = '';
    let c = 0;
    for (;;) {
      const eq = pair.indexOf('=', c);
      if (eq < 0) return out + pair.slice(c);
      const raw = pair.slice(c, eq);
      // "?" may join a hash route to the name ("/callback?token") or be part of a query name
      // ("access_token?x"). Each part is decoded on its own; parts with "/" are routes.
      if (raw.split('?').some((part) => !part.includes('/') && isSensitiveName(decode(part)))) {
        return `${out}${raw}=${encodeURIComponent(mask(pair.slice(eq + 1)))}`;
      }
      const q = pair.indexOf('?', eq + 1);
      if (q < 0) return out + pair.slice(c);
      out += pair.slice(c, q + 1);
      c = q + 1;
    }
  }).join('&');
}

/**
 * Masks sensitive parameters in a URL fragment (without the leading "#"). OAuth implicit flows put
 * tokens there ("access_token=...&state=..."), and hash-routed apps put a query after the route
 * ("/callback?token=..."). A plain anchor ("section-2") is left alone.
 */
export function redactFragment(fragment: string): string {
  return fragment.includes('=') ? redactParams(fragment) : fragment;
}

/** Masks sensitive query and fragment parameter values; leaves the rest of the URL intact. */
export function redactUrl(url: string): string {
  const hash = url.indexOf('#');
  const head = hash < 0 ? url : url.slice(0, hash);
  const q = head.indexOf('?');
  const base = q < 0 ? head : head.slice(0, q + 1) + redactParams(head.slice(q + 1));
  return hash < 0 ? base : `${base}#${redactFragment(url.slice(hash + 1))}`;
}

/**
 * Everything under a sensitive key is a secret: arrays and objects keep their shape so the agent
 * can still see what was sent, but every string and number inside is masked. Too deep to walk
 * means fully masked, never passed through.
 */
function maskJsonSubtree(v: unknown, depth: number): unknown {
  if (typeof v === 'string' || typeof v === 'number') return mask(String(v));
  if (v === null || typeof v !== 'object') return v;
  if (depth > 20) return mask(JSON.stringify(v) ?? '');
  if (Array.isArray(v)) return v.map((x) => maskJsonSubtree(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = maskJsonSubtree(x, depth + 1);
  return out;
}

/** Text in a JSON value: JSON of its own (a payload a gateway or a queue wraps), or a URL. Text
 *  without a secret stays as it was written. */
function redactJsonString(text: string, depth: number): string {
  if (URL_TEXT.test(text)) return redactUrl(text);
  if (!/^\s*[[{]/.test(text)) return text;
  let inner: unknown;
  try { inner = JSON.parse(text); } catch { return redactJsonText(text); }
  const out = JSON.stringify(redactJsonValue(inner, depth + 1));
  return out === JSON.stringify(inner) ? text : out;
}

function redactJsonValue(v: unknown, depth = 0): unknown {
  if (typeof v === 'string') return depth > 20 && /^\s*[[{]/.test(v) ? mask(v) : redactJsonString(v, depth);
  if (v === null || typeof v !== 'object') return v;
  if (depth > 20) return mask(JSON.stringify(v) ?? '');
  if (Array.isArray(v)) return v.map((x) => redactJsonValue(x, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
    out[k] = isSensitiveName(k) ? maskJsonSubtree(x, depth + 1) : redactJsonValue(x, depth + 1);
  }
  return out;
}

/** A quoted name and the colon after it, as in JSON. */
const JSON_NAME = /"((?:[^"\\\r\n]|\\.){1,200})"\s*:\s*/g;

/** Where the JSON value at `at` ends: the end of the text when it is cut. Of what is not quoted only
 *  a number can be a secret (not true, null or a script's own code). */
function jsonValueEnd(text: string, at: number): number {
  let depth = 0;
  for (let i = at; i < text.length; i++) {
    const c = text[i];
    if (c === '"') {
      for (i++; i < text.length && text[i] !== '"'; i++) if (text[i] === '\\') i++;
    } else if (c === '{' || c === '[') depth++;
    else if (c === '}' || c === ']') depth--;
    else if (!depth) return i + /^(-?\d[\w.+-]*)?/.exec(text.slice(i, i + 100))![0].length;
    else continue;
    if (depth < 0) return i; // the end of what the name is in
    if (!depth) return Math.min(i + 1, text.length);
  }
  return text.length;
}

/**
 * Masks the values of sensitive names in text that is not one whole JSON value: a body that was
 * cut, several values in a row, or JSON inside a script or a page. Everything up to the end of a
 * value that is an object or an array is masked; one that is cut, up to the end of the text.
 */
function redactJsonText(text: string): string {
  let out = '', from = 0;
  JSON_NAME.lastIndex = 0;
  for (let m: RegExpExecArray | null; (m = JSON_NAME.exec(text));) {
    let name = m[1];
    if (name.includes('\\')) try { name = JSON.parse(`"${name}"`); } catch { /* as it is written */ }
    if (!isSensitiveName(name)) {
      JSON_NAME.lastIndex = m.index + m[1].length + 1; // its closing quote may open the next name
      continue;
    }
    const at = JSON_NAME.lastIndex;
    const end = jsonValueEnd(text, at);
    const value = text.slice(at, end);
    out += text.slice(from, at) + (value && `"${mask(value.replace(/^"|"$/g, ''))}"`);
    JSON_NAME.lastIndex = from = end;
  }
  return out + text.slice(from);
}

/** Masks the sensitive fields of a multipart/form-data body; its first line is the separator. */
function redactMultipart(body: string): string {
  const separator = body.trimStart().split(/\r?\n/, 1)[0];
  return body.split(separator).map((part) => {
    const head = /^\r?\n(?:[^\r\n]+\r?\n)+\r?\n/.exec(part)?.[0] ?? '';
    const name = /\bname=(?:"([^"\r\n]*)"|([^\s;"]+))/i.exec(head)?.slice(1).find((n) => n !== undefined);
    if (!name || !isSensitiveName(name)) return part;
    const end = /\r?\n$/.exec(part.slice(-2))?.[0] ?? '';
    return head + mask(part.slice(head.length, part.length - end.length)) + end;
  }).join(separator);
}

/** Masks XML text: the attributes with a sensitive name, and all that is in an element with one, up
 *  to the end of the text when it is cut. A namespace prefix is not part of the name. */
function redactXml(text: string): string {
  const sensitive = (name: string) => isSensitiveName(name.slice(name.indexOf(':') + 1));
  const xml = text.replace(/(?<![\w:.-])([\w:.-]{1,200})(\s{0,20}=\s{0,20})("[^"]*(?:"|$)|'[^']*(?:'|$))/g, (all, name: string, eq: string, value: string) =>
    (sensitive(name) ? `${name}${eq}"${mask(value.replace(/^["']|["']$/g, ''))}"` : all));
  let out = '', from = 0, inside = '', depth = 0;
  for (const m of xml.matchAll(/<(\/?)([\w:.-]{1,200})(?:\s[^<>]*|\/)?>/g)) {
    const [tag, close, name] = m;
    if (inside ? name !== inside : close || !sensitive(name)) continue;
    if (!close && tag.endsWith('/>')) continue;
    if (!inside) {
      out += xml.slice(from, from = m.index + tag.length);
      inside = name;
    }
    depth += close ? -1 : 1;
    if (depth) continue;
    out += m.index > from ? mask(xml.slice(from, m.index)) : '';
    from = m.index;
    inside = '';
  }
  return out + (inside && from < xml.length ? mask(xml.slice(from)) : xml.slice(from));
}

/** Masks "name=value" pairs in plain text, each up to the next "&" or the end of the line. */
const redactPairs = (text: string) => text.replace(/(^|[&\r\n])([\w.%[\]-]{1,200})=([^&\r\n]+)/g, (all, before: string, name: string, value: string) =>
  (isSensitiveName(name) ? `${before}${name}=${mask(value)}` : all));

/**
 * Masks sensitive fields in a request or response body: JSON (whole, cut, or inside other text),
 * form data (URL-encoded, multipart or plain name=value text) and XML; the rest is returned
 * unchanged. Mask a body before cutting it.
 */
export function redactBody(body: string | undefined, contentType = ''): string | undefined {
  if (!body) return body;
  const t = body.trimStart();
  if (t.startsWith('{') || t.startsWith('[')) {
    try {
      return JSON.stringify(redactJsonValue(JSON.parse(body)));
    } catch {
      return redactJsonText(body);
    }
  }
  const looksForm = /x-www-form-urlencoded/i.test(contentType) || /^[\w.%[\]-]+=\S*$/.test(body);
  if (looksForm) return redactUrl(`?${body}`).slice(1);
  let text = body;
  if (t.startsWith('--')) text = redactMultipart(body);
  else if (t.startsWith('<') && !/html/i.test(contentType) && !/^<(!doctype\s+)?html\b/i.test(t)) text = redactXml(body);
  else if (/text\/plain/i.test(contentType) || !contentType && /^[\w.%[\]-]+=/.test(body)) text = redactPairs(body);
  return redactJsonText(text);
}

const headerValue = (headers: unknown, name: string): string | undefined => {
  if (!headers || typeof headers !== 'object') return undefined;
  for (const [k, v] of Object.entries(headers as Record<string, unknown>)) if (k.toLowerCase() === name) return String(v);
  return undefined;
};

/** Redacts one captured network entry (as returned by browser_network get). */
export function redactNetworkEntry<T extends Record<string, unknown>>(e: T): T {
  return {
    ...e,
    url: typeof e.url === 'string' ? redactUrl(e.url) : e.url,
    ...(typeof e.redirectedTo === 'string' ? { redirectedTo: redactUrl(e.redirectedTo) } : {}),
    requestHeaders: redactHeaders(e.requestHeaders),
    responseHeaders: redactHeaders(e.responseHeaders),
    postData: redactBody(e.postData as string | undefined, headerValue(e.requestHeaders, 'content-type')),
    responseBody: redactBody(e.responseBody as string | undefined, (e.mimeType as string | undefined) ?? headerValue(e.responseHeaders, 'content-type')),
  };
}

// ---------------------------------------------------------------------------
// Raw CDP results and events (browser_cdp, browser_events)
//
// The same credentials appear in raw protocol data: Network.* events carry request and response
// headers (plus raw header text and associated cookies), Network.getResponseBody and
// Network.getRequestPostData return bodies, Network.getCookies returns cookie values, and
// Fetch.requestPaused carries headers as [{name, value}] arrays. This walks any CDP payload and
// masks those fields by key, leaving everything else unchanged.

const b64decode = (s: string) => Buffer.from(s, 'base64').toString('utf8');
const b64encode = (s: string) => Buffer.from(s, 'utf8').toString('base64');

/** Redact a header block given as raw text ("Name: value\r\n..."), as in *ExtraInfo.headersText. */
function redactHeadersText(text: string): string {
  return text.split(/(\r?\n)/).map((line) => {
    const i = line.indexOf(':');
    if (i <= 0) return line;
    const name = line.slice(0, i).trim();
    const value = line.slice(i + 1).trim();
    const shown = redactHeader(name, value);
    return shown === value ? line : `${line.slice(0, i)}: ${shown}`;
  }).join('');
}

/** Headers as an array of {name, value} entries (Fetch domain). */
function redactHeaderEntries(entries: unknown[]): unknown[] {
  return entries.map((h) => {
    if (!h || typeof h !== 'object') return h;
    const { name, value } = h as { name?: unknown; value?: unknown };
    if (typeof name !== 'string' || typeof value !== 'string') return h;
    return { ...(h as object), value: redactHeader(name, value) };
  });
}

/** A cookie object ({name, value, ...}) or a wrapper ({cookie: {...}, blockedReasons}). */
function redactCookie(c: unknown): unknown {
  if (!c || typeof c !== 'object') return c;
  const o = c as Record<string, unknown>;
  if (o.cookie && typeof o.cookie === 'object') return { ...o, cookie: redactCookie(o.cookie) };
  return typeof o.value === 'string' ? { ...o, value: mask(o.value) } : o;
}

function redactBase64Body(b: string): string {
  const text = b64decode(b);
  const out = redactBody(text);
  return out === text ? b : b64encode(out ?? '');
}

/** Other CDP fields that hold a URL (navigation history, frames, scripts). Only values that start
 *  with a scheme are treated as URLs, since redactCdp also walks page data returned by value. */
const CDP_URL_KEYS = new Set(['userTypedURL', 'unreachableUrl', 'baseURL', 'referrer', 'sourceURL', 'sourceMapURL', 'openerUrl']);

export function redactCdp(v: unknown, depth = 0): unknown {
  if (depth > 25 || v === null || typeof v !== 'object') return v;
  if (Array.isArray(v)) return v.map((x) => redactCdp(x, depth + 1));
  const o = v as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(o)) {
    if ((k === 'headers' || k === 'requestHeaders' || k === 'responseHeaders') && x && typeof x === 'object') {
      out[k] = Array.isArray(x) ? redactHeaderEntries(x) : redactHeaders(x);
    } else if (k === 'headersText' || k === 'requestHeadersText') {
      out[k] = typeof x === 'string' ? redactHeadersText(x) : x;
    } else if ((k === 'url' || k === 'documentURL' || k === 'redirectURL') && typeof x === 'string') {
      out[k] = redactUrl(x);
    } else if (CDP_URL_KEYS.has(k) && typeof x === 'string' && /^[a-z][a-z\d+.-]*:/i.test(x)) {
      out[k] = redactUrl(x);
    } else if (k === 'urlFragment' && typeof x === 'string') {
      out[k] = x.startsWith('#') ? `#${redactFragment(x.slice(1))}` : redactFragment(x);
    } else if (k === 'postData' && typeof x === 'string') {
      out[k] = redactBody(x);
    } else if (k === 'postDataEntries' && Array.isArray(x)) {
      out[k] = x.map((e) => (e && typeof e === 'object' && typeof (e as { bytes?: unknown }).bytes === 'string' ? { ...e, bytes: redactBase64Body((e as { bytes: string }).bytes) } : e));
    } else if (k === 'body' && typeof x === 'string') {
      out[k] = o.base64Encoded === true ? redactBase64Body(x) : redactBody(x);
    } else if ((k === 'cookies' || k === 'associatedCookies' || k === 'blockedCookies' || k === 'exemptedCookies') && Array.isArray(x)) {
      out[k] = x.map(redactCookie);
    } else if (k === 'cookie' && x && typeof x === 'object') {
      out[k] = redactCookie(x);
    } else {
      out[k] = redactCdp(x, depth + 1);
    }
  }
  return out;
}

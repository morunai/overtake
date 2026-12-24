// Remote handoff (experimental, off until the person turns it on in the overview). While a Space
// waits for the person after an agent's handoff, a phone the person has paired can show the
// handed-off tab and send taps and text to it. See docs/remote-handoff.md.
//
// Security
//  * Nothing listens until the extension says so. The switch, the paired devices and the pairing
//    code live in the extension; the broker keeps them in memory only.
//  * The listener binds 127.0.0.1. Reaching it from a phone is left to the person (Tailscale
//    Serve). Behind Tailscale only requests from a signed-in tailnet user are served, never Funnel.
//  * A phone pairs once with a short code from the overview, which works once, for two minutes and
//    five tries. It then holds a random 256-bit key in an HttpOnly cookie; only its hash is kept.
//    Nothing is served to a device that is not paired, and no link or key ever goes to an agent.
//  * Requests must name an allowed Host (no DNS rebinding); WebSockets and pairing must come from
//    that same origin.
//  * Only taps, scrolls, zoom, text and a short list of keys are accepted, and only for a Space that
//    waits in a handoff. No CDP passthrough, navigation, cookie, storage or file access.
//  * The log records sessions opening and closing, the Space and the reason. Never frames,
//    text, keys or codes.

import http from 'node:http';
import type { Duplex } from 'node:stream';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { acceptKey, encodeFrame, FrameReader, OP } from './ws.ts';
import { PAGE_HTML, PAGE_JS, PAGE_CSS } from './remote-page.ts';
import type { RemoteConfig, RemoteDevice, RemoteInput, RemoteKey, RemoteOp, RemotePage, RemoteViewport, RemoteWaiting } from '../shared/protocol.ts';

export const COOKIE = 'overtake_device';
const COOKIE_RE = /^([A-Za-z0-9_-]{12})\.([A-Za-z0-9_-]{43})$/;
const PAIR_TRIES = 5;
/** How long a session waits for a phone that went away (another app, a locked screen). */
const AWAY_MS = 5 * 60_000;
/** Bytes the phone has not read yet: above this, it gets only the latest picture. */
const MAX_BACKLOG = 1_000_000;
const PING_MS = 15_000;

const sha = (s: string) => createHash('sha256').update(s).digest();
const same = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

/** The extension's word, checked: it came as JSON. */
export function parseRemoteConfig(v: unknown): RemoteConfig | null {
  if (!v || typeof v !== 'object') return null;
  const o = v as Record<string, unknown>;
  if (typeof o.port !== 'number' || !Number.isInteger(o.port) || (o.port !== 0 && o.port < 1024) || o.port > 65535) return null;
  let publicUrl: string | null = null;
  if (typeof o.publicUrl === 'string' && o.publicUrl) {
    try {
      const u = new URL(o.publicUrl);
      if (u.protocol !== 'https:' || !u.hostname.endsWith('.ts.net')) return null;
      publicUrl = u.origin;
    } catch {
      return null;
    }
  }
  const devices = (Array.isArray(o.devices) ? o.devices : []).filter((d): d is RemoteDevice => typeof d?.id === 'string' && /^[0-9a-f]{64}$/.test(d?.hash)).slice(0, 20);
  return { port: o.port, publicUrl, devices };
}

// ---------------------------------------------------------------------------
// What the page may send

const KEYS: readonly RemoteKey[] = ['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];
const num = (v: unknown, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null);
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** One input message from the page, checked. Null means it is refused. */
export function parseRemoteInput(m: unknown): RemoteInput | null {
  if (!m || typeof m !== 'object') return null;
  const o = m as Record<string, unknown>;
  switch (o.type) {
    case 'tap': {
      const x = num(o.x, 0, 10_000), y = num(o.y, 0, 10_000);
      return x === null || y === null ? null : { type: 'tap', x, y };
    }
    case 'scroll': {
      const x = num(o.x, 0, 10_000), y = num(o.y, 0, 10_000), dx = num(o.dx, -1e6, 1e6), dy = num(o.dy, -1e6, 1e6);
      return x === null || y === null || dx === null || dy === null ? null : { type: 'scroll', x, y, dx: clamp(dx, -5000, 5000), dy: clamp(dy, -5000, 5000) };
    }
    case 'zoom': {
      const x = num(o.x, 0, 10_000), y = num(o.y, 0, 10_000), by = num(o.by, 0.05, 20), dx = num(o.dx, -5000, 5000), dy = num(o.dy, -5000, 5000);
      return x === null || y === null || by === null || dx === null || dy === null ? null : { type: 'zoom', x, y, by, dx, dy };
    }
    case 'text': {
      const back = o.back === undefined ? 0 : num(o.back, 0, 200);
      if (typeof o.text !== 'string' || o.text.length > 2000 || back === null || !Number.isInteger(back) || !(o.text.length || back)) return null;
      return { type: 'text', text: o.text, ...(back ? { back } : {}) };
    }
    case 'key':
      return (KEYS as readonly string[]).includes(o.key as string) ? { type: 'key', key: o.key as RemoteKey } : null;
    case 'dialog':
      return typeof o.accept === 'boolean' ? { type: 'dialog', accept: o.accept } : null;
    case 'clean':
      return { type: 'clean' };
  }
  return null;
}

export function parseViewport(v: unknown): RemoteViewport {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const n = (x: unknown, d: number) => (typeof x === 'number' && Number.isFinite(x) ? x : d);
  return {
    width: Math.round(clamp(n(o.width, 390), 240, 1024)),
    height: Math.round(clamp(n(o.height, 700), 200, 2000)),
    dpr: clamp(n(o.dpr, 2), 1, 3),
  };
}

function deviceName(ua: string | undefined): string {
  return /iPhone/.test(ua ?? '') ? 'iPhone' : /iPad/.test(ua ?? '') ? 'iPad' : /Android/.test(ua ?? '') ? 'Android' : /Macintosh/.test(ua ?? '') ? 'Mac' : 'Device';
}

// ---------------------------------------------------------------------------
// HTTP and WebSocket listener

export interface RemoteHooks {
  op(sid: string, op: RemoteOp): void;
  paired(device: RemoteDevice): void;
  /** The code is used up: paired, expired, or too many wrong tries. */
  pairingOver(reason: 'paired' | 'expired' | 'tries'): void;
  status(s: { listening: boolean; port: number; error?: string }): void;
  log(...args: unknown[]): void;
}

interface Session { sid: string; spaceId: number; deviceId: string; away: ReturnType<typeof setTimeout> | null }
interface Peer { sock: Duplex; deviceId: string; sid: string | null; closed: boolean; window: number; count: number; alive: boolean; /** The latest picture, held back while the phone is slow. */ late: (() => void) | null }

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'cross-origin-opener-policy': 'same-origin',
  'cross-origin-resource-policy': 'same-origin',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

export class RemoteServer {
  #hooks: RemoteHooks;
  #config: RemoteConfig | null = null;
  #server: http.Server | null = null;
  #port = 0;
  #peers = new Set<Peer>();
  #sessions = new Map<string, Session>();
  #waiting: RemoteWaiting[] = [];
  #pairing: { hash: Buffer; tries: number; timer: ReturnType<typeof setTimeout> } | null = null;
  #pinger: ReturnType<typeof setInterval> | null = null;
  /** Changes of the listener run one after another. */
  #queue: Promise<unknown> = Promise.resolve();

  constructor(hooks: RemoteHooks) {
    this.#hooks = hooks;
  }

  get port() {
    return this.#port;
  }

  /** Turn the listener on, change it, or (null) turn it off. */
  configure(config: RemoteConfig | null): Promise<unknown> {
    const run = this.#queue.then(() => this.#configure(config));
    this.#queue = run.catch(() => {});
    return run;
  }

  async #configure(config: RemoteConfig | null) {
    const before = this.#config;
    this.#config = config;
    // A device the person removed is out at once.
    for (const p of [...this.#peers]) if (!config?.devices.some((d) => d.id === p.deviceId)) this.#close(p, 'This phone is no longer paired.');
    for (const s of [...this.#sessions.values()]) if (!config?.devices.some((d) => d.id === s.deviceId)) this.#endSession(s, 'left', true);
    if (this.#server && config && before?.port === config.port) return this.#hooks.status({ listening: true, port: this.#port });
    this.#stopListening();
    if (!config) return this.#hooks.status({ listening: false, port: 0 });
    const server = http.createServer({ maxHeaderSize: 16_384, headersTimeout: 10_000, requestTimeout: 15_000 }, (req, res) => this.#request(req, res));
    server.maxConnections = 64;
    server.on('upgrade', (req, sock, head) => this.#upgrade(req, sock, head));
    server.on('clientError', (_e, sock) => sock.destroy());
    try {
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen({ host: '127.0.0.1', port: config.port, exclusive: true }, () => resolve());
      });
    } catch (e) {
      this.#hooks.log('remote handoff could not listen:', (e as NodeJS.ErrnoException).code ?? 'error');
      return this.#hooks.status({ listening: false, port: config.port, error: (e as NodeJS.ErrnoException).code === 'EADDRINUSE' ? `Port ${config.port} is in use by another program.` : 'The local bridge could not listen.' });
    }
    this.#server = server;
    this.#port = (server.address() as { port: number }).port;
    this.#pinger = setInterval(() => this.#ping(), PING_MS);
    this.#pinger.unref();
    this.#hooks.log('remote handoff listening on 127.0.0.1, port', this.#port);
    this.#hooks.status({ listening: true, port: this.#port });
  }

  #stopListening() {
    this.#stopPairing();
    if (this.#pinger) clearInterval(this.#pinger);
    this.#pinger = null;
    for (const s of [...this.#sessions.values()]) this.#endSession(s, 'left', true);
    for (const p of this.#peers) p.sock.destroy();
    this.#peers.clear();
    this.#server?.close();
    this.#server?.closeAllConnections();
    this.#server = null;
    this.#port = 0;
  }

  close() {
    this.#config = null;
    this.#stopListening();
  }

  /** Let one device pair with this code (null: no longer). */
  pair(code: unknown, ttlMs: number) {
    this.#stopPairing();
    if (typeof code !== 'string' || !/^\d{8}$/.test(code)) return;
    const timer = setTimeout(() => {
      this.#stopPairing();
      this.#hooks.pairingOver('expired');
    }, clamp(Number(ttlMs) || 0, 1000, 120_000));
    timer.unref();
    this.#pairing = { hash: sha(code), tries: 0, timer };
  }

  #stopPairing() {
    if (this.#pairing) clearTimeout(this.#pairing.timer);
    this.#pairing = null;
  }

  /** The Spaces that wait for the person. */
  waiting(spaces: unknown) {
    this.#waiting = (Array.isArray(spaces) ? spaces : []).filter((s) => Number.isInteger(s?.spaceId))
      .map((s) => ({ spaceId: s.spaceId, name: String(s.name ?? '').slice(0, 80), reason: String(s.reason ?? '').slice(0, 200), agent: String(s.agent ?? '').slice(0, 64) }));
    for (const p of this.#peers) this.#send(p, { type: 'waiting', spaces: this.#waiting });
  }

  /** A picture of the tab. A phone that is slow to read gets the latest one once it can. */
  frame(sid: string, jpeg: Buffer, meta: { width: number; height: number }) {
    for (const p of this.#peers) {
      if (p.sid !== sid || p.sock.destroyed) continue;
      const send = () => {
        this.#send(p, { type: 'meta', ...meta });
        p.sock.write(encodeFrame(OP.binary, jpeg));
      };
      // Not lost: a page that stands still sends no other one.
      if (p.sock.writableLength > MAX_BACKLOG) p.late = () => { if (p.sid === sid && !p.sock.destroyed) send(); };
      else {
        p.late = null;
        send();
      }
    }
  }

  /** What the phone shows around the picture: the address, the kind of field, a dialog. */
  page(sid: string, page: RemotePage) {
    for (const p of this.#peers) if (p.sid === sid) this.#send(p, { type: 'page', ...page });
  }

  /** The extension ended the session. */
  ended(sid: string, reason: string) {
    const s = this.#sessions.get(sid);
    if (s) this.#endSession(s, reason, false);
  }

  #endSession(s: Session, reason: string, tellExtension: boolean) {
    if (this.#sessions.get(s.sid) !== s) return;
    this.#sessions.delete(s.sid);
    if (s.away) clearTimeout(s.away);
    this.#hooks.log('remote session closed, Space', s.spaceId, 'reason', reason);
    if (tellExtension) this.#hooks.op(s.sid, { op: 'end', reason });
    for (const p of this.#peers) if (p.sid === s.sid) {
      p.sid = null;
      this.#send(p, { type: 'ended', text: REASONS[reason] ?? 'The session has ended.' });
      this.#send(p, { type: 'waiting', spaces: this.#waiting });
    }
  }

  // -- requests

  #publicHost(): string | null {
    return this.#config?.publicUrl ? new URL(this.#config.publicUrl).host : null;
  }

  /** The origin a request came to, or null when it may not be served. */
  #origin(req: http.IncomingMessage): string | null {
    const host = (req.headers.host ?? '').toLowerCase();
    if (host === `127.0.0.1:${this.#port}` || host === `localhost:${this.#port}`) {
      // For a try on this computer only. A proxy (Tailscale Serve, Funnel) passes the caller's Host on.
      const proxied = Object.keys(req.headers).some((k) => k === 'forwarded' || /^(x-forwarded|tailscale)-/.test(k));
      return proxied || this.#publicHost() ? null : `http://${host}`;
    }
    if (!host || host !== this.#publicHost()) return null;
    // Tailscale Serve names the tailnet user it let in; Funnel (the open internet) has none.
    if ((!req.headers['tailscale-user-login'] || req.headers['tailscale-funnel-request'])) return null;
    return `https://${host}`;
  }

  #device(req: http.IncomingMessage): RemoteDevice | null {
    for (const part of (req.headers.cookie ?? '').split(';')) {
      const [name, value] = part.trim().split('=');
      const m = name === COOKIE ? COOKIE_RE.exec(value ?? '') : null;
      const d = m && this.#config?.devices.find((x) => x.id === m[1]);
      if (d && same(sha(m[2]), Buffer.from(d.hash, 'hex'))) return d;
    }
    return null;
  }

  #request(req: http.IncomingMessage, res: http.ServerResponse) {
    const reply = (code: number, body = '', type = 'text/plain; charset=utf-8', extra: Record<string, string> = {}) => {
      res.writeHead(code, { ...SECURITY_HEADERS, 'content-type': type, ...extra });
      res.end(body);
    };
    const origin = this.#origin(req);
    if (!origin) return reply(403, 'Forbidden');
    const path = (req.url ?? '').split('?')[0];
    if (req.method === 'POST' && path === '/pair') return this.#pair(req, origin, reply);
    if (req.method !== 'GET') return reply(404, 'Not found');
    // The page holds nothing secret: it asks for a code until this device is paired.
    if (path === '/') return reply(200, PAGE_HTML, 'text/html; charset=utf-8');
    if (path === '/app.js') return reply(200, PAGE_JS, 'text/javascript; charset=utf-8');
    if (path === '/app.css') return reply(200, PAGE_CSS, 'text/css; charset=utf-8');
    if (path === '/me') return reply(200, JSON.stringify({ paired: !!this.#device(req) }), 'application/json');
    reply(404, 'Not found');
  }

  #pair(req: http.IncomingMessage, origin: string, reply: (code: number, body?: string, type?: string, extra?: Record<string, string>) => void) {
    if (req.headers.origin !== origin || !/^application\/json\b/.test(req.headers['content-type'] ?? '')) return reply(403, 'Forbidden');
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c: string) => {
      body += c;
      if (body.length > 200) req.destroy();
    });
    req.on('end', () => {
      let code: unknown;
      try {
        code = JSON.parse(body)?.code;
      } catch { /* refused below */ }
      const p = this.#pairing;
      if (!p) return reply(403, 'Not pairing');
      if (typeof code !== 'string' || !same(sha(code), p.hash)) {
        if (++p.tries >= PAIR_TRIES) {
          this.#stopPairing();
          this.#hooks.pairingOver('tries');
        }
        return reply(403, 'Wrong code');
      }
      this.#stopPairing();
      const key = randomBytes(32).toString('base64url');
      const device = { id: randomBytes(9).toString('base64url'), hash: sha(key).toString('hex'), name: deviceName(req.headers['user-agent']) };
      this.#config!.devices.push(device);
      this.#hooks.paired(device);
      this.#hooks.pairingOver('paired');
      this.#hooks.log('remote handoff paired a device');
      reply(200, '{}', 'application/json', { 'set-cookie': `${COOKIE}=${device.id}.${key}; Path=/; Max-Age=31536000; HttpOnly; SameSite=Strict${origin.startsWith('https:') ? '; Secure' : ''}` });
    });
  }

  #upgrade(req: http.IncomingMessage, sock: Duplex, head: Buffer) {
    const refuse = (status: string) => {
      sock.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
      setTimeout(() => sock.destroy(), 1000).unref(); // one that stays half-open would keep its place
    };
    sock.on('error', () => sock.destroy());
    const origin = this.#origin(req);
    if (!origin || (req.url ?? '').split('?')[0] !== '/ws' || req.headers.origin !== origin) return refuse('403 Forbidden');
    const device = this.#device(req);
    if (!device) return refuse('401 Unauthorized');
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || req.headers['sec-websocket-version'] !== '13' || !/websocket/i.test(String(req.headers.upgrade))) return refuse('400 Bad Request');
    if (this.#peers.size >= 12) return refuse('503 Service Unavailable');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${acceptKey(key)}\r\n\r\n`);
    const peer: Peer = { sock, deviceId: device.id, sid: null, closed: false, window: 0, count: 0, alive: true, late: null };
    this.#peers.add(peer);
    const reader = new FrameReader({ maxPayload: 16_384, requireMask: true });
    const onData = (chunk: Buffer) => {
      try {
        for (const f of reader.push(chunk)) {
          peer.alive = true;
          if (f.opcode !== OP.close && !this.#allowed(peer)) continue;
          if (f.opcode >= 0x8 && f.payload.length > 125) throw new Error('control frame too long');
          if (f.opcode === OP.close) return void sock.end(encodeFrame(OP.close, Buffer.alloc(0)));
          if (f.opcode === OP.ping) {
            if (sock.writableLength < MAX_BACKLOG) sock.write(encodeFrame(OP.pong, f.payload));
          }
          else if (f.opcode === OP.text) this.#message(peer, JSON.parse(f.payload.toString('utf8')));
        }
      } catch {
        sock.destroy();
      }
    };
    sock.on('data', onData);
    sock.on('drain', () => {
      const { late } = peer;
      peer.late = null;
      late?.();
    });
    // The HTTP server keeps upgraded sockets half-open: close ours when the page closes its side.
    sock.on('end', () => sock.destroy());
    sock.on('close', () => {
      this.#peers.delete(peer);
      if (peer.sid) this.#away(peer.sid);
    });
    this.#send(peer, { type: 'waiting', spaces: this.#waiting });
    if (head?.length) onData(head);
  }

  /** The phone went away: stop the picture, and keep the session for a while. */
  #away(sid: string) {
    const s = this.#sessions.get(sid);
    if (!s || [...this.#peers].some((p) => p.sid === sid)) return;
    this.#hooks.op(sid, { op: 'unview' });
    if (s.away) clearTimeout(s.away);
    s.away = setTimeout(() => this.#endSession(s, 'away', true), AWAY_MS);
    s.away.unref();
  }

  #ping() {
    for (const p of this.#peers) {
      if (!p.alive) p.sock.destroy();
      else {
        p.alive = false;
        p.sock.write(encodeFrame(OP.ping, Buffer.alloc(0)));
      }
    }
  }

  #send(p: Peer, msg: unknown) {
    if (!p.closed && !p.sock.destroyed) p.sock.write(encodeFrame(OP.text, JSON.stringify(msg)));
  }

  #close(p: Peer, text: string) {
    this.#send(p, { type: 'closed', text });
    p.closed = true;
    p.sock.end(encodeFrame(OP.close, Buffer.alloc(0)));
    setTimeout(() => p.sock.destroy(), 2000).unref();
  }

  /** At most 60 frames a second from one page; the rest are dropped. */
  #allowed(p: Peer): boolean {
    const now = Date.now();
    if (now - p.window >= 1000) {
      p.window = now;
      p.count = 0;
    }
    return ++p.count <= 60;
  }

  #message(p: Peer, msg: unknown) {
    if (p.closed) return;
    const m = (msg && typeof msg === 'object' ? msg : {}) as Record<string, unknown>;
    if (m.type === 'open') return this.#open(p, m);
    if (!p.sid) return;
    if (m.type === 'leave') {
      const s = this.#sessions.get(p.sid);
      if (s) this.#endSession(s, 'closed', true);
      return;
    }
    if (m.type === 'input') {
      const input = parseRemoteInput(m.input);
      if (input) this.#hooks.op(p.sid, { op: 'input', input });
    } else if (m.type === 'giveback') {
      this.#hooks.op(p.sid, { op: 'giveback', fields: m.fields === 'clear' || m.fields === 'keep' ? m.fields : 'ask' });
    } else if (m.type === 'viewport') {
      this.#hooks.op(p.sid, { op: 'view', viewport: parseViewport(m.viewport) }); // the phone turned
    }
  }

  #open(p: Peer, m: Record<string, unknown>) {
    const spaceId = Number(m.spaceId);
    if (!this.#waiting.some((w) => w.spaceId === spaceId)) return this.#send(p, { type: 'ended', text: REASONS.left });
    const viewport = parseViewport(m.viewport);
    const old = [...this.#sessions.values()].find((s) => s.spaceId === spaceId);
    if (old && old.deviceId === p.deviceId) {
      // Back from another app, or the page was loaded again: go on where it was.
      if (old.away) clearTimeout(old.away);
      old.away = null;
      for (const other of this.#peers) if (other !== p && other.sid === old.sid) {
        other.sid = null;
        this.#close(other, 'Opened in another tab.');
      }
      p.sid = old.sid;
      this.#send(p, { type: 'opened', spaceId });
      return this.#hooks.op(old.sid, { op: 'view', viewport });
    }
    if (old) this.#endSession(old, 'replaced', true);
    const s: Session = { sid: randomBytes(12).toString('base64url'), spaceId, deviceId: p.deviceId, away: null };
    this.#sessions.set(s.sid, s);
    p.sid = s.sid;
    this.#hooks.log('remote session opened, Space', spaceId);
    this.#send(p, { type: 'opened', spaceId });
    this.#hooks.op(s.sid, { op: 'open', spaceId, viewport });
  }
}

const REASONS: Record<string, string> = {
  'given-back': 'Done. The agent has control again.',
  takeover: 'Someone took over at the computer.',
  stopped: 'The agent was stopped at the computer.',
  resumed: 'The agent took control back.',
  left: 'This Space is no longer waiting for you.',
  away: 'You were away for a while. Open it again if it still waits.',
  replaced: 'Opened on another device.',
  detached: 'The tab can no longer be shown.',
  computer: 'This page cannot be shown here. It needs you at the computer.',
  closed: 'Still waiting for you. The agent goes on once you give it back.',
  'no-tab': 'The Space has no tab to show.',
};

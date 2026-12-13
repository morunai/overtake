// Remote handoff (prototype, off by default). During a handoff the broker can serve a one-time
// page that shows only the handed-off tab and sends the person's taps and text back to it, so
// they can finish a sign-in from their phone. See docs/remote-handoff.md.
//
// Security
//  * Off unless ~/.overtake/settings.json has {"remoteHandoff": {"enabled": true}}.
//  * The listener binds 127.0.0.1 only. Reaching it from a phone is left to the person, through
//    Tailscale Serve or an SSH tunnel.
//  * One random token per handoff, scoped to one Space, used once: the first page to present it
//    gets the session, and a resume key that only that page holds. It ends on Give back, Stop,
//    Take over, when the Space leaves the handoff, or after the timeout (default 10 min).
//  * Requests must name an allowed Host (no DNS rebinding) and WebSocket upgrades must come
//    from that same origin.
//  * Only taps, scrolls, text and a short list of keys are accepted, and only for the session's
//    Space. There is no CDP passthrough, navigation, cookie, storage or file access.
//  * The log records sessions opening and closing, the Space and the reason. Never frames,
//    text or keys.

import http from 'node:http';
import type { Duplex } from 'node:stream';
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { acceptKey, encodeFrame, FrameReader, OP } from './ws.ts';
import { PAGE_HTML, PAGE_JS, PAGE_CSS } from './remote-page.ts';
import type { RemoteInput, RemoteKey, RemoteViewport } from '../shared/protocol.ts';
export type { RemoteInput, RemoteKey, RemoteViewport };

export const DEFAULT_PORT = 8790;
export const DEFAULT_TTL_MS = 10 * 60_000;
const TOKEN_RE = /^[A-Za-z0-9_-]{43}$/;

export interface RemoteSettings {
  enabled: boolean;
  port: number;
  /** Origin the phone uses, e.g. https://my-mac.tailnet.ts.net (Tailscale Serve). */
  publicUrl: string | null;
  ttlMs: number;
}

/** {"remoteHandoff": {"enabled": true, "port": 8790, "publicUrl": "https://...", "timeoutMinutes": 10}} */
export function remoteSettings(home: string): RemoteSettings {
  const off: RemoteSettings = { enabled: false, port: DEFAULT_PORT, publicUrl: null, ttlMs: DEFAULT_TTL_MS };
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'))?.remoteHandoff;
  } catch {
    return off;
  }
  if (!raw || typeof raw !== 'object') return off;
  const r = raw as Record<string, unknown>;
  if (r.enabled !== true) return off;
  const port = r.port === undefined ? DEFAULT_PORT : Number(r.port);
  if (!Number.isInteger(port) || port < 1024 || port > 65535) return off;
  let publicUrl: string | null = null;
  if (typeof r.publicUrl === 'string' && r.publicUrl) {
    try {
      const u = new URL(r.publicUrl);
      if (u.protocol !== 'https:' && u.protocol !== 'http:') return off;
      publicUrl = u.origin;
    } catch {
      return off;
    }
  }
  const minutes = r.timeoutMinutes === undefined ? 10 : Number(r.timeoutMinutes);
  // Seconds are for tests; minutes are what a person writes.
  const seconds = r.timeoutSeconds === undefined ? null : Number(r.timeoutSeconds);
  const ttlMs = seconds !== null && Number.isFinite(seconds) && seconds >= 1
    ? Math.min(seconds, 3600) * 1000
    : Number.isFinite(minutes) && minutes > 0 ? Math.min(minutes, 60) * 60_000 : DEFAULT_TTL_MS;
  return { enabled: true, port, publicUrl, ttlMs };
}

// ---------------------------------------------------------------------------
// Sessions

export interface RemoteSession {
  sid: string;
  spaceId: number;
  expiresAt: number;
  /** Set once a page has presented the token; the token is then gone. */
  claimed: boolean;
  /** sha256 of the resume key the claiming page holds. */
  resumeHash: string | null;
  ended: string | null;
}

const sha = (s: string) => createHash('sha256').update(s).digest();
const sameHash = (a: Buffer, b: Buffer) => a.length === b.length && timingSafeEqual(a, b);

export class RemoteSessions {
  #byToken = new Map<string, RemoteSession>(); // hex sha256(token) -> session
  #bySid = new Map<string, RemoteSession>();
  #ttlMs: number;
  #now: () => number;
  #onEnd: (s: RemoteSession, reason: string) => void;

  constructor({ ttlMs, now = Date.now, onEnd = () => {} }: { ttlMs: number; now?: () => number; onEnd?: (s: RemoteSession, reason: string) => void }) {
    this.#ttlMs = ttlMs;
    this.#now = now;
    this.#onEnd = onEnd;
  }

  /** A new session for a Space. Any earlier session for that Space ends. */
  create(spaceId: number): { sid: string; token: string; expiresAt: number } {
    for (const s of [...this.#bySid.values()]) if (s.spaceId === spaceId) this.end(s.sid, 'replaced');
    const token = randomBytes(32).toString('base64url');
    const sid = randomBytes(12).toString('base64url');
    const session: RemoteSession = { sid, spaceId, expiresAt: this.#now() + this.#ttlMs, claimed: false, resumeHash: null, ended: null };
    this.#byToken.set(sha(token).toString('hex'), session);
    this.#bySid.set(sid, session);
    return { sid, token, expiresAt: session.expiresAt };
  }

  /** Use the token. It works once; the caller gets a resume key for reconnecting. */
  claim(token: unknown): { session: RemoteSession; resumeKey: string } | null {
    this.sweep();
    if (typeof token !== 'string' || !TOKEN_RE.test(token)) return null;
    const key = sha(token).toString('hex');
    const s = this.#byToken.get(key);
    if (!s || s.claimed || s.ended) return null;
    this.#byToken.delete(key);
    s.claimed = true;
    const resumeKey = randomBytes(32).toString('base64url');
    s.resumeHash = sha(resumeKey).toString('hex');
    return { session: s, resumeKey };
  }

  /** Reconnect the page that claimed the session (after the phone locked, for example). */
  resume(sid: unknown, resumeKey: unknown): RemoteSession | null {
    this.sweep();
    if (typeof sid !== 'string' || typeof resumeKey !== 'string' || resumeKey.length > 100) return null;
    const s = this.#bySid.get(sid);
    if (!s || s.ended || !s.resumeHash) return null;
    return sameHash(sha(resumeKey), Buffer.from(s.resumeHash, 'hex')) ? s : null;
  }

  get(sid: string): RemoteSession | undefined {
    const s = this.#bySid.get(sid);
    if (!s || s.ended) return undefined;
    if (this.#now() >= s.expiresAt) {
      this.end(sid, 'expired');
      return undefined;
    }
    return s;
  }

  forSpace(spaceId: number): RemoteSession | undefined {
    for (const s of this.#bySid.values()) if (s.spaceId === spaceId && !s.ended) return s;
    return undefined;
  }

  end(sid: string, reason: string): boolean {
    const s = this.#bySid.get(sid);
    if (!s || s.ended) return false;
    s.ended = reason;
    this.#bySid.delete(sid);
    for (const [k, v] of this.#byToken) if (v === s) this.#byToken.delete(k);
    this.#onEnd(s, reason);
    return true;
  }

  endAll(reason: string) {
    for (const s of [...this.#bySid.values()]) this.end(s.sid, reason);
  }

  /** End sessions whose time is up. */
  sweep() {
    const now = this.#now();
    for (const s of [...this.#bySid.values()]) if (now >= s.expiresAt) this.end(s.sid, 'expired');
  }

  get size() {
    return this.#bySid.size;
  }
}

// ---------------------------------------------------------------------------
// What the page may send

const KEYS: readonly RemoteKey[] = ['Enter', 'Backspace', 'Tab', 'Escape', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight'];

const num = (v: unknown, min: number, max: number) => (typeof v === 'number' && Number.isFinite(v) && v >= min && v <= max ? v : null);
const clamp = (v: number, min: number, max: number) => Math.min(max, Math.max(min, v));

/** Validate one input message from the page. Null means it is refused. */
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
    case 'text':
      return typeof o.text === 'string' && o.text.length > 0 && o.text.length <= 2000 ? { type: 'text', text: o.text } : null;
    case 'key':
      return (KEYS as readonly string[]).includes(o.key as string) ? { type: 'key', key: o.key as RemoteKey } : null;
  }
  return null;
}

export function parseViewport(v: unknown): RemoteViewport {
  const o = (v && typeof v === 'object' ? v : {}) as Record<string, unknown>;
  const n = (x: unknown, d: number) => (typeof x === 'number' && Number.isFinite(x) ? x : d);
  return {
    width: Math.round(clamp(n(o.width, 390), 240, 1024)),
    height: Math.round(clamp(n(o.height, 844), 320, 2000)),
    dpr: clamp(n(o.dpr, 2), 1, 3),
  };
}

// ---------------------------------------------------------------------------
// HTTP and WebSocket listener

export interface RemoteHooks {
  /** A page holds the session: start showing the tab at this viewport. */
  view(s: RemoteSession, viewport: RemoteViewport): void;
  /** The page went away (it may come back with its resume key). */
  unview(s: RemoteSession): void;
  input(s: RemoteSession, input: RemoteInput): void;
  giveBack(s: RemoteSession): void;
  /** The session ended (any reason, including expiry); the tab must stop being shown. */
  ended(s: RemoteSession, reason: string): void;
  log(...args: unknown[]): void;
}

interface Peer { sock: Duplex; sid: string | null; revoked: boolean; window: number; count: number }

const SECURITY_HEADERS = {
  'cache-control': 'no-store',
  'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff',
  'x-frame-options': 'DENY',
  'content-security-policy': "default-src 'none'; script-src 'self'; style-src 'self'; img-src blob:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'",
};

export class RemoteServer {
  readonly sessions: RemoteSessions;
  #settings: RemoteSettings;
  #hooks: RemoteHooks;
  #server: http.Server | null = null;
  #peers = new Set<Peer>();
  #sweeper: ReturnType<typeof setInterval> | null = null;

  constructor(settings: RemoteSettings, hooks: RemoteHooks, now: () => number = Date.now) {
    this.#settings = settings;
    this.#hooks = hooks;
    this.sessions = new RemoteSessions({ ttlMs: settings.ttlMs, now, onEnd: (s, reason) => this.#ended(s, reason) });
  }

  /** Listen on 127.0.0.1 only. */
  async listen(): Promise<{ host: string; port: number }> {
    const server = http.createServer((req, res) => this.#request(req, res));
    server.on('upgrade', (req, sock, head) => this.#upgrade(req, sock, head));
    server.on('clientError', (_e, sock) => sock.destroy());
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen({ host: '127.0.0.1', port: this.#settings.port, exclusive: true }, () => resolve());
    });
    this.#server = server;
    this.#sweeper = setInterval(() => this.sessions.sweep(), 1000);
    this.#sweeper.unref();
    const a = server.address() as { address: string; port: number };
    return { host: a.address, port: a.port };
  }

  close() {
    if (this.#sweeper) clearInterval(this.#sweeper);
    this.sessions.endAll('shutdown');
    for (const p of this.#peers) p.sock.destroy();
    this.#server?.close();
    this.#server = null;
  }

  /** The link for a token: the public origin when one is set, else the loopback one. */
  link(token: string): string {
    const port = (this.#server?.address() as { port?: number } | null)?.port ?? this.#settings.port;
    return `${this.#settings.publicUrl ?? `http://127.0.0.1:${port}`}/h/${token}`;
  }

  /** Origins a browser tab could use to reach this listener. */
  origins(): string[] {
    const port = (this.#server?.address() as { port?: number } | null)?.port ?? this.#settings.port;
    return [`http://127.0.0.1:${port}`, `http://localhost:${port}`, ...(this.#settings.publicUrl ? [this.#settings.publicUrl] : [])];
  }

  /** A screencast frame for the session's page. Dropped when the page is slow to read. */
  frame(sid: string, jpeg: Buffer, meta: { width: number; height: number }) {
    for (const p of this.#peers) {
      if (p.sid !== sid || p.sock.destroyed) continue;
      if (p.sock.writableLength > 2_000_000) continue;
      p.sock.write(encodeFrame(OP.text, JSON.stringify({ type: 'meta', ...meta })));
      p.sock.write(encodeFrame(OP.binary, jpeg));
    }
  }

  /** A short message for the session's page (no page content). */
  notice(sid: string, text: string) {
    for (const p of this.#peers) if (p.sid === sid) this.#send(p, { type: 'notice', text });
  }

  #allowedHost(host: string | undefined): boolean {
    if (!host) return false;
    const port = (this.#server?.address() as { port?: number } | null)?.port ?? this.#settings.port;
    const allowed = [`127.0.0.1:${port}`, `localhost:${port}`];
    if (this.#settings.publicUrl) allowed.push(new URL(this.#settings.publicUrl).host);
    return allowed.includes(host.toLowerCase());
  }

  #request(req: http.IncomingMessage, res: http.ServerResponse) {
    const deny = (code: number) => {
      res.writeHead(code, { ...SECURITY_HEADERS, 'content-type': 'text/plain' });
      res.end(code === 404 ? 'Not found' : 'Forbidden');
    };
    if (!this.#allowedHost(req.headers.host)) return deny(403);
    if (req.method !== 'GET') return deny(404);
    const path = (req.url ?? '').split('?')[0];
    // The page itself holds no secret and does not use the token: the script reads it from
    // the address and presents it over the WebSocket. Any well-formed link gets the same page.
    if (/^\/h\/[A-Za-z0-9_-]{43}$/.test(path) || path === '/h/') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/html; charset=utf-8' });
      return res.end(PAGE_HTML);
    }
    if (path === '/r/app.js') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/javascript; charset=utf-8' });
      return res.end(PAGE_JS);
    }
    if (path === '/r/app.css') {
      res.writeHead(200, { ...SECURITY_HEADERS, 'content-type': 'text/css; charset=utf-8' });
      return res.end(PAGE_CSS);
    }
    deny(404);
  }

  #upgrade(req: http.IncomingMessage, sock: Duplex, head: Buffer) {
    const refuse = (status: string) => {
      sock.end(`HTTP/1.1 ${status}\r\nconnection: close\r\ncontent-length: 0\r\n\r\n`);
    };
    const host = req.headers.host;
    if ((req.url ?? '').split('?')[0] !== '/ws' || !this.#allowedHost(host)) return refuse('403 Forbidden');
    // A page on another site must not reach this socket from the person's own browser.
    const origin = req.headers.origin;
    if (origin !== `http://${host}` && origin !== `https://${host}`) return refuse('403 Forbidden');
    const key = req.headers['sec-websocket-key'];
    if (typeof key !== 'string' || req.headers['sec-websocket-version'] !== '13' || !/websocket/i.test(String(req.headers.upgrade))) return refuse('400 Bad Request');
    // Sockets that have not presented a session yet are capped apart from those that have, so
    // reconnecting strangers cannot crowd out the person's page.
    const pending = [...this.#peers].filter((p) => !p.sid).length;
    if (pending >= 4 || this.#peers.size >= 12) return refuse('503 Service Unavailable');
    sock.write(`HTTP/1.1 101 Switching Protocols\r\nupgrade: websocket\r\nconnection: Upgrade\r\nsec-websocket-accept: ${acceptKey(key)}\r\n\r\n`);
    const peer: Peer = { sock, sid: null, revoked: false, window: 0, count: 0 };
    this.#peers.add(peer);
    const reader = new FrameReader({ maxPayload: 16_384, requireMask: true });
    // A socket that presents no session within 5 s is dropped.
    const authTimer = setTimeout(() => {
      if (!peer.sid) sock.destroy();
    }, 5000);
    const onData = (chunk: Buffer) => {
      let frames;
      try {
        frames = reader.push(chunk);
      } catch {
        sock.destroy();
        return;
      }
      for (const f of frames) {
        if (f.opcode >= 0x8 && f.payload.length > 125) {
          sock.destroy(); // control frames are at most 125 bytes
          return;
        }
        if (f.opcode === OP.close) {
          sock.end(encodeFrame(OP.close, Buffer.alloc(0)));
          return;
        }
        if (f.opcode === OP.ping) {
          sock.write(encodeFrame(OP.pong, f.payload));
          continue;
        }
        if (f.opcode !== OP.text) continue;
        let msg: unknown;
        try {
          msg = JSON.parse(f.payload.toString('utf8'));
        } catch {
          sock.destroy();
          return;
        }
        this.#message(peer, msg);
      }
    };
    sock.on('data', onData);
    if (head?.length) onData(head);
    const gone = () => {
      clearTimeout(authTimer);
      if (!this.#peers.delete(peer)) return;
      const s = peer.sid ? this.sessions.get(peer.sid) : undefined;
      if (s && ![...this.#peers].some((p) => p.sid === s.sid)) this.#hooks.unview(s);
    };
    // The HTTP server keeps upgraded sockets half-open: close ours when the page closes its side.
    sock.on('end', () => sock.destroy());
    sock.on('close', gone);
    sock.on('error', gone);
  }

  #send(p: Peer, msg: unknown) {
    if (!p.sock.destroyed) p.sock.write(encodeFrame(OP.text, JSON.stringify(msg)));
  }

  /** Revoke at once, then close; a page that does not finish the close is dropped. */
  #close(p: Peer, reason: string) {
    p.revoked = true;
    this.#send(p, { type: 'closed', reason });
    p.sock.end(encodeFrame(OP.close, Buffer.alloc(0)));
    setTimeout(() => p.sock.destroy(), 2000).unref();
  }

  #message(p: Peer, msg: unknown) {
    if (p.revoked) return;
    // At most 60 messages a second from one page; the rest are dropped.
    const now = Date.now();
    if (now - p.window >= 1000) {
      p.window = now;
      p.count = 0;
    }
    if (++p.count > 60) return;
    const m = (msg && typeof msg === 'object' ? msg : {}) as Record<string, unknown>;
    if (!p.sid) {
      let session: RemoteSession | null = null;
      if (m.type === 'hello') {
        const claimed = this.sessions.claim(m.token);
        if (claimed) {
          session = claimed.session;
          this.#send(p, { type: 'session', sid: session.sid, resumeKey: claimed.resumeKey, expiresAt: session.expiresAt });
          this.#hooks.log('remote session opened, Space', session.spaceId);
        }
      } else if (m.type === 'resume') {
        session = this.sessions.resume(m.sid, m.resumeKey);
        if (session) this.#send(p, { type: 'session', sid: session.sid, expiresAt: session.expiresAt });
      }
      if (!session) return this.#close(p, 'This link was already used, has expired, or is not valid.');
      // One page at a time: a resumed page replaces the one before it.
      for (const other of this.#peers) if (other !== p && other.sid === session.sid) this.#close(other, 'Opened elsewhere.');
      p.sid = session.sid;
      this.#hooks.view(session, parseViewport(m.viewport));
      return;
    }
    const s = this.sessions.get(p.sid);
    if (!s) return this.#close(p, 'The session has ended.');
    if (m.type === 'input') {
      const input = parseRemoteInput(m.input);
      if (input) this.#hooks.input(s, input);
    } else if (m.type === 'giveback') {
      this.#hooks.giveBack(s);
    } else if (m.type === 'viewport') {
      this.#hooks.view(s, parseViewport(m.viewport)); // the phone turned
    }
  }

  #ended(s: RemoteSession, reason: string) {
    this.#hooks.log('remote session closed, Space', s.spaceId, 'reason', reason);
    const text = REASONS[reason] ?? 'The session has ended.';
    for (const p of [...this.#peers]) if (p.sid === s.sid) this.#close(p, text);
    this.#hooks.ended(s, reason);
  }
}

const REASONS: Record<string, string> = {
  expired: 'The link expired. Ask the agent for a new one.',
  'given-back': 'Control is back with the agent. You can close this page.',
  takeover: 'Someone took over at the computer.',
  stopped: 'The agent was stopped at the computer.',
  closed: 'The Space was closed.',
  resumed: 'The agent took control back.',
  left: 'The Space is no longer waiting for you.',
  replaced: 'A newer link replaced this one.',
  detached: 'The tab can no longer be shown.',
  recording: 'The agent is recording this tab, so it cannot be shown remotely.',
  'no-tab': 'The Space has no tab to show.',
  shutdown: 'Overtake stopped.',
};

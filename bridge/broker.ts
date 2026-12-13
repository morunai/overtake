#!/usr/bin/env node
// Overtake broker: Chrome native messaging host <-> local agent connections.
//
//   Chrome extension ──(native messaging, stdin/stdout)──▶ broker
//   MCP server(s)    ──(unix socket ~/.overtake/run/broker.sock, token auth)──▶ broker
//
// Security model
//  * Chrome only launches this host for the extension id listed in the host
//    manifest's `allowed_origins` (origin restriction).
//  * No TCP listener by default. The unix socket lives in a 0700 directory and is chmod 0600.
//    The one exception is the opt-in remote handoff page (bridge/remote.ts): off unless the
//    person turns it on in settings.json, bound to 127.0.0.1 only, and reachable only with a
//    one-time token for one handed-off Space.
//  * Every client must present the 256-bit token from ~/.overtake/token (0600)
//    in its first message (constant-time compare) or it is disconnected.
//  * The broker stamps each forwarded request with the connection's agentKey;
//    clients cannot act as another agent. The extension enforces ownership.

import net from 'node:net';
import { join } from 'node:path';
import { appendFileSync, unlinkSync, chmodSync, existsSync } from 'node:fs';
import { timingSafeEqual, createHash, randomBytes } from 'node:crypto';
import { ensureHome, readOrCreateToken, paths } from './paths.ts';
import { NativeReader, writeNative } from './native-io.ts';
import { FocusGuard, gnomeWayland, guardEnabledInSettings } from './focus-guard.ts';
import { RemoteServer, remoteSettings } from './remote.ts';
import { identifyBrowser } from './browser.ts';
import { PROTOCOL_VERSION, ErrorCode, OPERATIONS } from '../shared/protocol.ts';
import type { BrokerToExtension, ExtensionToBroker, ClientMessage, ResponseMessage, EventMessage, Operation, WelcomeMessage } from '../shared/protocol.ts';

const MAX_LINE = 1_000_000; // Chrome refuses host->extension messages over 1 MB.
const AGENT_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;

const p = ensureHome();
const token = readOrCreateToken();
const tokenBuf = Buffer.from(token);
const browser = await identifyBrowser();

function log(...args: unknown[]) {
  const line = `[${new Date().toISOString()}] ${args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`;
  try {
    appendFileSync(p.brokerLog, line.replaceAll(token, '<token>'), { mode: 0o600 });
  } catch {
    /* logging must never break the host */
  }
}

interface Client {
  sock: net.Socket;
  agentKey: string | null;
  agentName: string;
  reconnectProof?: string;
  buf: string;
}

const clients = new Set<Client>();
const byAgent = new Map<string, Client>();
const pending = new Map<number, { client: Client; id: number; remote?: boolean }>();
let nextId = 1;
let extensionReady = false;
const focusGuard = new FocusGuard({ stateFile: join(p.run, 'focus-guard.json'), log });
// Set once this broker owns the socket: a second broker must not touch another's lease.
let focusGuardReady: Promise<boolean> = Promise.resolve(false);

function sendToExtension(msg: BrokerToExtension) {
  writeNative(process.stdout, msg);
}

function sendToClient(c: Client, msg: ResponseMessage | EventMessage | WelcomeMessage | { t: 'bye'; error: { code: string; message: string } }) {
  if (c.sock.destroyed) return;
  c.sock.write(JSON.stringify(msg) + '\n');
}

function reject(c: Client, id: number, code: string, message: string) {
  sendToClient(c, { t: 'res', id, ok: false, error: { code, message } });
}

function tokenOk(candidate: unknown): boolean {
  if (typeof candidate !== 'string') return false;
  const b = Buffer.from(candidate);
  return b.length === tokenBuf.length && timingSafeEqual(b, tokenBuf);
}

function handleClientMessage(c: Client, msg: ClientMessage) {
  if (!c.agentKey) {
    if (msg.t !== 'hello' || !tokenOk(msg.token)) {
      log('rejected unauthenticated client');
      sendToClient(c, { t: 'bye', error: { code: ErrorCode.UNAUTHORIZED, message: 'Invalid or missing token.' } });
      c.sock.end();
      return;
    }
    if (msg.protocol !== PROTOCOL_VERSION) {
      sendToClient(c, { t: 'bye', error: { code: ErrorCode.BAD_REQUEST, message: `Protocol ${msg.protocol} unsupported; broker speaks ${PROTOCOL_VERSION}.` } });
      c.sock.end();
      return;
    }
    if (typeof msg.agentKey !== 'string' || !AGENT_KEY_RE.test(msg.agentKey)) {
      sendToClient(c, { t: 'bye', error: { code: ErrorCode.BAD_REQUEST, message: 'agentKey must match [A-Za-z0-9_-]{8,64}.' } });
      c.sock.end();
      return;
    }
    if (byAgent.has(msg.agentKey)) {
      sendToClient(c, { t: 'bye', error: { code: ErrorCode.UNAUTHORIZED, message: 'This agentKey is already connected.' } });
      c.sock.end();
      return;
    }
    c.agentKey = msg.agentKey;
    c.agentName = String(msg.agentName || 'agent').replace(/[^\w .:@#()-]/g, '').slice(0, 64) || 'agent';
    // Legacy clients can be assigned for this connection, but cannot inherit a
    // previous connection's reservation by copying its public key.
    const secret = typeof msg.reconnectSecret === 'string' && /^[A-Za-z0-9_-]{43}$/.test(msg.reconnectSecret)
      ? msg.reconnectSecret : randomBytes(32).toString('base64url');
    c.reconnectProof = createHash('sha256').update(secret).digest('hex');
    byAgent.set(c.agentKey, c);
    log('agent connected', c.agentName, c.agentKey.slice(0, 6));
    // Before 'ready' the extension learns about agents from the announcement that follows it.
    if (extensionReady) sendToExtension({ t: 'agent', agentKey: c.agentKey, agentName: c.agentName, connected: true, reconnectProof: c.reconnectProof });
    sendToClient(c, { t: 'welcome', agentKey: c.agentKey, extensionReady, browser });
    return;
  }
  if (msg.t !== 'req' || typeof msg.id !== 'number') return;
  if (!OPERATIONS.includes(msg.op as Operation)) {
    reject(c, msg.id, ErrorCode.BAD_REQUEST, `Unknown operation ${String(msg.op)}`);
    return;
  }
  if (!extensionReady) {
    reject(c, msg.id, ErrorCode.EXTENSION_NOT_CONNECTED, 'The Overtake extension has not finished connecting.');
    return;
  }
  const id = nextId++;
  // A handoff the agent asks to be remote gets its one-time link once the extension agrees.
  pending.set(id, { client: c, id: msg.id, remote: msg.op === 'space.handoff' && msg.args?.remote === true });
  sendToExtension({ t: 'req', id, agentKey: c.agentKey, op: msg.op, args: msg.args && typeof msg.args === 'object' ? msg.args : {} });
}

function dropClient(c: Client) {
  if (!clients.has(c)) return;
  clients.delete(c);
  if (c.agentKey && byAgent.get(c.agentKey) === c) {
    byAgent.delete(c.agentKey);
    log('agent disconnected', c.agentName);
    sendToExtension({ t: 'agent', agentKey: c.agentKey, agentName: c.agentName, connected: false });
  }
  for (const [id, entry] of pending) if (entry.client === c) pending.delete(id);
}

function onExtensionMessage(msg: ExtensionToBroker) {
  switch (msg.t) {
    case 'ready':
      // Features first: an agent announcement can reopen Spaces, and their windows need to
      // know about the focus guard.
      void focusGuardReady.then((on) => {
        sendToExtension({ t: 'features', focusGuard: on, ...(remote ? { remote: { origins: remote.origins() } } : {}) });
        extensionReady = true;
        log('extension ready', msg.extensionVersion);
        // Announce agents that connected before the extension finished starting.
        for (const c of byAgent.values()) sendToExtension({ t: 'agent', agentKey: c.agentKey!, agentName: c.agentName, connected: true, reconnectProof: c.reconnectProof });
        for (const c of byAgent.values()) sendToClient(c, { t: 'evt', event: { type: 'extension', connected: true } });
      });
      return;
    case 'res': {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      const result = entry.remote && msg.ok ? withRemoteLink(msg.result) : msg.result;
      sendToClient(entry.client, { t: 'res', id: entry.id, ok: msg.ok, result, error: msg.error });
      return;
    }
    case 'remoteFrame': {
      if (remote && typeof msg.sid === 'string' && typeof msg.data === 'string') {
        remote.frame(msg.sid, Buffer.from(msg.data, 'base64'), { width: Number(msg.width) || 0, height: Number(msg.height) || 0 });
      }
      return;
    }
    case 'remoteReady': {
      remoteReady = msg.ok === true;
      log('remote handoff', remoteReady ? 'ready' : 'not ready: the extension could not block the remote page in tabs');
      return;
    }
    case 'remoteEnded': {
      if (remote && typeof msg.sid === 'string') {
        endingFromExtension = msg.sid;
        try {
          remote.sessions.end(msg.sid, String(msg.reason || 'left').slice(0, 40));
        } finally {
          endingFromExtension = null;
        }
      }
      return;
    }
    case 'evt': {
      if (msg.agentKey === null) for (const c of byAgent.values()) sendToClient(c, { t: 'evt', event: msg.event });
      else {
        const c = byAgent.get(msg.agentKey);
        if (c) sendToClient(c, { t: 'evt', event: msg.event });
      }
      return;
    }
    case 'quiet': {
      const id = msg.id;
      if (typeof id !== 'number') return;
      void focusGuardReady
        .then(() => focusGuard.hold(Number(msg.ms), typeof msg.expires === 'number' ? msg.expires : undefined))
        .catch(() => false)
        .then((ok) => sendToExtension({ t: 'quietDone', id, ok }));
      return;
    }
    case 'pong':
      return;
  }
}

async function listen() {
  log('browser', browser);
  if (existsSync(p.socket)) {
    const alive = await new Promise<boolean>((resolve) => {
      const s = net.connect(p.socket, () => {
        s.destroy();
        resolve(true);
      });
      s.on('error', () => resolve(false));
    });
    if (alive) {
      log('another broker already owns', p.socket, '- this browser instance cannot serve agents');
      // Keep the native port open so the extension can show the reason, but serve nothing.
      return null;
    }
    unlinkSync(p.socket);
  }
  const server = net.createServer((sock) => {
    const c: Client = { sock, agentKey: null, agentName: '', buf: '' };
    clients.add(c);
    const authTimer = setTimeout(() => {
      if (!c.agentKey) sock.destroy();
    }, 5000);
    sock.setEncoding('utf8');
    sock.on('data', (chunk: string) => {
      c.buf += chunk;
      if (c.buf.length > MAX_LINE * 4) {
        log('client exceeded buffer limit');
        sock.destroy();
        return;
      }
      let nl: number;
      while ((nl = c.buf.indexOf('\n')) >= 0) {
        const line = c.buf.slice(0, nl);
        c.buf = c.buf.slice(nl + 1);
        if (!line.trim()) continue;
        if (line.length > MAX_LINE) {
          try {
            const id = JSON.parse(line.slice(0, 200).replace(/,"op".*$/, '}'))?.id;
            if (typeof id === 'number') reject(c, id, ErrorCode.BAD_REQUEST, 'Request exceeds 1 MB.');
          } catch {
            /* ignore */
          }
          continue;
        }
        let msg: ClientMessage;
        try {
          msg = JSON.parse(line);
        } catch {
          sock.destroy();
          return;
        }
        handleClientMessage(c, msg);
      }
    });
    sock.on('close', () => {
      clearTimeout(authTimer);
      dropClient(c);
    });
    sock.on('error', () => dropClient(c));
  });
  await new Promise<void>((resolve, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(p.socket, () => resolve());
  });
  chmodSync(p.socket, 0o600);
  log('listening on', p.socket);
  return server;
}

/** Add the one-time link to a remote handoff's result. The link goes to the agent, which
 *  passes it to the person (through chat, for example); the token in it works once. */
function withRemoteLink(result: unknown): unknown {
  const r = (result && typeof result === 'object' ? result : {}) as Record<string, unknown>;
  const { handoffId, ...rest } = r;
  if (!remote) {
    return { ...rest, remote: { enabled: false, message: 'Remote handoff is off. The person can turn it on with {"remoteHandoff": {"enabled": true}} in ~/.overtake/settings.json, then restart Chrome.' } };
  }
  if (!remoteReady) {
    return { ...rest, remote: { enabled: false, message: 'Remote handoff is on but not ready: the extension could not keep agent tabs away from the remote page. Update and reload the extension.' } };
  }
  const spaceId = Number(r.spaceId);
  if (!Number.isInteger(spaceId) || typeof handoffId !== 'number') return rest;
  const { sid, token, expiresAt } = remote.sessions.create(spaceId);
  sendToExtension({ t: 'remote', sid, spaceId, op: 'arm', handoffId });
  log('remote session ready, Space', spaceId);
  return { ...rest, remote: { enabled: true, url: remote.link(token), expiresAt: new Date(expiresAt).toISOString(), note: 'Send this link to the person. It works once, only for this Space, and ends on Give back, Take over, Stop, or expiry.' } };
}

const server = await listen();
let remote: RemoteServer | null = null;
let endingFromExtension: string | null = null;
// Links are given out only after the extension blocked the remote page in agent tabs.
let remoteReady = false;
const remoteCfg = remoteSettings(p.home);
if (server && remoteCfg.enabled) {
  const r = new RemoteServer(remoteCfg, {
    view: (s, viewport) => sendToExtension({ t: 'remote', sid: s.sid, spaceId: s.spaceId, op: 'view', viewport }),
    unview: (s) => sendToExtension({ t: 'remote', sid: s.sid, spaceId: s.spaceId, op: 'unview' }),
    input: (s, input) => sendToExtension({ t: 'remote', sid: s.sid, spaceId: s.spaceId, op: 'input', input }),
    giveBack: (s) => sendToExtension({ t: 'remote', sid: s.sid, spaceId: s.spaceId, op: 'giveback' }),
    // The extension is told about ends it did not start itself (expiry, a replaced link).
    ended: (s, reason) => {
      if (endingFromExtension !== s.sid) sendToExtension({ t: 'remote', sid: s.sid, spaceId: s.spaceId, op: 'end', reason });
    },
    log,
  });
  try {
    const a = await r.listen();
    remote = r;
    log('remote handoff listening on', `${a.host}:${a.port}`);
  } catch (e) {
    log('remote handoff could not listen:', e instanceof Error ? e.message : String(e));
  }
}
if (server) focusGuardReady = focusGuard.init(gnomeWayland() && guardEnabledInSettings(p.home)).catch(() => false);

const reader = new NativeReader((msg) => onExtensionMessage(msg as ExtensionToBroker));
process.stdin.on('data', (chunk: Buffer) => reader.push(chunk));
process.stdin.on('end', shutdown);
process.stdin.on('error', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log('shutting down');
  remote?.close();
  for (const c of clients) {
    sendToClient(c, { t: 'evt', event: { type: 'extension', connected: false } });
    c.sock.end();
  }
  // Put a GNOME setting the guard holds back while this broker still owns the socket, so a
  // replacement cannot start its own lease meanwhile. Bounded below the extension's 1 s
  // reconnect delay, and never longer than that before exit.
  const released = Promise.race([focusGuard.release().catch(() => {}), new Promise((r) => setTimeout(r, 800))]);
  void released.then(() => {
    if (server) {
      server.close();
      try {
        unlinkSync(paths().socket);
      } catch {
        /* already gone */
      }
    }
    setTimeout(() => process.exit(0), 50);
  });
}

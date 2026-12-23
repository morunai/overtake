#!/usr/bin/env node
// Overtake broker: Chrome native messaging host <-> local agent connections.
//
//   Chrome extension ──(native messaging, stdin/stdout)──▶ broker
//   MCP server(s)    ──(unix socket ~/.overtake/run/broker.sock, token auth)──▶ broker
//
// Security model
//  * Chrome only launches this host for the extension id listed in the host
//    manifest's `allowed_origins` (origin restriction).
//  * No TCP listener. The unix socket lives in a 0700 directory and is chmod 0600.
//  * Every client must present the 256-bit token from ~/.overtake/token (0600)
//    in its first message (constant-time compare) or it is disconnected.
//  * The broker stamps each forwarded request with the connection's agentKey;
//    clients cannot act as another agent. The extension enforces ownership.

import net from 'node:net';
import { join } from 'node:path';
import { appendFileSync, unlinkSync, chmodSync, existsSync, realpathSync, readFileSync } from 'node:fs';
import { timingSafeEqual, createHash, randomBytes } from 'node:crypto';
import { ensureHome, readOrCreateToken, paths, overtakeHome } from './paths.ts';
import { NativeReader, encodeNative } from './native-io.ts';
import { parseRemoteConfig, RemoteServer } from './remote.ts';
import { FocusGuard, gnomeWayland, guardEnabledInSettings } from './focus-guard.ts';
import { identifyBrowser } from './browser.ts';
import { PROTOCOL_VERSION, MIN_PROTOCOL_VERSION, ErrorCode, OPERATIONS, protocolSupported } from '../shared/protocol.ts';
import type { BrokerToExtension, ExtensionToBroker, ClientMessage, ResponseMessage, EventMessage, Operation, WelcomeMessage, WireError } from '../shared/protocol.ts';
import { OVERTAKE_VERSION, parseVersion } from '../shared/version.ts';
import { Updater, runWatchdog, spawnWatchdog, WATCHDOG_READY, loadState, markStarted } from './updater.ts';
import { runsFromRelease, currentVersion, layout, restoreExtensionFolder, withUpdateLock } from './layout.ts';
import { PrepareRequests } from './prepare.ts';
import { verifyAttestation } from './update-verify.ts';

// Checks one attestation with the verifier and trust root bundled into this file, offline:
//   node broker.mjs --verify-attestation <sigstore bundle.json> <policy.json>
// (policy: bridge/update-verify.ts AttestationPolicy). For tests and release checks: it proves
// the bundled verifier works, which a check from the TypeScript sources cannot.
if (process.argv[2] === '--verify-attestation') {
  try {
    const [bundlePath, policyPath] = process.argv.slice(3);
    verifyAttestation(JSON.parse(readFileSync(bundlePath, 'utf8')), JSON.parse(readFileSync(policyPath, 'utf8')));
    process.stdout.write('ok\n');
    process.exit(0);
  } catch (e) {
    process.stderr.write(`FAILED ${(e as { code?: string }).code ?? ''} ${(e as Error).message}\n`);
    process.exit(1);
  }
}

// The rollback watchdog of an update (bridge/updater.ts) runs this file in its own process.
if (process.argv[2] === '--update-watchdog') {
  // A polite kill (bin/recover.mjs's spawnSync timeout, a process-group signal) must not land
  // between the renames of a switch, which could leave no extension folder. With a handler the
  // signal is only handled between event-loop turns, and every switch (activate(), under the
  // lock) runs within one turn; so the handler can exit at once. A rollback cut short this way
  // is redone by bin/recover.mjs at the next start, and the launcher is never held up for long.
  const stop = () => process.exit(1);
  process.on('SIGTERM', stop);
  process.on('SIGHUP', stop);
  const home = overtakeHome();
  const wlog = (...a: unknown[]) => {
    try {
      appendFileSync(paths(home).brokerLog, `[${new Date().toISOString()}] watchdog ${a.map(String).join(' ')}\n`, { mode: 0o600 });
    } catch {
      /* best effort */
    }
  };
  // The updater waits for this line before it switches anything.
  const outcome = await runWatchdog(home, { log: wlog, onReady: () => process.stdout.write(WATCHDOG_READY + '\n') }).catch((e) => `error ${String(e)}`);
  wlog('done:', outcome);
  const restored = await withUpdateLock(home, () => restoreExtensionFolder(home)).catch(() => null);
  if (restored) wlog('restored the extension folder', restored);
  // Not 0 when the rollback could not be completed: bin/recover.mjs tries again at the next start.
  process.exit(String(outcome).startsWith('error') ? 1 : 0);
}

const MAX_LINE = 1_000_000; // Chrome ends the host on a message to the extension over 1 MB (in bytes).
const TOO_LARGE = 'Request exceeds 1 MB.';
const AGENT_KEY_RE = /^[A-Za-z0-9_-]{8,64}$/;

const p = ensureHome();
// The launcher starts current/broker.mjs; the real path names this version's folder (the
// rollback watchdog must run from it, as current moves during a switch).
let self: string | undefined;
try {
  self = process.argv[1] ? realpathSync(process.argv[1]) : undefined;
} catch {
  self = undefined;
}
const installed = runsFromRelease(p.home, self);
if (installed) {
  markStarted(p.home, OVERTAKE_VERSION);
  // A crash in the middle of a version switch can leave the extension folder only as a copy.
  if (!existsSync(layout(p.home).extension)) {
    await withUpdateLock(p.home, () => restoreExtensionFolder(p.home))
      .then((v) => v && appendFileSync(p.brokerLog, `[${new Date().toISOString()}] restored the extension folder (${v})\n`, { mode: 0o600 }))
      .catch(() => {});
  }
}
// The release's manifest may raise the lowest protocol to accept (manifest.json protocol.min).
const minProtocol = (() => {
  if (!installed) return MIN_PROTOCOL_VERSION;
  try {
    const m = JSON.parse(readFileSync(join(layout(p.home).versionDir(OVERTAKE_VERSION), 'manifest.json'), 'utf8'));
    return Number.isInteger(m?.protocol?.min) ? Math.max(MIN_PROTOCOL_VERSION, m.protocol.min) : MIN_PROTOCOL_VERSION;
  } catch {
    return MIN_PROTOCOL_VERSION;
  }
})();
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
const pending = new Map<number, { client: Client; id: number }>();
let nextId = 1;
let extensionReady = false;
// Set while an update switches versions: agent requests are refused until the reload.
let switching = false;
let nextIdleId = 1;
const idleWaiters = new Map<number, (idle: boolean) => void>();
const focusGuard = new FocusGuard({ stateFile: join(p.run, 'focus-guard.json'), log });
// Set once this broker owns the socket: a second broker must not touch another's lease.
let focusGuardReady: Promise<boolean> = Promise.resolve(false);

/** False when the message is too large for Chrome: it was not sent. */
function sendToExtension(msg: BrokerToExtension): boolean {
  const frame = encodeNative(msg);
  if (frame.length > MAX_LINE) return false;
  process.stdout.write(frame);
  return true;
}

function sendToClient(c: Client, msg: ResponseMessage | EventMessage | WelcomeMessage | { t: 'bye'; error: WireError }) {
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
    if (!protocolSupported(msg.protocol, PROTOCOL_VERSION, minProtocol)) {
      const low = Math.max(minProtocol, PROTOCOL_VERSION - 1);
      const speaks = low === PROTOCOL_VERSION ? `${PROTOCOL_VERSION}` : `${low} to ${PROTOCOL_VERSION}`;
      sendToClient(c, { t: 'bye', error: { code: ErrorCode.BAD_REQUEST, message: `Protocol ${msg.protocol} unsupported; broker ${OVERTAKE_VERSION} speaks ${speaks}. Restart the agent session, or only reconnect its MCP server (in Claude Code: /mcp, then reconnect overtake).`, data: { protocolRefused: true } } });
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
    sendToClient(c, { t: 'welcome', agentKey: c.agentKey, extensionReady, browser, version: OVERTAKE_VERSION });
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
  if (switching) {
    reject(c, msg.id, ErrorCode.EXTENSION_NOT_CONNECTED, 'Overtake is installing an update and restarts in a few seconds. Retry then.');
    return;
  }
  const id = nextId++;
  if (!sendToExtension({ t: 'req', id, agentKey: c.agentKey, op: msg.op, args: msg.args && typeof msg.args === 'object' ? msg.args : {} })) {
    reject(c, msg.id, ErrorCode.BAD_REQUEST, TOO_LARGE);
    return;
  }
  pending.set(id, { client: c, id: msg.id });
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
        sendToExtension({ t: 'features', focusGuard: on, remote: server !== null });
        extensionReady = true;
        log('extension ready', msg.extensionVersion, msg.layout ?? '');
        sendToExtension({ t: 'update', state: updater.state() });
        void updater.onExtensionReady(String(msg.extensionVersion), msg.layout === 'release').catch((e) => log('update:', String(e)));
        // Announce agents that connected before the extension finished starting.
        for (const c of byAgent.values()) sendToExtension({ t: 'agent', agentKey: c.agentKey!, agentName: c.agentName, connected: true, reconnectProof: c.reconnectProof });
        for (const c of byAgent.values()) sendToClient(c, { t: 'evt', event: { type: 'extension', connected: true } });
      });
      return;
    case 'res': {
      const entry = pending.get(msg.id);
      if (!entry) return;
      pending.delete(msg.id);
      sendToClient(entry.client, { t: 'res', id: entry.id, ok: msg.ok, result: msg.result, error: msg.error });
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
    case 'idle':
      idleWaiters.get(msg.id)?.(msg.idle === true);
      return;
    case 'prepared':
      prepares.answer(msg.id, msg.ok === true, typeof msg.reason === 'string' ? msg.reason.slice(0, 200) : undefined);
      return;
    case 'updates': {
      const { id, request } = msg;
      if (typeof id !== 'number') return;
      void updateRequest(request).then(
        () => sendToExtension({ t: 'updatesDone', id, ok: true }),
        (e) => sendToExtension({ t: 'updatesDone', id, ok: false, message: String((e as Error)?.message ?? e).slice(0, 300) }),
      );
      return;
    }
    case 'reloadDeclined':
      log('update: the extension declined the reload:', String(msg.reason).slice(0, 200));
      void updater.onReloadDeclined(String(msg.reason).slice(0, 200)).catch((e) => log('update:', String(e)));
      return;
    case 'remoteConfig':
      if (server) void remote.configure(msg.config === null ? null : parseRemoteConfig(msg.config));
      return;
    case 'remotePair':
      remote.pair(msg.code, Number(msg.ttlMs));
      return;
    case 'remoteWaiting':
      remote.waiting(msg.spaces);
      return;
    case 'remoteFrame':
      if (typeof msg.data === 'string') remote.frame(msg.sid, Buffer.from(msg.data, 'base64'), { width: Number(msg.width), height: Number(msg.height) });
      return;
    case 'remotePage':
      remote.page(msg.sid, msg.page);
      return;
    case 'remoteEnded':
      remote.ended(msg.sid, String(msg.reason));
      return;
    case 'pong':
      return;
  }
}

/** A request from the overview page, checked: it came as JSON. */
async function updateRequest(r: unknown) {
  const q = r as { action?: unknown; on?: unknown; version?: unknown } | null;
  if (q?.action === 'auto' && typeof q.on === 'boolean') await updater.request({ action: 'auto', on: q.on });
  else if (q?.action === 'check') await updater.request({ action: 'check' });
  else if (q?.action === 'install' && parseVersion(q.version)) await updater.request({ action: 'install', version: q.version as string });
  else throw new Error('Unknown update request');
}

/** The page for the person's phone (bridge/remote.ts). It listens only once the extension says so. */
const remote = new RemoteServer({
  op: (sid, op) => void sendToExtension({ t: 'remote', sid, op }),
  paired: (device) => void sendToExtension({ t: 'remotePaired', device }),
  pairingOver: (reason) => void sendToExtension({ t: 'remotePairingOver', reason }),
  status: (s) => void sendToExtension({ t: 'remoteStatus', ...s }),
  log,
});

/** Asks the extension to get ready for a reload (see 'prepare' in shared/protocol.ts). */
const prepares = new PrepareRequests({ send: (msg) => sendToExtension(msg), busy: () => (pending.size ? 'a command is in flight' : null) });
function extensionPrepare(): Promise<{ ok: boolean; reason?: string }> {
  if (!extensionReady) return Promise.resolve({ ok: false, reason: 'the extension is not connected' });
  if (pending.size) return Promise.resolve({ ok: false, reason: 'a command is in flight' });
  return prepares.ask();
}

function extensionIdle(): Promise<boolean> {
  if (!extensionReady || pending.size) return Promise.resolve(false);
  const id = nextIdleId++;
  return new Promise((resolve) => {
    const done = (idle: boolean) => {
      clearTimeout(timer);
      idleWaiters.delete(id);
      resolve(idle && pending.size === 0);
    };
    const timer = setTimeout(() => done(false), 3000);
    idleWaiters.set(id, done);
    sendToExtension({ t: 'idle?', id });
  });
}

async function listen() {
  log('browser', browser);
  const socketAlive = () => new Promise<boolean>((resolve) => {
    const s = net.connect(p.socket, () => {
      s.destroy();
      resolve(true);
    });
    s.on('error', () => resolve(false));
  });
  if (existsSync(p.socket)) {
    let alive = await socketAlive();
    // Right after an update switch the old broker may still be shutting down: give it a moment.
    const sw = installed ? loadState(p.home).switch : null;
    if (alive && sw?.phase === 'switched' && sw.to === OVERTAKE_VERSION) {
      for (let i = 0; i < 20 && existsSync(p.socket) && (await socketAlive()); i++) await new Promise((r) => setTimeout(r, 250));
      alive = existsSync(p.socket) && (await socketAlive());
    }
    if (alive) {
      log('another broker already owns', p.socket, '- this browser instance cannot serve agents');
      // Keep the native port open so the extension can show the reason, but serve nothing.
      return null;
    }
    if (existsSync(p.socket)) unlinkSync(p.socket);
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
      let nl: number;
      while ((nl = c.buf.indexOf('\n')) >= 0) {
        const line = c.buf.slice(0, nl);
        c.buf = c.buf.slice(nl + 1);
        if (!line.trim()) continue;
        if (line.length > MAX_LINE) {
          try {
            const id = JSON.parse(line.slice(0, 200).replace(/,"op".*$/, '}'))?.id;
            if (typeof id === 'number') reject(c, id, ErrorCode.BAD_REQUEST, TOO_LARGE);
          } catch {
            /* ignore */
          }
          continue;
        }
        // Whatever a client sends, it can end only its own connection, never the broker.
        try {
          handleClientMessage(c, JSON.parse(line));
        } catch (e) {
          log('dropped a client after a malformed message:', (e as Error).name);
          sock.destroy();
          return;
        }
      }
      // A request far over the limit is refused like any other, once its end is here: only its start
      // (with its id) is kept. Its connection stays, and so does the agent's Space.
      if (c.buf.length > MAX_LINE * 2) c.buf = c.buf.slice(0, MAX_LINE + 1);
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

const server = await listen();
if (server) focusGuardReady = focusGuard.init(gnomeWayland() && guardEnabledInSettings(p.home)).catch(() => false);

// Auto-update. A broker that does not own the socket still confirms a switch to its version
// when the extension connects to it (it does not check or switch anything itself).
const updater: Updater = new Updater({
  home: p.home,
  version: OVERTAKE_VERSION,
  installed,
  log,
  isIdle: () => extensionIdle(),
  prepare: extensionPrepare,
  beginSwitch: () => {
    if (pending.size) return false;
    switching = true;
    return true;
  },
  endSwitch: () => {
    switching = false;
    sendToExtension({ t: 'unreserve' });
  },
  requestReload: (reason) => {
    sendToExtension({ t: 'reload', reason });
    // The reload ends this process. If it does not come (an extension that cannot reload),
    // take requests again; the watchdog puts the previous version back.
    setTimeout(() => {
      if (switching) log('update: the extension did not reload; serving again');
      switching = false;
    }, 20_000).unref();
  },
  active: () => server !== null,
  onState: (state) => {
    if (extensionReady) sendToExtension({ t: 'update', state });
  },
  spawnWatchdog: () => spawnWatchdog(p.home, self),
});
log('version', OVERTAKE_VERSION, 'updates', updater.mode(), updater.offReason() ?? '');
if (server) updater.start();

const reader = new NativeReader((msg) => onExtensionMessage(msg as ExtensionToBroker));
process.stdin.on('data', (chunk: Buffer) => reader.push(chunk));
process.stdin.on('end', shutdown);
process.stdin.on('error', shutdown);
// Chrome went away with a message still to be written: the rest of the shutdown must run.
process.stdout.on('error', shutdown);
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

let shuttingDown = false;
function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;
  log('shutting down');
  updater.stop();
  remote.close();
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

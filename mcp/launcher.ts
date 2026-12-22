#!/usr/bin/env node
// What an agent client starts in an installed release (as mcp/server.mjs): it runs the real MCP
// server (mcp/server-main.mjs) behind it and passes messages through, so that an update does not
// need a reconnect (docs/auto-update.md, "MCP server"). A running launcher cannot update itself:
// keep it small, free of dependencies, and load nothing after the start (an update can remove
// the folder it came from).
//
//  * Before a tool call goes on: wait, for a bounded time, while an update is being installed;
//    then, if a newer confirmed version is active and this agent has nothing going on, start its
//    server, end the old one, and tell the client that the tool list changed.
//  * A message is written to a server once. Nothing that was sent on is ever sent again.
//  * In doubt (no clear answer, a server that does not know the question), nothing is replaced.
//  * It never speaks to the broker, so the broker's refusal of an old protocol stands.

import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installState, serverFile } from '../bridge/installed.ts';
import { runsFromRelease } from '../bridge/layout.ts';
import { overtakeHome } from '../bridge/paths.ts';
import { OVERTAKE_VERSION, RECONNECT_HINT, compareVersions } from '../shared/version.ts';

const INSTALL_WAIT_MS = 30_000;
const START_MS = 10_000;
const IDLE_MS = 5_000;

type Id = string | number;
interface Message { id?: Id; method?: string; params?: any; result?: any; error?: any }
interface Held { line: string; msg: Message | null; at: number; cancelled?: boolean }
interface Server {
  version: string;
  proc: ChildProcess;
  gone: Promise<void>;
  /** Whether a tool call was ever sent to it. If not, it holds nothing. */
  used: boolean;
  /** Requests sent to it and not answered, and its own requests the client has not answered. */
  open: Set<Id>;
  asked: Set<Id>;
}

const home = overtakeHome();
const here = fileURLToPath(import.meta.url);
/** Outside an installed release (an unpacked tarball) it only passes messages through. */
const installed = runsFromRelease(home, here);
const PREFIX = `overtake-launcher-${randomBytes(8).toString('hex')}-`;
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

const servers = new Set<Server>();
const answers = new Map<Id, (m: Message) => void>();
const queue: Held[] = [];
const notes = new Map<Id, string>();
const told = new Set<string>();
/** Versions this session could not move to, and why: not tried again. */
const failed = new Map<string, string>();
let nextId = 1;
let pumping = false;
let stopping = false;
let hello: Message | null = null;
let ready: string | null = null;
let protocolVersion: unknown;

// A version folder without the server must not make launchers start each other without end.
if (process.env.OVERTAKE_LAUNCHER) fail('started as the server of another launcher');
let server = startFirst();
/** The version whose tools the person approved for this session. */
const sessionVersion = server.version;

function startFirst(): Server {
  const st = installed ? installState(home) : null;
  // A version on trial is not used: until it is confirmed, the one before it serves.
  const version = st?.trialFrom ?? st?.active;
  if (!version) return start(OVERTAKE_VERSION, join(dirname(here), 'server-main.mjs'));
  return start(version, serverFile(home, version) ?? fail(`version ${version} has no MCP server`));
}

function fail(why: string): never {
  console.error(`overtake launcher: ${why}. The install is damaged: install Overtake again (npm run install:host).`);
  process.exit(1);
}

function start(version: string, file: string): Server {
  const proc = spawn(process.execPath, [...process.execArgv, file], {
    stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, OVERTAKE_LAUNCHER: OVERTAKE_VERSION },
  });
  const s: Server = { version, proc, gone: new Promise((r) => { proc.once('exit', r); proc.once('error', r); }), used: false, open: new Set(), asked: new Set() };
  servers.add(s);
  proc.stdin!.on('error', () => {});
  const ended = new Promise((r) => { proc.stdout!.once('close', r); });
  lines(proc.stdout!, (line) => fromServer(s, line));
  void s.gone.then(async () => {
    servers.delete(s);
    // The server ended by itself: so does the launcher, once what it said has been passed on.
    // The client then sees what it saw without a launcher, and unanswered calls stay unanswered.
    if (s !== server || stopping) return;
    await Promise.race([ended, sleep(1000)]);
    void stop(proc.exitCode ?? 1);
  });
  return s;
}

/** Whole lines of a stream, however it is split into chunks. */
function lines(stream: NodeJS.ReadableStream, each: (line: string) => void) {
  let parts: string[] = [];
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    const [first, ...rest] = chunk.split('\n');
    parts.push(first);
    for (const next of rest) {
      each(parts.join(''));
      parts = [next];
    }
  });
}

function parse(line: string): Message | null {
  try {
    const m = JSON.parse(line);
    return m && typeof m === 'object' ? m : null;
  } catch {
    return null;
  }
}

const toClient = (line: string) => void process.stdout.write(line + '\n');
const toServer = (s: Server, line: string) => void s.proc.stdin!.write(line + '\n');

function fromServer(s: Server, line: string) {
  const m = parse(line);
  // An answer to the launcher itself; one that comes too late is dropped, it is not the client's.
  if (typeof m?.id === 'string' && m.id.startsWith(PREFIX) && !m.method) return answers.get(m.id)?.(m);
  if (s !== server || stopping) return;
  if (m?.id !== undefined && m.method) s.asked.add(m.id);
  if (m?.id !== undefined && !m.method) {
    s.open.delete(m.id);
    if (hello && m.id === hello.id) protocolVersion ??= m.result?.protocolVersion;
    const note = notes.get(m.id);
    notes.delete(m.id);
    if (note && Array.isArray(m.result?.content)) {
      m.result.content.push({ type: 'text', text: note });
      line = JSON.stringify(m);
    }
  }
  toClient(line);
}

function fromClient(line: string) {
  const msg = parse(line);
  if (msg?.method === 'notifications/cancelled') {
    // A call that is still held is dropped here and never sent on.
    const held = queue.find((h) => h.msg?.id !== undefined && h.msg.id === msg.params?.requestId);
    if (held) held.cancelled = true;
    else {
      server.open.delete(msg.params?.requestId);
      toServer(server, line);
    }
    return;
  }
  if (msg?.method === 'ping' && pumping) return toClient(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: {} }));
  queue.push({ line, msg, at: Date.now() });
  if (!pumping) void pump();
}

/** Sends the client's messages on, in order, each once. A held call holds those behind it. */
async function pump() {
  pumping = true;
  while (queue.length && !stopping) {
    const h = queue[0];
    if (h.msg?.method === 'tools/call') await beforeCall(h).catch((e) => console.error('overtake launcher:', e));
    if (stopping) return;
    queue.shift();
    if (!h.cancelled) send(h);
  }
  pumping = false;
}

function send({ line, msg }: Held) {
  if (msg?.method === 'initialize') hello ??= msg;
  if (msg?.method === 'notifications/initialized') ready = line;
  if (msg?.method === 'tools/call') server.used = true;
  if (msg?.id !== undefined) (msg.method ? server.open.add(msg.id) : server.asked.delete(msg.id));
  toServer(server, line);
}

async function beforeCall(h: Held) {
  if (!installed) return;
  let st = installState(home);
  // Counted from the call's arrival: calls held one behind the other do not add up their waits.
  for (const until = h.at + INSTALL_WAIT_MS; st.installing && Date.now() < until && !h.cancelled && !stopping; st = installState(home)) await sleep(100);
  const next = st.installing ? null : st.usable;
  if (!next || h.cancelled || stopping || compareVersions(next.version, server.version) <= 0) return;
  // Calls side by side: this one goes where the others are; a later one finds the server free.
  if (server.open.size || server.asked.size) return;
  const why = await replace(next);
  if (!why || h.msg?.id === undefined || told.has(next.version + why)) return;
  // While the person has control of the agent's Space, no advice that would have the agent end the
  // hold or come back as another one: it is told on a later call.
  if (server.used && (await ask(server, 'overtake/idle', {}, IDLE_MS))?.result?.human === true) return;
  told.add(next.version + why);
  notes.set(h.msg.id, `Overtake was updated to ${next.version}, but this session still runs ${server.version}: ${why}`);
}

/** Moves the session to `next`. Returns why not, for the agent, or null. */
async function replace(next: { version: string; minSession: string }): Promise<string | null> {
  const v = next.version;
  const byHand = `To use the new version, ${RECONNECT_HINT}.`;
  if (compareVersions(sessionVersion, next.minSession) < 0) return `${v} adds abilities that a running session does not get by itself. ${byHand}`;
  if (!hello || !ready) return `a session without the MCP handshake cannot move by itself. ${byHand}`;
  if (failed.has(v)) return `${failed.get(v)}. ${byHand}`;
  const old = server;
  const busy = await busyReason(old);
  if (busy) return `${busy}. It moves to ${v} by itself on a call after that. To move now, ${RECONNECT_HINT}.`;
  // The new server first, so that the old one is still there if it does not start. It does not
  // connect to the broker before its first tool call, and by then the old one has ended.
  const file = serverFile(home, v);
  const fresh = file && start(v, file);
  const wrong = fresh ? await greet(fresh, hello.params) : `the MCP server of ${v} did not start`;
  if (!fresh || wrong) {
    if (fresh) await end(fresh);
    if (!stopping) failed.set(v, wrong!);
    return `${wrong}. ${byHand}`;
  }
  // Looked at again: starting took a moment.
  if (stopping || installState(home).usable?.version !== v || (await busyReason(old))) {
    await end(fresh);
    return null;
  }
  server = fresh;
  if (!(await end(old))) {
    console.error('overtake launcher: the old MCP server did not end');
    await stop(1);
    return null;
  }
  if (!stopping) toClient(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed' }));
  return null;
}

/** Why the server cannot be ended now, or null when it certainly holds nothing. */
async function busyReason(s: Server): Promise<string | null> {
  if (s.open.size || s.asked.size) return 'another call is running';
  if (!s.used) return null;
  const a = await ask(s, 'overtake/idle', {}, IDLE_MS);
  if (a?.result?.idle === true) return null;
  return typeof a?.result?.reason === 'string' ? a.result.reason : 'its server cannot tell whether it still holds a Space';
}

/** Repeats the client's handshake with a new server, asking for the MCP revision that was agreed
 *  with the client (the client may have asked for a newer one). Null if the server runs, is the
 *  expected version and speaks that revision; otherwise what is wrong. */
async function greet(s: Server, params: object): Promise<string | null> {
  const a = await ask(s, 'initialize', { ...params, protocolVersion }, START_MS);
  if (!a?.result || a.result.serverInfo?.version !== s.version) return `the MCP server of ${s.version} did not start`;
  if (a.result.protocolVersion !== protocolVersion) return `the MCP server of ${s.version} does not speak the MCP revision of this session (${protocolVersion})`;
  toServer(s, ready!);
  return null;
}

/** A request of the launcher's own. Null when the server ends or does not answer in time. */
async function ask(s: Server, method: string, params: unknown, ms: number): Promise<Message | null> {
  const id = PREFIX + nextId++;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const answer = new Promise<Message>((r) => answers.set(id, r));
  toServer(s, JSON.stringify({ jsonrpc: '2.0', id, method, params }));
  const late = new Promise<null>((r) => { timer = setTimeout(() => r(null), ms); });
  const m = await Promise.race([answer, s.gone.then(() => null), late]);
  clearTimeout(timer);
  answers.delete(id);
  return m;
}

/** Ends a server: its client goes away, then signals. True once its process is gone. */
async function end(s: Server): Promise<boolean> {
  const gone = s.gone.then(() => true);
  s.proc.stdin!.end();
  for (const [ms, signal] of [[5000, 'SIGTERM'], [2000, 'SIGKILL'], [2000, null]] as const) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    if (await Promise.race([gone, new Promise<false>((r) => { timer = setTimeout(() => r(false), ms); })])) return clearTimeout(timer), true;
    if (signal) s.proc.kill(signal);
  }
  return false;
}

/** The client went away, or the server did: no server is left behind. (If the launcher itself is
 *  killed, a server ends when its input closes.) */
async function stop(code: number, signal?: NodeJS.Signals) {
  if (stopping) return;
  stopping = true;
  await Promise.all([...servers].map((s) => {
    if (signal) s.proc.kill(signal);
    return end(s);
  }));
  process.exitCode = code;
  process.stdout.end(() => process.exit(code));
  setTimeout(() => process.exit(code), 1000).unref();
}

process.stdout.on('error', () => void stop(0));
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) process.on(signal, () => void stop(0, signal));
lines(process.stdin, fromClient);
process.stdin.on('end', () => void stop(0));
process.stdin.on('error', () => void stop(0));

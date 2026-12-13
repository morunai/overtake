// Remote handoff through the real broker: the listener exists only when settings.json turns it
// on, binds 127.0.0.1 only, hands out a one-time link with a remote handoff, and relays the
// person's page to the extension (played here over native messaging) and never to agents.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtempSync, writeFileSync, readFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir, networkInterfaces } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { NativeReader, encodeNative } from '../../bridge/native-io.ts';
import { BrokerClient } from '../../mcp/broker-client.ts';
import { Phone } from '../remote-phone.ts';

const TOKEN = 'a'.repeat(64);
type Msg = Record<string, any>;

class Broker {
  home = mkdtempSync(join(tmpdir(), 'overtake-remote-broker-'));
  proc!: ChildProcess;
  msgs: Msg[] = [];
  #waiters = new Set<() => void>();
  constructor(settings: unknown) {
    writeFileSync(join(this.home, 'token'), TOKEN + '\n', { mode: 0o600 });
    writeFileSync(join(this.home, 'settings.json'), JSON.stringify(settings));
  }
  get sock() {
    return join(this.home, 'run', 'broker.sock');
  }
  async start() {
    this.proc = spawn(process.execPath, [join(import.meta.dirname, '../../bridge/broker.ts')], { env: { ...process.env, OVERTAKE_HOME: this.home }, stdio: ['pipe', 'pipe', 'inherit'] });
    const reader = new NativeReader((m) => {
      this.msgs.push(m as Msg);
      for (const w of [...this.#waiters]) w();
    });
    this.proc.stdout!.on('data', (c: Buffer) => reader.push(c));
    for (let i = 0; i < 100; i++) {
      try {
        statSync(this.sock);
        break;
      } catch {
        await new Promise((r) => setTimeout(r, 50));
      }
    }
    this.send({ t: 'ready', extensionVersion: 'test', protocol: 1 });
    return this;
  }
  send(msg: unknown) {
    this.proc.stdin!.write(encodeNative(msg));
  }
  async next(pred: (m: Msg) => boolean, ms = 5000): Promise<Msg> {
    const deadline = Date.now() + ms;
    for (;;) {
      const i = this.msgs.findIndex(pred);
      if (i >= 0) return this.msgs.splice(i, 1)[0];
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timeout waiting for a broker message; have ${JSON.stringify(this.msgs)}`);
      await new Promise<void>((resolve) => {
        const done = () => {
          this.#waiters.delete(done);
          clearTimeout(t);
          resolve();
        };
        const t = setTimeout(done, left);
        this.#waiters.add(done);
      });
    }
  }
  log() {
    try {
      return readFileSync(join(this.home, 'logs', 'broker.log'), 'utf8');
    } catch {
      return '';
    }
  }
  async stop() {
    const exited = this.proc.exitCode !== null ? Promise.resolve() : new Promise<void>((r) => this.proc.once('exit', () => r()));
    this.proc.kill();
    await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
    rmSync(this.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
}

async function freePort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>((r) => s.listen(0, '127.0.0.1', () => r()));
  const port = (s.address() as net.AddressInfo).port;
  await new Promise((r) => s.close(r));
  return port;
}

function connects(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const s = net.connect({ host, port });
    s.setTimeout(1000, () => {
      s.destroy();
      resolve(false);
    });
    s.on('connect', () => {
      s.destroy();
      resolve(true);
    });
    s.on('error', () => resolve(false));
  });
}

/** An agent asks for a remote handoff; the fake extension agrees for Space `spaceId`. */
async function remoteHandoff(b: Broker, agent: BrokerClient, spaceId: number) {
  const p = agent.request<Msg>('space.handoff', { spaceId, reason: 'Sign in', remote: true });
  const req = await b.next((m) => m.t === 'req' && m.op === 'space.handoff');
  assert.equal(req.args.remote, true);
  b.send({ t: 'res', id: req.id, ok: true, result: { spaceId, control: 'USER_CONTROL', userReason: 'handoff', actionRequired: 'Sign in', handoffId: ++handoffs } });
  const r = await p;
  assert.equal(r.handoffId, undefined, 'the handoff id stays between broker and extension');
  return r;
}

const tokenOf = (url: string) => url.split('/h/')[1];
let handoffs = 0;

let on: Broker;
let off: Broker;
let port: number;
let offPort: number;
let agent: BrokerClient;
const agentEvents: unknown[] = [];

before(async () => {
  port = await freePort();
  offPort = await freePort();
  on = await new Broker({ gnomeFocusGuard: false, remoteHandoff: { enabled: true, port, timeoutSeconds: 3 } }).start();
  off = await new Broker({ gnomeFocusGuard: false, remoteHandoff: { enabled: false, port: offPort } }).start();
  agent = new BrokerClient({ socketPath: on.sock, token: TOKEN, agentKey: 'remoteagent_1', agentName: 'agent' });
  await agent.connect();
  agent.on('event', (e) => agentEvents.push(e));
});

after(async () => {
  agent?.close();
  await on?.stop();
  await off?.stop();
});

test('flag off: no listener, and a remote handoff says how to turn it on', async () => {
  const features = await off.next((m) => m.t === 'features');
  assert.equal(features.remote, undefined, 'the extension is not told about any remote origin');
  assert.equal(await connects('127.0.0.1', offPort), false, 'nothing listens on the port');
  const a = new BrokerClient({ socketPath: off.sock, token: TOKEN, agentKey: 'offagent_01' });
  await a.connect();
  const r = await remoteHandoff(off, a, 1);
  assert.equal(r.remote.enabled, false);
  assert.match(r.remote.message, /remoteHandoff/);
  assert.equal(off.msgs.filter((m) => m.t === 'remote').length, 0, 'no session is armed');
  a.close();
});

test('flag on: the listener binds 127.0.0.1 only and the extension learns its origins', async () => {
  const features = await on.next((m) => m.t === 'features');
  assert.deepEqual(features.remote.origins, [`http://127.0.0.1:${port}`, `http://localhost:${port}`]);
  // No link until the extension confirms agent tabs cannot open the page.
  const early = await remoteHandoff(on, agent, 4);
  assert.equal(early.remote.enabled, false);
  assert.match(early.remote.message, /not ready/);
  on.send({ t: 'remoteReady', ok: true });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(await connects('127.0.0.1', port), true);
  const external = Object.values(networkInterfaces()).flat().find((i) => i && i.family === 'IPv4' && !i.internal)?.address;
  if (external) assert.equal(await connects(external, port), false, `not reachable on ${external}`);
  assert.match(on.log(), new RegExp(`remote handoff listening on 127\\.0\\.0\\.1:${port}`));
});

test('the page is served only for an allowed Host, with strict headers', async () => {
  const token = 'x'.repeat(43);
  const ok = await fetch(`http://127.0.0.1:${port}/h/${token}`);
  assert.equal(ok.status, 200);
  assert.match(ok.headers.get('content-security-policy') ?? '', /default-src 'none'/);
  assert.equal(ok.headers.get('referrer-policy'), 'no-referrer');
  assert.equal(ok.headers.get('cache-control'), 'no-store');
  assert.ok(!(await ok.text()).includes(token), 'the page does not echo the token');
  // DNS rebinding: another name pointing at 127.0.0.1 gets nothing.
  const rebound = await new Promise<number>((resolve) => {
    const s = net.connect(port, '127.0.0.1', () => s.write(`GET /h/${token} HTTP/1.1\r\nhost: evil.example:${port}\r\nconnection: close\r\n\r\n`));
    s.once('data', (d) => resolve(Number(/HTTP\/1\.1 (\d+)/.exec(String(d))?.[1])));
  });
  assert.equal(rebound, 403);
  assert.equal((await fetch(`http://127.0.0.1:${port}/`)).status, 404);
  assert.equal((await fetch(`http://127.0.0.1:${port}/h/x`, { method: 'POST' })).status, 404);
});

test('WebSocket upgrades from another origin or Host are refused', async () => {
  await assert.rejects(Phone.connect(port, { origin: 'https://evil.example' }), /403/);
  await assert.rejects(Phone.connect(port, { origin: null }), /403/);
  await assert.rejects(Phone.connect(port, { host: `evil.example:${port}` }), /403/);
});

test('handoff, one use of the token, input to the extension only, frames, Give back', async () => {
  const r = await remoteHandoff(on, agent, 5);
  assert.equal(r.remote.enabled, true);
  assert.match(r.remote.url, new RegExp(`^http://127\\.0\\.0\\.1:${port}/h/[A-Za-z0-9_-]{43}$`));
  const arm = await on.next((m) => m.t === 'remote' && m.op === 'arm');
  assert.equal(arm.spaceId, 5);
  assert.equal(arm.handoffId, handoffs, 'the session is bound to this handoff');

  const phone = await Phone.connect(port);
  phone.hello(tokenOf(r.remote.url), { width: 390, height: 700, dpr: 2 });
  const session = await phone.next((m) => m.type === 'session');
  assert.equal(typeof session.resumeKey, 'string');
  const view = await on.next((m) => m.t === 'remote' && m.op === 'view');
  assert.deepEqual(view.viewport, { width: 390, height: 700, dpr: 2 });
  assert.equal(view.sid, arm.sid);

  // The same link a second time: refused, and the extension hears nothing of it.
  const second = await Phone.connect(port);
  second.hello(tokenOf(r.remote.url));
  assert.match(String((await second.next((m) => m.type === 'closed')).reason), /already used|expired|not valid/);
  await second.closed;
  // A wrong token: same.
  const wrong = await Phone.connect(port);
  wrong.hello('B'.repeat(43));
  await wrong.next((m) => m.type === 'closed');

  // Input goes to the extension as a remote message, tagged with the session, never as a request.
  phone.send({ type: 'input', input: { type: 'text', text: 'hunter2-secret' } });
  phone.send({ type: 'input', input: { type: 'tap', x: 10, y: 20 } });
  phone.send({ type: 'input', input: { type: 'cdp', method: 'Network.getAllCookies' } });
  phone.send({ type: 'cdp', method: 'Runtime.evaluate', params: { expression: '1' } });
  const text = await on.next((m) => m.t === 'remote' && m.op === 'input' && m.input.type === 'text');
  assert.deepEqual(text, { t: 'remote', sid: arm.sid, spaceId: 5, op: 'input', input: { type: 'text', text: 'hunter2-secret' } });
  await on.next((m) => m.t === 'remote' && m.op === 'input' && m.input.type === 'tap');
  await new Promise((r) => setTimeout(r, 200));
  assert.equal(on.msgs.filter((m) => m.t === 'remote' && m.op === 'input').length, 0, 'the invalid input was dropped');
  assert.equal(on.msgs.filter((m) => m.t === 'req').length, 0, 'the page never makes an agent request');
  assert.ok(!JSON.stringify(agentEvents).includes('hunter2'), 'no agent hears the input');

  // Frames from the extension reach the page.
  on.send({ t: 'remoteFrame', sid: arm.sid, data: Buffer.from([0xff, 0xd8, 0xff, 0xe0]).toString('base64'), width: 390, height: 700 });
  assert.deepEqual(await phone.next((m) => m.type === 'meta'), { type: 'meta', width: 390, height: 700 });
  const frame = await phone.next((m) => m.type === 'frame');
  assert.deepEqual([...frame.jpeg], [0xff, 0xd8, 0xff, 0xe0]);

  // Give back maps to the extension's human Give back; the extension then ends the session.
  phone.send({ type: 'giveback' });
  await on.next((m) => m.t === 'remote' && m.op === 'giveback' && m.sid === arm.sid);
  on.send({ t: 'remoteEnded', sid: arm.sid, reason: 'given-back' });
  assert.match(String((await phone.next((m) => m.type === 'closed')).reason), /back with the agent/);
  await phone.closed;

  const log = on.log();
  assert.match(log, /remote session opened, Space 5/);
  assert.match(log, /remote session closed, Space 5 reason given-back/);
  assert.ok(!log.includes('hunter2'), 'typed text is never logged');
  assert.ok(!log.includes(tokenOf(r.remote.url)), 'the token is never logged');
  assert.ok(!agentEvents.length, 'the broker itself sends agents nothing about the session');
});

test('a page that disconnects can resume with its key; nothing else can', async () => {
  const r = await remoteHandoff(on, agent, 6);
  const arm = await on.next((m) => m.t === 'remote' && m.op === 'arm' && m.spaceId === 6);
  const phone = await Phone.connect(port);
  phone.hello(tokenOf(r.remote.url));
  const session = await phone.next((m) => m.type === 'session');
  await on.next((m) => m.t === 'remote' && m.op === 'view' && m.sid === arm.sid);
  phone.close();
  await on.next((m) => m.t === 'remote' && m.op === 'unview' && m.sid === arm.sid);
  const thief = await Phone.connect(port);
  thief.send({ type: 'resume', sid: session.sid, resumeKey: 'guess' });
  await thief.next((m) => m.type === 'closed');
  const back = await Phone.connect(port, { keepOpen: true });
  back.send({ type: 'resume', sid: session.sid, resumeKey: session.resumeKey, viewport: { width: 400, height: 800, dpr: 3 } });
  await back.next((m) => m.type === 'session');
  const view = await on.next((m) => m.t === 'remote' && m.op === 'view' && m.sid === arm.sid);
  assert.deepEqual(view.viewport, { width: 400, height: 800, dpr: 3 });
  // A second resume replaces the first page at once: the old one can send nothing more.
  const other = await Phone.connect(port);
  other.send({ type: 'resume', sid: session.sid, resumeKey: session.resumeKey });
  await other.next((m) => m.type === 'session');
  await on.next((m) => m.t === 'remote' && m.op === 'view' && m.sid === arm.sid);
  await back.next((m) => m.type === 'closed');
  back.send({ type: 'input', input: { type: 'text', text: 'from-the-old-page' } });
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(!on.msgs.some((m) => m.t === 'remote' && m.op === 'input'), 'the replaced page is revoked');
  back.close();
  on.send({ t: 'remoteEnded', sid: arm.sid, reason: 'takeover' });
  assert.match(String((await other.next((m) => m.type === 'closed')).reason), /took over/);
});

test('the link expires: the extension is told to end, the page is closed', async () => {
  const r = await remoteHandoff(on, agent, 7);
  const arm = await on.next((m) => m.t === 'remote' && m.op === 'arm' && m.spaceId === 7);
  const phone = await Phone.connect(port);
  phone.hello(tokenOf(r.remote.url));
  await phone.next((m) => m.type === 'session');
  const end = await on.next((m) => m.t === 'remote' && m.op === 'end' && m.sid === arm.sid, 6000);
  assert.equal(end.reason, 'expired');
  assert.match(String((await phone.next((m) => m.type === 'closed')).reason), /expired/);
  // Unused links expire as well.
  const unused = await remoteHandoff(on, agent, 8);
  await new Promise((resolve) => setTimeout(resolve, 3500));
  const late = await Phone.connect(port);
  late.hello(tokenOf(unused.remote.url));
  await late.next((m) => m.type === 'closed');
});

test('a new remote handoff for a Space replaces its old link', async () => {
  const first = await remoteHandoff(on, agent, 9);
  const a1 = await on.next((m) => m.t === 'remote' && m.op === 'arm' && m.spaceId === 9);
  await remoteHandoff(on, agent, 9);
  const replaced = await on.next((m) => m.t === 'remote' && m.op === 'end' && m.sid === a1.sid);
  assert.equal(replaced.reason, 'replaced');
  const phone = await Phone.connect(port);
  phone.hello(tokenOf(first.remote.url));
  await phone.next((m) => m.type === 'closed');
});

test('strangers cannot crowd out the page, and a flood of input is cut', async () => {
  await new Promise((r) => setTimeout(r, 2500)); // refused pages from earlier tests are gone by now
  const idle = await Promise.all([1, 2, 3, 4].map(() => Phone.connect(port)));
  await assert.rejects(Phone.connect(port), /503/, 'a fifth socket without a session is refused');
  for (const p of idle) p.close();
  await new Promise((r) => setTimeout(r, 200));
  const r = await remoteHandoff(on, agent, 10);
  const arm = await on.next((m) => m.t === 'remote' && m.op === 'arm' && m.spaceId === 10);
  const phone = await Phone.connect(port);
  phone.hello(tokenOf(r.remote.url));
  await phone.next((m) => m.type === 'session');
  await on.next((m) => m.t === 'remote' && m.op === 'view' && m.sid === arm.sid);
  for (let i = 0; i < 200; i++) phone.send({ type: 'input', input: { type: 'key', key: 'Tab' } });
  await new Promise((r) => setTimeout(r, 300));
  const got = on.msgs.filter((m) => m.t === 'remote' && m.op === 'input' && m.sid === arm.sid).length;
  assert.ok(got > 0 && got <= 60, `at most 60 messages a second pass (${got})`);
  on.send({ t: 'remoteEnded', sid: arm.sid, reason: 'left' });
});

// Spawns the real broker with a temp OVERTAKE_HOME and plays the extension over
// native-messaging stdio, checking auth, routing, agent stamping and isolation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, writeFileSync, statSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import net from 'node:net';
import { NativeReader, encodeNative } from '../../bridge/native-io.ts';
import { BrokerClient } from '../../mcp/broker-client.ts';
import { identifyBrowser } from '../../bridge/browser.ts';
import { OVERTAKE_VERSION } from '../../shared/version.ts';
import { PROTOCOL_VERSION } from '../../shared/protocol.ts';

const home = mkdtempSync(join(tmpdir(), 'overtake-broker-'));
const TOKEN = 'a'.repeat(64);
writeFileSync(join(home, 'token'), TOKEN + '\n', { mode: 0o600 });
// Keep the GNOME focus guard off even when this runs on a GNOME Wayland desktop.
writeFileSync(join(home, 'settings.json'), '{"gnomeFocusGuard": false}');
const sock = join(home, 'run', 'broker.sock');
let broker: ChildProcess;
const fromBroker: Record<string, unknown>[] = [];
let onMsg: ((m: Record<string, unknown>) => void) | null = null;

function toBroker(msg: unknown) {
  broker.stdin!.write(encodeNative(msg));
}
function nextMsg(pred: (m: Record<string, unknown>) => boolean, ms = 2000): Promise<Record<string, unknown>> {
  const found = fromBroker.find(pred);
  if (found) {
    fromBroker.splice(fromBroker.indexOf(found), 1);
    return Promise.resolve(found);
  }
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout waiting for broker message')), ms);
    onMsg = (m) => {
      if (pred(m)) {
        clearTimeout(t);
        fromBroker.splice(fromBroker.indexOf(m), 1);
        onMsg = null;
        resolve(m);
      }
    };
  });
}

before(async () => {
  broker = spawn(process.execPath, [join(import.meta.dirname, '../../bridge/broker.ts')], { env: { ...process.env, OVERTAKE_HOME: home }, stdio: ['pipe', 'pipe', 'inherit'] });
  const reader = new NativeReader((m) => {
    fromBroker.push(m as Record<string, unknown>);
    onMsg?.(m as Record<string, unknown>);
  });
  broker.stdout!.on('data', (c: Buffer) => reader.push(c));
  for (let i = 0; i < 50; i++) {
    try {
      statSync(sock);
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  toBroker({ t: 'ready', extensionVersion: 'test', protocol: PROTOCOL_VERSION });
});

after(async () => {
  // The broker writes to its home while it shuts down (log lines, the GNOME focus guard's
  // release), so wait for it to exit before removing the directory.
  const exited = broker.exitCode !== null || broker.signalCode !== null
    ? Promise.resolve()
    : new Promise<void>((resolve) => broker.once('exit', () => resolve()));
  broker.kill();
  await Promise.race([exited, new Promise((r) => setTimeout(r, 5000))]);
  rmSync(home, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('socket and directories are owner-only', () => {
  assert.equal(statSync(join(home, 'run')).mode & 0o777, 0o700);
  assert.equal(statSync(sock).mode & 0o777, 0o600);
});

test('a client with a wrong token is refused before anything is forwarded', async () => {
  const bad = new BrokerClient({ socketPath: sock, token: 'b'.repeat(64), agentKey: 'badagent_1' });
  await assert.rejects(bad.connect(), (e: Error & { code: string }) => e.code === 'UNAUTHORIZED');
  await new Promise((r) => setTimeout(r, 100));
  assert.ok(!fromBroker.some((m) => m.agentKey === 'badagent_1'), 'nothing about the bad client reaches the extension');
});

test('a raw socket that never authenticates cannot send requests', async () => {
  const s = net.connect(sock);
  await new Promise((r) => s.on('connect', r));
  s.write(JSON.stringify({ t: 'req', id: 1, op: 'spaces.list', args: {} }) + '\n');
  const reply = await new Promise<string>((r) => s.once('data', (d) => r(String(d))));
  assert.match(reply, /UNAUTHORIZED/);
  s.destroy();
});

test('requests are stamped with the connection agentKey and responses routed back', async () => {
  const c = new BrokerClient({ socketPath: sock, token: TOKEN, agentKey: 'agentone_1', agentName: 'one' });
  await c.connect();
  assert.deepEqual(c.browser, await identifyBrowser(process.platform, process.pid));
  const hello = await nextMsg((m) => m.t === 'agent' && m.agentKey === 'agentone_1');
  assert.equal(hello.connected, true);
  const p = c.request('spaces.list', { agentKey: 'spoofed_999' });
  const req = await nextMsg((m) => m.t === 'req');
  assert.equal(req.agentKey, 'agentone_1', 'broker stamps the authenticated identity');
  toBroker({ t: 'res', id: req.id, ok: true, result: { spaces: [] } });
  assert.deepEqual(await p, { spaces: [] });
  c.close();
  const bye = await nextMsg((m) => m.t === 'agent' && m.agentKey === 'agentone_1' && m.connected === false);
  assert.equal(bye.connected, false, 'extension learns about the disconnect');
});

test('errors and events reach only the right agent', async () => {
  const a = new BrokerClient({ socketPath: sock, token: TOKEN, agentKey: 'agentaaa_1' });
  const b = new BrokerClient({ socketPath: sock, token: TOKEN, agentKey: 'agentbbb_1' });
  await a.connect();
  await b.connect();
  const evA: unknown[] = [];
  const evB: unknown[] = [];
  a.on('event', (e) => evA.push(e));
  b.on('event', (e) => evB.push(e));
  toBroker({ t: 'evt', agentKey: 'agentaaa_1', event: { type: 'tab-closed', tabId: 1, spaceId: 1 } });
  toBroker({ t: 'evt', agentKey: null, event: { type: 'space-closed', spaceId: 9 } });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(evA.length, 2);
  assert.equal(evB.length, 1, 'b only sees the broadcast');
  const p = b.request('cdp', { tabId: 1, method: 'Runtime.evaluate' });
  const req = await nextMsg((m) => m.t === 'req' && m.agentKey === 'agentbbb_1');
  toBroker({ t: 'res', id: req.id, ok: false, error: { code: 'USER_IN_CONTROL', message: 'human' } });
  await assert.rejects(p, (e: Error & { code: string }) => e.code === 'USER_IN_CONTROL');
  a.close();
  b.close();
});

test('duplicate agentKey is refused while the first is connected', async () => {
  const a = new BrokerClient({ socketPath: sock, token: TOKEN, agentKey: 'dupagent_1' });
  await a.connect();
  const b = new BrokerClient({ socketPath: sock, token: TOKEN, agentKey: 'dupagent_1' });
  await assert.rejects(b.connect(), (e: Error & { code: string }) => e.code === 'UNAUTHORIZED');
  a.close();
});

test('unknown operations are rejected by the broker', async () => {
  const a = new BrokerClient({ socketPath: sock, token: TOKEN, agentKey: 'opsagent_1' });
  await assert.rejects(a.request('shell.exec' as never, {}), (e: Error & { code: string }) => e.code === 'BAD_REQUEST');
  a.close();
});

test('reconnect proof is derived from a private secret and never sent to other clients', async () => {
  const { createHash } = await import('node:crypto');
  const secret = 's'.repeat(43);
  const raw = net.connect(sock);
  await new Promise((r) => raw.on('connect', r));
  raw.write(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, token: TOKEN, agentKey: 'proofagent_1', agentName: 'proof', reconnectSecret: secret, reconnectProof: 'forged' }) + '\n');
  const welcome = await new Promise<string>((r) => raw.once('data', (d) => r(String(d))));
  assert.deepEqual(JSON.parse(welcome.trim()).browser, await identifyBrowser(process.platform, process.pid));
  const announced = await nextMsg((m) => m.t === 'agent' && m.agentKey === 'proofagent_1' && m.connected === true);
  assert.equal(announced.reconnectProof, createHash('sha256').update(secret).digest('hex'));
  assert.doesNotMatch(JSON.stringify(announced) + welcome, new RegExp(secret));
  assert.doesNotMatch(welcome, /reconnectProof|reconnectSecret/);
  raw.destroy();
  await nextMsg((m) => m.t === 'agent' && m.agentKey === 'proofagent_1' && m.connected === false);
});

test('after ready the broker says whether the GNOME focus guard applies, and answers quiet requests', async () => {
  // settings.json turns the guard off, so it is off and a lease is refused.
  const features = await nextMsg((m) => m.t === 'features');
  assert.equal(features.focusGuard, false);
  toBroker({ t: 'quiet', id: 7, ms: 1000 });
  assert.deepEqual(await nextMsg((m) => m.t === 'quietDone'), { t: 'quietDone', id: 7, ok: false });
});

test('the welcome names the broker version, and a client with an unknown protocol is told to restart', async () => {
  const c = new BrokerClient({ socketPath: sock, token: TOKEN, agentKey: 'versioned_1' });
  await c.connect();
  assert.equal(c.brokerVersion, OVERTAKE_VERSION);
  c.close();
  // 1 is what MCP servers of 0.2.0 and earlier speak: they are refused, and told why, at once.
  for (const protocol of [0, 1, PROTOCOL_VERSION + 1]) {
    const s = net.connect(sock);
    await new Promise((r) => s.on('connect', r));
    const closed = new Promise((r) => s.once('close', r));
    s.write(JSON.stringify({ t: 'hello', protocol, token: TOKEN, agentKey: `proto_${protocol}_x`, agentName: 'p' }) + '\n');
    const reply = JSON.parse(await new Promise<string>((r) => s.once('data', (d) => r(String(d)))));
    assert.equal(reply.t, 'bye');
    assert.match(reply.error.message, new RegExp(`Protocol ${protocol} unsupported; broker ${OVERTAKE_VERSION.replaceAll('.', '\\.')} speaks .*Restart the agent session`));
    // The broker ends the connection: a client waiting for a welcome is not left hanging.
    await Promise.race([closed, new Promise((_, reject) => setTimeout(() => reject(new Error('the broker kept the connection open')), 5000).unref())]);
    s.destroy();
  }
});

test('an extension that is not an installed release gets the update state, development mode, no checks', async () => {
  toBroker({ t: 'ready', extensionVersion: 'test', protocol: PROTOCOL_VERSION, layout: 'dev' });
  const m = await nextMsg((x) => x.t === 'update');
  const state = m.state as { mode: string; version: string; status: string };
  assert.equal(state.mode, 'dev', 'the broker runs from the checkout, not from versions/');
  assert.equal(state.version, OVERTAKE_VERSION);
});

test('a request over 1 MB in bytes is refused, however it is made, and every agent stays connected', async () => {
  const a = new BrokerClient({ socketPath: sock, token: TOKEN, agentKey: 'bigagent_1' });
  const other = new BrokerClient({ socketPath: sock, token: TOKEN, agentKey: 'smallagent_1' });
  await other.connect();
  // Fewer than a million characters but more bytes; a little over; far over what is kept of a line.
  for (const expression of ['\u6f22'.repeat(400_000), 'x'.repeat(1_100_000), 'x'.repeat(9_000_000)]) {
    await assert.rejects(a.request('cdp', { expression }), (e: Error & { code: string }) => e.code === 'BAD_REQUEST' && /exceeds 1 MB/.test(e.message));
  }
  // Small on the wire, but larger once encoded for Chrome.
  const raw = net.connect(sock);
  let got = '';
  raw.on('data', (d) => { got += d; });
  raw.write(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, token: TOKEN, agentKey: 'rawagent_1' }) + '\n');
  raw.write(`{"t":"req","id":1,"op":"cdp","args":{"a":[${'1e20,'.repeat(150_000)}1]}}\n`);
  for (let i = 0; i < 100 && !got.includes('BAD_REQUEST'); i++) await new Promise((r) => setTimeout(r, 50));
  assert.match(got, /"id":1,.*BAD_REQUEST/);
  // The same connections still work, and nothing of the refused requests was passed on.
  for (const c of [a, other]) {
    const p = c.request('spaces.list', {});
    const req = await nextMsg((m) => m.t === 'req');
    assert.equal(req.op, 'spaces.list');
    assert.equal(req.agentKey, c.agentKey);
    toBroker({ t: 'res', id: req.id, ok: true, result: { spaces: [] } });
    await p;
  }
  assert.ok(!fromBroker.some((m) => m.t === 'agent' && m.agentKey === 'bigagent_1' && m.connected === false));
  raw.destroy();
  a.close();
  other.close();
});

test('a malformed message ends only the connection it came on', async () => {
  const other = new BrokerClient({ socketPath: sock, token: TOKEN, agentKey: 'bystander_1' });
  await other.connect();
  const hello = JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, token: TOKEN, agentKey: 'rawagent_2' }) + '\n';
  for (const text of ['null\n', `${hello}null\n`, `${hello}{"t":"req","id":1,"op":{"toString":1,"valueOf":1}}\n`]) {
    const raw = net.connect(sock);
    raw.on('error', () => {});
    raw.resume();
    const closed = new Promise((r) => raw.once('close', r));
    raw.write(text);
    await closed;
    const p = other.request('spaces.list', {});
    const req = await nextMsg((m) => m.t === 'req');
    assert.equal(req.agentKey, 'bystander_1');
    toBroker({ t: 'res', id: req.id, ok: true, result: { spaces: [] } });
    await p;
  }
  other.close();
});

test('when Chrome is gone with an agent connected, the broker still shuts down in order', async () => {
  const own = mkdtempSync(join(tmpdir(), 'overtake-broker-'));
  writeFileSync(join(own, 'token'), TOKEN + '\n', { mode: 0o600 });
  writeFileSync(join(own, 'settings.json'), '{"gnomeFocusGuard": false}');
  const b = spawn(process.execPath, [join(import.meta.dirname, '../../bridge/broker.ts')], { env: { ...process.env, OVERTAKE_HOME: own }, stdio: ['pipe', 'pipe', 'pipe'] });
  try {
    let err = '';
    b.stderr.on('data', (d) => { err += d; });
    const exited = new Promise<number | null>((r) => b.once('exit', r));
    const s = join(own, 'run', 'broker.sock');
    for (let i = 0; i < 100 && !existsSync(s); i++) await new Promise((r) => setTimeout(r, 50));
    const c = new BrokerClient({ socketPath: s, token: TOKEN, agentKey: 'lastagent_1' });
    await c.connect();
    b.stdout.destroy();
    await new Promise((r) => setTimeout(r, 100));
    b.stdin.end();
    assert.equal(await exited, 0, err);
    assert.ok(!existsSync(s), 'its socket is removed');
    c.close();
  } finally {
    b.kill('SIGKILL');
    rmSync(own, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});

// The MCP launcher (mcp/launcher.ts) in throwaway homes, with small stand-in servers that write
// down what they are sent: when a session moves to a new version, when it must not, that no call
// is sent twice, and that no server outlives its client. tests/unit/launcher-release.test.ts and
// tests/e2e/launcher.test.ts run it with the real server.
import { test, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { build } from 'esbuild';
import { activate, layout, withUpdateLock, writeVersion } from '../../bridge/layout.ts';
import { makeManifest } from '../../bridge/release.ts';
import { loadState, saveState, type PersistedState } from '../../bridge/updater.ts';
// @ts-expect-error plain .mjs helper without type declarations
import { nodeBundle } from '../../scripts/release-files.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
const OLD = '1.0.0';
const NEW = '1.1.0';
const WAIT_MS = 1500;
let launcher: Buffer;
let bundled: { bytes: number; inputs: string[] };
const base = mkdtempSync(join(tmpdir(), 'ot-launch-'));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

before(async () => {
  const opts = { ...nodeBundle(ROOT, join(ROOT, 'mcp', 'launcher.ts'), join(base, 'out.mjs'), 'launcher'), write: false, metafile: true };
  const r = await build(opts);
  bundled = { bytes: r.outputFiles![0].contents.length, inputs: Object.keys(r.metafile!.inputs) };
  // The same launcher with a shorter bounded wait, so that a test can see it end.
  const text = r.outputFiles![0].text;
  assert.match(text, /INSTALL_WAIT_MS = 3e4/);
  launcher = Buffer.from(text.replace('INSTALL_WAIT_MS = 3e4', `INSTALL_WAIT_MS = ${WAIT_MS}`));
});

/** A stand-in MCP server. It logs `<event> <version> <detail>` to <home>/log, and reads how to
 *  behave from <home>/mode-<version>.json: idle (the answer to overtake/idle; absent: unknown
 *  method), start ('crash', 'hang', 'wrong'), stubborn (stays when its input ends). The tool "die" ends it in the middle of a
 *  call, "slow" answers when <home>/go exists. */
const SERVER = (version: string) => `
import { appendFileSync, existsSync, readFileSync } from 'node:fs';
const home = process.env.OVERTAKE_HOME, v = ${JSON.stringify(version)};
const log = (e, d = '') => appendFileSync(home + '/log', e + ' ' + v + ' ' + d + '\\n');
const mode = () => { try { return JSON.parse(readFileSync(home + '/mode-' + v + '.json', 'utf8')); } catch { return {}; } };
log('start', process.pid);
process.on('exit', () => log('exit', process.pid));
if (mode().start === 'crash') process.exit(3);
const out = (m) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\\n');
let buf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (d) => {
  buf += d;
  for (let nl; (nl = buf.indexOf('\\n')) >= 0;) { const line = buf.slice(0, nl); buf = buf.slice(nl + 1); on(JSON.parse(line)); }
});
process.stdin.on('end', () => { if (!mode().stubborn) process.exit(0); });
if (mode().stubborn) setInterval(() => {}, 1000);
async function on(m) {
  if (m.method === 'initialize') {
    if (mode().start === 'hang') return;
    log('init', JSON.stringify(m.params));
    return out({ id: m.id, result: { protocolVersion: m.params.protocolVersion, capabilities: { tools: { listChanged: true } }, serverInfo: { name: 'fake', version: mode().start === 'wrong' ? '0.0.1' : v } } });
  }
  if (m.method === 'overtake/idle' && mode().idle) return out({ id: m.id, result: mode().idle });
  if (m.method === 'tools/call') {
    log('call', m.params.name + (m.params.arguments?.n ?? ''));
    if (m.params.name === 'die') process.exit(7);
    if (m.params.name === 'slow') while (!existsSync(home + '/go')) await new Promise((r) => setTimeout(r, 20));
    return out({ id: m.id, result: { content: [{ type: 'text', text: v + ' ' + (m.params.arguments?.text ?? '') }] } });
  }
  if (m.method?.startsWith('notifications/')) return log('note', m.method);
  if (m.id !== undefined) out({ id: m.id, error: { code: -32601, message: 'Method not found' } });
}
`;

function versionFiles(version: string, o: { minSession?: string; beforeLauncher?: boolean } = {}) {
  const files = new Map<string, Buffer>([
    ['broker.mjs', Buffer.from('')], ['mcp/run-worker.mjs', Buffer.from('')],
    ['extension/manifest.json', Buffer.from(JSON.stringify({ version }))],
    ...(o.beforeLauncher ? [['mcp/server.mjs', Buffer.from(SERVER(version))]] : [['mcp/server.mjs', launcher], ['mcp/server-main.mjs', Buffer.from(SERVER(version))]]) as [string, Buffer][],
  ]);
  files.set('manifest.json', Buffer.from(JSON.stringify(makeManifest(version, { min: 1, max: 1 }, files, o.minSession))));
  return files;
}

const state = (home: string, s: Partial<PersistedState>) => saveState(home, { ...loadState(home), ...s });
const IDLE = { idle: { idle: true } };

class Session {
  readonly home: string;
  readonly proc: ChildProcess;
  readonly received: Record<string, any>[] = [];
  readonly raw: string[] = [];
  /** Its exit code (within 60 s of its start). */
  code: Promise<number | null>;
  #id = 0;
  #waiting = new Set<() => void>();

  constructor(t: TestContext, home: string, file = join(home, 'current', 'mcp', 'server.mjs')) {
    this.home = home;
    this.proc = spawn(process.execPath, [file], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, OVERTAKE_HOME: home } });
    this.code = new Promise((r, no) => {
      const timer = setTimeout(() => no(new Error('the launcher did not end')), 60_000);
      this.proc.once('exit', (c) => { clearTimeout(timer); r(c); });
    });
    this.code.catch(() => {});
    let buf = '';
    this.proc.stdout!.setEncoding('utf8').on('data', (d: string) => {
      buf += d;
      for (let nl; (nl = buf.indexOf('\n')) >= 0;) {
        this.raw.push(buf.slice(0, nl));
        this.received.push(JSON.parse(buf.slice(0, nl)));
        buf = buf.slice(nl + 1);
      }
      for (const w of this.#waiting) w();
    });
    this.proc.stdin!.on('error', () => {});
    t.after(() => {
      this.proc.kill('SIGKILL');
      for (const pid of this.pids()) if (alive(pid)) process.kill(pid, 'SIGKILL');
    });
  }
  send(m: Record<string, unknown>) {
    this.proc.stdin!.write(JSON.stringify({ jsonrpc: '2.0', ...m }) + '\n');
  }
  request(method: string, params: unknown = {}): number {
    const id = ++this.#id;
    this.send({ id, method, params });
    return id;
  }
  async answer(id: number, ms = 15_000): Promise<Record<string, any>> {
    return until(() => this.received.find((m) => m.id === id), ms, `an answer to ${id}`);
  }
  async open() {
    await this.answer(this.request('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test client', version: '1' } }));
    this.send({ method: 'notifications/initialized' });
    return this;
  }
  call = (name = 'tool', args: Record<string, unknown> = {}) => this.request('tools/call', { name, arguments: args });
  /** The texts of a tool result. */
  async texts(id: number): Promise<string[]> {
    return (await this.answer(id)).result.content.map((c: { text: string }) => c.text);
  }
  log(): string[] {
    return existsSync(join(this.home, 'log')) ? readFileSync(join(this.home, 'log'), 'utf8').trim().split('\n').map((l) => l.trim()) : [];
  }
  calls = () => this.log().filter((l) => l.startsWith('call '));
  pids = () => this.log().filter((l) => l.startsWith('start ')).map((l) => Number(l.split(' ')[2]));
}

async function until<T>(f: () => T | undefined | false | null, ms: number, what: string): Promise<T> {
  for (const end = Date.now() + ms; ; await new Promise((r) => setTimeout(r, 20))) {
    const v = f();
    if (v) return v;
    if (Date.now() > end) assert.fail(`no ${what} within ${ms} ms`);
  }
}
const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A home with OLD installed, active and confirmed. */
function oldHome(o: Parameters<typeof versionFiles>[1] = {}) {
  const home = mkdtempSync(join(base, 'h-'));
  mkdirSync(join(home, 'run'), { recursive: true });
  writeVersion(home, OLD, versionFiles(OLD, o));
  activate(home, OLD);
  state(home, { confirmed: OLD });
  return home;
}
const mode = (home: string, version: string, m: unknown) => writeFileSync(join(home, `mode-${version}.json`), JSON.stringify(m));
/** The switch as the updater makes it: the record first, then the files. */
function switchTo(home: string, o: Parameters<typeof versionFiles>[1] = {}) {
  writeVersion(home, NEW, versionFiles(NEW, o));
  state(home, { switch: { from: OLD, to: NEW, at: Date.now(), phase: 'switched' } });
  activate(home, NEW);
}
const confirm = (home: string) => state(home, { confirmed: NEW, switch: { ...loadState(home).switch!, phase: 'applied' } });
const isNew = (s: Session) => s.received.some((m) => m.method === 'notifications/tools/list_changed');

test('the launcher is small and free of dependencies', () => {
  assert.deepEqual(bundled.inputs.filter((f) => f.includes('node_modules')), []);
  assert.ok(bundled.bytes < 40_000, `${bundled.bytes} bytes`);
});

test('idle: the first call after a confirmed update runs on the new server, once, after the old one has ended', async (t) => {
  const home = oldHome();
  mode(home, OLD, IDLE);
  const s = await new Session(t, home).open();
  assert.deepEqual(await s.texts(s.call()), [`${OLD} `]);
  switchTo(home);
  confirm(home);
  assert.deepEqual(await s.texts(s.call('after')), [`${NEW} `], 'no notice either: there is nothing to do');
  const log = s.log();
  assert.deepEqual(s.calls(), [`call ${OLD} tool`, `call ${NEW} after`]);
  assert.ok(log.findIndex((l) => l.startsWith(`exit ${OLD}`)) < log.indexOf(`call ${NEW} after`), log.join('\n'));
  assert.equal(log.find((l) => l.startsWith(`init ${NEW}`))?.slice(`init ${NEW} `.length), log.find((l) => l.startsWith(`init ${OLD}`))?.slice(`init ${OLD} `.length), 'the same handshake');
  assert.ok(log.includes(`note ${NEW} notifications/initialized`));
  assert.equal(s.received.filter((m) => m.method === 'notifications/tools/list_changed').length, 1);
  assert.ok(s.received.every((m) => m.method || typeof m.id === 'number'), 'the launcher\'s own requests stay between it and the servers');
  assert.deepEqual(await s.texts(s.call()), [`${NEW} `], 'and it stays there');
  assert.equal(s.pids().length, 2);
});

test('a session that made no call yet moves without asking, also from a server that knows no launcher', async (t) => {
  const home = oldHome();
  const s = await new Session(t, home).open();
  switchTo(home);
  confirm(home);
  assert.deepEqual(await s.texts(s.call()), [`${NEW} `]);
});

test('while the server says it is busy nothing is replaced; the agent is told once, and the session moves when it is free', async (t) => {
  const home = oldHome();
  mode(home, OLD, { idle: { idle: false, reason: 'this agent holds a Space' } });
  const s = await new Session(t, home).open();
  await s.texts(s.call());
  switchTo(home);
  confirm(home);
  const [text, note] = await s.texts(s.call());
  assert.equal(text, `${OLD} `);
  assert.match(note, new RegExp(`updated to ${NEW}.*still runs ${OLD}: this agent holds a Space\\. It moves to ${NEW} by itself.*/mcp, then reconnect overtake`));
  assert.deepEqual(await s.texts(s.call()), [`${OLD} `], 'told once');
  assert.equal(s.pids().length, 1, 'no second server was started');
  mode(home, OLD, IDLE);
  assert.deepEqual(await s.texts(s.call()), [`${NEW} `]);
});

test('in doubt nothing is replaced: a used server that does not know the question', async (t) => {
  const home = oldHome();
  const s = await new Session(t, home).open();
  await s.texts(s.call());
  switchTo(home);
  confirm(home);
  assert.match((await s.texts(s.call()))[1], /cannot tell whether it still holds a Space/);
  assert.equal(s.pids().length, 1);
});

test('a call in flight keeps its server, and the calls beside it go there too', async (t) => {
  const home = oldHome();
  mode(home, OLD, IDLE);
  const s = await new Session(t, home).open();
  const slow = s.call('slow');
  await until(() => s.calls().length, 10_000, 'the slow call');
  switchTo(home);
  confirm(home);
  assert.deepEqual(await s.texts(s.call('beside')), [`${OLD} `]);
  writeFileSync(join(home, 'go'), '');
  assert.deepEqual(await s.texts(slow), [`${OLD} `]);
  assert.deepEqual(await s.texts(s.call('later')), [`${NEW} `]);
  assert.deepEqual(s.calls(), [`call ${OLD} slow`, `call ${OLD} beside`, `call ${NEW} later`]);
});

test('a call that arrives while an update is on trial waits, and runs once on the confirmed version', async (t) => {
  const home = oldHome();
  mode(home, OLD, IDLE);
  const s = await new Session(t, home).open();
  await s.texts(s.call());
  switchTo(home);
  const held = s.call('held');
  const ping = s.request('ping');
  await s.answer(ping);
  await new Promise((r) => setTimeout(r, 400));
  assert.deepEqual(s.calls(), [`call ${OLD} tool`], 'not sent to any server yet');
  assert.equal(s.pids().length, 1, 'a version on trial is not started');
  confirm(home);
  assert.deepEqual(await s.texts(held), [`${NEW} `]);
  assert.deepEqual(s.calls(), [`call ${OLD} tool`, `call ${NEW} held`]);
});

test('a call waits while the update lock is held', async (t) => {
  const home = oldHome();
  const s = await new Session(t, home).open();
  let id = 0;
  await withUpdateLock(home, async () => {
    id = s.call();
    await new Promise((r) => setTimeout(r, 400));
    assert.deepEqual(s.calls(), []);
  });
  assert.deepEqual(await s.texts(id), [`${OLD} `]);
});

test('the wait is bounded: then the call goes to the server in use, once', async (t) => {
  const home = oldHome();
  mode(home, OLD, IDLE);
  const s = await new Session(t, home).open();
  await s.texts(s.call());
  switchTo(home);
  const t0 = Date.now();
  assert.deepEqual(await s.texts(s.call('held')), [`${OLD} `]);
  assert.ok(Date.now() - t0 >= WAIT_MS - 100);
  confirm(home);
  assert.deepEqual(await s.texts(s.call()), [`${NEW} `]);
  assert.deepEqual(s.calls(), [`call ${OLD} tool`, `call ${OLD} held`, `call ${NEW} tool`]);
});

test('a held call that the client cancels is never sent on', async (t) => {
  const home = oldHome();
  const s = await new Session(t, home).open();
  switchTo(home);
  const held = s.call('cancelled');
  s.send({ method: 'notifications/cancelled', params: { requestId: held } });
  const next = s.call('next');
  await new Promise((r) => setTimeout(r, 200));
  confirm(home);
  assert.deepEqual(await s.texts(next), [`${NEW} `]);
  assert.deepEqual(s.calls(), [`call ${NEW} next`]);
  assert.equal(s.received.some((m) => m.id === held), false);
});

for (const start of ['crash', 'hang', 'wrong'] as const) {
  test(`a new version whose server does not start (${start}): the old server stays in use and the agent is told how to reconnect`, async (t) => {
    const home = oldHome();
    mode(home, OLD, IDLE);
    mode(home, NEW, { start });
    const s = await new Session(t, home).open();
    await s.texts(s.call());
    switchTo(home);
    confirm(home);
    const [text, note] = await s.texts(s.call('a'));
    assert.equal(text, `${OLD} `);
    assert.match(note, new RegExp(`the MCP server of ${NEW} did not start.*/mcp, then reconnect overtake`));
    assert.deepEqual(await s.texts(s.call('b')), [`${OLD} `], 'not tried again, not told again');
    assert.deepEqual(s.calls(), [`call ${OLD} tool`, `call ${OLD} a`, `call ${OLD} b`]);
    const [old, fresh, ...more] = s.pids();
    assert.deepEqual(more, []);
    assert.ok(alive(old) && !alive(fresh), 'the failed one is gone');
    assert.equal(isNew(s), false);
  });
}

test('after a rollback nothing moves, and a version that was rolled back or marked bad is never used', async (t) => {
  const home = oldHome();
  mode(home, OLD, IDLE);
  const s = await new Session(t, home).open();
  await s.texts(s.call());
  switchTo(home);
  const held = s.call('held');
  await new Promise((r) => setTimeout(r, 200));
  // As the watchdog does it: files first, then the record.
  activate(home, OLD);
  state(home, { switch: { ...loadState(home).switch!, phase: 'rolled-back' }, failures: { [NEW]: 1 } });
  assert.deepEqual(await s.texts(held), [`${OLD} `]);
  // Whatever else the state says, not that version.
  activate(home, NEW);
  state(home, { confirmed: NEW });
  assert.deepEqual(await s.texts(s.call()), [`${OLD} `]);
  state(home, { switch: null, bad: [NEW] });
  assert.deepEqual(await s.texts(s.call()), [`${OLD} `]);
  assert.equal(s.pids().length, 1);
});

test('not used either: a version nobody confirmed (installed by hand, not running yet) and an unreadable state', async (t) => {
  const home = oldHome();
  mode(home, OLD, IDLE);
  const s = await new Session(t, home).open();
  await s.texts(s.call());
  writeVersion(home, NEW, versionFiles(NEW));
  activate(home, NEW);
  assert.deepEqual(await s.texts(s.call()), [`${OLD} `]);
  writeFileSync(layout(home).state, '{"confirmed": "1.1');
  assert.deepEqual(await s.texts(s.call()), [`${OLD} `]);
  rmSync(layout(home).state);
  assert.deepEqual(await s.texts(s.call()), [`${OLD} `]);
  state(home, { confirmed: NEW });
  assert.deepEqual(await s.texts(s.call()), [`${NEW} `]);
});

test('a session that starts while a version is on trial runs the version before it, then moves', async (t) => {
  for (const beforeLauncher of [false, true]) {
    const home = oldHome({ beforeLauncher });
    switchTo(home);
    const s = await new Session(t, home).open();
    assert.equal(s.received[0].result.serverInfo.version, OLD);
    confirm(home);
    assert.deepEqual(await s.texts(s.call()), [`${NEW} `]);
  }
});

test('a release that adds sensitive abilities asks for a new session, also when the session skipped it', async (t) => {
  const home = oldHome();
  mode(home, OLD, IDLE);
  const s = await new Session(t, home).open();
  switchTo(home, { minSession: '1.0.5' });
  confirm(home);
  const [text, note] = await s.texts(s.call());
  assert.equal(text, `${OLD} `);
  assert.match(note, /1\.1\.0 adds abilities that a running session does not get by itself.*reconnect the MCP server/);
  assert.equal(s.pids().length, 1);
  // The person's own act, a new session, gets it.
  const fresh = await new Session(t, home).open();
  assert.deepEqual(await fresh.texts(fresh.call()), [`${NEW} `]);
});

test('a server that ends in the middle of a call: the launcher ends with it, and the call is not repeated', async (t) => {
  const home = oldHome();
  mode(home, OLD, IDLE);
  const s = await new Session(t, home).open();
  await s.texts(s.call());
  const id = s.call('die');
  assert.equal(await s.code, 7);
  assert.deepEqual(s.calls(), [`call ${OLD} tool`, `call ${OLD} die`]);
  assert.equal(s.received.some((m) => m.id === id), false, 'nor answered as if nothing had happened');
});

for (const how of ['input closed', 'SIGTERM', 'SIGINT', 'SIGKILL'] as const) {
  test(`no server is left when the client goes away (${how})`, async (t) => {
    const home = oldHome();
    const s = await new Session(t, home).open();
    s.call('slow');
    await until(() => s.calls().length, 10_000, 'the call');
    const [pid] = s.pids();
    assert.ok(alive(pid));
    if (how === 'input closed') s.proc.stdin!.end();
    else s.proc.kill(how);
    const code = await s.code;
    if (how !== 'SIGKILL') assert.equal(code, 0);
    await until(() => !alive(pid), 5000, 'end of the server');
  });
}

test('a server that does not end with its input is ended by signal, before the new one gets a call and when the client goes away', async (t) => {
  const home = oldHome();
  mode(home, OLD, { ...IDLE, stubborn: true });
  mode(home, NEW, { stubborn: true });
  const s = await new Session(t, home).open();
  await s.texts(s.call());
  switchTo(home);
  confirm(home);
  await s.texts(s.call());
  const [old, fresh] = s.pids();
  assert.ok(!alive(old) && alive(fresh));
  s.proc.stdin!.end();
  assert.equal(await s.code, 0);
  assert.ok(!alive(fresh));
});

test('a client that goes away during the wait: the held call is dropped and nothing is left', async (t) => {
  const home = oldHome();
  const s = await new Session(t, home).open();
  switchTo(home);
  s.call('held');
  await new Promise((r) => setTimeout(r, 200));
  s.proc.stdin!.end();
  assert.equal(await s.code, 0);
  confirm(home);
  assert.deepEqual(s.calls(), []);
  assert.ok(s.pids().every((p) => !alive(p)));
});

test('a client that goes away while the new server starts: neither server is left', async (t) => {
  const home = oldHome();
  mode(home, OLD, IDLE);
  mode(home, NEW, { start: 'hang' });
  const s = await new Session(t, home).open();
  switchTo(home);
  confirm(home);
  s.call('held');
  await until(() => s.pids().length === 2, 10_000, 'second server');
  s.proc.stdin!.end();
  assert.equal(await s.code, 0);
  assert.deepEqual(s.calls(), []);
  assert.ok(s.pids().every((p) => !alive(p)));
});

test('messages pass unchanged, whatever they hold', async (t) => {
  const home = oldHome();
  const s = await new Session(t, home).open();
  const text = `line\u2028separator \u{1f98a} "quoted" \\n ${'x'.repeat(300_000)}`;
  assert.deepEqual(await s.texts(s.call('tool', { text })), [`${OLD} ${text}`]);
  const unknown = await s.answer(s.request('no/such'));
  assert.equal(unknown.error.code, -32601);
});

test('outside an installed release the launcher starts the server beside it and replaces nothing', async (t) => {
  const home = oldHome();
  const dir = mkdtempSync(join(base, 'loose-'));
  writeFileSync(join(dir, 'server.mjs'), launcher);
  writeFileSync(join(dir, 'server-main.mjs'), SERVER('0.9.0'));
  const s = await new Session(t, home, join(dir, 'server.mjs')).open();
  switchTo(home);
  confirm(home);
  assert.deepEqual(await s.texts(s.call()), ['0.9.0 ']);
});

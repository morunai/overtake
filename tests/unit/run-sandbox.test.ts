// browser_run scripts run in a child process under the Node permission model. These tests start
// run-worker.ts with a fake parent and check what a script can and cannot reach.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtempSync, writeFileSync, symlinkSync, mkdirSync, copyFileSync, rmSync, realpathSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runScript, SANDBOX_FLAGS } from '../../mcp/run.ts';

const WORKER = realpathSync(fileURLToPath(new URL('../../mcp/run-worker.ts', import.meta.url)));
const RUN_TS = fileURLToPath(new URL('../../mcp/run.ts', import.meta.url));
const nodeMajor = Number(process.versions.node.split('.')[0]);

type Msg = Record<string, any>;

/** Start the worker like run.ts does, run `code`, answer calls with `reply`, return the end message. */
function runInChild(code: string, opts: { path?: string; flags?: string[]; cwd?: string; reply?: (m: Msg) => unknown } = {}) {
  return new Promise<{ end?: Msg; logs: string[]; exit?: number | null; stderr: string }>((resolve) => {
    const child = spawn(process.execPath, [...(opts.flags ?? SANDBOX_FLAGS), opts.path ?? WORKER], { env: {}, cwd: opts.cwd, stdio: ['pipe', 'pipe', 'pipe'] });
    const send = (m: object) => child.stdin.write(`${JSON.stringify(m)}\n`);
    child.stdin.on('error', () => {});
    const logs: string[] = [];
    let stderr = '';
    let out = '';
    let end: Msg | undefined;
    child.stderr.on('data', (d) => (stderr += d));
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (d: string) => {
      out += d;
      for (let i = out.indexOf('\n'); i >= 0; i = out.indexOf('\n')) {
        const m = JSON.parse(out.slice(0, i)) as Msg;
        out = out.slice(i + 1);
        if (m.type === 'log') logs.push(m.text);
        else if (m.type === 'call') send({ type: 'reply', id: m.id, ok: true, value: opts.reply ? opts.reply(m) : null });
        else if (m.type === 'done' || m.type === 'fail') {
          end = m;
          child.kill('SIGKILL');
        }
      }
    });
    child.on('close', (exit) => {
      clearTimeout(timer);
      resolve({ end, logs, exit, stderr });
    });
    send({ type: 'start', code, filename: 'test.js', args: null });
  });
}

const fakeEngine = (extra: Record<string, unknown> = {}): any => ({
  spaceOf: async () => 1,
  subscribe: () => () => {},
  listSpaces: async () => [],
  controlLost: () => null,
  pageInfo: async () => ({ url: 'https://x.test/' }),
  ...extra,
});
const fakeClient: any = { request: async () => ({}) };

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// A script that escapes the vm: log is a host function, so its constructor is the host Function.
const HOST = `const process = log.constructor('return process')();`;

test('a script that only uses the API returns its value', async () => {
  const r = await runInChild(`const u = await url(); return { u, n: 1 + 1 };`, { reply: () => 'https://x.test/' });
  assert.equal(r.end?.type, 'done');
  assert.deepEqual(r.end?.value, { u: 'https://x.test/', n: 2 });
});

test('nested replies round-trip and a multi-megabyte reply works', async () => {
  const nested = { a: [1, { b: 'c', d: null }], e: { f: true } };
  const big = 'x'.repeat(5 * 1024 * 1024);
  const r = await runInChild(`const a = await snapshot(); const b = await snapshot(); return [a, b.length];`, {
    reply: (() => { let n = 0; return () => (n++ === 0 ? nested : big); })(),
  });
  assert.equal(r.end?.type, 'done');
  assert.deepEqual(r.end?.value, [nested, big.length]);
});

test('arguments that JSON would change are rejected before they are sent', async () => {
  const r = await runInChild(`
    const out = [];
    for (const bad of [() => 1, 1n, (() => { const o = {}; o.o = o; return o; })()]) {
      try { await click('a', { bad }); out.push('sent'); } catch (e) { out.push(e.code); }
    }
    return out;`);
  assert.deepEqual(r.end?.value, ['BAD_REQUEST', 'BAD_REQUEST', 'BAD_REQUEST']);
});

test('the worker refuses to run without the permission model, or with node:sqlite on', async () => {
  for (const flags of [[], ['--permission']]) {
    const r = await runInChild(`return 1;`, { flags });
    assert.equal(r.end, undefined, flags.join(' '));
    assert.notEqual(r.exit, 0);
    assert.match(r.stderr, /SANDBOX_UNAVAILABLE/);
  }
});

test('an escaped script cannot read files', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ovt-sbx-'));
  const secret = join(dir, 'secret.txt');
  writeFileSync(secret, 'TOPSECRET');
  try {
    const r = await runInChild(`${HOST}
      try { process.mainModule?.require?.('node:fs'); } catch {}
      const fs = process.getBuiltinModule('node:fs');
      try { return fs.readFileSync(${JSON.stringify(secret)}, 'utf8'); } catch (e) { return e.code; }`);
    assert.equal(r.end?.value, 'ERR_ACCESS_DENIED');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

process.env.OVT_SANDBOX_CANARY = 'secret';

test('an escaped script cannot start processes and sees no environment', async () => {
  const r = await runInChild(`${HOST}
    const cp = process.getBuiltinModule('node:child_process');
    let spawned;
    try { cp.execFileSync('/bin/echo', ['hi']); spawned = 'ran'; } catch (e) { spawned = e.code; }
    return { spawned, env: Object.keys(process.env) };`);
  assert.equal(r.end?.value.spawned, 'ERR_ACCESS_DENIED');
  // The OS may add a variable of its own (macOS adds one); nothing of the server's gets through.
  for (const k of ['PATH', 'HOME', 'USER', 'OVT_SANDBOX_CANARY']) assert.ok(!r.end?.value.env.includes(k), k);
});

test('an escaped script cannot open sockets on Node 25 and later', { skip: nodeMajor < 25 && 'the permission model has no network scope before Node 25' }, async () => {
  const r = await runInChild(`${HOST}
    const net = process.getBuiltinModule('node:net');
    return await new Promise((res) => {
      try {
        const s = net.connect(9, '127.0.0.1');
        s.on('error', (e) => res(e.code));
        s.on('connect', () => res('connected'));
      } catch (e) { res(e.code); }
    });`);
  assert.equal(r.end?.value, 'ERR_ACCESS_DENIED');
});

test('the worker starts through a symlinked folder once the path is resolved', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ovt-sbx-'));
  try {
    mkdirSync(join(dir, 'real'));
    copyFileSync(WORKER, join(dir, 'real', 'run-worker.ts'));
    symlinkSync(join(dir, 'real'), join(dir, 'current'));
    const viaLink = join(dir, 'current', 'run-worker.ts');
    // run.ts resolves the path before fork: that is what keeps the child alive.
    const ok = await runInChild(`return 7;`, { path: realpathSync(viaLink) });
    assert.equal(ok.end?.value, 7);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runScript runs a script through the child and an escape attempt gets no access', async () => {
  const engine = fakeEngine();
  const client = fakeClient;
  const dir = mkdtempSync(join(tmpdir(), 'ovt-sbx-'));
  const secret = join(dir, 's.txt');
  writeFileSync(secret, 'TOPSECRET');
  try {
    const code = `${HOST}
      let read; try { read = process.getBuiltinModule('node:fs').readFileSync(${JSON.stringify(secret)}, 'utf8'); } catch (e) { read = e.code; }
      return { url: await url(), read };`;
    const r = await runScript(engine, client, { tabId: 1, code, filename: 'a.js', timeoutMs: 20000, maxSteps: 50 });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.deepEqual(r.result, { url: 'https://x.test/', read: 'ERR_ACCESS_DENIED' });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('runScript fails the run when the script floods calls past maxSteps', async () => {
  const engine: any = { spaceOf: async () => 1, subscribe: () => () => {}, listSpaces: async () => [], controlLost: () => null, pageInfo: async () => ({ url: 'u' }) };
  const client: any = { request: async () => ({}) };
  const r = await runScript(engine, client, { tabId: 1, code: `for (let i = 0; i < 100; i++) url(); await sleep(1);`, filename: 'a.js', timeoutMs: 20000, maxSteps: 5 });
  assert.equal(r.ok, false);
  assert.equal(r.error?.code, 'STEP_LIMIT');
});

test('an escaped script cannot open files through node:sqlite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ovt-sbx-'));
  try {
    const db = join(dir, 'made.db');
    const r = await runInChild(`${HOST}
      try { new (process.getBuiltinModule('node:sqlite').DatabaseSync)(${JSON.stringify(db)}); return 'opened'; } catch (e) { return e.code || e.message; }`);
    assert.equal(r.end?.type, 'done');
    assert.notEqual(r.end?.value, 'opened');
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an escaped script cannot write trace files', async () => {
  // Some Node 24 releases let trace_events run under the permission model; the files would
  // land in the working folder.
  const dir = mkdtempSync(join(tmpdir(), 'ovt-sbx-'));
  try {
    const r = await runInChild(`${HOST}
      try {
        const t = process.getBuiltinModule('node:trace_events').createTracing({ categories: ['node.perf'] });
        t.enable();
        process.getBuiltinModule('node:perf_hooks').performance.mark('m');
        await new Promise((r) => process.getBuiltinModule('node:timers').setTimeout(r, 200));
        t.disable();
      } catch {}
      return 1;`, { cwd: dir });
    assert.equal(r.end?.value, 1);
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an escaped script cannot signal other processes', async () => {
  const r = await runInChild(`${HOST}
    const os = process.getBuiltinModule('node:os');
    const out = [];
    for (const f of [() => process.kill(process.ppid, 0), () => process._kill(process.ppid, 0), () => os.setPriority(process.ppid, 19)]) {
      try { f(); out.push('ran'); } catch (e) { out.push(e.code); }
    }
    return out;`);
  assert.deepEqual(r.end?.value, ['ERR_ACCESS_DENIED', 'ERR_ACCESS_DENIED', 'ERR_ACCESS_DENIED']);
});

test('arguments keep null and undefined apart', async () => {
  const seen: unknown[] = [];
  const engine = fakeEngine({
    type: async (_tab: number, o: { target?: string; text: string }) => (seen.push(o.text), { typed: true }),
    navigate: async (_tab: number, _url: string, opts: unknown) => (seen.push(opts), {}),
  });
  const r = await runScript(engine, fakeClient, { tabId: 1, code: `await fill('#a', null); await fill('#a', undefined); await navigate('u', null); await navigate('u');`, filename: 'a.js', timeoutMs: 20000, maxSteps: 50 });
  assert.equal(r.ok, true, JSON.stringify(r.error));
  // fill passes String(text) on, as it did when null arrived as null; navigate gets {} for both.
  assert.deepEqual(seen, ['null', 'undefined', {}, {}]);
});

test('the script process does not inherit NODE_V8_COVERAGE', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ovt-sbx-cov-'));
  const before = process.env.NODE_V8_COVERAGE;
  process.env.NODE_V8_COVERAGE = dir;
  try {
    const r = await runScript(fakeEngine(), fakeClient, { tabId: 1, code: `${HOST} return Object.keys(process.env);`, filename: 'a.js', timeoutMs: 20000, maxSteps: 50 });
    assert.equal(r.ok, true, JSON.stringify(r.error));
    assert.ok(!(r.result as string[]).includes('NODE_V8_COVERAGE'));
  } finally {
    if (before === undefined) delete process.env.NODE_V8_COVERAGE;
    else process.env.NODE_V8_COVERAGE = before;
  }
  // The child was killed, so it wrote no coverage; give a late writer a moment anyway.
  await new Promise((r) => setTimeout(r, 200));
  try {
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('messages Node would act on itself are just bad messages, and the server keeps running', async () => {
  // With a Node IPC channel, this message made the parent throw an internal assertion.
  const code = `${HOST}
    try { process.send?.({ cmd: 'NODE_HANDLE_ACK' }); } catch {}
    process.stdout.write(JSON.stringify({ cmd: 'NODE_HANDLE_ACK' }) + '\\n');
    await url();`;
  const r = await runScript(fakeEngine(), fakeClient, { tabId: 1, code, filename: 'a.js', timeoutMs: 20000, maxSteps: 50 });
  assert.equal(r.ok, false);
  assert.equal(r.error?.code, 'INTERNAL');
  assert.match(r.error!.message, /unknown message/);
});

test('a message that never ends fails the run instead of filling the server memory', async () => {
  const code = `${HOST}
    const chunk = 'x'.repeat(1 << 20);
    for (let i = 0; i < 80; i++) process.stdout.write(chunk);
    await new Promise(() => {});`;
  const r = await runScript(fakeEngine(), fakeClient, { tabId: 1, code, filename: 'a.js', timeoutMs: 5000, maxSteps: 50 });
  assert.equal(r.ok, false);
  assert.equal(r.error?.code, 'INTERNAL');
  assert.match(r.error!.message, /over \d+ characters/);
});

test('a script stuck in a loop dies with a server that is killed hard', async () => {
  // A server process that starts a run whose script reports its pid, then loops forever.
  const server = `
    import { runScript } from ${JSON.stringify(pathToFileURL(RUN_TS).href)};
    const engine = { spaceOf: async () => 1, subscribe: () => () => {}, listSpaces: async () => [], controlLost: () => null };
    await runScript(engine, { request: async () => ({}) }, {
      tabId: 1, filename: 'a.js', timeoutMs: 600000, maxSteps: 50,
      code: "const p = log.constructor('return process')(); await step(String(p.pid)); for (;;) {}",
      onStep: async (title) => { process.stdout.write('PID ' + title + '\\\\n'); return {}; },
    });`;
  const parent = spawn(process.execPath, ['--input-type=module', '-e', server], { stdio: ['ignore', 'pipe', 'inherit'] });
  let pid = 0;
  try {
    pid = await new Promise<number>((resolve, reject) => {
      let out = '';
      parent.stdout.on('data', (d) => {
        out += d;
        const m = /PID (\d+)/.exec(out);
        if (m) resolve(Number(m[1]));
      });
      parent.on('exit', () => reject(new Error(`server exited early: ${out}`)));
      setTimeout(() => reject(new Error('no pid')), 15000).unref();
    });
    // Let the script enter its loop, then kill the server the way a client does.
    await new Promise((r) => setTimeout(r, 300));
    assert.ok(alive(pid), 'the script process runs');
    parent.kill('SIGKILL');
    const until = Date.now() + 5000;
    while (alive(pid) && Date.now() < until) await new Promise((r) => setTimeout(r, 50));
    assert.ok(!alive(pid), 'the script process outlived the server');
  } finally {
    parent.kill('SIGKILL');
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
  }
});

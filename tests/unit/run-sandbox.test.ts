// browser_run scripts run in a child process under the Node permission model. These tests fork
// run-worker.ts with a fake parent and check what a script can and cannot reach.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { mkdtempSync, writeFileSync, symlinkSync, mkdirSync, copyFileSync, rmSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runScript } from '../../mcp/run.ts';

const WORKER = realpathSync(fileURLToPath(new URL('../../mcp/run-worker.ts', import.meta.url)));
const nodeMajor = Number(process.versions.node.split('.')[0]);

type Msg = Record<string, any>;

/** Start the worker like run.ts does, run `code`, answer calls with `reply`, return the end message. */
function runInChild(code: string, opts: { path?: string; flags?: string[]; reply?: (m: Msg) => unknown } = {}) {
  return new Promise<{ end?: Msg; logs: string[]; exit?: number | null; stderr: string }>((resolve) => {
    const child = fork(opts.path ?? WORKER, [], {
      execPath: process.execPath,
      execArgv: opts.flags ?? ['--permission', '--max-old-space-size=256'],
      env: {},
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      serialization: 'json',
    });
    const logs: string[] = [];
    let stderr = '';
    let end: Msg | undefined;
    child.stderr!.on('data', (d) => (stderr += d));
    child.stdout!.resume();
    const timer = setTimeout(() => child.kill('SIGKILL'), 20000);
    child.on('message', (m: Msg) => {
      if (m.type === 'log') logs.push(m.text);
      else if (m.type === 'call') child.send({ type: 'reply', id: m.id, ok: true, value: opts.reply ? opts.reply(m) : null });
      else if (m.type === 'done' || m.type === 'fail') {
        end = m;
        child.kill('SIGKILL');
      }
    });
    child.on('exit', (exit) => {
      clearTimeout(timer);
      resolve({ end, logs, exit, stderr });
    });
    child.send({ type: 'start', code, filename: 'test.js', args: null });
  });
}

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

test('the worker refuses to run without the permission model', async () => {
  const r = await runInChild(`return 1;`, { flags: [] });
  assert.equal(r.end, undefined);
  assert.notEqual(r.exit, 0);
  assert.match(r.stderr, /SANDBOX_UNAVAILABLE/);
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
  const engine: any = {
    spaceOf: async () => 1,
    subscribe: () => () => {},
    listSpaces: async () => [],
    controlLost: () => null,
    pageInfo: async () => ({ url: 'https://x.test/' }),
  };
  const client: any = { request: async () => ({}) };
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

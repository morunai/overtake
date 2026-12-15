// browser_run: run a whole flow from one script, so the agent is in the loop only at the start
// and the end. The script runs in a child Node process (run-worker.ts) started under the Node
// permission model (no file, child process or worker access, empty environment, and no network
// on Node 25 or later); each API call comes back here over JSON IPC and goes through the same
// Engine methods as the tools (real input, top-hit checks, settle). The child's stdout is never
// the MCP transport: it is a pipe that is drained and dropped.
//
// Stops:
// - A hard stop (USER_IN_CONTROL, STOPPED, SPACE_CLOSED, ...) kills the child at once,
//   so a script cannot catch the error and keep going after the human takes over. It is seen
//   from control events too, so a script that is sleeping or busy is stopped as well.
// - The total timeout and the step limit also kill it.
// - Calls run one at a time, in order. When the run ends, calls not started yet are dropped;
//   the one in flight (a single action, such as one click) finishes. A script that returns
//   without awaiting its calls still has them run before success is reported.
// - Other errors are thrown into the script, which may catch them; if it does not, the run
//   fails with the step, the script line and a snapshot of the page.
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { openSync, fstatSync, readSync, closeSync, realpathSync, constants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { extname, isAbsolute, basename } from 'node:path';
import { OvertakeError, ErrorCode, toWireError } from '../shared/protocol.ts';
import { isHardStop, type Engine } from './engine.ts';
import { requestScope, type BrokerClient } from './broker-client.ts';

const SCRIPT_EXT = new Set(['.js', '.mjs', '.cjs']);
const MAX_SCRIPT_BYTES = 1024 * 1024;

/** Read an agent-written script file: absolute path, a regular .js/.mjs/.cjs file, at most 1 MB.
 *  Opened non-blocking and checked on the descriptor, so a FIFO or device cannot hang the server. */
export function readScriptFile(path: string): string {
  if (!isAbsolute(path)) throw new OvertakeError(ErrorCode.BAD_REQUEST, `file must be an absolute path: ${path}`);
  if (!SCRIPT_EXT.has(extname(path).toLowerCase())) throw new OvertakeError(ErrorCode.BAD_REQUEST, `file must be a .js, .mjs or .cjs file: ${path}`);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK);
  } catch (e) {
    throw new OvertakeError(ErrorCode.BAD_REQUEST, `cannot open ${path}: ${(e as NodeJS.ErrnoException).code || (e as Error).message}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new OvertakeError(ErrorCode.BAD_REQUEST, `not a regular file: ${path}`);
    if (st.size > MAX_SCRIPT_BYTES) throw new OvertakeError(ErrorCode.BAD_REQUEST, `file is larger than 1 MB: ${path}`);
    const buf = Buffer.alloc(MAX_SCRIPT_BYTES + 1);
    let len = 0;
    for (;;) {
      const n = readSync(fd, buf, len, buf.length - len, null);
      if (n === 0) break;
      len += n;
      if (len > MAX_SCRIPT_BYTES) throw new OvertakeError(ErrorCode.BAD_REQUEST, `file is larger than 1 MB: ${path}`);
    }
    return buf.subarray(0, len).toString('utf8');
  } catch (e) {
    if (e instanceof OvertakeError) throw e;
    throw new OvertakeError(ErrorCode.BAD_REQUEST, `cannot read ${path}: ${(e as NodeJS.ErrnoException).code || (e as Error).message}`);
  } finally {
    closeSync(fd);
  }
}

export interface RunOptions {
  tabId: number;
  code: string;
  filename: string;
  args?: unknown;
  timeoutMs: number;
  maxSteps: number;
  /** step(title, {how, expect}) in the script: marks a step of the tab's repro report. */
  onStep?: (title: string, o: { how?: string; expect?: string }) => Promise<unknown>;
}

export interface Step {
  n: number;
  op: string;
  detail?: string;
  line?: number;
  ms: number;
  ok: boolean;
}

export interface RunOutcome {
  ok: boolean;
  steps: number;
  ms: number;
  result?: unknown;
  error?: { code: string; message: string; step?: number; op?: string; line?: number };
  logs: string[];
  trail: Step[];
  /** Set when the run ended on a hard stop: the caller reports it as a tool error. */
  hardStop?: { code: string; message: string };
  /** When the last input or navigation started, for settling before a snapshot. */
  lastActionAt?: number;
}

// Children that are alive; killed when the server exits so none outlives it.
const liveChildren = new Set<ChildProcess>();
process.on('exit', () => {
  for (const c of liveChildren) c.kill('SIGKILL');
});

const MAX_LOGS = 200;
const MAX_TRAIL = 40;

function short(v: unknown, n = 60): string {
  let s: string;
  try {
    s = typeof v === 'string' ? v : JSON.stringify(v, (_k, x) => (typeof x === 'bigint' ? `${x}n` : x)) ?? String(v);
  } catch {
    s = Object.prototype.toString.call(v);
  }
  return s.length > n ? `${s.slice(0, n - 1)}…` : s;
}

type Opts = Record<string, unknown> | undefined;
type Call = { id: number; op: string; args?: unknown[]; line?: number };
type Where = { step?: number; op?: string; line?: number };

export async function runScript(engine: Engine, client: BrokerClient, o: RunOptions): Promise<RunOutcome> {
  const { tabId } = o;
  const spaceId = await engine.spaceOf(tabId);
  const t0 = Date.now();
  // Subscribe before refreshing state, so a take-over that arrives while the list is in
  // flight is not lost if the list reply is older than it.
  let pendingStop: { code: string; message: string } | null = null;
  let onStop = (code: string, message: string) => { pendingStop ??= { code, message }; };
  const unsubscribe = engine.subscribe((e) => {
    if (e.type === 'extension' && !e.connected) return onStop(ErrorCode.EXTENSION_NOT_CONNECTED, 'The Overtake extension disconnected.');
    if (e.type === 'space-closed' && e.spaceId === spaceId) return onStop(ErrorCode.SPACE_CLOSED, e.reason || `Space ${spaceId} was closed.`);
    if (e.type === 'control' && e.space.spaceId === spaceId) {
      const lost = engine.controlLost(spaceId);
      if (lost) onStop(lost.code, lost.message);
    }
  });
  try {
    await engine.listSpaces();
  } catch (e) {
    unsubscribe();
    throw e;
  }
  const stopped = pendingStop as { code: string; message: string } | null;
  const before = stopped ? new OvertakeError(stopped.code, stopped.message) : engine.controlLost(spaceId);
  if (before) {
    unsubscribe();
    throw before;
  }
  // Requests made for this run carry its runId. When the run ends, run.cancel tells the
  // extension to refuse any of them still queued (behind a pause, say), and later sub-steps
  // of an action in flight are refused the same way.
  const scope = { runId: randomUUID() };
  const logs: string[] = [];
  const trail: Step[] = [];
  let steps = 0;
  let lastActionAt: number | undefined;
  let lastStatusAt = 0;

  const status = (text: string, force = false) => {
    const now = Date.now();
    if (!force && now - lastStatusAt < 400) return;
    lastStatusAt = now;
    void client.request('space.setStatus', { spaceId, text: text.slice(0, 120) }).catch(() => {});
  };

  const acting = <T>(p: () => Promise<T>) => {
    lastActionAt = Date.now();
    return p();
  };

  const ops: Record<string, (...a: any[]) => Promise<unknown>> = {
    click: (target: string, opts: Opts) => acting(() => engine.click(tabId, target, { label: 'script: click', ...opts })),
    type: (target: string | null, text: string, opts: Opts) => acting(() => engine.type(tabId, { ...opts, target: target ?? undefined, text: String(text) })),
    fill: (target: string, text: string, opts: Opts) => acting(() => engine.type(tabId, { ...opts, target, text: String(text), clear: true })),
    select: (target: string, values: string | string[], opts: Opts) => acting(() => engine.select(tabId, target, values, opts ?? {})),
    press: (keys: string, opts: Opts) => acting(() => engine.press(tabId, keys, Number(opts?.repeat ?? 1))),
    hover: (target: string, opts: Opts) => acting(() => engine.hover(tabId, target, opts?.label as string | undefined)),
    scroll: (opts: Opts) => acting(() => engine.scroll(tabId, { dx: 0, dy: 600, ...opts })),
    drag: (from: string, to: string, opts: Opts) => acting(() => engine.drag(tabId, from, to, opts?.label as string | undefined)),
    upload: (target: string, files: string[]) => acting(() => engine.upload(tabId, target, files)),
    dialog: (accept: boolean, promptText?: string) => engine.dialog(tabId, !!accept, promptText),
    navigate: (url: string, opts: Opts) => acting(() => engine.navigate(tabId, url, opts ?? {})),
    reload: (opts: Opts) => acting(() => engine.reload(tabId, opts ?? {})),
    wait: (cond: unknown) => {
      if (typeof cond === 'number') return engine.wait(tabId, { delayMs: cond });
      if (typeof cond === 'string') return engine.wait(tabId, { selector: cond, state: 'visible' });
      if (!cond || typeof cond !== 'object') throw new OvertakeError(ErrorCode.BAD_REQUEST, 'wait takes a selector string, a number of ms, or a condition object.');
      return engine.wait(tabId, cond as Parameters<Engine['wait']>[1]);
    },
    sleep: (ms: number) => engine.wait(tabId, { delayMs: Math.max(0, Number(ms) || 0) }),
    snapshot: async (opts: Opts) => {
      if (lastActionAt !== undefined) await engine.settle(tabId, lastActionAt);
      const s = await engine.snapshot(tabId, { scope: opts?.scope === 'full_page' ? 'full_page' : 'viewport', root: typeof opts?.root === 'string' ? opts.root : undefined });
      return `url: ${s.url}\ntitle: ${s.title}\n\n${s.snapshot}`;
    },
    url: async () => (await engine.pageInfo(tabId)).url,
    step: async (title: string, opts: Opts) => {
      if (!o.onStep) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'step() needs a report: call browser_report with action "start" on this tab first.');
      const r = await o.onStep(String(title), { how: typeof opts?.how === 'string' ? opts.how : undefined, expect: typeof opts?.expect === 'string' ? opts.expect : undefined });
      return (r as { step?: number }).step;
    },
    evaluate: async (expression: string) => {
      const r = await engine.evaluate(tabId, String(expression));
      if (!r.ok) throw new OvertakeError('PAGE_EXCEPTION', String(r.exception));
      return r.value;
    },
  };

  // From the repository this file is run.ts; in an installed release it is bundled into
  // mcp/server.mjs, next to run-worker.mjs. The path is resolved first: under --permission the
  // child cannot call realpath, and the release layout runs from a symlinked folder.
  let worker: ChildProcess;
  try {
    const workerPath = realpathSync(fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './run-worker.ts' : './run-worker.mjs', import.meta.url)));
    worker = fork(workerPath, [], {
      execPath: process.execPath,
      execArgv: ['--permission', '--max-old-space-size=256'],
      env: {},
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      serialization: 'json',
    });
  } catch (e) {
    unsubscribe();
    throw e;
  }
  liveChildren.add(worker);
  worker.once('exit', () => liveChildren.delete(worker));
  worker.once('error', () => liveChildren.delete(worker));
  worker.stdout?.resume(); // drained and dropped, never parsed
  worker.stderr?.resume();
  const send = (m: object) => {
    if (worker.connected) worker.send(m, () => {});
  };
  status('Running a script', true);

  const outcome = await new Promise<RunOutcome>((resolve) => {
    let ended = false;
    let active: (Where & { started: number }) | null = null;
    const queue: Call[] = [];
    let pumping: Promise<void> | null = null;
    let drained: (() => void) | null = null;

    const finish = (r: Omit<RunOutcome, 'steps' | 'ms' | 'logs' | 'trail' | 'lastActionAt'>) => {
      if (ended) return;
      ended = true;
      queue.length = 0; // calls not started yet never run
      void requestScope.exit(() => client.request('run.cancel', { runId: scope.runId })).catch(() => {});
      clearTimeout(timer);
      unsubscribe();
      worker.kill('SIGKILL');
      resolve({ ...r, steps, ms: Date.now() - t0, logs, trail: trail.slice(-MAX_TRAIL), lastActionAt });
    };
    const hardStop = (code: string, message: string, where: Where = active ?? {}) =>
      finish({ ok: false, hardStop: { code, message }, error: { code, message, ...where } });
    const fail = (error: RunOutcome['error'] & object) => finish({ ok: false, error });

    const timer = setTimeout(() => fail({ code: ErrorCode.TIMEOUT, message: `The script did not finish within ${o.timeoutMs} ms.`, ...(active ?? { step: steps }) }), o.timeoutMs);

    // Control changes stop the run at once, even while the script sleeps or computes.
    onStop = (code, message) => hardStop(code, message);

    const runOne = async (m: Call) => {
      const n = ++steps;
      if (n > o.maxSteps) return fail({ code: 'STEP_LIMIT', message: `The script went over maxSteps (${o.maxSteps}).`, step: n, op: m.op, line: m.line });
      // JSON carries undefined as null: give the ops the undefined they were written for.
      const args = (Array.isArray(m.args) ? m.args : []).map((a) => (a === null ? undefined : a));
      const detail = args.length ? short(args.filter((a) => a !== undefined && a !== null).slice(0, 2).map((a) => short(a, 40)).join(' ')) : undefined;
      const where: Where = { step: n, op: m.op, line: m.line };
      active = { ...where, started: Date.now() };
      status(`Script step ${n}: ${m.op}${detail ? ` ${detail}` : ''}`);
      const s0 = Date.now();
      try {
        const fn = Object.hasOwn(ops, m.op) ? ops[m.op] : undefined;
        if (!fn) throw new OvertakeError(ErrorCode.BAD_REQUEST, `Unknown script call ${m.op}.`);
        const value = await requestScope.run(scope, () => fn(...args));
        trail.push({ n, op: m.op, detail, line: m.line, ms: Date.now() - s0, ok: true });
        if (!ended) send({ type: 'reply', id: m.id, ok: true, value });
      } catch (e) {
        const w = toWireError(e);
        trail.push({ n, op: m.op, detail, line: m.line, ms: Date.now() - s0, ok: false });
        // Terminate now: the script must not be able to catch this and continue.
        if (isHardStop(w.code)) return hardStop(w.code, w.message, where);
        if (!ended) send({ type: 'reply', id: m.id, ok: false, error: { code: w.code, message: w.message, ...where } });
      } finally {
        active = null;
      }
    };

    // One call at a time, in order (the Engine serializes per Space anyway).
    const pump = () => {
      if (pumping) return;
      pumping = (async () => {
        while (!ended && queue.length) await runOne(queue.shift()!);
        pumping = null;
        drained?.();
      })().catch((e) => fail({ code: ErrorCode.INTERNAL, message: (e as Error).message }));
    };

    // The child runs script code: treat every message as untrusted and check its shape.
    worker.on('message', (m: unknown) => {
      if (ended) return;
      try {
        const msg = (m ?? {}) as Record<string, unknown>;
        if (msg.type === 'log') {
          if (logs.length < MAX_LOGS) logs.push(String(msg.text).slice(0, 2000));
          else if (logs.length === MAX_LOGS) logs.push('(more logs dropped)');
        } else if (msg.type === 'call') {
          if (!Number.isSafeInteger(msg.id) || typeof msg.op !== 'string' || (msg.args !== undefined && !Array.isArray(msg.args)) || (msg.line !== undefined && typeof msg.line !== 'number')) {
            return fail({ code: ErrorCode.INTERNAL, message: 'The script process sent a malformed call.' });
          }
          queue.push({ id: msg.id as number, op: msg.op, args: msg.args as unknown[] | undefined, line: msg.line as number | undefined });
          // A burst may exceed maxSteps (the first calls still run, the rest are dropped at the limit);
          // this only bounds memory against a flood.
          if (queue.length > o.maxSteps + 1000) return fail({ code: 'STEP_LIMIT', message: `The script went over maxSteps (${o.maxSteps}).`, step: steps + queue.length, op: msg.op });
          pump();
        } else if (msg.type === 'done') {
          // Calls the script started but did not await still run before success is reported.
          const ok = () => finish({ ok: true, result: msg.value });
          if (!pumping && !queue.length) ok();
          else drained = () => { if (!queue.length && !pumping) ok(); };
        } else if (msg.type === 'fail') {
          const e = (msg.error ?? {}) as Record<string, unknown>;
          const num = (v: unknown) => (typeof v === 'number' ? v : undefined);
          fail({
            code: typeof e.code === 'string' ? e.code : 'SCRIPT_ERROR',
            message: typeof e.message === 'string' ? e.message : 'Script error',
            step: num(e.step),
            op: typeof e.op === 'string' ? e.op : undefined,
            line: num(e.line),
          });
        } else {
          fail({ code: ErrorCode.INTERNAL, message: 'The script process sent an unknown message.' });
        }
      } catch (e) {
        fail({ code: ErrorCode.INTERNAL, message: (e as Error).message });
      }
    });
    worker.on('error', (e: Error) => fail({ code: 'SCRIPT_ERROR', message: e.message, ...(active ?? { step: steps }) }));
    worker.on('exit', (code, signal) => fail({ code: 'SCRIPT_ERROR', message: `The script process exited (${code ?? signal}).`, ...(active ?? { step: steps }) }));
    send({ type: 'start', code: o.code, filename: o.filename, args: o.args ?? null });
  });

  if (!outcome.hardStop) status(outcome.ok ? `Script done (${outcome.steps} steps)` : `Script failed at step ${outcome.error?.step ?? '?'}`, true);
  return outcome;
}

export function scriptName(file?: string) {
  return file ? basename(file) : 'inline-script.js';
}

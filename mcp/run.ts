// browser_run: run a whole flow from one script, so the agent is in the loop only at the start
// and the end. The script runs in a child Node process (run-worker.ts) started under the Node
// permission model (no file, child process or worker access, empty environment, and no network
// on Node 25 or later); each API call comes back here as a line of JSON on the child's stdout
// and goes through the same Engine methods as the tools (real input, top-hit checks, settle).
// There is no Node IPC channel: Node acts on some IPC messages itself, before any check here.
// Values cross as JSON: a property set to undefined arrives absent, and NaN or Infinity as null.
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
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { openSync, fstatSync, readSync, closeSync, realpathSync, constants } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { extname, isAbsolute, basename } from 'node:path';
import { OvertakeError, ErrorCode, toWireError } from '../shared/protocol.ts';
import { isHardStop, type Engine } from './engine.ts';
import { ACTION_MAY_HAVE_RUN, CONNECTION_LOST, requestScope, type BrokerClient } from './broker-client.ts';
import { RunImages, readEmulation, readScreenshot } from './run-images.ts';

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
  /** Aborted when the client cancels the call: the run then ends as on a hard stop. */
  signal?: AbortSignal;
  /** step(title, {how, expect}) in the script: marks a step of the tab's repro report. */
  onStep?: (title: string, o: { how?: string; expect?: string }) => Promise<unknown>;
  /** note(text, {target}): a line in the current step, or a box around an element. Answers how long
   *  the script waits after it, so that a person watching the recording can read it. */
  onNote?: (text: string, o: { target?: string }) => Promise<{ holdMs: number }>;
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
  /** What screenshot() calls took for the result. */
  images: RunImages;
  /** Set when the run ended on a hard stop: the caller reports it as a tool error. */
  hardStop?: { code: string; message: string };
  /** When the last input or navigation started, for settling before a snapshot. */
  lastActionAt?: number;
}

// Script processes (and their watchdogs) that are alive; killed when the server exits.
const liveChildren = new Set<ChildProcess>();

/** Runs of this process that have not ended, with the step each is at (for spaces_list). */
export const activeRuns = new Set<{ spaceId: number; tabId: number; startedAt: number; step: number }>();
process.on('exit', () => {
  for (const c of liveChildren) c.kill('SIGKILL');
});

// Flags of the script process. node:sqlite opens files without asking the permission model, so
// it is switched off; trace files (written to the working folder on some Node 24 releases) go
// nowhere; V8 flags cannot change once the process has started (some make V8 write files).
export const SANDBOX_FLAGS = ['--permission', '--no-experimental-sqlite', '--trace-event-file-pattern=/dev/null', '--freeze-flags-after-init', '--max-old-space-size=256'];
// A message from the script process longer than this fails the run (it would otherwise be held
// in the server's memory however large it grows).
const MAX_MESSAGE_CHARS = 64 * 1024 * 1024;

/** Kills `pid` when this server dies, even by SIGKILL. A script stuck in a synchronous loop
 *  never runs its own exit-on-disconnect code, so the kill has to come from outside: a shell
 *  waits on a pipe that only this process holds open, and its read ends when this process is
 *  gone. The server kills the watchdog itself when the run ends. */
function watchdog(pid: number): ChildProcess | null {
  try {
    const w = spawn('/bin/sh', ['-c', 'read _; kill -9 "$1" 2>/dev/null', 'overtake-run-watchdog', String(pid)], { stdio: ['pipe', 'ignore', 'ignore'], env: {} });
    w.on('error', () => liveChildren.delete(w));
    w.stdin?.on('error', () => {});
    liveChildren.add(w);
    w.once('exit', () => liveChildren.delete(w));
    return w;
  } catch {
    return null;
  }
}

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
type Call = { id: number; op: string; args?: unknown[]; undef?: number[]; line?: number };
type Where = { step: number; op?: string; line?: number };

export async function runScript(engine: Engine, client: BrokerClient, o: RunOptions): Promise<RunOutcome> {
  const { tabId } = o;
  const spaceId = await engine.spaceOf(tabId);
  const t0 = Date.now();
  // Subscribe before refreshing state, so a take-over that arrives while the list is in
  // flight is not lost if the list reply is older than it.
  let pendingStop: { code: string; message: string } | null = null;
  let onStop = (code: string, message: string) => { pendingStop ??= { code, message }; };
  const unsubscribe = engine.subscribe((e) => {
    if (e.type === 'extension' && !e.connected) return onStop(ErrorCode.EXTENSION_NOT_CONNECTED, `${CONNECTION_LOST} ${ACTION_MAY_HAVE_RUN}`);
    if (e.type === 'space-closed' && e.spaceId === spaceId) return onStop(ErrorCode.SPACE_CLOSED, e.reason || `Space ${spaceId} was closed.`);
    if (e.type === 'control' && e.space.spaceId === spaceId) {
      const lost = engine.controlLost(spaceId);
      if (lost) onStop(lost.code, lost.message);
    }
  });
  const onAbort = () => onStop('CANCELLED', 'The call was cancelled.');
  o.signal?.addEventListener('abort', onAbort, { once: true });
  if (o.signal?.aborted) onAbort();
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
  const scope: { runId: string; ended?: boolean } = { runId: randomUUID() };
  const logs: string[] = [];
  const trail: Step[] = [];
  const images = new RunImages();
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

  // One check for every call that takes a target, so a missing or wrong-typed one fails with a
  // plain message instead of reaching the engine. `optional` lets null/undefined through (type).
  const need = (op: string, v: unknown, what = 'target', optional = false): string => {
    if (optional && (v === null || v === undefined)) return undefined as unknown as string;
    if (typeof v !== 'string' || !v.trim()) {
      const got = v === null ? 'null' : v === undefined ? 'undefined' : typeof v === 'string' ? 'an empty string' : Array.isArray(v) ? 'an array' : `a ${typeof v}`;
      throw new OvertakeError(ErrorCode.BAD_REQUEST, `${op}() needs a ${what}: a non-empty selector string or @ref (got ${got}).`);
    }
    return v;
  };

  const ops: Record<string, (...a: any[]) => Promise<unknown>> = {
    click: (target: string, opts: Opts) => acting(() => engine.click(tabId, need('click', target), { label: 'script: click', ...opts })),
    type: (target: string | null, text: string, opts: Opts) => acting(() => engine.type(tabId, { ...opts, target: need('type', target, 'target', true) ?? undefined, text: String(text) })),
    fill: (target: string, text: string, opts: Opts) => acting(() => engine.type(tabId, { ...opts, target: need('fill', target), text: String(text), clear: true })),
    select: (target: string, values: string | string[], opts: Opts) => acting(() => engine.select(tabId, need('select', target), values, opts ?? {})),
    press: (keys: string, opts: Opts) => acting(() => engine.press(tabId, keys, Number(opts?.repeat ?? 1))),
    hover: (target: string, opts: Opts) => acting(() => engine.hover(tabId, need('hover', target), opts?.label as string | undefined)),
    scroll: (opts: Opts) => acting(() => engine.scroll(tabId, { dx: 0, dy: 600, ...opts, target: need('scroll', opts?.target, 'target', true) ?? undefined })),
    drag: (from: string, to: string, opts: Opts) => acting(() => engine.drag(tabId, need('drag', from, 'from target'), need('drag', to, 'to target'), opts?.label as string | undefined)),
    upload: (target: string, files: string[]) => acting(() => engine.upload(tabId, need('upload', target), files)),
    dialog: (accept: boolean, promptText?: string) => engine.dialog(tabId, !!accept, promptText),
    navigate: (url: string, opts: Opts) => acting(() => engine.navigate(tabId, url, opts ?? {})),
    reload: (opts: Opts) => acting(() => engine.reload(tabId, opts ?? {})),
    wait: (cond: unknown) => {
      if (typeof cond === 'number') return engine.wait(tabId, { delayMs: cond });
      if (typeof cond === 'string') return engine.wait(tabId, { selector: need('wait', cond, 'selector'), state: 'visible' });
      if (!cond || typeof cond !== 'object') throw new OvertakeError(ErrorCode.BAD_REQUEST, 'wait takes a selector string, a number of ms, or a condition object.');
      const c = cond as Parameters<Engine['wait']>[1];
      if (c.selector !== undefined && c.selector !== null) need('wait', c.selector, 'selector');
      return engine.wait(tabId, c.selector === null ? { ...c, selector: undefined } : c);
    },
    sleep: (ms: number) => engine.wait(tabId, { delayMs: Math.max(0, Number(ms) || 0) }),
    snapshot: async (opts: Opts) => {
      if (lastActionAt !== undefined) await engine.settle(tabId, lastActionAt);
      const s = await engine.snapshot(tabId, { scope: opts?.scope === 'full_page' ? 'full_page' : 'viewport', root: typeof opts?.root === 'string' ? opts.root : undefined });
      return `url: ${s.url}\ntitle: ${s.title}\n\n${s.snapshot}`;
    },
    screenshot: async (opts: unknown) => {
      const step = steps;
      const a = readScreenshot(opts);
      const r = await engine.screenshot(tabId, a);
      if (a.inline) images.add(step, a, r);
      // The image itself stays here: the script gets what it needs to go on.
      return { savedTo: r.savedTo, bytes: r.bytes, scale: r.scale, clip: r.clip, ...(r.note ? { note: r.note } : {}) };
    },
    emulate: (opts: unknown) => engine.emulate(tabId, readEmulation(opts)),
    url: async () => (await engine.pageInfo(tabId)).url,
    step: async (title: string, opts: Opts) => {
      if (!o.onStep) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'step() needs a report: call browser_report with action "start" on this tab first.');
      const r = await o.onStep(String(title), { how: typeof opts?.how === 'string' ? opts.how : undefined, expect: typeof opts?.expect === 'string' ? opts.expect : undefined });
      return (r as { step?: number }).step;
    },
    note: async (text: string, opts: Opts) => {
      if (!o.onNote) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'note() needs a report: call browser_report with action "start" on this tab first.');
      if (typeof text !== 'string' || !text.trim()) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'note needs its text.');
      const target = opts?.target === undefined ? undefined : need('note', opts.target) as string;
      const hold = opts?.holdMs === undefined ? undefined : Math.min(Math.max(Number(opts.holdMs) || 0, 0), 10_000);
      const { holdMs } = await o.onNote(text, { target });
      if (hold ?? holdMs) await engine.wait(tabId, { delayMs: hold ?? holdMs });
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
    worker = spawn(process.execPath, [...SANDBOX_FLAGS, workerPath], {
      // Empty, and NODE_V8_COVERAGE set to undefined: Node copies that one variable from this
      // process into a child's environment unless the environment names it.
      env: { NODE_V8_COVERAGE: undefined },
      // Not the server's working folder: the script has no use for its path, and a core dump
      // the system writes to the working folder of a crashed process goes nowhere.
      cwd: '/',
      stdio: ['pipe', 'pipe', 'pipe'],
    });
  } catch (e) {
    unsubscribe();
    throw e;
  }
  liveChildren.add(worker);
  worker.once('exit', () => liveChildren.delete(worker));
  worker.once('error', () => liveChildren.delete(worker));
  const guard = worker.pid ? watchdog(worker.pid) : null;
  // Only the start of stderr is kept, to explain a process that could not start or ran out of
  // memory.
  let stderr = '';
  worker.stderr!.setEncoding('utf8');
  worker.stderr!.on('data', (d: string) => {
    if (stderr.length < 8000) stderr += d;
  });
  worker.stdin!.on('error', () => {}); // the process died: its exit fails the run
  const send = (m: object) => {
    if (worker.stdin!.writable) worker.stdin!.write(`${JSON.stringify(m)}\n`);
  };
  status('Running a script', true);
  const run = { spaceId, tabId, startedAt: t0, step: 0 };
  activeRuns.add(run);

  const outcome = await new Promise<RunOutcome>((resolve) => {
    let ended = false;
    let active: (Where & { started: number }) | null = null;
    const queue: Call[] = [];
    let pumping: Promise<void> | null = null;
    let drained: (() => void) | null = null;

    const finish = (r: Omit<RunOutcome, 'steps' | 'ms' | 'logs' | 'trail' | 'images' | 'lastActionAt'>) => {
      if (ended) return;
      ended = scope.ended = true;
      queue.length = 0; // calls not started yet never run
      void requestScope.exit(() => client.request('run.cancel', { runId: scope.runId })).catch(() => {});
      clearTimeout(timer);
      unsubscribe();
      o.signal?.removeEventListener('abort', onAbort);
      activeRuns.delete(run);
      worker.kill('SIGKILL');
      guard?.kill('SIGKILL');
      resolve({ ...r, steps, ms: Date.now() - t0, logs, trail: trail.slice(-MAX_TRAIL), images, lastActionAt });
    };
    // Between calls, report the next step so "the steps before it ran" stays accurate.
    const hardStop = (code: string, message: string, where: Where = active ?? { step: steps + 1 }) =>
      finish({ ok: false, hardStop: { code, message }, error: { code, message, ...where } });
    const fail = (error: RunOutcome['error'] & object) => finish({ ok: false, error });

    const timer = setTimeout(() => fail({ code: ErrorCode.TIMEOUT, message: `The script did not finish within ${o.timeoutMs} ms.`, ...(active ?? { step: steps }) }), o.timeoutMs);

    // Control changes stop the run at once, even while the script sleeps or computes.
    onStop = (code, message) => hardStop(code, message);
    if (pendingStop) hardStop(pendingStop.code, pendingStop.message);

    const runOne = async (m: Call) => {
      const n = run.step = ++steps;
      if (n > o.maxSteps) return fail({ code: 'STEP_LIMIT', message: `The script went over maxSteps (${o.maxSteps}).`, step: n, op: m.op, line: m.line });
      // JSON carries an undefined argument as null; the child lists which ones were undefined.
      const args = Array.isArray(m.args) ? [...m.args] : [];
      for (const i of m.undef ?? []) args[i] = undefined;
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
    const onMessage = (m: unknown) => {
      if (ended) return;
      try {
        const msg = (m !== null && typeof m === 'object' ? m : {}) as Record<string, unknown>;
        if (msg.type === 'log') {
          if (logs.length < MAX_LOGS) logs.push(String(msg.text).slice(0, 2000));
          else if (logs.length === MAX_LOGS) logs.push('(more logs dropped)');
        } else if (msg.type === 'call') {
          const nArgs = Array.isArray(msg.args) ? msg.args.length : 0;
          const undefOk = msg.undef === undefined || (Array.isArray(msg.undef) && msg.undef.every((i) => Number.isSafeInteger(i) && i >= 0 && i < nArgs));
          if (!Number.isSafeInteger(msg.id) || typeof msg.op !== 'string' || (msg.args !== undefined && !Array.isArray(msg.args)) || !undefOk || (msg.line !== undefined && typeof msg.line !== 'number')) {
            return fail({ code: ErrorCode.INTERNAL, message: 'The script process sent a malformed call.' });
          }
          queue.push({ id: msg.id as number, op: msg.op, args: msg.args as unknown[] | undefined, undef: msg.undef as number[] | undefined, line: msg.line as number | undefined });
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
    };
    // One JSON message per line on the child's stdout.
    let parts: string[] = [];
    let partial = 0;
    worker.stdout!.setEncoding('utf8');
    worker.stdout!.on('data', (chunk: string) => {
      let from = 0;
      for (let i = chunk.indexOf('\n'); i >= 0 && !ended; i = chunk.indexOf('\n', from)) {
        parts.push(chunk.slice(from, i));
        const line = parts.join('');
        parts = [];
        partial = 0;
        from = i + 1;
        let m: unknown;
        try {
          m = JSON.parse(line);
        } catch {
          return fail({ code: ErrorCode.INTERNAL, message: 'The script process sent a message that is not JSON.' });
        }
        onMessage(m);
      }
      if (ended || from === chunk.length) return;
      parts.push(chunk.slice(from));
      partial += chunk.length - from;
      if (partial > MAX_MESSAGE_CHARS) fail({ code: ErrorCode.INTERNAL, message: `The script process sent a message over ${MAX_MESSAGE_CHARS} characters.` });
    });
    worker.on('error', (e: Error) => fail({ code: 'SCRIPT_ERROR', message: e.message, ...(active ?? { step: steps }) }));
    // On close, not exit: by then every line the child wrote has been read.
    worker.on('close', (code, signal) => {
      const why = /SANDBOX_UNAVAILABLE[^\n]*|bad option[^\n]*/.exec(stderr)?.[0];
      // Name the common case: the script went over its 256 MB heap.
      if (!why && /heap out of memory/.test(stderr)) return fail({ code: 'SCRIPT_ERROR', message: 'The script ran out of memory (JS heap out of memory).', ...(active ?? { step: steps }) });
      fail({ code: why ? 'SANDBOX_UNAVAILABLE' : 'SCRIPT_ERROR', message: `The script process exited (${code ?? signal})${why ? `: ${why}` : ''}.`, ...(active ?? { step: steps }) });
    });
    send({ type: 'start', code: o.code, filename: o.filename, args: o.args ?? null });
  });

  if (outcome.hardStop?.code === 'CANCELLED') status(`Script cancelled at step ${outcome.error?.step ?? '?'}`, true);
  else if (!outcome.hardStop) status(outcome.ok ? `Script done (${outcome.steps} steps)` : `Script failed at step ${outcome.error?.step ?? '?'}`, true);
  return outcome;
}

export function scriptName(file?: string) {
  return file ? basename(file) : 'inline-script.js';
}

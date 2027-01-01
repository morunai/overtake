// Unix-socket client for the Overtake broker. One instance per MCP server process.
// The agentKey is stable for the life of this process so ownership survives
// broker/extension reconnects.

import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { paths, readToken } from '../bridge/paths.ts';
import { OvertakeError, ErrorCode, PROTOCOL_VERSION } from '../shared/protocol.ts';
import type { AgentEvent, Operation, ResponseMessage, BrowserIdentity, WireError } from '../shared/protocol.ts';
import { AsyncLocalStorage } from 'node:async_hooks';

/** Per-call context for requests: browser_run tags its requests with its runId, so the
 *  extension can refuse ones still queued (for example behind a pause) after the run ends. */
export const requestScope = new AsyncLocalStorage<{ runId: string; ended?: boolean }>();

export const CONNECTION_LOST = 'The connection to Chrome closed while this was running (Chrome quit or restarted, or the extension reloaded).';
export const ACTION_MAY_HAVE_RUN = 'The action may have run: check the page before you repeat it.';
/** Requests that change nothing: losing one leaves nothing to check. */
const ONLY_READS: ReadonlySet<Operation> = new Set(['hello', 'capabilities', 'spaces.list', 'tabs.list', 'downloads.list', 'screenshot']);

export interface BrokerClientOptions {
  socketPath?: string;
  token?: string;
  agentName?: string;
  agentKey?: string;
  requestTimeoutMs?: number;
}

export class BrokerClient extends EventEmitter {
  readonly agentKey: string;
  readonly agentName: string;
  browser: BrowserIdentity | null = null;
  /** Release version of the broker last connected to (null for brokers before 0.2.0). */
  brokerVersion: string | null = null;
  /** The broker refused this server's protocol: it serves nothing for this process any more. */
  protocolRefused = false;
  #opts: BrokerClientOptions;
  #sock: net.Socket | null = null;
  #ready: Promise<void> | null = null;
  /** When the last connection ended. */
  #lostAt = 0;
  #pending = new Map<number, { op: Operation; resolve: (v: unknown) => void; reject: (e: unknown) => void; timer: ReturnType<typeof setTimeout> }>();
  #nextId = 1;
  #closed = false;
  readonly #reconnectSecret = randomBytes(32).toString('base64url');

  constructor(opts: BrokerClientOptions = {}) {
    super();
    this.setMaxListeners(100);
    this.#opts = opts;
    this.agentKey = opts.agentKey || randomBytes(12).toString('base64url');
    this.agentName = opts.agentName || process.env.OVERTAKE_AGENT_NAME || `claude-code-${process.pid}`;
  }

  /** Connect lazily; reconnects on the next request after a drop. */
  connect(): Promise<void> {
    if (this.#ready) return this.#ready;
    // Outside any run's scope: the socket's callbacks (and requests made from event
    // handlers) must not inherit the scope of whichever call happened to connect.
    this.#ready = requestScope.exit(() => new Promise<void>((resolve, reject) => {
      const token = this.#opts.token ?? readToken();
      if (!token) {
        reject(new OvertakeError(ErrorCode.EXTENSION_NOT_CONNECTED, 'No Overtake token found. Run `npm run install:host` and load the extension in Chrome.'));
        return;
      }
      const sockPath = this.#opts.socketPath || paths().socket;
      const sock = net.connect(sockPath);
      let welcomed = false;
      // The start of a message still arriving, in the chunks it came in: joined once its end is here.
      let parts: string[] = [];
      sock.setEncoding('utf8');
      sock.on('connect', () => {
        sock.write(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, token, agentKey: this.agentKey, agentName: this.agentName, reconnectSecret: this.#reconnectSecret }) + '\n');
      });
      sock.on('data', (chunk: string) => {
        let from = 0;
        let nl: number;
        while ((nl = chunk.indexOf('\n', from)) >= 0) {
          parts.push(chunk.slice(from, nl));
          const line = parts.join('');
          parts = [];
          from = nl + 1;
          if (!line) continue;
          let msg: { t: string } & Record<string, unknown>;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.t === 'welcome') {
            const browser = msg.browser as BrowserIdentity | undefined;
            this.browser = browser && typeof browser.key === 'string' && typeof browser.name === 'string' ? browser : null;
            this.brokerVersion = typeof msg.version === 'string' ? msg.version : null;
            welcomed = true;
            this.protocolRefused = false;
            this.#sock = sock;
            resolve();
          } else if (msg.t === 'bye') {
            const err = msg.error as WireError;
            this.protocolRefused = (err.data as { protocolRefused?: unknown } | undefined)?.protocolRefused === true;
            reject(new OvertakeError(err.code, err.message));
          } else if (msg.t === 'res') this.#onResponse(msg as unknown as ResponseMessage);
          else if (msg.t === 'evt') {
            try {
              this.emit('event', msg.event as AgentEvent);
            } catch (e) {
              // Still an uncaught error, but the messages after this one are read first.
              queueMicrotask(() => { throw e; });
            }
          }
        }
        if (from < chunk.length) parts.push(chunk.slice(from));
      });
      sock.on('error', (e: NodeJS.ErrnoException) => {
        if (!welcomed) {
          reject(new OvertakeError(ErrorCode.EXTENSION_NOT_CONNECTED,
            e.code === 'ENOENT' || e.code === 'ECONNREFUSED'
              ? 'The Overtake broker is not running. Open Google Chrome with the Overtake extension loaded (it starts the broker).'
              : `Cannot reach the Overtake broker: ${e.message}`));
        }
      });
      sock.on('close', () => {
        this.browser = null;
        this.#sock = null;
        this.#ready = null;
        if (welcomed) this.#lostAt = Date.now();
        for (const [, p] of this.#pending) {
          clearTimeout(p.timer);
          p.reject(new OvertakeError(ErrorCode.EXTENSION_NOT_CONNECTED, ONLY_READS.has(p.op) ? CONNECTION_LOST : `${CONNECTION_LOST} ${ACTION_MAY_HAVE_RUN}`));
        }
        this.#pending.clear();
        if (welcomed) this.emit('event', { type: 'extension', connected: false } satisfies AgentEvent);
      });
    })).catch((e) => {
      this.#ready = null;
      throw e;
    });
    return this.#ready;
  }

  #onResponse(msg: ResponseMessage) {
    const p = this.#pending.get(msg.id);
    if (!p) return;
    this.#pending.delete(msg.id);
    clearTimeout(p.timer);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new OvertakeError(msg.error?.code || ErrorCode.INTERNAL, msg.error?.message || 'Unknown error', msg.error?.data));
  }

  async request<T = unknown>(op: Operation, args: Record<string, unknown> = {}, timeoutMs?: number): Promise<T> {
    const scope = requestScope.getStore();
    if (scope && args.runId === undefined) args = { ...args, runId: scope.runId };
    if (this.#closed) throw new OvertakeError(ErrorCode.EXTENSION_NOT_CONNECTED, 'Client closed.');
    await this.connect();
    const sock = this.#sock;
    if (!sock) throw new OvertakeError(ErrorCode.EXTENSION_NOT_CONNECTED, 'Not connected to the Overtake broker.');
    const id = this.#nextId++;
    const t = timeoutMs ?? this.#opts.requestTimeoutMs ?? 60_000;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        // No reply says nothing about what the extension did: mark it, so callers can tell.
        reject(new OvertakeError(ErrorCode.TIMEOUT, `${op} timed out after ${t} ms.`, { noReply: true }));
      }, t);
      this.#pending.set(id, { op, resolve: resolve as (v: unknown) => void, reject, timer });
      sock.write(JSON.stringify({ t: 'req', id, op, args }) + '\n');
    });
  }

  /** The error of a call that began at `since`. The engine can pass over the request that failed with
   *  the connection (a read after a click, say), and the next one then only says that there is no
   *  broker: what the call did before that is as uncertain. */
  lostDuring(e: WireError, since: number): WireError {
    if (e.code !== ErrorCode.EXTENSION_NOT_CONNECTED || this.#lostAt < since || e.message.startsWith(CONNECTION_LOST)) return e;
    return { ...e, message: `${CONNECTION_LOST} ${ACTION_MAY_HAVE_RUN}` };
  }

  close() {
    this.#closed = true;
    this.#sock?.end();
  }
}

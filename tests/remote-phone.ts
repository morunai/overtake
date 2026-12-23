// A stand-in for the person's phone in remote handoff tests: a WebSocket client that speaks to
// the broker's remote listener the way the handoff page does.
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import type { Duplex } from 'node:stream';
import { encodeFrame, FrameReader, OP } from '../bridge/ws.ts';

export type PhoneMessage = { type: string; [k: string]: any };

export class Phone {
  messages: PhoneMessage[] = [];
  closed: Promise<void>;
  #sock: Duplex;
  #waiters = new Set<() => void>();
  #isClosed = false;

  private constructor(sock: Duplex, head: Buffer, keepOpen: boolean) {
    this.#sock = sock;
    const reader = new FrameReader({ maxPayload: 20_000_000, requireMask: false });
    const take = (chunk: Buffer) => {
      for (const f of reader.push(chunk)) {
        if (f.opcode === OP.binary) this.messages.push({ type: 'frame', jpeg: f.payload });
        else if (f.opcode === OP.text) this.messages.push(JSON.parse(f.payload.toString('utf8')));
        else if (f.opcode === OP.close && !keepOpen) sock.end();
      }
      for (const w of [...this.#waiters]) w();
    };
    this.closed = new Promise((resolve) => sock.on('close', () => {
      this.#isClosed = true;
      for (const w of [...this.#waiters]) w();
      resolve();
    }));
    sock.on('data', take);
    sock.on('error', () => {});
    if (head.length) take(head);
  }

  /** Pair with a code. Returns the cookie, or the refusal. */
  static async pair(port: number, code: string, headers: Record<string, string> = {}): Promise<{ status: number; cookie: string; setCookie: string; text: string }> {
    const origin = `http://127.0.0.1:${port}`;
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/pair', method: 'POST', headers: { host: `127.0.0.1:${port}`, origin, 'content-type': 'application/json', 'user-agent': 'iPhone', ...headers } }, (res) => {
        let text = '';
        res.on('data', (c) => { text += c; });
        res.on('end', () => {
          const setCookie = res.headers['set-cookie']?.[0] ?? '';
          resolve({ status: res.statusCode!, cookie: setCookie.split(';')[0], setCookie, text });
        });
      });
      req.on('error', reject);
      req.end(JSON.stringify({ code }));
    });
  }

  /** Open the WebSocket. Rejects with the HTTP status when the upgrade is refused. */
  /** keepOpen: do not answer the server's close (a page that keeps sending after it). */
  static connect(port: number, opts: { cookie?: string; host?: string; origin?: string | null; keepOpen?: boolean; headers?: Record<string, string> } = {}): Promise<Phone> {
    const host = opts.host ?? `127.0.0.1:${port}`;
    const headers: Record<string, string> = {
      host, connection: 'Upgrade', upgrade: 'websocket', 'sec-websocket-version': '13', 'sec-websocket-key': randomBytes(16).toString('base64'),
    };
    const origin = opts.origin === undefined ? `http://${host}` : opts.origin;
    if (origin) headers.origin = origin;
    if (opts.cookie) headers.cookie = opts.cookie;
    Object.assign(headers, opts.headers);
    return new Promise((resolve, reject) => {
      const req = http.request({ host: '127.0.0.1', port, path: '/ws', headers });
      req.on('upgrade', (_res, sock, head) => resolve(new Phone(sock, head, opts.keepOpen === true)));
      req.on('response', (res) => reject(Object.assign(new Error(`upgrade refused: ${res.statusCode}`), { status: res.statusCode })));
      req.on('error', reject);
      req.end();
    });
  }

  send(msg: unknown) {
    this.#sock.write(encodeFrame(OP.text, JSON.stringify(msg), true));
  }

  open(spaceId: number, viewport = { width: 390, height: 600, dpr: 2 }) {
    this.send({ type: 'open', spaceId, viewport });
  }

  input(input: unknown) {
    this.send({ type: 'input', input });
  }

  /** The next message matching pred (removed from the queue). */
  async next(pred: (m: PhoneMessage) => boolean, ms = 10_000): Promise<PhoneMessage> {
    const deadline = Date.now() + ms;
    for (;;) {
      const i = this.messages.findIndex(pred);
      if (i >= 0) return this.messages.splice(i, 1)[0];
      if (this.#isClosed) throw new Error(`the socket closed; messages: ${JSON.stringify(this.messages.filter((m) => m.type !== 'frame'))}`);
      const left = deadline - Date.now();
      if (left <= 0) throw new Error(`timeout; messages: ${JSON.stringify(this.messages.filter((m) => m.type !== 'frame'))}`);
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

  close() {
    this.#sock.destroy();
  }
}

// The broker's side of 'prepare' (shared/protocol.ts): asks the extension to get ready for a
// reload. An extension that answers yes has reserved itself (it hands no Space to an agent);
// whenever the broker does not go on with that yes, it sends 'unreserve' at once instead of
// leaving the extension reserved for 30 s.
import type { BrokerToExtension } from '../shared/protocol.ts';

export type PrepareResult = { ok: boolean; reason?: string };

export class PrepareRequests {
  readonly #send: (msg: BrokerToExtension) => void;
  readonly #busy: () => string | null;
  readonly #timeoutMs: number;
  readonly #waiters = new Map<number, (r: PrepareResult) => void>();
  #next = 1;

  /** `busy`: a reason not to go on (a command in flight), or null. */
  constructor(o: { send: (msg: BrokerToExtension) => void; busy: () => string | null; timeoutMs?: number }) {
    this.#send = o.send;
    this.#busy = o.busy;
    this.#timeoutMs = o.timeoutMs ?? 5000;
  }

  ask(): Promise<PrepareResult> {
    const id = this.#next++;
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        // A late yes finds no waiter and is undone in answer().
        this.#waiters.delete(id);
        resolve({ ok: false, reason: 'the extension did not answer' });
      }, this.#timeoutMs);
      this.#waiters.set(id, (r) => {
        clearTimeout(timer);
        this.#waiters.delete(id);
        const busy = r.ok ? this.#busy() : null;
        if (busy) {
          this.#send({ t: 'unreserve' });
          resolve({ ok: false, reason: busy });
        } else resolve(r);
      });
      this.#send({ t: 'prepare', id });
    });
  }

  answer(id: number, ok: boolean, reason?: string) {
    const waiter = this.#waiters.get(id);
    if (waiter) waiter({ ok, reason });
    else if (ok) this.#send({ t: 'unreserve' });
  }
}

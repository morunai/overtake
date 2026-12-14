// What an agent is told when input ends early. Once any step of a burst went to Chrome, the
// page may have reacted, so the answer must say so: an agent told TIMEOUT retries, and a
// retried click is a second click. TIMEOUT therefore means nothing was dispatched.

import { OvertakeError, ErrorCode } from '../../../shared/protocol.ts';

/** One gated command's deadline, shared by the timer that answers the agent and the work it
 *  runs. The timer marks it expired before it answers, so work that checks `passed()` starts
 *  nothing after the agent was told the command timed out, whatever the two clocks say. */
export class CommandDeadline {
  readonly at: number;
  readonly ms: number;
  #expired = false;
  #describe?: () => OvertakeError | undefined;

  constructor(ms: number, now = Date.now()) {
    this.ms = ms;
    this.at = now + ms;
  }

  /** Whether the deadline was reached or the timer already answered. */
  passed(now = Date.now()): boolean {
    return this.#expired || now >= this.at;
  }

  /** Work that may already have done something it cannot take back says what to report. */
  onExpire(describe: () => OvertakeError | undefined) {
    this.#describe = describe;
  }

  /** The timer ends the command: from here on `passed()` holds. Returns the answer. */
  expire(fallback: OvertakeError): OvertakeError {
    this.#expired = true;
    return this.#describe?.() ?? fallback;
  }
}

/** Counts the steps of one burst that went to Chrome, and words errors after that. */
export class InputLedger {
  readonly total: number;
  /** Steps handed to Chrome: dispatched, or in flight when the burst ended. */
  sent = 0;

  constructor(total: number) {
    this.total = total;
  }

  #count(): string {
    if (this.total === 1) return 'The input step had been dispatched';
    return this.sent >= this.total
      ? `All ${this.total} input steps had been dispatched`
      : `${this.sent} of ${this.total} input steps had been dispatched`;
  }

  /** The burst may not start another step: its time ran out, or the tab's debugger session
   *  it ran in ended. */
  cutOff(why: 'deadline' | 'session', ms?: number): OvertakeError {
    if (this.sent === 0) {
      return new OvertakeError(ErrorCode.TIMEOUT, why === 'deadline'
        ? 'The input burst expired before dispatch.'
        : 'The input burst ended before dispatch: the debugger session for the tab was reset.', { dispatched: 0 });
    }
    const reason = why === 'deadline'
      ? `the action ran out of time${ms === undefined ? '' : ` (${ms} ms)`}`
      : 'the debugger session for the tab ended';
    return new OvertakeError(ErrorCode.INPUT_INTERRUPTED,
      `${this.#count()} when ${reason}. The page may already have reacted: check it before you retry.`,
      { dispatched: this.sent, steps: this.total });
  }

  /** An error that ends the burst, with the dispatched count added once input went out. A
   *  TIMEOUT after dispatch is not a TIMEOUT for the agent: it becomes INPUT_INTERRUPTED. */
  explain(e: unknown, ms?: number): unknown {
    if (this.sent === 0) return e;
    const err = e instanceof OvertakeError ? e : new OvertakeError(ErrorCode.INTERNAL, e instanceof Error ? e.message : String(e));
    if (err.code === ErrorCode.INPUT_INTERRUPTED || err.code === ErrorCode.INPUT_BLOCKED) return err;
    if (err.code === ErrorCode.TIMEOUT) return this.cutOff('deadline', ms);
    const data = err.data && typeof err.data === 'object' ? err.data : {};
    return new OvertakeError(err.code, `${err.message} ${this.#count()}.`, { ...data, dispatched: this.sent, steps: this.total });
  }
}

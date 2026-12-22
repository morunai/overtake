// What an agent is told when input ends early. Once any step of a burst went to Chrome, the
// page may have reacted, so the answer must say so: an agent told TIMEOUT retries, and a
// retried click is a second click. TIMEOUT therefore means nothing was dispatched.

import { OvertakeError, ErrorCode, type InputStep } from '../../../shared/protocol.ts';
import { dialogOpenText, type PageDialog } from '../../../shared/page-dialog.ts';

/** What the timer answers instead of its plain TIMEOUT: an error, or the finished result of
 *  work whose effect was complete and whose cleanup ran over. */
export type ExpiryAnswer = { error: OvertakeError } | { value: unknown };

/** One gated command's deadline, shared by the timer that answers the agent and the work it
 *  runs. The timer marks it expired before it answers, so work that checks `passed()` starts
 *  nothing after the agent was told the command timed out, whatever the two clocks say. */
export class CommandDeadline {
  readonly at: number;
  readonly ms: number;
  #expired = false;
  #describe?: (dialog?: PageDialog) => ExpiryAnswer | undefined;
  #shape?: (value: unknown) => unknown;

  constructor(ms: number, now = Date.now()) {
    this.ms = ms;
    this.at = now + ms;
  }

  /** Whether the deadline was reached or the timer already answered. */
  passed(now = Date.now()): boolean {
    return this.#expired || now >= this.at;
  }

  /** Work that may already have done something it cannot take back says what to report. */
  onExpire(describe: (dialog?: PageDialog) => ExpiryAnswer | undefined) {
    this.#describe = describe;
  }

  /** The command returns something else than the work it wraps: shape a finished result alike. */
  shapeValue(shape: (value: unknown) => unknown) {
    this.#shape = shape;
  }

  /** The timer, or a JavaScript `dialog` that opened in the page, ends the command: from here on
   *  `passed()` holds. Returns the answer. */
  expire(fallback: OvertakeError, dialog?: PageDialog): ExpiryAnswer {
    this.#expired = true;
    const answer = this.#describe?.(dialog);
    if (!answer) return { error: fallback };
    return 'value' in answer && this.#shape ? { value: this.#shape(answer.value) } : answer;
  }
}

/** The path a drag burst takes.
 *  - native: the page took the pointer drag over as a native HTML5 drag.
 *  - cancelled: that drag cannot be completed from the top page, and the dragCancel that ends
 *    it was dispatched and confirmed. Until then the cancel is a step still to run.
 *  - deciding: the burst still waits to learn whether the page starts a native drag (Chrome's
 *    interception event can arrive just after the pointer release). */
export interface DragPath { native: boolean; cancelled: boolean; deciding?: boolean }

/** Which tail a drag burst takes, decided once. A native drag the page starts before the
 *  decision switches the burst to the native tail. The decision is made when the short wait for
 *  a late interception ends, or as soon as the burst's debugger session ended, since no
 *  interception can arrive from it any more. An interception after that does not change the
 *  path or the result: it is kept as `late`, only to be cancelled. */
export class DragDecision {
  readonly #alive: () => boolean;
  #data: unknown = null;
  #late: unknown = null;
  #settled = false;
  #cancelled = false;

  /** `alive`: whether the burst still owns its debugger session. */
  constructor(alive: () => boolean) {
    this.#alive = alive;
  }

  #decided(): boolean {
    if (!this.#settled && !this.#data && !this.#alive()) this.#settled = true;
    return this.#settled;
  }

  /** Chrome intercepted a native drag the page started. */
  intercepted(data: unknown) {
    if (this.#data) return;
    if (this.#decided()) this.#late ??= data;
    else this.#data = data;
  }

  /** The wait for a late native drag is over: the path no longer changes. */
  settle() {
    this.#settled = true;
  }

  /** The dragCancel that ends an uncompletable native drag was dispatched and confirmed. */
  cancelConfirmed() {
    this.#cancelled = true;
  }

  /** The native drag the burst drives, if the page started one in time. */
  get data(): unknown {
    return this.#data;
  }

  /** A native drag intercepted after the decision: never driven, only cancelled. */
  get late(): unknown {
    return this.#late;
  }

  path(): DragPath {
    return { native: !!this.#data, cancelled: this.#cancelled, deciding: !this.#data && !this.#decided() };
  }
}

/** Whether a step runs on the burst's current path. A drag carries two mutually exclusive
 *  tails: pointer steps (moves and the release) unless the page started a native drag, and
 *  native drag events only if it did and the drag was not cancelled. */
export function onPath(step: InputStep, path: DragPath): boolean {
  if (step.drag === 'pointer') return !path.native;
  if (step.drag === 'native') return path.native && !path.cancelled;
  return true;
}

/** Counts the steps of one burst that went to Chrome, and words errors after that. */
export class InputLedger {
  readonly #steps: InputStep[];
  readonly #path: () => DragPath;
  /** Steps handed to Chrome: dispatched, or in flight. */
  sent = 0;
  /** Steps Chrome confirmed. */
  confirmed = 0;
  /** Index of the first step not yet handed to Chrome; earlier ones that were not sent were
   *  skipped off the path. */
  #next = 0;
  /** A step was refused or failed: the input as planned did not happen. */
  #failed = false;
  /** Chrome confirmed the last step, but whether it reached the page is still being checked. */
  #checking = false;
  /** What the burst is waiting on, in words, for the answer when its time runs out. */
  stage: string | undefined;

  constructor(steps: InputStep[], path: () => DragPath = () => ({ native: false, cancelled: false })) {
    this.#steps = steps;
    this.#path = path;
  }

  /** Steps on the current path: the ones sent, and the ones still to run. */
  get total(): number {
    const path = this.#path();
    let left = 0;
    for (let i = this.#next; i < this.#steps.length; i++) if (onPath(this.#steps[i], path)) left++;
    return this.sent + left;
  }

  /** Step `index` goes to Chrome now. */
  sending(index: number) {
    this.sent++;
    this.#next = index + 1;
  }

  /** Chrome refused the step's command, so it dispatched nothing, and the input is not whole. */
  refused() {
    this.sent--;
    this.#failed = true;
  }

  /** The burst failed: whatever was sent, it cannot count as complete any more. */
  fail() {
    this.#failed = true;
  }

  /** Chrome confirmed the step. `check`: whether it reached the page is still to be checked
   *  (Chrome may hold input back, a human press may cost a click), so the input is not complete
   *  until `verified()`. */
  confirm(check = false) {
    this.confirmed++;
    this.#checking = check;
  }

  /** The page's check of the last confirmed step found nothing wrong. */
  verified() {
    this.#checking = false;
  }

  /** Every step on the settled path went out and was confirmed (and found in the page where
   *  that is checked), and none was refused or failed: only cleanup is left. While the burst
   *  still decides between the pointer and the native tail of a drag, a native step ahead keeps
   *  the input incomplete. */
  complete(): boolean {
    if (this.#failed || this.#checking || this.confirmed !== this.sent || this.total !== this.sent) return false;
    if (!this.#path().deciding) return true;
    for (let i = this.#next; i < this.#steps.length; i++) if (this.#steps[i].drag === 'native') return false;
    return true;
  }

  #count(): string {
    const total = this.total;
    if (total === 1 && this.sent === 1) return 'The input step had been dispatched';
    return this.sent >= total
      ? `All ${total} input steps had been dispatched`
      : `${this.sent} of ${total} input steps had been dispatched`;
  }

  /** The burst may not start another step: its time ran out, or the tab's debugger session
   *  it ran in ended. `stalled`: the timer ended it while the burst was still awaiting `stage`
   *  (not a check between steps that found the deadline passed). */
  cutOff(why: 'deadline' | 'session', ms?: number, stalled = false): OvertakeError {
    if (this.sent === 0) {
      return new OvertakeError(ErrorCode.TIMEOUT, why === 'deadline'
        ? 'The input burst expired before dispatch.'
        : 'The input burst ended before dispatch: the debugger session for the tab was reset.', { dispatched: 0 });
    }
    const reason = why === 'deadline'
      ? `the action ran out of time${ms === undefined ? '' : ` (${ms} ms)`}`
      : 'the debugger session for the tab ended';
    // Where it stalled, so a step that never got its reply is told apart from one that was never sent.
    const waiting = stalled && this.stage ? ` It was waiting for ${this.stage}.` : '';
    return new OvertakeError(ErrorCode.INPUT_INTERRUPTED,
      `${this.#count()} when ${reason}.${waiting} The page may already have reacted: check it before you retry.`,
      { dispatched: this.sent, steps: this.total, ...(waiting ? { stage: this.stage } : {}) });
  }

  /** A JavaScript dialog opened in the page before the input was complete: no further step goes
   *  out, not after the dialog is answered either. That it opened says nothing about the step in
   *  flight: a timer of the page can open one too. So only what was sent is claimed. */
  heldByDialog(dialog: PageDialog): OvertakeError {
    const steps = this.total;
    if (this.sent === 0) return new OvertakeError(ErrorCode.DIALOG_OPEN, `${dialogOpenText(dialog)} None of the input was dispatched.`, { dispatched: 0, steps, dialog });
    const left = steps - this.sent;
    const open = this.confirmed < this.sent || this.#checking;
    const held = this.#mouseHeld();
    return new OvertakeError(ErrorCode.INPUT_INTERRUPTED, [
      dialogOpenText(dialog), `${this.#count()} when it opened.`,
      open ? 'Whether the page got the last step is not confirmed: it may handle it only once the dialog is answered.' : '',
      left ? `The other ${left === 1 ? 'step' : `${left} steps`} will not be sent.` : '',
      held ? 'The mouse button went down and its release is one of those, so the page may still see it held (a drag can still be on): the next click there also ends that.' : '',
      'Answer the dialog, then check the page before you repeat anything.',
    ].filter(Boolean).join(' '), { dispatched: this.sent, steps, dialog, ...(held ? { held: true } : {}) });
  }

  /** The last mouse button step that went out was a press. (On the native path of a drag, the
   *  burst cancels the drag itself.) */
  #mouseHeld(): boolean {
    if (this.#path().native) return false;
    const last = this.#steps.slice(0, this.#next).findLast((s) => s.params.type === 'mousePressed' || s.params.type === 'mouseReleased');
    return last?.params.type === 'mousePressed';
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

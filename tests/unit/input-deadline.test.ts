import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CommandDeadline, DragDecision, InputLedger, onPath, type DragPath } from '../../extension/src/background/input-deadline.ts';
import { ErrorCode, OvertakeError, type InputStep } from '../../shared/protocol.ts';

const fallback = () => new OvertakeError(ErrorCode.TIMEOUT, 'did not finish');
const mouse = (type: string, drag?: 'pointer'): InputStep => ({ method: 'Input.dispatchMouseEvent', params: { type, x: 1, y: 1 }, ...(drag ? { drag } : {}) });
const native = (type: string): InputStep => ({ method: 'Input.dispatchDragEvent', params: { type, x: 1, y: 1 }, drag: 'native' });
const click = () => [mouse('mouseMoved'), mouse('mousePressed'), mouse('mouseReleased')];
// The shape Engine.drag() sends: press, pointer moves and release, then the native tail.
const drag = () => [
  mouse('mouseMoved'), mouse('mousePressed'),
  mouse('mouseMoved', 'pointer'), mouse('mouseMoved', 'pointer'), mouse('mouseReleased', 'pointer'),
  native('dragEnter'), native('dragOver'), native('drop'),
];

/** Send and confirm steps by index, the way runInputBurst does. */
function run(ledger: InputLedger, ...indexes: number[]) {
  for (const i of indexes) {
    ledger.sending(i);
    ledger.confirm();
  }
}

test('a deadline counts as passed once its timer expired it, even if the clock lags', () => {
  const d = new CommandDeadline(1000, 5000);
  assert.equal(d.at, 6000);
  assert.equal(d.passed(5999), false);
  assert.equal(d.passed(6000), true);
  d.expire(fallback());
  assert.equal(d.passed(5000), true, 'the timer answered, so nothing may start any more');
});

test('the timer answers its own TIMEOUT unless the work says otherwise', () => {
  const d = new CommandDeadline(1000);
  const answer = d.expire(fallback());
  assert.ok('error' in answer && answer.error.code === ErrorCode.TIMEOUT);
  const done = new CommandDeadline(1000);
  done.onExpire(() => ({ value: { dispatched: 3 } }));
  assert.deepEqual(done.expire(fallback()), { value: { dispatched: 3 } });
  const shaped = new CommandDeadline(1000);
  shaped.onExpire(() => ({ value: { dispatched: 1 } }));
  shaped.shapeValue(() => ({}));
  assert.deepEqual(shaped.expire(fallback()), { value: {} }, 'a raw CDP input call answers {} as it does when it finishes');
});

test('the steps of a drag are those of the path it takes', () => {
  const pointer: DragPath = { native: false, cancelled: false };
  const html5: DragPath = { native: true, cancelled: false };
  const cancelled: DragPath = { native: true, cancelled: true };
  assert.deepEqual(drag().map((st) => onPath(st, pointer)), [true, true, true, true, true, false, false, false]);
  assert.deepEqual(drag().map((st) => onPath(st, html5)), [true, true, false, false, false, true, true, true]);
  assert.deepEqual(drag().map((st) => onPath(st, cancelled)), [true, true, false, false, false, false, false, false]);
  assert.equal(new InputLedger(drag()).total, 5, 'a pointer drag has 5 steps, not 8');
  const path = { native: false, cancelled: false };
  const ledger = new InputLedger(drag(), () => path);
  run(ledger, 0, 1, 2);
  path.native = true; // the page started a native drag on the second move
  assert.equal(ledger.total, 6, 'press, move, move, then the 3 native events');
});

test('input is complete only once every step on its path went out and was confirmed', () => {
  const ledger = new InputLedger(click());
  assert.equal(ledger.complete(), false);
  run(ledger, 0, 1);
  assert.equal(ledger.complete(), false);
  ledger.sending(2);
  assert.equal(ledger.complete(), false, 'the release is in flight');
  ledger.confirm();
  assert.equal(ledger.complete(), true);

  // A pointer drag is complete after its release: the native tail is skipped.
  const pointer = new InputLedger(drag());
  run(pointer, 0, 1, 2, 3);
  assert.equal(pointer.complete(), false);
  run(pointer, 4);
  assert.equal(pointer.complete(), true);
  assert.equal(pointer.cutOff('session').code, ErrorCode.INPUT_INTERRUPTED);
  assert.match(pointer.cutOff('session').message, /^All 5 input steps had been dispatched/);

  // A cancelled native drag ends with its confirmed cancel.
  const path = { native: false, cancelled: false };
  const cancelled = new InputLedger(drag(), () => path);
  run(cancelled, 0, 1, 2);
  path.native = true;
  run(cancelled, 5); // the first native step is sent as a dragCancel, and confirmed
  path.cancelled = true;
  assert.equal(cancelled.complete(), true);
  assert.equal(cancelled.total, 4);
});

test('a refused or failed step keeps the input from ever counting as complete', () => {
  const last = new InputLedger(click());
  run(last, 0, 1);
  last.sending(2);
  last.refused(); // Chrome refused the release
  assert.equal(last.complete(), false);
  assert.equal(last.sent, 2);
  const only = new InputLedger([mouse('mousePressed')]);
  only.sending(0);
  only.refused();
  assert.equal(only.total, 0);
  assert.equal(only.complete(), false, 'nothing was dispatched, so nothing completed');
  const failed = new InputLedger(click());
  run(failed, 0, 1, 2);
  assert.equal(failed.complete(), true);
  failed.fail();
  assert.equal(failed.complete(), false);
});

test('a confirmed step whose arrival in the page is still checked keeps the input incomplete', () => {
  // The release of a click: Chrome confirmed it, the page has not said yet whether the click
  // happened (or, for a press or a key, whether Chrome held it back).
  const ledger = new InputLedger(click());
  run(ledger, 0, 1);
  ledger.sending(2);
  ledger.confirm(true);
  assert.equal(ledger.complete(), false, 'the page has not answered for the release yet');
  ledger.verified();
  assert.equal(ledger.complete(), true);

  // A press Chrome held back: confirmed by Chrome, then the burst fails with INPUT_BLOCKED.
  const blocked = new InputLedger([mouse('mousePressed')]);
  blocked.sending(0);
  blocked.confirm(true);
  assert.equal(blocked.complete(), false);
  blocked.fail();
  blocked.verified();
  assert.equal(blocked.complete(), false, 'a held-back press never counts as done');

  // A step that is not checked counts as soon as Chrome confirmed it.
  const move = new InputLedger([mouse('mouseMoved')]);
  move.sending(0);
  move.confirm();
  assert.equal(move.complete(), true);
});

test('a drag is not complete while it still waits to learn whether a native drag started', () => {
  const path: DragPath = { native: false, cancelled: false, deciding: true };
  const ledger = new InputLedger(drag(), () => path);
  run(ledger, 0, 1, 2, 3, 4); // through the pointer release
  assert.equal(ledger.complete(), false, 'a late interception can still switch to the native tail');
  assert.equal(ledger.total, 5);
  path.deciding = false; // the wait ended with no native drag
  assert.equal(ledger.complete(), true);
  const click3 = new InputLedger(click(), () => ({ native: false, cancelled: false, deciding: true }));
  run(click3, 0, 1, 2);
  assert.equal(click3.complete(), true, 'input without a native tail has nothing to decide');
});

test('a native drag cancel counts only once Chrome confirmed it', () => {
  const path: DragPath = { native: false, cancelled: false };
  const ledger = new InputLedger(drag(), () => path);
  run(ledger, 0, 1, 2);
  path.native = true; // the page started a native drag; its source is in a cross-site frame
  assert.equal(ledger.complete(), false, 'the cancel has not been sent');
  ledger.sending(5); // dragEnter, sent as a dragCancel
  assert.equal(ledger.complete(), false, 'the cancel is in flight');
  ledger.confirm();
  assert.equal(ledger.complete(), false, 'not yet marked as the confirmed cancel');
  path.cancelled = true;
  assert.equal(ledger.complete(), true);
});

test('a refused step is neither sent nor still to run', () => {
  const ledger = new InputLedger(click());
  run(ledger, 0);
  ledger.sending(1);
  ledger.refused();
  assert.equal(ledger.sent, 1);
  assert.equal(ledger.total, 2);
});

test('a cut-off before any step is TIMEOUT; after one it never says "before dispatch"', () => {
  const ledger = new InputLedger(click());
  assert.equal(ledger.cutOff('deadline').code, ErrorCode.TIMEOUT);
  assert.equal(ledger.cutOff('deadline').message, 'The input burst expired before dispatch.');
  assert.equal(ledger.cutOff('session').code, ErrorCode.TIMEOUT);
  run(ledger, 0);
  for (const why of ['deadline', 'session'] as const) {
    const e = ledger.cutOff(why);
    assert.equal(e.code, ErrorCode.INPUT_INTERRUPTED);
    assert.doesNotMatch(e.message, /before dispatch/);
    assert.match(e.message, /^1 of 3 input steps had been dispatched/);
  }
  const e = ledger.cutOff('deadline', 1000);
  assert.match(e.message, /when the action ran out of time \(1000 ms\)\./);
  assert.deepEqual(e.data, { dispatched: 1, steps: 3 });
  const one = new InputLedger([mouse('mousePressed')]);
  assert.match(one.cutOff('deadline').message, /before dispatch/);
  run(one, 0);
  assert.match(one.cutOff('deadline', 1000).message, /^The input step had been dispatched when/);
});

test('other errors keep their code and gain the dispatched count once input went out', () => {
  const ledger = new InputLedger(click());
  const paused = new OvertakeError(ErrorCode.USER_IN_CONTROL, 'The human paused the agent mid-action.');
  assert.equal(ledger.explain(paused), paused, 'unchanged while nothing was sent');
  run(ledger, 0, 1);
  const e = ledger.explain(paused) as OvertakeError;
  assert.equal(e.code, ErrorCode.USER_IN_CONTROL);
  assert.equal(e.message, 'The human paused the agent mid-action. 2 of 3 input steps had been dispatched.');
  assert.deepEqual(e.data, { dispatched: 2, steps: 3 });
  const timeout = ledger.explain(new OvertakeError(ErrorCode.TIMEOUT, 'late'), 45_000) as OvertakeError;
  assert.equal(timeout.code, ErrorCode.INPUT_INTERRUPTED, 'a TIMEOUT after dispatch is not a TIMEOUT');
  const already = ledger.cutOff('session');
  assert.equal(ledger.explain(already), already, 'worded once');
  const plain = ledger.explain(new Error('boom')) as OvertakeError;
  assert.equal(plain.code, ErrorCode.INTERNAL);
  assert.match(plain.message, /^boom 2 of 3/);
});

test('a native drag intercepted before the decision switches the drag to its native tail', () => {
  const decision = new DragDecision(() => true);
  assert.deepEqual(decision.path(), { native: false, cancelled: false, deciding: true });
  decision.intercepted('data');
  decision.intercepted('second');
  assert.equal(decision.data, 'data');
  assert.equal(decision.late, null);
  assert.deepEqual(decision.path(), { native: true, cancelled: false, deciding: false });
  decision.cancelConfirmed();
  assert.equal(decision.path().cancelled, true);
});

test('after the wait the drag path is frozen: a late interception is only kept to be cancelled', () => {
  const decision = new DragDecision(() => true);
  decision.settle();
  decision.intercepted('late');
  assert.equal(decision.data, null, 'the result does not turn into a native drag');
  assert.equal(decision.late, 'late');
  assert.deepEqual(decision.path(), { native: false, cancelled: false, deciding: false });
  // So a completed pointer drag stays complete.
  const ledger = new InputLedger(drag(), () => decision.path());
  run(ledger, 0, 1, 2, 3, 4);
  assert.equal(ledger.complete(), true);
});

test('a drag whose debugger session ended is decided at once, without waiting', () => {
  let alive = true;
  const decision = new DragDecision(() => alive);
  const ledger = new InputLedger(drag(), () => decision.path());
  run(ledger, 0, 1, 2, 3, 4);
  assert.equal(ledger.complete(), false, 'still waiting for a late native drag');
  alive = false; // the release reset the session
  assert.equal(decision.path().deciding, false);
  assert.equal(ledger.complete(), true);
  alive = true; // another burst's session must not reopen the decision
  decision.intercepted('late');
  assert.equal(decision.data, null);
  assert.equal(ledger.complete(), true);
});

test('a deadline answer from the timer names what the burst was still waiting for', () => {
  const ledger = new InputLedger(click());
  run(ledger, 0);
  ledger.sending(1);
  ledger.stage = "Chrome's reply to Input.dispatchMouseEvent (mousePressed)";
  const stalled = ledger.cutOff('deadline', 45000, true);
  assert.equal(stalled.code, ErrorCode.INPUT_INTERRUPTED);
  assert.match(stalled.message, /^2 of 3 input steps had been dispatched when the action ran out of time \(45000 ms\)\. It was waiting for Chrome's reply to Input\.dispatchMouseEvent \(mousePressed\)\. The page may already have reacted/);
  assert.equal((stalled.data as { stage?: string }).stage, "Chrome's reply to Input.dispatchMouseEvent (mousePressed)");
  // A check between steps that found the deadline passed did not stall on anything.
  assert.doesNotMatch(ledger.cutOff('deadline', 45000).message, /waiting for/);
  // Nothing to name once the burst is between steps; and nothing sent is still a plain TIMEOUT.
  ledger.stage = undefined;
  assert.doesNotMatch(ledger.cutOff('deadline', 45000, true).message, /waiting for/);
  assert.equal(new InputLedger(click()).cutOff('deadline', 45000, true).code, ErrorCode.TIMEOUT);
});

test('a dialog that opens before the input is complete: only what was sent is claimed', () => {
  const dialog = { type: 'confirm', message: 'Delete 3 files?' };
  const none = new InputLedger(click()).heldByDialog(dialog);
  assert.equal(none.code, ErrorCode.DIALOG_OPEN);
  assert.match(none.message, /confirm dialog is open: "Delete 3 files\?".*None of the input was dispatched/);
  // The release went out and Chrome has not answered for it: the dialog may come from the click,
  // or from a timer before the page got the release.
  const last = new InputLedger(click());
  run(last, 0, 1);
  last.sending(2);
  const held = last.heldByDialog(dialog);
  assert.equal(held.code, ErrorCode.INPUT_INTERRUPTED);
  assert.match(held.message, /All 3 input steps had been dispatched when it opened\. Whether the page got the last step is not confirmed/);
  assert.deepEqual(held.data, { dispatched: 3, steps: 3, dialog });
  // Between two steps: the press is confirmed, the release never goes out.
  const pressed = new InputLedger(click());
  run(pressed, 0, 1);
  const cut = pressed.heldByDialog(dialog);
  assert.equal(cut.code, ErrorCode.INPUT_INTERRUPTED);
  assert.match(cut.message, /2 of 3 input steps had been dispatched when it opened\. The other step will not be sent\./);
  assert.doesNotMatch(cut.message, /not confirmed/);
  assert.match(cut.message, /the page may still see it held/);
  assert.equal((cut.data as { held?: boolean }).held, true);
  assert.doesNotMatch(held.message, /held/, 'the release went out');
});

test('a dialog ends a command the way its timer does, and the work is told which it was', () => {
  const dialog = { type: 'alert', message: '' };
  const d = new CommandDeadline(1000, 5000);
  const told: unknown[] = [];
  d.onExpire((by) => { told.push(by); return undefined; });
  const why = new OvertakeError(ErrorCode.DIALOG_OPEN, 'open');
  assert.deepEqual(d.expire(why, dialog), { error: why });
  assert.deepEqual(told, [dialog]);
  assert.equal(d.passed(5000), true, 'nothing more may start, whatever the clock says');
});

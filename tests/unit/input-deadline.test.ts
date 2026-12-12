import assert from 'node:assert/strict';
import { test } from 'node:test';
import { CommandDeadline, InputLedger } from '../../extension/src/background/input-deadline.ts';
import { ErrorCode, OvertakeError } from '../../shared/protocol.ts';

const fallback = () => new OvertakeError(ErrorCode.TIMEOUT, 'did not finish');

test('a deadline counts as passed once its timer expired it, even if the clock lags', () => {
  const d = new CommandDeadline(1000, 5000);
  assert.equal(d.at, 6000);
  assert.equal(d.passed(5999), false);
  assert.equal(d.passed(6000), true);
  d.expire(fallback());
  assert.equal(d.passed(5000), true, 'the timer answered, so nothing may start any more');
});

test('the timer answers TIMEOUT while nothing was sent, and the dispatched count after that', () => {
  const d = new CommandDeadline(1000);
  const ledger = new InputLedger(3);
  d.onExpire(() => (ledger.sent ? ledger.cutOff('deadline', d.ms) : undefined));
  assert.equal(d.expire(fallback()).code, ErrorCode.TIMEOUT);

  const late = new CommandDeadline(1000);
  late.onExpire(() => (ledger.sent ? ledger.cutOff('deadline', late.ms) : undefined));
  ledger.sent = 2;
  const e = late.expire(fallback());
  assert.equal(e.code, ErrorCode.INPUT_INTERRUPTED);
  assert.match(e.message, /^2 of 3 input steps had been dispatched when the action ran out of time \(1000 ms\)\./);
  assert.deepEqual(e.data, { dispatched: 2, steps: 3 });
});

test('a cut-off before any step is TIMEOUT; after one it never says "before dispatch"', () => {
  const ledger = new InputLedger(3);
  assert.equal(ledger.cutOff('deadline').code, ErrorCode.TIMEOUT);
  assert.equal(ledger.cutOff('deadline').message, 'The input burst expired before dispatch.');
  assert.equal(ledger.cutOff('session').code, ErrorCode.TIMEOUT);
  ledger.sent = 1;
  for (const why of ['deadline', 'session'] as const) {
    const e = ledger.cutOff(why);
    assert.equal(e.code, ErrorCode.INPUT_INTERRUPTED);
    assert.doesNotMatch(e.message, /before dispatch/);
    assert.match(e.message, /1 of 3 input steps had been dispatched/);
  }
  ledger.sent = 3;
  assert.match(ledger.cutOff('session').message, /^All 3 input steps had been dispatched when the debugger session for the tab ended\./);
  assert.match(new InputLedger(1).cutOff('deadline').message, /before dispatch/);
  const one = new InputLedger(1);
  one.sent = 1;
  assert.match(one.cutOff('deadline', 1000).message, /^The input step had been dispatched when/);
});

test('other errors keep their code and gain the dispatched count once input went out', () => {
  const ledger = new InputLedger(3);
  const paused = new OvertakeError(ErrorCode.USER_IN_CONTROL, 'The human paused the agent mid-action.');
  assert.equal(ledger.explain(paused), paused, 'unchanged while nothing was sent');
  ledger.sent = 2;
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

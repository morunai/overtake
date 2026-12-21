import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inputFailure } from '../../mcp/input-error.ts';
import { ErrorCode, OvertakeError } from '../../shared/protocol.ts';

test('a TIMEOUT from the extension stays TIMEOUT when no earlier batch of the action ran', () => {
  const e = new OvertakeError(ErrorCode.TIMEOUT, 'The input burst expired before dispatch.');
  assert.equal(inputFailure(e), e);
  const other = new OvertakeError(ErrorCode.USER_IN_CONTROL, 'The human took over.');
  assert.equal(inputFailure(other, 'x was clicked'), other);
});

test('a TIMEOUT after an earlier batch of the action ran says what already happened', () => {
  const e = inputFailure(new OvertakeError(ErrorCode.TIMEOUT, 'The input burst expired before dispatch.'), '#name was clicked') as OvertakeError;
  assert.equal(e.code, ErrorCode.INPUT_INTERRUPTED);
  assert.match(e.message, /^#name was clicked, but the rest of the input was not dispatched/);
});

test('no reply from the extension is not a TIMEOUT: the input may have gone out', () => {
  const e = inputFailure(new OvertakeError(ErrorCode.TIMEOUT, 'input.batch timed out after 60000 ms.', { noReply: true })) as OvertakeError;
  assert.equal(e.code, ErrorCode.INPUT_INTERRUPTED);
  assert.match(e.message, /may have reached the page/);
});

test('INPUT_BLOCKED after an earlier batch of the action ran does not say to retry', async () => {
  const { inputBlocked } = await import('../../extension/src/background/input-blocked.ts');
  const { typeSteps } = await import('../../mcp/keys.ts');
  // browser_type: the click went out in its own batch, then the first key of the text was held back.
  const [down] = typeSteps('Q');
  const fromExtension = inputBlocked(down, 1, 2, false);
  const e = inputFailure(fromExtension, '#name was clicked') as OvertakeError;
  assert.equal(e.code, ErrorCode.INPUT_BLOCKED);
  assert.match(e.message, /^A key press did not reach the page: Chrome held the input back\./);
  assert.match(e.message, /Earlier input of this action went out before it \(#name was clicked\).*check the page and do only what is missing, rather than repeating the action\.$/);
  assert.doesNotMatch(e.message, /then retry/);
  assert.doesNotMatch(e.message, /Q/);
  assert.deepEqual(e.data, { dispatched: 1, steps: 2, reached: 'partial' });
  // Part of the text went in too.
  const partial = inputFailure(inputBlocked(down, 5, 8, true), '#name was clicked') as OvertakeError;
  assert.match(partial.message, /went out before it \(#name was clicked, then 4 of 8 input steps of the next batch\)/);
  assert.deepEqual(partial.data, { dispatched: 5, steps: 8, reached: 'partial' });
});

test('INPUT_BLOCKED from a batch that was the whole action says to retry, and keeps what the extension said held back', async () => {
  const { inputBlocked } = await import('../../extension/src/background/input-blocked.ts');
  const press = { method: 'Input.dispatchMouseEvent' as const, params: { type: 'mousePressed', x: 1, y: 2, button: 'left', clickCount: 1 } };
  const fromExtension = inputBlocked(press, 2, 3, false);
  const e = inputFailure(fromExtension) as OvertakeError;
  assert.equal(e.code, ErrorCode.INPUT_BLOCKED);
  assert.match(e.message, /^The mouse press did not reach the page: Chrome held the input back\..*close the dialog, then retry\.$/);
  assert.deepEqual(e.data, { dispatched: 2, steps: 3, reached: false });
  // Earlier input of the batch went out: the extension's own answer stands.
  const partial = inputBlocked(press, 4, 5, true);
  assert.equal(inputFailure(partial), partial);
  // A message the server does not know the shape of is passed on as is.
  const odd = new OvertakeError(ErrorCode.INPUT_BLOCKED, 'Held back.', { reached: false });
  assert.equal(inputFailure(odd), odd);
});

test('a dialog that kept back the text after the click of the same action says the click happened', () => {
  const held = new OvertakeError(ErrorCode.DIALOG_OPEN, 'A JavaScript alert dialog is open. None of the input was dispatched.', { dispatched: 0 });
  assert.equal(inputFailure(held), held);
  const e = inputFailure(held, '#name was clicked') as OvertakeError;
  assert.equal(e.code, ErrorCode.INPUT_INTERRUPTED);
  assert.match(e.message, /^#name was clicked, but the rest of the input was not dispatched: A JavaScript alert dialog is open/);
});

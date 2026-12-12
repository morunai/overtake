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

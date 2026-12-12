// What a tool reports when an input batch fails. TIMEOUT has to mean that no input of the
// action reached the page, because an agent retries on it, and a retried click is a second click.

import { OvertakeError, ErrorCode } from '../shared/protocol.ts';

/** `earlier` describes input this action already dispatched in a previous batch. */
export function inputFailure(e: unknown, earlier?: string): unknown {
  if (!(e instanceof OvertakeError) || e.code !== ErrorCode.TIMEOUT) return e;
  const noReply = (e.data as { noReply?: boolean } | undefined)?.noReply === true;
  if (noReply) {
    // The extension did not answer at all, so nobody knows how much of the input went out.
    return new OvertakeError(ErrorCode.INPUT_INTERRUPTED,
      `${earlier ? `${earlier}. Then the` : 'The'} extension did not answer about the input in time (${e.message}); it may have reached the page. Check the page before you retry.`,
      { dispatched: 'unknown' });
  }
  if (!earlier) return e;
  return new OvertakeError(ErrorCode.INPUT_INTERRUPTED,
    `${earlier}, but the rest of the input was not dispatched: ${e.message} Check the page before you retry.`, e.data);
}

// What a tool reports when an input batch fails. TIMEOUT has to mean that no input of the
// action reached the page, because an agent retries on it, and a retried click is a second click.

import { OvertakeError, ErrorCode } from '../shared/protocol.ts';
import { checkAfter, HELD_BACK, RETRY_AFTER } from '../shared/input-blocked.ts';

/** `earlier` describes input this action already dispatched in a previous batch; without it, the
 *  batch was the whole action. */
export function inputFailure(e: unknown, earlier?: string): unknown {
  if (e instanceof OvertakeError && e.code === ErrorCode.INPUT_BLOCKED) {
    // The extension only knows its own batch, so it never says to retry outright.
    const end = e.message.indexOf(HELD_BACK);
    const cause = end < 0 ? 'Input of this action did not reach the page.' : e.message.slice(0, end + HELD_BACK.length);
    const data = e.data as { dispatched?: unknown; steps?: unknown; reached?: unknown } | undefined;
    if (!earlier) {
      // Nothing of the action went out before the input held back: retrying is safe.
      return data?.reached === false && end >= 0 ? new OvertakeError(ErrorCode.INPUT_BLOCKED, `${cause} ${RETRY_AFTER}`, data) : e;
    }
    // The action did more before this batch (browser_type's click), and retrying would do that again.
    const more = data?.reached === 'partial' && typeof data.dispatched === 'number' && typeof data.steps === 'number'
      ? `, then ${data.dispatched - 1} of ${data.steps} input steps of the next batch` : '';
    return new OvertakeError(ErrorCode.INPUT_BLOCKED, `${cause} ${checkAfter(earlier + more)}`, { ...data, reached: 'partial' });
  }
  // DIALOG_OPEN: nothing of this batch was dispatched, as with TIMEOUT.
  if (!(e instanceof OvertakeError) || (e.code !== ErrorCode.TIMEOUT && e.code !== ErrorCode.DIALOG_OPEN)) return e;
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

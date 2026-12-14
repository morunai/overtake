// The wording of INPUT_BLOCKED, shared by the extension, which reports it for the input batch it
// ran, and the MCP server, which adds what earlier batches of the same action did.

/** Ends the first sentence of every INPUT_BLOCKED message, after what was held back. */
export const HELD_BACK = 'did not reach the page: Chrome held the input back. Most likely a browser dialog is open over the tab (a sign-in prompt or a password warning, say), which a screenshot of the page does not show.';

/** What to do when nothing of the action went out before the input held back. Only the MCP server
 *  knows that (an action may send input in more than one batch), so only it says this. */
export const RETRY_AFTER = 'Hand off to the user (space_handoff) to close the dialog, then retry.';

/** What the extension says when nothing of its own batch went out first. It does not know about
 *  earlier batches of the action (browser_type's click): an MCP server from before INPUT_BLOCKED
 *  passes this on unchanged, so it must be safe without them. */
export const CHECK_BEFORE_RETRY = 'Hand off to the user (space_handoff) to close the dialog, then check the page before you retry: earlier input of this action may have reached it.';

/** What to do when earlier input of the action went out first (`what`: what it was), so that
 *  repeating the action would repeat it. */
export function checkAfter(what: string): string {
  return `Earlier input of this action went out before it (${what}) and the page may have taken it: hand off to the user (space_handoff) to close the dialog, then check the page and do only what is missing, rather than repeating the action.`;
}

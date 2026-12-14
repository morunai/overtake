// Input Chrome reports as done but never passes to the page. While one of its tab-modal dialogs
// covers a tab (the HTTP sign-in prompt, a password breach warning), Chrome drops all input to
// the tab and still answers Input.dispatchMouseEvent and Input.dispatchKeyEvent as if the event
// went through.

import { OvertakeError, ErrorCode, type InputStep } from '../../../shared/protocol.ts';

const SHIFT = 8;

/**
 * Steps that always produce an event in their destination document when the tab takes input, so
 * that none arriving anywhere in the tab means Chrome held the input back:
 * - a mouse press (pointerdown, mousedown);
 * - a key down that types one printable character with no modifier but Shift (keydown).
 * Other keys are not judged: Chrome itself may take them before the page, and still answer for
 * them. Its autofill and password suggestions take arrows, Enter, Tab and Escape; its shortcuts
 * take keys with Control, Alt or Meta. A page popup (the list of a select on Linux and Windows,
 * a date or color picker) takes every key, which the destination document checks for.
 */
export function mustReachPage(step: InputStep): boolean {
  const p = step.params;
  if (step.method === 'Input.dispatchMouseEvent') return p.type === 'mousePressed';
  if (step.method !== 'Input.dispatchKeyEvent' || p.type !== 'keyDown') return false;
  const text = typeof p.text === 'string' ? p.text : '';
  const modifiers = typeof p.modifiers === 'number' ? p.modifiers : 0;
  return [...text].length === 1 && !/\p{Cc}/u.test(text) && (modifiers & ~SHIFT) === 0;
}

/** Whether a dispatched step may have changed something in the page: anything but a move with
 *  no button held, which at most changes what is hovered. */
export function mayHaveActed(step: InputStep): boolean {
  if (step.method !== 'Input.dispatchMouseEvent' || step.params.type !== 'mouseMoved') return true;
  const { button, buttons } = step.params as { button?: string; buttons?: number };
  return (buttons ?? 0) > 0 || (button !== undefined && button !== 'none');
}

/**
 * What the agent is told when Chrome took a press or a key down that no document of the tab ever
 * saw. `earlier`: steps of this action that may have acted went out before it, so repeating the
 * whole action would repeat them. The key itself is never named: it may be a character of a
 * password typed slowly.
 */
export function inputBlocked(step: InputStep, dispatched: number, steps: number, earlier: boolean): OvertakeError {
  const count = typeof step.params.clickCount === 'number' ? step.params.clickCount : 1;
  const what = step.method === 'Input.dispatchKeyEvent' ? 'A key press'
    : count > 1 ? `Click ${count} of this ${count === 2 ? 'double' : 'multiple'} click` : 'The mouse press';
  const cause = `${what} did not reach the page: Chrome held the input back. Most likely a browser dialog is open over the tab (a sign-in prompt or a password warning, say), which a screenshot of the page does not show.`;
  if (!earlier) {
    return new OvertakeError(ErrorCode.INPUT_BLOCKED,
      `${cause} Hand off to the user (space_handoff) to close the dialog, then retry.`,
      { dispatched, steps, reached: false });
  }
  return new OvertakeError(ErrorCode.INPUT_BLOCKED,
    `${cause} Earlier input of this action went out before it (${dispatched - 1} of ${steps} input steps) and the page may have taken it: hand off to the user (space_handoff) to close the dialog, then check the page and do only what is missing, rather than repeating the action.`,
    { dispatched, steps, reached: 'partial' });
}

// Input Chrome reports as done but never passes to the page. While one of its tab-modal dialogs
// covers a tab (the HTTP sign-in prompt, a password breach warning), Chrome drops all input to
// the tab and still answers Input.dispatchMouseEvent and Input.dispatchKeyEvent as if the event
// went through.

import { OvertakeError, ErrorCode, type InputStep } from '../../../shared/protocol.ts';
import { CHECK_BEFORE_RETRY, checkAfter, HELD_BACK } from '../../../shared/input-blocked.ts';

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

/** Whether a step may still go out when another document replaced the page the burst was for: it
 *  only ends what an earlier step began (a click or a key whose first half navigated), or moves the
 *  pointer. Everything else was meant for the page before. */
export function mayFollowPage(step: InputStep): boolean {
  return !mayHaveActed(step) || ['mouseReleased', 'keyUp', 'touchEnd', 'touchCancel', 'dragCancel'].includes(String(step.params.type));
}

/** The point the burst is for, seen from its move `steps[index]`: that of the next step that may
 *  act (the press of a click), or of the last move of a hover. Undefined when there is none, or
 *  when the points are not both in the top page. */
export function aheadOf(steps: InputStep[], index: number): { x: number; y: number } | undefined {
  if (mayHaveActed(steps[index]) || index >= steps.length - 1) return undefined;
  const next = steps.slice(index + 1).find(mayHaveActed) ?? steps[steps.length - 1];
  const { x, y } = next.params;
  if (steps[index].sessionId || next.sessionId || next.method !== 'Input.dispatchMouseEvent') return undefined;
  return typeof x === 'number' && typeof y === 'number' ? { x, y } : undefined;
}

/**
 * What the agent is told when Chrome took a press or a key down that no document of the tab ever
 * saw. `earlier`: steps of this action that may have acted went out before it, so repeating the
 * whole action would repeat them. Without `earlier`, the message still asks to check the page
 * first, since an earlier batch of the action may have acted: the MCP server knows, and says to
 * retry when none did (mcp/input-error.ts). The key itself is never named: it may be a character
 * of a password typed slowly.
 */
export function inputBlocked(step: InputStep, dispatched: number, steps: number, earlier: boolean): OvertakeError {
  const count = typeof step.params.clickCount === 'number' ? step.params.clickCount : 1;
  const what = step.method === 'Input.dispatchKeyEvent' ? 'A key press'
    : count > 1 ? `Click ${count} of this ${count === 2 ? 'double' : 'multiple'} click` : 'The mouse press';
  const cause = `${what} ${HELD_BACK}`;
  if (!earlier) return new OvertakeError(ErrorCode.INPUT_BLOCKED, `${cause} ${CHECK_BEFORE_RETRY}`, { dispatched, steps, reached: false });
  return new OvertakeError(ErrorCode.INPUT_BLOCKED, `${cause} ${checkAfter(`${dispatched - 1} of ${steps} input steps`)}`, { dispatched, steps, reached: 'partial' });
}

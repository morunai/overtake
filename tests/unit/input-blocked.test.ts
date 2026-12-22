import assert from 'node:assert/strict';
import { test } from 'node:test';
import { aheadOf, inputBlocked, mayFollowPage, mayHaveActed, mustReachPage } from '../../extension/src/background/input-blocked.ts';
import { chordSteps, typeSteps } from '../../mcp/keys.ts';
import type { InputStep } from '../../shared/protocol.ts';

// The key's own down: after one down per modifier, followed by its up and the modifiers' ups.
const keyDown = (chord: string): InputStep => {
  const steps = chordSteps(chord, 'linux');
  return steps[(steps.length - 2) / 2];
};
const mouse = (type: string, extra: Record<string, unknown> = {}): InputStep => ({ method: 'Input.dispatchMouseEvent', params: { type, x: 10, y: 20, button: 'left', ...extra } });

test('in a document that replaced the page only the end of a click or key goes out, or a move', () => {
  assert.equal(mayFollowPage(mouse('mouseMoved', { button: 'none' })), true);
  assert.equal(mayFollowPage(mouse('mouseMoved')), false, 'a drag');
  assert.equal(mayFollowPage(mouse('mouseReleased')), true);
  for (const type of ['mousePressed', 'mouseWheel']) assert.equal(mayFollowPage(mouse(type)), false, type);
  const [down, up] = chordSteps('Enter', 'linux');
  assert.equal(mayFollowPage(down), false);
  assert.equal(mayFollowPage(up), true);
  assert.equal(mayFollowPage({ method: 'Input.insertText', params: { text: 'a' } }), false);
  for (const [type, ends] of [['touchStart', false], ['touchEnd', true], ['touchCancel', true]] as const) assert.equal(mayFollowPage({ method: 'Input.dispatchTouchEvent', params: { type, touchPoints: [] } }), ends, type);
});

test('only a press and a printable key down without Control, Alt or Meta must reach the page', () => {
  assert.equal(mustReachPage(mouse('mousePressed')), true);
  assert.equal(mustReachPage(mouse('mouseReleased')), false);
  assert.equal(mustReachPage(mouse('mouseMoved')), false);
  for (const chord of ['a', 'Shift+a', 'Space', '7', 'é']) assert.equal(mustReachPage(keyDown(chord)), true, chord);
  // Chrome's own suggestion popups take these before the page (and still answer), and so do its
  // shortcuts: a key that does nothing in the page is not proof of a dialog.
  for (const chord of ['Enter', 'Escape', 'Tab', 'ArrowDown', 'Backspace', 'F5', 'Control+a', 'Alt+a', 'Meta+a']) {
    assert.equal(mustReachPage(keyDown(chord)), false, chord);
  }
  for (const step of typeSteps('hi')) assert.equal(mustReachPage(step), step.params.type === 'keyDown');
  assert.equal(mustReachPage({ method: 'Input.insertText', params: { text: 'hi' } }), false);
});

test('a move with no button held is the only step that cannot have acted', () => {
  assert.equal(mayHaveActed(mouse('mouseMoved', { button: 'none' })), false);
  assert.equal(mayHaveActed({ method: 'Input.dispatchMouseEvent', params: { type: 'mouseMoved', x: 1, y: 2 } }), false);
  assert.equal(mayHaveActed(mouse('mouseMoved', { buttons: 1 })), true);
  assert.equal(mayHaveActed(mouse('mousePressed')), true);
  assert.equal(mayHaveActed(typeSteps('a')[1]), true);
});

test('INPUT_BLOCKED never names the key, which may be a character of a password', () => {
  const [down] = typeSteps('Q');
  const e = inputBlocked(down, 1, 2, false);
  assert.equal(e.code, 'INPUT_BLOCKED');
  assert.doesNotMatch(e.message, /Q/);
  assert.doesNotMatch(JSON.stringify(e.data), /Q/);
  assert.match(e.message, /^A key press did not reach the page/);
});

test('INPUT_BLOCKED from the extension never says to retry outright: an earlier batch of the action may have acted', () => {
  // Only the MCP server knows about earlier batches (mcp/input-error.ts). One from before
  // INPUT_BLOCKED passes the extension's message on unchanged, and browser_type sends its click
  // in a batch before its text: "retry" would click again.
  const first = inputBlocked(mouse('mousePressed'), 2, 3, false);
  assert.match(first.message, /Hand off to the user \(space_handoff\) to close the dialog, then check the page before you retry/);
  assert.doesNotMatch(first.message, /then retry/);
  assert.deepEqual(first.data, { dispatched: 2, steps: 3, reached: false });
  // The second click of a double click: the first one went through.
  const second = inputBlocked(mouse('mousePressed', { clickCount: 2 }), 4, 5, true);
  assert.match(second.message, /^Click 2 of this double click did not reach the page/);
  assert.match(second.message, /went out before it \(3 of 5 input steps\).*check the page and do only what is missing, rather than repeating the action\./);
  assert.doesNotMatch(second.message, /then retry/);
  assert.deepEqual(second.data, { dispatched: 4, steps: 5, reached: 'partial' });
});

test('a move is made for the point of the next step that may act, or of the last move', () => {
  const step = (type: string, x: number, more: Partial<InputStep> = {}): InputStep => ({ method: 'Input.dispatchMouseEvent', params: { type, x, y: 1 }, ...more });
  const click = [step('mouseMoved', 1), step('mouseMoved', 2), step('mousePressed', 3), step('mouseReleased', 4)];
  assert.deepEqual(click.map((_, i) => aheadOf(click, i)?.x), [3, 3, undefined, undefined]);
  const hover = [step('mouseMoved', 1), step('mouseMoved', 2), step('mouseMoved', 5)];
  assert.deepEqual(hover.map((_, i) => aheadOf(hover, i)?.x), [5, 5, undefined]);
  // Points in another frame session, and steps without a point, cannot be compared.
  assert.equal(aheadOf([step('mouseMoved', 1), step('mousePressed', 3, { sessionId: 's' })], 0), undefined);
  assert.equal(aheadOf([step('mouseMoved', 1, { sessionId: 's' }), step('mousePressed', 3)], 0), undefined);
  assert.equal(aheadOf([step('mouseMoved', 1), { method: 'Input.dispatchKeyEvent', params: { type: 'keyDown' } }], 0), undefined);
});

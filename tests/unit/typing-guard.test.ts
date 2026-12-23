// Text that began in one field goes on in another only where the page reacted to the typing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { putBack } from '../../shared/typed-text.ts';
import { mayFollow, oneDeleted, type FieldFacts, type Move } from '../../extension/src/content/typing-guard.ts';

const field = (more: Partial<FieldFacts> = {}): FieldFacts => ({ typable: true, kind: 'input text', password: false, length: 0, max: 0, box: false, ...more });
const move = (more: Partial<Move> = {}): Move => ({ typed: 1, cleared: false, entered: false, handling: false, gone: false, copy: false, ...more });

test('a focus that moves for no reason of the typing takes no text', () => {
  assert.equal(mayFollow(field({ length: 5 }), field(), move({ typed: 5 })), false);
  // Not even when the page handled something, if nothing was typed there yet (after a clear, say).
  assert.equal(mayFollow(field(), field(), move({ typed: 0, handling: true })), false);
  // One character in a wide field looks nothing like a box for one.
  assert.equal(mayFollow(field({ length: 1 }), field(), move()), false);
});

test('one-time code boxes, Enter, a handler of the character and a replaced field are followed', () => {
  assert.equal(mayFollow(field({ length: 1, max: 1 }), field({ max: 1 }), move()), true);
  assert.equal(mayFollow(field({ length: 2, max: 3 }), field({ max: 3 }), move({ typed: 2 })), false, 'not full yet');
  assert.equal(mayFollow(field({ length: 1, box: true }), field({ box: true }), move()), true);
  assert.equal(mayFollow(field({ length: 1, box: true }), field({ box: true, kind: 'input search' }), move()), false, 'another kind of field');
  assert.equal(mayFollow(field({ length: 4 }), field(), move({ typed: 4, entered: true })), true);
  assert.equal(mayFollow(field({ length: 4 }), field(), move({ typed: 4, handling: true })), true);
  assert.equal(mayFollow(field({ length: 4 }), field(), move({ typed: 4, gone: true, copy: true })), true, 'a copy of it');
  assert.equal(mayFollow(field(), field(), move({ typed: 0, cleared: true, gone: true, copy: true })), true, 'a copy drawn for the clearing key');
  assert.equal(mayFollow(field(), field(), move({ typed: 0, gone: true, copy: true })), false, 'replaced before any input');
  assert.equal(mayFollow(field(), field(), move({ typed: 0, cleared: true, handling: true })), false, 'another field after the clearing key');
  assert.equal(mayFollow(field({ length: 4 }), field(), move({ typed: 4, gone: true })), false, 'another field');
});

test('never between a password field and another kind, nor into what takes no text', () => {
  for (const m of [move({ handling: true }), move({ entered: true })]) {
    assert.equal(mayFollow(field({ length: 1, max: 1 }), field({ password: true }), m), false);
    assert.equal(mayFollow(field({ length: 1, max: 1 }), field({ typable: false }), m), false);
    assert.equal(mayFollow(field({ length: 1, max: 1, password: true }), field({ password: true }), m), true);
    assert.equal(mayFollow(field({ length: 1, max: 1, password: true }), field(), m), false);
  }
});

test('a Backspace that deleted one character is told from a clear', () => {
  for (const [was, now] of [['old', 'ol'], ['old', 'ld'], ['aab', 'ab'], ['7', ''], ['a\u{1f600}', 'a'], ['\u{1f601}\u{1f600}', '\u{1f600}'], ['e\u0301x', 'x']]) assert.equal(oneDeleted(was, now), true, `${was} > ${now}`);
  for (const [was, now] of [['old', 'old'], ['old', 'o'], ['+1 (555) 123', '+1 ('], ['5%', '0%'], ['12', '0'], ['7', '70']]) assert.equal(oneDeleted(was, now), false, `${was} > ${now}`);
});

test('old text that is back beside the new is told from a field that shows the new text its own way', () => {
  // [what the field shows, the text typed, what it held before the clear, what the page put back]
  for (const c of [
    ['15', '5', '1', '1'], ['15', '5', '7', '1'], ['51', '5', '1', '1'], ['oldnew', 'new', 'old', ''], ['olnewd', 'new', 'old', 'old'],
    ['oldne', 'new', 'old', 'old'], ['old', 'new', 'old', 'old'], ['old', '', 'old', 'old'], ['+1 202 555 0123', '2025550123', '+1 ', '+1 '],
  ]) assert.equal(putBack(c[0], c[1], c[2], c[3]), true, JSON.stringify(c));
  for (const c of [
    ['5', '5', '0', '0'], ['50', '50', '0', '0'], ['100.00', '100', '0.00', '0.00'], ['5.00', '5', '0.00', '0.00'], ['12/05', '1205', '__/__', '__/__'], ['$ 5', '5', '$ 7', '$ '],
    ['old', 'old', 'old', ''], ['old new', 'Old New', 'old', ''], ['2020', '20201', '2020', ''], ['', '', 'old', ''], ['', 'new', 'old', ''], ['0', '', '7', '0'], ['something', 'new', 'old', ''],
  ]) assert.equal(putBack(c[0], c[1], c[2], c[3]), false, JSON.stringify(c));
});

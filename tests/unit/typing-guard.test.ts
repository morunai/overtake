// Text that began in one field goes on in another only where the page reacted to the typing.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mayFollow, type FieldFacts, type Move } from '../../extension/src/content/typing-guard.ts';

const field = (more: Partial<FieldFacts> = {}): FieldFacts => ({ text: true, typable: true, kind: 'input text', password: false, identity: 'a', length: 0, max: 0, box: false, ...more });
const move = (more: Partial<Move> = {}): Move => ({ typed: 1, entered: false, handling: false, gone: false, ...more });

test('a focus that moves for no reason of the typing takes no text', () => {
  assert.equal(mayFollow(field({ length: 5 }), field({ identity: 'b' }), move({ typed: 5 })), false);
  // Not even when the page handled something, if nothing was typed there yet (after a clear, say).
  assert.equal(mayFollow(field(), field({ identity: 'b' }), move({ typed: 0, handling: true })), false);
  // One character in a wide field looks nothing like a box for one.
  assert.equal(mayFollow(field({ length: 1 }), field({ identity: 'b' }), move()), false);
});

test('one-time code boxes, Enter, a handler of the character and a replaced field are followed', () => {
  assert.equal(mayFollow(field({ length: 1, max: 1 }), field({ identity: 'b', max: 1 }), move()), true);
  assert.equal(mayFollow(field({ length: 2, max: 3 }), field({ identity: 'b', max: 3 }), move({ typed: 2 })), false, 'not full yet');
  assert.equal(mayFollow(field({ length: 1, box: true }), field({ identity: 'b', box: true }), move()), true);
  assert.equal(mayFollow(field({ length: 1, box: true }), field({ identity: 'b', box: true, kind: 'input search' }), move()), false, 'another kind of field');
  assert.equal(mayFollow(field({ length: 4 }), field({ identity: 'b' }), move({ typed: 4, entered: true })), true);
  assert.equal(mayFollow(field({ length: 4 }), field({ identity: 'b' }), move({ typed: 4, handling: true })), true);
  assert.equal(mayFollow(field({ length: 4 }), field(), move({ typed: 4, gone: true })), true, 'a copy of it');
  assert.equal(mayFollow(field({ length: 4 }), field({ identity: 'b' }), move({ typed: 4, gone: true })), false, 'another field');
});

test('never into a password field from another kind, nor into what takes no text', () => {
  for (const m of [move({ handling: true }), move({ entered: true })]) {
    assert.equal(mayFollow(field({ length: 1, max: 1 }), field({ password: true }), m), false);
    assert.equal(mayFollow(field({ length: 1, max: 1 }), field({ typable: false }), m), false);
    assert.equal(mayFollow(field({ length: 1, max: 1, password: true }), field({ password: true }), m), true);
  }
});

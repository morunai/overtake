import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interruptedText, stateText, cleanLook } from '../../mcp/popups.ts';
import { ErrorCode } from '../../shared/protocol.ts';
import { isHardStop } from '../../mcp/engine.ts';

const same = (u: string) => u;

test('an interrupted wait names the popup, and a script may catch it', () => {
  const text = interruptedText({ name: 'Say "yes"', text: '', buttons: ['OK "now"', 'No'] }, false);
  assert.match(text, /^"Say \\"yes\\"" opened over the page\. Buttons: "OK \\"now\\"", "No"\. Nothing was clicked/);
  assert.match(interruptedText({ name: '', text: '', buttons: [] }, true), /^A popup opened over the page\. Nothing was clicked.*do not navigate again/);
  assert.equal(isHardStop(ErrorCode.INTERRUPTED), false);
});

test('the state after a timeout: page text last and quoted, and an unanswered look says so', () => {
  const look = { url: 'https://a.test/', tail: 'the "end"', watched: 9000, popup: { name: 'Offer', text: 'Half off', buttons: ['Buy'] } };
  assert.equal(stateText(look, [], false, same), 'Over the page: "Offer". Buttons: "Buy". It says: "Half off". The page had not changed for 9 s. URL: https://a.test/ Page text ends: "the \\"end\\""');
  assert.match(stateText({ ...look, changed: 300 }, [], false, same), /The page was still changing\./);
  assert.match(stateText({ ...look, changed: 5000 }, [], true, same), /The page was still changing\./);
  assert.match(stateText(undefined, [], false, same), /did not answer/);
});

test('a look is checked again outside the page: types, lengths and hidden characters', () => {
  const long = 'x'.repeat(1_000_000);
  const r = cleanLook({ url: long, tail: long, again: 1e9, changed: 'soon', popup: { name: `a\u202eb\u200bc\u0007`, text: long, buttons: Array(1000).fill(long) }, frame: { phase: 'watch', at: [1, 'x'], view: [0, 0, 1, 1] } })!;
  assert.ok(JSON.stringify(r).length < 3000);
  assert.equal(r.popup!.name, 'a b c ');
  assert.equal(r.popup!.buttons.length, 5);
  assert.deepEqual([r.again, r.changed, r.frame], [1000, undefined, undefined]);
  assert.equal(cleanLook('text'), undefined);
  assert.deepEqual(cleanLook({ popup: { name: 1, buttons: 'no' } })!.popup, { name: '', text: '', buttons: [] });
});

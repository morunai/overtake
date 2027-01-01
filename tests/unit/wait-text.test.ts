import { test } from 'node:test';
import assert from 'node:assert/strict';
import { interruptedText, stateText } from '../../mcp/popups.ts';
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

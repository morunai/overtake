import { test } from 'node:test';
import assert from 'node:assert/strict';
import { badSelector } from '../../mcp/engine.ts';

test('an invalid selector error lists the target syntaxes and points out Playwright mix-ups', () => {
  const plain = badSelector('button[').message;
  assert.match(plain, /^Invalid selector button\[\./);
  assert.match(plain, /"@12"/);
  assert.match(plain, /"text=Sign in"/);
  assert.match(plain, /"xpath=/);
  assert.match(plain, /"x,y"/);
  assert.doesNotMatch(plain, /Hint:/);
  assert.match(badSelector('.buy, .add >> nth=1').message, /Hint: chains \(>>\) and nth= are Playwright syntax/);
  assert.match(badSelector('button:has-text("Buy")').message, /Hint: :has-text\(\)/);
  assert.match(badSelector('//button[2]').message, /Hint: an XPath needs the xpath= prefix/);
  assert.equal((badSelector('x[') as Error & { code: string }).code, 'BAD_REQUEST');
});

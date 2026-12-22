import { test } from 'node:test';
import assert from 'node:assert/strict';
import { capResult, MAX_RESULT_BYTES, type Content, type ToolResult } from '../../mcp/result-size.ts';

const text = (t: string): Content => ({ type: 'text', text: t });
const textOf = (r: ToolResult, i = 0) => (r.content[i] as { text: string }).text;

test('a result that fits is returned as it is, up to the limit in serialized bytes', () => {
  const room = MAX_RESULT_BYTES - Buffer.byteLength(JSON.stringify([text('')]));
  const fits: ToolResult = { content: [text('x'.repeat(room))] };
  assert.equal(capResult(fits), fits);
  assert.equal(capResult({ content: [text('x'.repeat(room + 1))] }).isError, true);
  const image: ToolResult = { content: [{ type: 'image', data: 'A'.repeat(6_000_000), mimeType: 'image/png' }, text('{"scale":1}')] };
  assert.equal(capResult(image), image, 'the largest inline screenshot');
});

test('what counts is the size in the message: escapes, UTF-8 and image data', () => {
  const cases: [string, Content][] = [
    ['quotes', text('"'.repeat(5_000_000))],
    ['control characters', text('\u0001'.repeat(2_000_000))],
    ['three-byte characters', text('\u6f22'.repeat(3_000_000))],
    ['lone surrogates', text('\ud800'.repeat(2_000_000))],
    ['an image', { type: 'image', data: 'A'.repeat(9_000_000), mimeType: 'image/png' }],
  ];
  for (const [name, part] of cases) {
    const r = capResult({ content: [part] });
    assert.equal(r.isError, true, name);
    assert.equal(r.content.length, 1, name);
    assert.match(textOf(r), /^RESULT_TOO_LARGE: The call ran.* may already have taken effect: check that before you repeat it/, name);
  }
});

test('an action keeps its receipt when only the snapshot is too large', () => {
  const r = capResult({ content: [text('{"ok":true}'), text('x'.repeat(9_000_000))] });
  assert.equal(r.isError, undefined);
  assert.equal(textOf(r), '{"ok":true}');
  assert.match(textOf(r, 1), /^RESULT_TOO_LARGE: .*do not repeat it/);
  // Without room for the receipt itself it is an error, whatever comes after it.
  assert.equal(capResult({ content: [text('x'.repeat(9_000_000)), text('snapshot')] }).isError, true);
});

test('an error keeps its code and the start of its message', () => {
  const r = capResult({ isError: true, content: [text(`USER_IN_CONTROL: The human took over. ${'x'.repeat(9_000_000)}`)] });
  assert.equal(r.isError, true);
  assert.match(textOf(r), /^USER_IN_CONTROL: The human took over\. x+\.\.\. \(cut: the error was 9\.0 MB/);
  assert.ok(textOf(r).length < 5000);
});

test('an error whose first part is short or an image keeps its whole message', () => {
  const image: Content = { type: 'image', data: 'A'.repeat(9_000_000), mimeType: 'image/png' };
  for (const content of [[text('TIMEOUT: No answer.'), image], [image, text('TIMEOUT: No answer.')]]) {
    assert.match(textOf(capResult({ isError: true, content })), /^TIMEOUT: No answer\. \(cut: the error was 9\.0 MB/);
  }
});

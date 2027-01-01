import { test } from 'node:test';
import assert from 'node:assert/strict';
import { attachImages, readEmulation, readScreenshot, RunImages } from '../../mcp/run-images.ts';
import { capResult, contentBytes, MAX_RESULT_BYTES, type ToolResult } from '../../mcp/result-size.ts';

const shot = (chars: number, savedTo?: string): any => ({ data: 'A'.repeat(chars), mimeType: 'image/png', scale: 1, savedTo });
const receipt = (extra = 0): ToolResult => ({ content: [{ type: 'text', text: JSON.stringify({ ok: true, result: 'x'.repeat(extra) }) }] });
const kinds = (r: ToolResult) => r.content.map((c) => c.type).join(' ');
const parsed = (r: ToolResult) => JSON.parse((r.content[0] as { text: string }).text);

test('images follow the receipt with a label each; without any the result is as before', () => {
  const plain = receipt();
  assert.equal(attachImages(plain, new RunImages()), plain);
  const run = new RunImages();
  run.add(3, readScreenshot({ target: '#hero' }), shot(100));
  const r = attachImages(receipt(), run);
  assert.equal(kinds(r), 'text text image');
  assert.equal((r.content[1] as { text: string }).text, 'Step 3: screenshot of #hero, scale 1.');
  assert.equal(parsed(r).imagesLeftOut, undefined);
});

test('the receipt stays whole and names the images left out', () => {
  const many = new RunImages();
  for (let i = 1; i <= 30; i++) many.add(i, readScreenshot({}), shot(100, i === 7 ? '/x/7.png' : undefined));
  const r = attachImages(receipt(), many);
  assert.equal(r.content.filter((c) => c.type === 'image').length, 6);
  const out = parsed(r).imagesLeftOut;
  assert.equal(out[0], 'step 7: a run returns at most 6 images (saved to /x/7.png)');
  assert.match(out[1], /^step 8: .*not saved: pass path/);
  assert.equal(out.length, 11);
  assert.equal(out.at(-1), 'and 14 more');

  // Two images of 3 MB fit; beside a receipt of 4 MB only one does, beside one of 7 MB none.
  for (const [extra, images] of [[0, 2], [4e6, 1], [7e6, 0]]) {
    const run = new RunImages();
    for (const step of [1, 2, 3]) run.add(step, readScreenshot({}), shot(3e6));
    const full = attachImages(receipt(extra), run);
    assert.ok(contentBytes(full.content) <= MAX_RESULT_BYTES);
    assert.equal(capResult(full), full);
    assert.equal(full.content.filter((c) => c.type === 'image').length, images);
    assert.equal(parsed(full).imagesLeftOut.length, 3 - images);
  }
});

test('the options of a script are checked as strictly as those of the tools', () => {
  assert.deepEqual(readScreenshot(undefined), { fullPage: false, format: 'png', includeOverlay: false, hiDpi: false, inline: true });
  assert.equal(readScreenshot({ path: '/x.png' }).inline, false);
  assert.equal(readScreenshot({ path: '/x.png', inline: true }).inline, true);
  for (const bad of [5, 'x', [], { fullpage: true }, { tabId: 9 }, { target: '' }, { target: 5 }, { quality: 0 }, { format: 'gif' }, { path: 5 }, { overwrite: 'yes' }]) {
    assert.throws(() => readScreenshot(bad), (e: Error & { code?: string }) => e.code === 'BAD_REQUEST' && /^screenshot\(\) takes the options of browser_screenshot/.test(e.message), JSON.stringify(bad));
  }
  assert.deepEqual(readEmulation({ width: 390, height: 844 }), { width: 390, height: 844 });
  for (const bad of [undefined, null, { width: '390' }, { widht: 390 }, { tabId: 9 }, { colorScheme: 'blue' }]) {
    assert.throws(() => readEmulation(bad), (e: Error & { code?: string }) => e.code === 'BAD_REQUEST', JSON.stringify(bad));
  }
});

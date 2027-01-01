import { test } from 'node:test';
import assert from 'node:assert/strict';
import { smallerCopy, unsentReply } from '../../extension/src/background/reply-size.ts';

test('a reply Chrome refuses is answered with a short error', () => {
  const big = unsentReply(7, new Error('Message exceeded maximum allowed size of 64MiB.')) as { id: number; ok: boolean; error: { code: string; message: string } };
  assert.deepEqual([big.id, big.ok, big.error.code], [7, false, 'RESULT_TOO_LARGE']);
  assert.match(big.error.message, /^The command ran/);
  const other = unsentReply(8, new Error(`Could not serialize message. ${'x'.repeat(5000)}`)) as typeof big;
  assert.equal(other.error.code, 'INTERNAL');
  assert.ok(other.error.message.length < 300);
});

test('a smaller copy is at CSS scale, or a half or a quarter of it, and never larger than the image', async () => {
  const image = 'A'.repeat(4000);
  const tries: number[] = [];
  /** A copy whose size goes with its area. */
  const scaled = async (f: number) => { tries.push(f); return 'B'.repeat(Math.ceil(4000 * f * f)); };
  assert.deepEqual((await smallerCopy(image, 1500, 2, scaled))?.factor, 0.5);
  assert.deepEqual((await smallerCopy(image, 300, 2, scaled))?.factor, 0.25);
  assert.deepEqual((await smallerCopy(image, 100, 1, scaled)), null);
  assert.deepEqual(tries, [0.5, 0.5, 0.25, 1, 0.5, 0.25]);
  tries.length = 0;
  await smallerCopy(image, 2000, 0.8, scaled);
  assert.equal(tries[0], 1);
  tries.length = 0;
  assert.equal(await smallerCopy(image, 3000, 2, scaled), null, 'it fits');
  assert.equal(await smallerCopy('A'.repeat(62 << 20), 4_500_000, 2, scaled), null, 'no room for both in one message');
  assert.deepEqual(tries, []);
});

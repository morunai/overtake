import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scaledSize } from '../../extension/src/background/scaled-size.ts';

test('a screenshot scaled to CSS pixels takes the size the page gives its view', () => {
  // 80% browser zoom: 1236 x 719 device pixels are 1545 x 898.75 CSS pixels, a view of 1545 x 898.
  assert.deepEqual(scaledSize(1236, 719, 1.25, { width: 1545, height: 898 }), { width: 1545, height: 898 });
  // A fraction above one half rounds down to the view too.
  assert.deepEqual(scaledSize(1280, 723, 1.25, { width: 1600, height: 903 }), { width: 1600, height: 903 });
});

test('without the view size, or one more than a pixel off, the scaled size is rounded', () => {
  assert.deepEqual(scaledSize(1236, 719, 1.25), { width: 1545, height: 899 });
  assert.deepEqual(scaledSize(1236, 719, 1.25, { width: 1500, height: 898 }), { width: 1545, height: 898 });
  assert.deepEqual(scaledSize(1, 1, 0.1), { width: 1, height: 1 });
});

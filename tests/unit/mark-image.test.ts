// The mark a report note draws on a screenshot: where the box, the dimming and the text go.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { drawMark, readMark, type Mark } from '../../extension/src/background/mark-image.ts';

type Rect = [number, number, number, number];
/** What drawMark drew on an image: its rounded boxes in order (frame of the dimming, frame, panel, bar) and its texts. */
function draw(w: number, h: number, mark: Partial<Mark>) {
  const boxes: Rect[] = [], texts: { text: string; x: number; y: number }[] = [], fills: (string | undefined)[] = [];
  const ctx: any = {
    measureText: (t: string) => ({ width: t.length * 8 }), beginPath() {}, rect() {}, stroke() {}, fill: (rule?: string) => { fills.push(rule); },
    roundRect: (...r: [number, number, number, number, number]) => { boxes.push(r.slice(0, 4) as Rect); }, fillText: (text: string, x: number, y: number) => { texts.push({ text, x, y }); },
  };
  drawMark(ctx, w, h, { x: 100, y: 100, w: 200, h: 40, scale: 1, text: 'Still disabled', ...mark });
  return { frame: boxes[1], panel: boxes[2], texts, dimmed: fills[0], all: texts.map((t) => t.text).join('\n') };
}
const inside = ([x, y, w, h]: Rect, W: number, H: number) => x >= 0 && y >= 0 && x + w <= W && y + h <= H;
const apart = (a: Rect, b: Rect) => a[1] + a[3] <= b[1] || b[1] + b[3] <= a[1];

test('the box is around the element, in the pixels of the image, and the rest is dimmed', () => {
  assert.deepEqual(draw(1280, 720, {}).frame, [94, 94, 212, 52]);
  assert.equal(draw(1280, 720, {}).dimmed, 'evenodd', 'everything but the box');
  assert.deepEqual(draw(2560, 1440, { scale: 2 }).frame, [188, 188, 424, 104], 'an image of twice the density');
});

test('the text is beside the box, inside the picture, and does not cover the element', () => {
  for (const at of [{}, { y: 670 }, { x: 1200, w: 80 }, { x: 0, y: 0, w: 1280, h: 60 }, { x: 1270, y: 700, w: 100, h: 60 }]) {
    const d = draw(1280, 720, at);
    assert.ok(inside(d.frame, 1280, 720) && inside(d.panel, 1280, 720), JSON.stringify([at, d]));
    assert.ok(apart(d.frame, d.panel), JSON.stringify([at, d]));
    assert.equal(d.all, 'Still disabled');
  }
  const tall = draw(1280, 720, { x: 0, y: 0, w: 1280, h: 720 });
  assert.ok(inside(tall.panel, 1280, 720), 'an element as tall as the view: inside it');
  assert.ok(inside(draw(390, 844, { text: 'word '.repeat(20) }).panel, 390, 844), 'a phone');
});

test('a long text is wrapped and cut after four lines, also without spaces', () => {
  for (const text of ['one two three '.repeat(40), 'x'.repeat(600), '\u30ab\u30fc\u30c8'.repeat(200)]) {
    const d = draw(1280, 720, { text });
    assert.equal(d.texts.length, 4);
    assert.match(d.texts[3].text, /\.\.\.$/);
    assert.ok(d.texts.every((t) => t.text.length * 8 <= 380), d.all);
  }
  assert.equal(draw(1280, 720, { text: ' two\nlines ' }).all, 'two\nlines'.replace('\n', ' '));
  assert.equal(draw(1280, 720, { text: '  ' }).panel, undefined, 'no text: only the box');
});

test('a mark that is not one is left out', () => {
  const m = { x: 1, y: 2, w: 3, h: 4, scale: 1, text: 'a' };
  assert.deepEqual(readMark({ ...m, more: 1 }), m);
  for (const bad of [undefined, null, 'x', {}, { ...m, x: '1' }, { ...m, w: 0 }, { ...m, scale: NaN }, { ...m, text: 1 }]) assert.equal(readMark(bad), undefined, JSON.stringify(bad));
});

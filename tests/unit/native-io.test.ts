import { test } from 'node:test';
import assert from 'node:assert/strict';
import { NativeReader, encodeNative } from '../../bridge/native-io.ts';

const messages = [{ n: 1 }, { text: 'caf\u00e9 \u65e5\u672c \u{1f98a}' }, { n: 3 }];
const malformed = Buffer.from('\x05\0\0\0{oops');
const empty = Buffer.alloc(4);
const stream = Buffer.concat([encodeNative(messages[0]), malformed, empty, encodeNative(messages[1]), encodeNative(messages[2])]);

function reader() {
  const got: unknown[] = [];
  return { got, reader: new NativeReader((m) => got.push(m)) };
}

test('frames are read whole wherever the stream is split, and malformed ones skipped', () => {
  for (let at = 0; at <= stream.length; at++) {
    const r = reader();
    r.reader.push(stream.subarray(0, at));
    // This chunk also starts the next frame, which the last one ends.
    r.reader.push(Buffer.concat([stream.subarray(at), stream.subarray(0, at)]));
    r.reader.push(stream.subarray(at));
    assert.deepEqual(r.got, [...messages, ...messages], `split at byte ${at}`);
  }
  const r = reader();
  for (const byte of stream) r.reader.push(Buffer.of(byte));
  assert.deepEqual(r.got, messages, 'byte by byte');
});

test('a frame is handed over as soon as its last byte is here', () => {
  const r = reader();
  const frame = encodeNative(messages[1]);
  r.reader.push(frame.subarray(0, -1));
  assert.deepEqual(r.got, []);
  r.reader.push(frame.subarray(-1));
  assert.deepEqual(r.got, [messages[1]]);
});

test('a handler that throws does not lose the frames after it', () => {
  const got: unknown[] = [];
  const throwing = new NativeReader((m) => {
    got.push(m);
    if (got.length === 1) throw new Error('handler failed');
  });
  throwing.push(stream);
  assert.deepEqual(got, messages);
});

test('a large frame is copied once, not again for every chunk', (t) => {
  const r = reader();
  const big = { text: 'x'.repeat(4 << 20) };
  const frame = encodeNative(big);
  const concat = Buffer.concat;
  let copied = 0;
  const spy = t.mock.method(Buffer, 'concat', (list: Uint8Array[], length?: number) => {
    const out = concat(list, length);
    copied += out.length;
    return out;
  });
  for (let at = 0; at < frame.length; at += 65536) r.reader.push(frame.subarray(at, at + 65536));
  spy.mock.restore();
  assert.ok((r.got[0] as typeof big)?.text === big.text, 'the message arrives unchanged');
  assert.ok(copied < 2 * frame.length, `copied ${copied} bytes for a frame of ${frame.length}`);
});

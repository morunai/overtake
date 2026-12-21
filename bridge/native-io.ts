// Chrome native messaging framing: 32-bit native-endian (little-endian on
// supported Macs) length prefix followed by UTF-8 JSON.

import type { Writable } from 'node:stream';

export class NativeReader {
  /** Bytes not read yet, in the chunks they came in: joined once a whole message is here. */
  #chunks: Buffer[] = [];
  #size = 0;
  /** Bytes needed before anything can be read: the length prefix, then the whole frame. */
  #need = 4;
  #onMessage: (msg: unknown) => void;
  constructor(onMessage: (msg: unknown) => void) {
    this.#onMessage = onMessage;
  }
  push(chunk: Buffer) {
    this.#chunks.push(chunk);
    this.#size += chunk.length;
    if (this.#size < this.#need) return;
    let buf = this.#chunks.length === 1 ? chunk : Buffer.concat(this.#chunks, this.#size);
    this.#chunks = []; // joined: free them before the message is handled
    this.#need = 4;
    while (buf.length >= 4) {
      const end = 4 + buf.readUInt32LE(0);
      if (buf.length < end) {
        this.#need = end;
        break;
      }
      const body = buf.subarray(4, end).toString('utf8');
      buf = buf.subarray(end);
      try {
        this.#onMessage(JSON.parse(body));
      } catch {
        /* malformed frame from Chrome is ignored */
      }
    }
    // Copied (at most about a chunk), or the rest would keep the whole message before it in memory.
    this.#chunks = buf.length ? [Buffer.from(buf)] : [];
    this.#size = buf.length;
  }
}

export function encodeNative(msg: unknown): Buffer {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const head = Buffer.alloc(4);
  head.writeUInt32LE(body.length, 0);
  return Buffer.concat([head, body]);
}

export function writeNative(out: Writable, msg: unknown) {
  out.write(encodeNative(msg));
}

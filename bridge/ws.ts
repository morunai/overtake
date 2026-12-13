// A minimal WebSocket (RFC 6455) codec for the remote handoff listener and its tests.
// Only what the handoff page needs: unfragmented text and binary messages, ping, pong and
// close. Kept dependency-free like the rest of the broker.

import { createHash, randomBytes } from 'node:crypto';

const GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11';

export const OP = { text: 0x1, binary: 0x2, close: 0x8, ping: 0x9, pong: 0xa } as const;

export function acceptKey(key: string): string {
  return createHash('sha1').update(key + GUID).digest('base64');
}

/** Encode one unfragmented frame. Clients must mask; servers must not. */
export function encodeFrame(opcode: number, payload: Buffer | string, mask = false): Buffer {
  const data = typeof payload === 'string' ? Buffer.from(payload) : payload;
  const len = data.length;
  const head = len < 126 ? 2 : len < 65536 ? 4 : 10;
  const out = Buffer.alloc(head + (mask ? 4 : 0) + len);
  out[0] = 0x80 | opcode;
  if (len < 126) out[1] = len;
  else if (len < 65536) {
    out[1] = 126;
    out.writeUInt16BE(len, 2);
  } else {
    out[1] = 127;
    out.writeBigUInt64BE(BigInt(len), 2);
  }
  if (!mask) {
    data.copy(out, head);
    return out;
  }
  out[1] |= 0x80;
  const key = randomBytes(4);
  key.copy(out, head);
  for (let i = 0; i < len; i++) out[head + 4 + i] = data[i] ^ key[i & 3];
  return out;
}

export interface Frame { opcode: number; payload: Buffer }

/** Reads frames from a byte stream. Throws on anything outside the subset above. */
export class FrameReader {
  #buf: Buffer = Buffer.alloc(0);
  #maxPayload: number;
  #requireMask: boolean;

  constructor({ maxPayload, requireMask }: { maxPayload: number; requireMask: boolean }) {
    this.#maxPayload = maxPayload;
    this.#requireMask = requireMask;
  }

  push(chunk: Buffer): Frame[] {
    this.#buf = this.#buf.length ? Buffer.concat([this.#buf, chunk]) : chunk;
    const frames: Frame[] = [];
    for (;;) {
      const b = this.#buf;
      if (b.length < 2) break;
      const fin = (b[0] & 0x80) !== 0;
      const opcode = b[0] & 0x0f;
      if (b[0] & 0x70) throw new Error('reserved bits set');
      if (!fin || opcode === 0) throw new Error('fragmented messages are not supported');
      const masked = (b[1] & 0x80) !== 0;
      if (masked !== this.#requireMask) throw new Error(this.#requireMask ? 'client frames must be masked' : 'server frames must not be masked');
      let len = b[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (b.length < 4) break;
        len = b.readUInt16BE(2);
        off = 4;
      } else if (len === 127) {
        if (b.length < 10) break;
        const big = b.readBigUInt64BE(2);
        if (big > BigInt(this.#maxPayload)) throw new Error('frame too large');
        len = Number(big);
        off = 10;
      }
      if (len > this.#maxPayload) throw new Error('frame too large');
      const keyLen = masked ? 4 : 0;
      if (b.length < off + keyLen + len) break;
      const payload = Buffer.from(b.subarray(off + keyLen, off + keyLen + len));
      if (masked) {
        const key = b.subarray(off, off + 4);
        for (let i = 0; i < len; i++) payload[i] ^= key[i & 3];
      }
      this.#buf = b.subarray(off + keyLen + len);
      frames.push({ opcode, payload });
    }
    return frames;
  }
}

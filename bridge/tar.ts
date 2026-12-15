// A small ustar reader and writer for release tarballs (docs/auto-update.md). The writer is used
// by scripts/build-release.mjs; the reader by the broker's updater, only on a tarball whose
// attestation has already been verified. The reader still accepts nothing but plain files and
// directories with short, relative, ASCII paths, so even a bad archive cannot write outside the
// folder it is unpacked into.

import { gunzip, gunzipSync, gzipSync } from 'node:zlib';
import { promisify } from 'node:util';

const gunzipAsync = promisify(gunzip);

const BLOCK = 512;
const MAX_ENTRIES = 4000;
const MAX_TOTAL = 256 * 1024 * 1024;
const SAFE_PATH = /^[A-Za-z0-9._-]+(\/[A-Za-z0-9._-]+)*$/;

export class TarError extends Error {}

/** A path inside a release: relative, no "." or ".." segments, a restricted character set. */
export function safeRelativePath(p: string): boolean {
  return p.length > 0 && p.length <= 240 && SAFE_PATH.test(p) && !p.split('/').some((s) => s === '.' || s === '..');
}

function octal(buf: Buffer, off: number, len: number, value: number) {
  buf.write(value.toString(8).padStart(len - 1, '0') + '\0', off, len, 'ascii');
}

function header(path: string, size: number, mode: number, type: '0' | '5', mtime: number): Buffer {
  const h = Buffer.alloc(BLOCK);
  let name = path;
  let prefix = '';
  if (Buffer.byteLength(path) > 100) {
    // Split at a slash so that the name part fits in 100 bytes and the prefix in 155.
    let at = -1;
    for (let i = path.indexOf('/'); i >= 0; i = path.indexOf('/', i + 1)) {
      if (path.length - i - 1 <= 100 && i <= 155) { at = i; break; }
    }
    if (at < 0) throw new TarError(`path too long for ustar: ${path}`);
    prefix = path.slice(0, at);
    name = path.slice(at + 1);
  }
  h.write(name, 0, 100, 'ascii');
  octal(h, 100, 8, mode);
  octal(h, 108, 8, 0);
  octal(h, 116, 8, 0);
  octal(h, 124, 12, size);
  octal(h, 136, 12, mtime);
  h.fill(0x20, 148, 156); // checksum field counts as spaces while summing
  h.write(type, 156, 1, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  h.write(prefix, 345, 155, 'ascii');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return h;
}

/** A gzipped ustar archive of these files, in path order, with a fixed mtime (reproducible). */
export function writeTarGz(files: Map<string, Buffer>, mtime = 0): Buffer {
  const parts: Buffer[] = [];
  const dirs = new Set<string>();
  for (const path of [...files.keys()].sort()) {
    if (!safeRelativePath(path)) throw new TarError(`unsafe path: ${path}`);
    const segs = path.split('/');
    for (let i = 1; i < segs.length; i++) {
      const d = segs.slice(0, i).join('/');
      if (!dirs.has(d)) {
        dirs.add(d);
        parts.push(header(d + '/', 0, 0o755, '5', mtime));
      }
    }
    const data = files.get(path)!;
    parts.push(header(path, data.length, 0o644, '0', mtime), data);
    const pad = (BLOCK - (data.length % BLOCK)) % BLOCK;
    if (pad) parts.push(Buffer.alloc(pad));
  }
  parts.push(Buffer.alloc(BLOCK * 2));
  return gzipSync(Buffer.concat(parts), { level: 9 });
}

function readString(buf: Buffer, off: number, len: number): string {
  const end = buf.indexOf(0, off);
  return buf.toString('ascii', off, end >= 0 && end < off + len ? end : off + len);
}

function readOctal(buf: Buffer, off: number, len: number): number {
  const s = readString(buf, off, len).trim();
  if (!/^[0-7]+$/.test(s)) throw new TarError('bad number in tar header');
  return parseInt(s, 8);
}

/** The regular files of a gzipped ustar archive. Anything else (links, devices, pax or GNU
 *  extension headers, unsafe or duplicate paths, a bad checksum) rejects the whole archive. */
export function readTarGz(gz: Buffer, maxTotal = MAX_TOTAL): Map<string, Buffer> {
  let tar: Buffer;
  try {
    tar = gunzipSync(gz, { maxOutputLength: maxTotal + 1024 * 1024 });
  } catch (e) {
    throw new TarError(`not a gzip archive or too large: ${(e as Error).message}`);
  }
  return parseTar(tar, maxTotal);
}

/** readTarGz with the inflating done on the thread pool, so the broker's event loop (and its
 *  agents) never waits on it. */
export async function readTarGzAsync(gz: Buffer, maxTotal = MAX_TOTAL): Promise<Map<string, Buffer>> {
  let tar: Buffer;
  try {
    tar = await gunzipAsync(gz, { maxOutputLength: maxTotal + 1024 * 1024 });
  } catch (e) {
    throw new TarError(`not a gzip archive or too large: ${(e as Error).message}`);
  }
  return parseTar(tar, maxTotal);
}

function parseTar(tar: Buffer, maxTotal: number): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  let off = 0;
  let total = 0;
  let count = 0;
  while (off + BLOCK <= tar.length) {
    const h = tar.subarray(off, off + BLOCK);
    if (h.every((b) => b === 0)) return files;
    if (++count > MAX_ENTRIES) throw new TarError('too many entries');
    let sum = 0;
    for (let i = 0; i < BLOCK; i++) sum += i >= 148 && i < 156 ? 0x20 : h[i];
    if (sum !== readOctal(h, 148, 8)) throw new TarError('bad tar header checksum');
    if (readString(h, 257, 6) !== 'ustar') throw new TarError('not a ustar archive');
    const prefix = readString(h, 345, 155);
    const name = readString(h, 0, 100);
    const full = prefix ? `${prefix}/${name}` : name;
    const type = String.fromCharCode(h[156] || 0x30);
    const size = readOctal(h, 124, 12);
    off += BLOCK;
    if (type === '5') {
      const dir = full.replace(/\/$/, '');
      if (!safeRelativePath(dir) || size !== 0) throw new TarError(`unsafe directory entry: ${JSON.stringify(full)}`);
      continue;
    }
    if (type !== '0') throw new TarError(`unsupported entry type ${JSON.stringify(type)} for ${JSON.stringify(full)}`);
    if (!safeRelativePath(full)) throw new TarError(`unsafe path: ${JSON.stringify(full)}`);
    if (files.has(full)) throw new TarError(`duplicate path: ${full}`);
    total += size;
    if (total > maxTotal) throw new TarError('archive too large');
    if (off + size > tar.length) throw new TarError('truncated archive');
    files.set(full, Buffer.from(tar.subarray(off, off + size)));
    off += Math.ceil(size / BLOCK) * BLOCK;
  }
  throw new TarError('archive has no end marker');
}

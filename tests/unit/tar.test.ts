// The release archive format (bridge/tar.ts): what the writer produces, the reader returns, and
// what the reader refuses even though it only ever sees verified tarballs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { gzipSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTarGz, writeTarGz, safeRelativePath } from '../../bridge/tar.ts';

const files = new Map<string, Buffer>([
  ['broker.mjs', Buffer.from('console.log(1)\n')],
  ['extension/icons/icon16.png', Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 1, 2, 3])],
  ['mcp/server.mjs', Buffer.alloc(1300, 'a')],
  [`deep/${'d'.repeat(90)}/${'f'.repeat(60)}.js`, Buffer.from('long path\n')],
]);

test('what the writer packs, the reader returns, and the system tar agrees', () => {
  const gz = writeTarGz(files);
  assert.deepEqual(readTarGz(gz), files);
  assert.deepEqual(writeTarGz(files), gz, 'reproducible');
  const dir = mkdtempSync(join(tmpdir(), 'overtake-tar-'));
  try {
    writeFileSync(join(dir, 'a.tar.gz'), gz);
    execFileSync('tar', ['xzf', 'a.tar.gz'], { cwd: dir });
    for (const [p, data] of files) assert.deepEqual(readFileSync(join(dir, p)), data, p);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

/** One raw ustar header with a valid checksum. */
function entry(name: string, type: string, body = Buffer.alloc(0), linkname = '') {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, 'ascii');
  h.write('0000644\0', 100, 8, 'ascii');
  h.write('0000000\0', 108, 8, 'ascii');
  h.write('0000000\0', 116, 8, 'ascii');
  h.write(body.length.toString(8).padStart(11, '0') + '\0', 124, 12, 'ascii');
  h.write('00000000000\0', 136, 12, 'ascii');
  h.fill(0x20, 148, 156);
  h.write(type, 156, 1, 'ascii');
  h.write(linkname, 157, 100, 'ascii');
  h.write('ustar\0', 257, 6, 'ascii');
  h.write('00', 263, 2, 'ascii');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  const pad = Buffer.alloc((512 - (body.length % 512)) % 512);
  return Buffer.concat([h, body, pad]);
}
const archive = (...entries: Buffer[]) => gzipSync(Buffer.concat([...entries, Buffer.alloc(1024)]));

test('links, devices, extension headers and paths that leave the folder are refused', () => {
  const x = Buffer.from('x');
  for (const [label, tar] of [
    ['symlink', archive(entry('extension/link', '2', Buffer.alloc(0), '/etc/passwd'))],
    ['hard link', archive(entry('extension/link', '1', Buffer.alloc(0), 'broker.mjs'))],
    ['device', archive(entry('dev', '3'))],
    ['fifo', archive(entry('fifo', '6'))],
    ['pax header', archive(entry('PaxHeader', 'x', Buffer.from('30 path=../../evil\n')), entry('ok', '0', x))],
    ['GNU long name', archive(entry('././@LongLink', 'L', Buffer.from('../../evil\0')), entry('ok', '0', x))],
    ['parent path', archive(entry('../evil.js', '0', x))],
    ['nested parent path', archive(entry('extension/../../evil.js', '0', x))],
    ['absolute path', archive(entry('/tmp/evil.js', '0', x))],
    ['dot segment', archive(entry('./broker.mjs', '0', x))],
    ['backslash', archive(entry('extension\\..\\evil.js', '0', x))],
    ['duplicate', archive(entry('a.js', '0', x), entry('a.js', '0', x))],
  ] as const) {
    assert.throws(() => readTarGz(tar), { name: 'Error' }, label);
  }
  assert.deepEqual([...readTarGz(archive(entry('ok/a.js', '0', x))).keys()], ['ok/a.js'], 'a plain file is fine');
});

test('a corrupted header, a truncated archive and an archive that inflates past the limit are refused', () => {
  const good = Buffer.concat([entry('a.js', '0', Buffer.alloc(600, 'z'))]);
  const bad = Buffer.from(good);
  bad[10] ^= 1;
  assert.throws(() => readTarGz(gzipSync(Buffer.concat([bad, Buffer.alloc(1024)]))), /checksum/);
  assert.throws(() => readTarGz(gzipSync(good.subarray(0, 700))), /truncated|end marker/);
  assert.throws(() => readTarGz(Buffer.from('not gzip')), /gzip/);
  const big = gzipSync(Buffer.concat([entry('big.bin', '0', Buffer.alloc(3 * 1024 * 1024)), Buffer.alloc(1024)]));
  assert.throws(() => readTarGz(big, 1024 * 1024), /too large/);
});

test('safe paths are relative, plain and short', () => {
  for (const p of ['broker.mjs', 'extension/icons/icon16.png', 'a-b_c.d/e']) assert.ok(safeRelativePath(p), p);
  for (const p of ['', '/abs', 'a/../b', '..', '.', 'a//b', 'a/', 'sp ace', 'ü.js', 'a\\b', 'x'.repeat(241)]) assert.ok(!safeRelativePath(p), p);
});

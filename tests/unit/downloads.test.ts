// Which download an action started (DownloadLog), names and the removal of an original.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DownloadLog, safeName, saveDownload, type DownloadItem } from '../../mcp/downloads.ts';

const T = Date.parse('2026-12-29T10:00:00Z');
const item = (downloadId: number, url: string, after: number, more: Partial<DownloadItem> = {}): DownloadItem =>
  ({ downloadId, url, filename: `/d/${downloadId}`, state: 'complete', startTime: new Date(T + after).toISOString(), bytesReceived: 1, totalBytes: 1, ...more });

test('reports of one address are tied in order, and only when their numbers agree', () => {
  const log = new DownloadLog();
  log.add({ tabId: 1, spaceId: 9, url: 'u', at: T, guid: 'a' });
  log.add({ tabId: 2, spaceId: 9, url: 'u', at: T + 50, guid: 'b' });
  log.add({ tabId: 2, spaceId: 9, url: 'u', at: T + 50, guid: 'b' }); // told twice
  log.tie(9, [item(5, 'u', 0)]);
  assert.equal(log.agentStarted(5), false, 'one item for two reports: not known whose');
  const items = [item(6, 'u', 48), item(5, 'u', 0), item(7, 'other', 0)];
  log.tie(9, items);
  assert.deepEqual([log.by(1, { at: T }, items).started[0]!.item, log.by(2, { at: T }, items).started[0]!.item], [5, 6]);
  assert.equal(log.agentStarted(7), false);
});

test('a download of an earlier click, or of the person, is not this click\'s', () => {
  const log = new DownloadLog();
  log.clicked(1, 'http://a/first', T);
  log.add({ tabId: 1, spaceId: 9, url: 'http://cdn/first', at: T + 2000, guid: 'a' }); // redirected
  log.add({ tabId: 1, spaceId: 9, url: 'http://a/nav', at: T + 2000, guid: 'b', requestedAt: T + 500 });
  log.add({ tabId: 1, spaceId: 9, url: 'http://a/his', at: T + 2000, guid: 'c', byPerson: true });
  const items = [item(1, 'http://cdn/first', 2000, { requestedUrl: 'http://a/first' }), item(2, 'http://a/nav', 2000), item(3, 'http://a/his', 2000)];
  log.tie(9, items);
  assert.deepEqual(log.by(1, { at: T + 1000, href: 'http://a/second' }, items).started, []);
  assert.equal(log.agentStarted(3), false);
  assert.equal(log.by(1, { at: T + 1000, href: 'http://a/first' }, items).unsure, true);
});

test('a new tab is tied by the address it was opened with, also after a redirect', () => {
  const log = new DownloadLog();
  log.add({ tabId: 1, spaceId: 9, url: 'http://a/x', at: T, popup: true });
  assert.deepEqual(log.by(1, { at: T }, []).started, [], 'a new tab is not a download yet');
  const items = [item(4, 'http://cdn/x', 30_000, { requestedUrl: 'http://a/x' })];
  log.tie(9, items);
  assert.equal(log.by(1, { at: T }, items).started[0]!.item, 4);
});

test('safeName keeps a plain, visible name', () => {
  assert.deepEqual(['/d/a b.txt', '/d/..\\..\\x.txt', '/d/.env', '/d/a\u202egpj.exe', '/d/\u0007', '/d/..'].map(safeName), ['a b.txt', 'x.txt', 'env', 'agpj.exe', 'download', 'download']);
});

test('the original is removed only when it is the unchanged file that was downloaded', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'overtake-dl-'));
  try {
    const file = join(dir, 'file.txt');
    const make = (): DownloadItem => {
      writeFileSync(file, 'data');
      return item(1, 'u', 0, { filename: file, bytesReceived: 4, endTime: new Date(statSync(file).mtimeMs).toISOString() });
    };
    const mine = async () => null;
    let n = 0;
    const save = (d: DownloadItem, o = {}, to = join(dir, `copy${n++}`)) => saveDownload(d, to, { remove: true, mine, ...o });
    assert.match((await save(make(), { mine: async () => 'not yours' })).originalKept!, /not yours/);
    assert.match((await save(make(), { mine: undefined })).originalKept!, /not known/);
    assert.match((await save({ ...make(), bytesReceived: 5 })).originalKept!, /sizes/);
    const late = make();
    utimesSync(file, new Date(), new Date(Date.now() + 60_000));
    assert.match((await save(late)).originalKept!, /changed after/);
    assert.match((await save(make(), { mine: async () => { writeFileSync(file, 'DATA'); utimesSync(file, 1, 1); return null; } })).originalKept!, /changed while/);
    assert.match((await save(make(), { overwrite: true }, file)).originalKept!, /is the saved file/);
    assert.ok(existsSync(file));
    const link = join(dir, 'link.txt');
    symlinkSync(file, link);
    assert.match((await save({ ...make(), filename: link })).originalKept!, /not a regular file/);
    assert.ok(existsSync(link) && existsSync(file));
    const r = await save(make());
    assert.equal(r.removedOriginal, true);
    assert.equal(existsSync(file), false);
    assert.equal(readFileSync(r.saved, 'utf8'), 'data');
    await assert.rejects(save({ ...make(), filename: join(dir, 'gone') }), /no longer at/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

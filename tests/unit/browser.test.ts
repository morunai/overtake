import { test } from 'node:test';
import assert from 'node:assert/strict';
import { identifyBrowser } from '../../bridge/browser.ts';
import { BROWSERS } from '../../scripts/platform.mjs';

test('browser identity matches every known executable and relocated app bundle', async () => {
  for (const [key, info] of Object.entries(BROWSERS)) {
    for (const os of ['linux', 'darwin'] as const) {
      for (const executable of info.paths[os]) {
        assert.deepEqual(await identifyBrowser(os, 123, async (actualOS, ppid) => {
          assert.equal(actualOS, os);
          assert.equal(ppid, 123);
          return executable;
        }), { key, name: info.displayName });
      }
    }
    const relocated = info.paths.darwin[0].replace('/Applications/', '/Users/a/Applications/');
    assert.deepEqual(await identifyBrowser('darwin', 456, async () => `  ${relocated}\n`), { key, name: info.displayName });
  }
});

test('unknown browser identity uses the executable base name without guessing from partial names', async () => {
  for (const executable of ['/opt/custom/browser', '/tmp/not-brave-browser', '/tmp/Brave Browser.app.backup/browser']) {
    assert.deepEqual(await identifyBrowser('linux', 123, async () => executable), { key: 'unknown', name: executable.split('/').at(-1) });
  }
});

test('unreadable parent executable has an explicit unknown identity', async () => {
  assert.deepEqual(await identifyBrowser('linux', 123, async () => { throw new Error('parent exited'); }), { key: 'unknown', name: 'unknown' });
});

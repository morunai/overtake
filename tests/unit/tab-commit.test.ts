import { test } from 'node:test';
import assert from 'node:assert/strict';
import { waitForFirstCommit, type TabLike } from '../../extension/src/background/tab-commit.ts';

// A fake clock and tab: each read returns the next state (the last one repeats), and sleeping
// advances time. A state of 'gone' makes the read fail.
function fake(states: (TabLike | 'gone')[]) {
  let t = 0, i = 0;
  return {
    get: async () => { const s = states[Math.min(i++, states.length - 1)]; if (s === 'gone') throw new Error('No tab'); return s; },
    o: { sleep: async (ms: number) => { t += ms; }, now: () => t, timeoutMs: 1000, stepMs: 50 },
    reads: () => i,
  };
}
const URL1 = 'http://localhost:1/';

test('waits past the empty initial document until the URL commits', async () => {
  const f = fake([{ url: '', pendingUrl: URL1, status: 'loading' }, { url: 'about:blank', pendingUrl: URL1, status: 'loading' }, { url: URL1, status: 'complete' }]);
  assert.equal(await waitForFirstCommit(f.get, URL1, f.o), 'committed');
  assert.equal(f.reads(), 3);
});

test('a pending URL is never taken as committed; a timeout is reported', async () => {
  const f = fake([{ url: '', pendingUrl: URL1, status: 'loading' }]);
  assert.equal(await waitForFirstCommit(f.get, URL1, f.o), 'timeout');
});

test('a navigation that ended without a commit stops the wait after two idle reads', async () => {
  const f = fake([{ url: 'about:blank', status: 'complete' }]);
  assert.equal(await waitForFirstCommit(f.get, URL1, f.o), 'ended');
  assert.equal(f.reads(), 2);
  // One idle read before the navigation starts is not the end.
  const g = fake([{ url: 'about:blank', status: 'complete' }, { url: '', pendingUrl: URL1, status: 'loading' }, { url: URL1, status: 'complete' }]);
  assert.equal(await waitForFirstCommit(g.get, URL1, g.o), 'committed');
});

test('a tab that is gone is reported, not treated as loaded', async () => {
  const f = fake([{ url: '', pendingUrl: URL1, status: 'loading' }, 'gone']);
  assert.equal(await waitForFirstCommit(f.get, URL1, f.o), 'gone');
});

test('nothing to wait for without a target URL', async () => {
  const f = fake([{ url: '' }]);
  assert.equal(await waitForFirstCommit(f.get, 'about:blank', f.o), 'committed');
  assert.equal(f.reads(), 0);
});

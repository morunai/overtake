import { test } from 'node:test';
import assert from 'node:assert/strict';
import { committedUrlForScope, waitForFirstCommit, type TabLike } from '../../extension/src/background/tab-commit.ts';

// A fake clock and tab: each read returns the next state, and sleeping advances time.
function fake(states: TabLike[]) {
  let t = 0, i = 0;
  return {
    get: async () => states[Math.min(i++, states.length - 1)],
    o: { sleep: async (ms: number) => { t += ms; }, now: () => t, timeoutMs: 1000, stepMs: 50 },
    reads: () => i,
  };
}

test('scope check waits for a pending first navigation to commit', async () => {
  const f = fake([{ url: '', pendingUrl: 'http://localhost:1/' }, { url: '', pendingUrl: 'http://localhost:1/' }, { url: 'http://localhost:1/' }]);
  assert.equal(await committedUrlForScope(f.get, f.o), 'http://localhost:1/');
  assert.equal(f.reads(), 3);
});

test('scope check never returns a pending URL, even after the timeout', async () => {
  const f = fake([{ url: '', pendingUrl: 'http://localhost:1/' }]);
  assert.equal(await committedUrlForScope(f.get, f.o), '');
});

test('scope check does not wait when nothing is pending or the tab is on a web page', async () => {
  const a = fake([{ url: 'about:blank' }]);
  assert.equal(await committedUrlForScope(a.get, a.o), 'about:blank');
  assert.equal(a.reads(), 1);
  const b = fake([{ url: 'http://a.test/', pendingUrl: 'http://b.test/' }]);
  assert.equal(await committedUrlForScope(b.get, b.o), 'http://a.test/', 'the committed site stays the scope');
  assert.equal(b.reads(), 1);
});

test('first commit: waits past the empty initial document, bounded', async () => {
  const f = fake([{ url: '' }, { url: 'about:blank', pendingUrl: 'http://localhost:1/' }, { url: 'http://localhost:1/' }]);
  await waitForFirstCommit(f.get, 'http://localhost:1/', f.o);
  assert.equal(f.reads(), 3);
  const never = fake([{ url: 'about:blank' }]);
  await waitForFirstCommit(never.get, 'http://localhost:1/', never.o);
  assert.ok(never.reads() > 5 && never.reads() <= 25, 'gives up at the timeout');
  const blank = fake([{ url: 'about:blank' }]);
  await waitForFirstCommit(blank.get, 'about:blank', blank.o);
  assert.equal(blank.reads(), 0, 'nothing to wait for');
});

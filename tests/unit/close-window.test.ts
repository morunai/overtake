// Closing a Space's window tab by tab, when a page may ask "Leave site?".
// The fake browser follows what Chrome 159 and Brave 159 were seen to do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeTabs, RemovalRequests, type CloseHost, type CloseTab } from '../../extension/src/background/close-window.ts';

interface FakeTab extends CloseTab { dirty?: boolean; asking?: boolean; stuck?: boolean }

function fake(tabs: FakeTab[], { force = true } = {}) {
  let open: FakeTab[] | null = tabs;
  const f = {
    calls: [] as number[], slept: 0, force, go: true,
    onRemove: undefined as ((id: number) => void) | undefined,
    ids: () => open?.map((t) => t.id) ?? null,
    add: (t: FakeTab) => { open?.push(t); },
  };
  // As in the extension: a removal was requested and the tab is still open. Answering "Stay"
  // does not settle the request, so nothing clears this but the tab going.
  const asked = new Set<number>();
  const host: CloseHost = {
    tabs: async () => open && open.map(({ id, mine }) => ({ id, mine })),
    wasAsked: (id) => asked.has(id) && !!open?.some((t) => t.id === id),
    removeTab: (id) => {
      f.calls.push(id);
      asked.add(id);
      f.onRemove?.(id);
      const t = open?.find((x) => x.id === id);
      if (!t) return Promise.reject(new Error('No tab'));
      // A page with unsaved changes asks on the first request and closes on the next.
      if (t.stuck || t.dirty && !t.asking) { t.asking = true; return new Promise(() => {}); }
      open = open!.filter((x) => x !== t);
      if (!open.length) open = null;
      return Promise.resolve();
    },
    mayContinue: () => f.go,
    mayForce: () => f.force,
    // Everything else here settles in microtasks: a wait counts only if it ran out before
    // closeTabs returned, as a real timer that lost its race would not delay the close.
    sleep: (ms) => new Promise((r) => setImmediate(() => { f.slept += ms; r(undefined); })),
  };
  return { f, host };
}

test('tabs that close at once cost one request each and no wait', async () => {
  const { f, host } = fake([{ id: 1, mine: true }, { id: 2, mine: true }]);
  assert.deepEqual(await closeTabs(host), { gone: true, kept: [], left: [] });
  assert.deepEqual(f.calls, [1, 2]);
  assert.equal(f.slept, 0);
});

test('pages that ask "Leave site?" are closed on a second request while the agent is in control', async () => {
  const { f, host } = fake([{ id: 1, mine: true, dirty: true }, { id: 2, mine: true, dirty: true }, { id: 3, mine: true }]);
  assert.deepEqual(await closeTabs(host), { gone: true, kept: [], left: [] });
  assert.deepEqual(f.calls, [1, 2, 3, 1, 2]);
  assert.equal(f.slept, 1000, 'one bounded wait for the question');
});

test('"Leave site?" is left to the person when the agent may not force it', async () => {
  const { f, host } = fake([{ id: 1, mine: true, dirty: true }, { id: 2, mine: true }], { force: false });
  assert.deepEqual(await closeTabs(host), { gone: false, kept: [], left: [1] });
  assert.deepEqual(f.calls, [1, 2], 'asked once each');
});

test('a retry does not answer "Leave site?" for the person, and an agent in control may', async () => {
  const { f, host } = fake([{ id: 1, mine: true, dirty: true }], { force: false });
  assert.deepEqual(await closeTabs(host), { gone: false, kept: [], left: [1] });
  assert.deepEqual(await closeTabs(host), { gone: false, kept: [], left: [1] });
  assert.deepEqual(f.calls, [1], 'the second close sent no request that would close the page');
  f.force = true; // the person handed control back to the agent
  assert.deepEqual(await closeTabs(host), { gone: true, kept: [], left: [] });
});

test('the person\'s tabs stay, including one that arrives while the Space closes', async () => {
  const { f, host } = fake([{ id: 1, mine: true }, { id: 8, mine: false }, { id: 2, mine: true, dirty: true }]);
  f.onRemove = () => { f.onRemove = undefined; f.add({ id: 9, mine: false }); };
  assert.deepEqual(await closeTabs(host), { gone: false, kept: [8, 9], left: [] });
  assert.deepEqual(f.ids(), [8, 9]);
  assert.ok(!f.calls.includes(8) && !f.calls.includes(9));
});

test('a take-over or stop while closing ends it', async () => {
  const { f, host } = fake([{ id: 1, mine: true }, { id: 2, mine: true }]);
  f.onRemove = () => { f.go = false; };
  assert.deepEqual(await closeTabs(host), { gone: false, kept: [], left: [2] });
});

test('a tab that never closes ends the attempt after a bounded wait, reported as open', async () => {
  const { f, host } = fake([{ id: 1, mine: true, stuck: true }]);
  assert.deepEqual(await closeTabs(host), { gone: false, kept: [], left: [1] });
  assert.equal(f.slept, 2000);
});

test('removal requests: pending ones are remembered, refused ones forgotten', async () => {
  const r = new RemovalRequests();
  void r.request(1, () => new Promise(() => {})); // the page asks "Leave site?"
  assert.equal(r.asked(1), true);
  await assert.rejects(r.request(2, () => Promise.reject(new Error('Tabs cannot be edited right now'))));
  assert.equal(r.asked(2), false, 'no question is up after a refusal');
  await r.request(3, () => Promise.resolve());
  r.forget(3); // the tab went
  assert.equal(r.asked(3), false);
  r.forget(1); // the tab loaded another document
  assert.equal(r.asked(1), false);
});

test('removal requests: a refused retry does not end the request still pending before it', async () => {
  const r = new RemovalRequests();
  void r.request(1, () => new Promise(() => {})); // "Leave site?" is up
  await assert.rejects(r.request(1, () => Promise.reject(new Error('Tabs cannot be edited right now'))));
  assert.equal(r.asked(1), true, 'the first request may still close the page');
});

// Closing a Space's window when the browser keeps it open to ask a question.
// The fake browser follows what Chrome 159 and Brave 159 were seen to do.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { closeTabs, closeWindow, type CloseHost, type CloseTab } from '../../extension/src/background/close-window.ts';

interface FakeTab extends CloseTab { dirty?: boolean; asking?: boolean }

function fake(tabs: FakeTab[], { prompt = false, force = true } = {}) {
  let open: FakeTab[] | null = tabs;
  let refused = false;
  const f = {
    calls: [] as string[], slept: 0, force, go: true,
    onSleep: undefined as (() => void) | undefined,
    onRemove: undefined as ((id: number) => void) | undefined,
    ids: () => open?.map((t) => t.id) ?? null,
    add: (t: FakeTab) => { open?.push(t); },
  };
  const host: CloseHost = {
    tabs: async () => open && open.map(({ id, mine }) => ({ id, mine })),
    removeWindow: async () => {
      f.calls.push('window');
      const dirty = open?.find((t) => t.dirty);
      if (dirty) { dirty.asking = true; refused = true; }
      else if (prompt && open && open.length > 1) refused = true;
      else open = null;
    },
    removeTab: (id) => {
      f.calls.push(`tab ${id}`);
      f.onRemove?.(id);
      const t = open?.find((x) => x.id === id);
      if (!t) return Promise.reject(new Error('No tab'));
      if (t.dirty && !t.asking) { t.asking = true; return new Promise(() => {}); }
      open = open!.filter((x) => x !== t);
      // Chrome finishes a refused window close once the tab that blocked it goes.
      if (!open.length || refused && !prompt && t.asking && !open.some((x) => x.dirty)) open = null;
      return Promise.resolve();
    },
    mayContinue: () => f.go,
    mayForce: () => f.force,
    sleep: async (ms) => { f.slept += ms; f.onSleep?.(); },
  };
  return { f, host };
}

test('a window that closes at once costs one request and no wait', async () => {
  const { f, host } = fake([{ id: 1, mine: true }, { id: 2, mine: true }]);
  assert.deepEqual(await closeWindow(host), { gone: true, kept: [], left: [] });
  assert.deepEqual(f.calls, ['window']);
  assert.equal(f.slept, 0);
});

test('a window that stays open is never reported as gone, after a bounded wait', async () => {
  const { f, host } = fake([{ id: 1, mine: true, dirty: true }]);
  let told = 0;
  assert.deepEqual(await closeWindow(host, async () => { told = f.slept === 0 ? 1 : 2; }), { gone: false, kept: [], left: [1] });
  assert.equal(told, 1, 'told before the wait');
  assert.equal(f.slept, 1000);
});

test('after a refused window close, the agent tabs that ask "Leave site?" are closed', async () => {
  const { host } = fake([{ id: 1, mine: true, dirty: true }, { id: 2, mine: true, dirty: true }, { id: 3, mine: true }]);
  await closeWindow(host);
  assert.equal((await closeTabs(host, { windowRefused: true })).gone, true);
});

test('after a refused window close, nothing is closed while the window holds a tab of the person', async () => {
  const { f, host } = fake([{ id: 1, mine: true, dirty: true }]);
  f.onSleep = () => { f.onSleep = undefined; f.add({ id: 9, mine: false }); };
  await closeWindow(host);
  assert.deepEqual(await closeTabs(host, { windowRefused: true }), { gone: false, kept: [9], left: [1] });
  assert.deepEqual(f.calls, ['window'], 'closing tab 1 would take tab 9 with it');
  assert.deepEqual(f.ids(), [1, 9]);
});

test('tab by tab, the window is never asked to close, and a tab that arrives meanwhile stays', async () => {
  const { f, host } = fake([{ id: 1, mine: true }, { id: 2, mine: true, dirty: true }], { prompt: true });
  f.onRemove = () => { f.onRemove = undefined; f.add({ id: 9, mine: false }); };
  assert.deepEqual(await closeTabs(host), { gone: false, kept: [9], left: [] });
  assert.ok(!f.calls.includes('window'));
  assert.deepEqual(f.ids(), [9]);
});

test('"Leave site?" is left to the person when the agent may not force it', async () => {
  const { f, host } = fake([{ id: 1, mine: true, dirty: true }, { id: 2, mine: true }], { force: false });
  assert.deepEqual(await closeTabs(host), { gone: false, kept: [], left: [1] });
  assert.deepEqual(f.calls, ['tab 1', 'tab 2'], 'asked once each');
  assert.deepEqual(await closeTabs(host, { windowRefused: true }), { gone: false, kept: [], left: [1] });
  assert.equal(f.calls.length, 2);
});

test('a take-over or stop while closing ends it', async () => {
  const { f, host } = fake([{ id: 1, mine: true }, { id: 2, mine: true }]);
  f.onRemove = () => { f.go = false; };
  assert.deepEqual(await closeTabs(host), { gone: false, kept: [], left: [2] });
});

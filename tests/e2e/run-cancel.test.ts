// A browser_run whose call the client cancels stops before its next step.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
before(async () => { await h.start(); A = await h.agent('canceller'); });
after(() => h.stop());

const COUNT = `Number(document.getElementById('count').dataset.count || 0)`;
const LOOP = `for (let i = 0; i < 100; i++) { await click('#btn'); await sleep(200); } return 'all';`;
const start = (tabId: number, script: string) => {
  const stop = new AbortController();
  // The SDK sends notifications/cancelled when the signal aborts.
  const call = A.client.callTool({ name: 'browser_run', arguments: { tabId, script } }, undefined, { signal: stop.signal });
  call.catch(() => {});
  return { stop, call };
};
const mine = async (spaceId: number) => (await A.call('spaces_list')).spaces.find((s: { spaceId: number }) => s.spaceId === spaceId);
const until = async (what: string, ok: () => Promise<boolean>) => {
  for (let i = 0; i < 100; i++) { if (await ok()) return; await sleep(50); }
  assert.fail(what);
};

test('cancelling the call stops the script, and the Space stays usable', async () => {
  const { tabId, spaceId } = await A.call('spaces_create', { name: 'cancelled', url: `${SITE}/` });
  const clicks = async () => (await A.call('browser_evaluate', { tabId, expression: COUNT })).value;
  const { stop, call } = start(tabId, LOOP);
  await until('the script clicks', async () => (await clicks()) >= 2);
  const [running] = (await mine(spaceId)).scripts;
  assert.equal(running.tabId, tabId);
  assert.ok(running.step >= 2);
  stop.abort();
  await assert.rejects(call);
  await until('no script is listed', async () => !(await mine(spaceId)).scripts);
  const left = await clicks();
  assert.ok(left < 100);
  await sleep(1500);
  assert.equal(await clicks(), left, 'no step after the cancel');
  assert.equal((await A.call('browser_run', { tabId, script: `await click('#btn'); return 'again';` })).result, 'again');
  assert.equal(await clicks(), left + 1);
  await A.call('spaces_close', { spaceId });
});

test('a script cancelled while it sleeps, or as it starts, runs nothing more', async () => {
  const { tabId, spaceId } = await A.call('spaces_create', { name: 'asleep', url: `${SITE}/` });
  for (const wait of [0, 700]) {
    const { stop } = start(tabId, `await sleep(1200); await click('#btn');`);
    await sleep(wait);
    stop.abort();
    await sleep(1500);
    assert.equal((await A.call('browser_evaluate', { tabId, expression: COUNT })).value, 0, `after ${wait} ms`);
    assert.equal((await mine(spaceId)).scripts, undefined);
  }
  await A.call('spaces_close', { spaceId });
});

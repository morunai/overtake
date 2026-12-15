// The broker's 'prepare' requests (bridge/prepare.ts): every yes the broker does not go on with
// is undone with 'unreserve', so the extension is never left reserved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { PrepareRequests } from '../../bridge/prepare.ts';

function setup(timeoutMs = 50) {
  const sent: { t: string; id?: number }[] = [];
  let busy: string | null = null;
  const p = new PrepareRequests({ send: (m) => sent.push(m as never), busy: () => busy, timeoutMs });
  return { p, sent, setBusy: (b: string | null) => { busy = b; } };
}

test('a yes is passed on when nothing else is going on', async () => {
  const { p, sent } = setup();
  const r = p.ask();
  p.answer(sent[0].id!, true);
  assert.deepEqual(await r, { ok: true, reason: undefined });
  assert.deepEqual(sent.map((m) => m.t), ['prepare']);
});

test('a yes that arrives with a command in flight is undone', async () => {
  const { p, sent, setBusy } = setup();
  const r = p.ask();
  setBusy('a command is in flight');
  p.answer(sent[0].id!, true);
  assert.deepEqual(await r, { ok: false, reason: 'a command is in flight' });
  assert.deepEqual(sent.map((m) => m.t), ['prepare', 'unreserve']);
});

test('a yes that arrives after the timeout is undone', async () => {
  const { p, sent } = setup(20);
  const r = await p.ask();
  assert.deepEqual(r, { ok: false, reason: 'the extension did not answer' });
  p.answer(sent[0].id!, true);
  assert.deepEqual(sent.map((m) => m.t), ['prepare', 'unreserve']);
});

test('a no needs no undo', async () => {
  const { p, sent } = setup(20);
  const r = p.ask();
  p.answer(sent[0].id!, false, 'an agent holds a Space');
  assert.deepEqual(await r, { ok: false, reason: 'an agent holds a Space' });
  await new Promise((res) => setTimeout(res, 40));
  p.answer(sent[0].id!, false);
  assert.deepEqual(sent.map((m) => m.t), ['prepare']);
});

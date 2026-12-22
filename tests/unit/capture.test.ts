// Chrome fails a capture whose page is replaced while it runs, or never answers it (up to one in
// three when a page navigates at that moment): it must not hold the Space's queue for 45 seconds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureUnlessReplaced } from '../../extension/src/background/capture.ts';
import { ErrorCode, OvertakeError } from '../../shared/protocol.ts';

/** Captures answered by hand, and commits. */
function setup(over = () => false) {
  const answers: { resolve: (v: string) => void; reject: (e: Error) => void }[] = [];
  const waiting = new Set<() => void>();
  const result = captureUnlessReplaced(() => new Promise<string>((resolve, reject) => { answers.push({ resolve, reject }); }), {
    onCommit: (fn) => { waiting.add(fn); return () => { waiting.delete(fn); }; }, over, graceMs: 20,
  });
  result.catch(() => {});
  return { answers, waiting, result, commit: () => { for (const fn of [...waiting]) fn(); } };
}
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const replaced = (e: OvertakeError) => e.code === ErrorCode.PAGE_NAVIGATED && /Take it again/.test(e.message);

test('a capture without a navigation is one capture', async () => {
  const c = setup();
  c.answers[0].resolve('picture');
  assert.equal(await c.result, 'picture');
  await wait(40);
  assert.equal(c.answers.length, 1);
  assert.equal(c.waiting.size, 0, 'nothing waits for a commit any more');
});

test('a capture lost to a new document fails once a second one is answered, without its picture', async () => {
  const c = setup();
  c.commit();
  await wait(40);
  assert.equal(c.answers.length, 2);
  c.answers[1].resolve('the new page');
  await assert.rejects(c.result, replaced);
  assert.equal(c.waiting.size, 0);
});

test('a capture that is only slow after a commit still counts', async () => {
  const soon = setup();
  soon.commit();
  soon.answers[0].resolve('picture');
  assert.equal(await soon.result, 'picture');
  await wait(40);
  assert.equal(soon.answers.length, 1, 'no second one');

  const late = setup();
  late.commit();
  await wait(40);
  late.answers[0].resolve('picture');
  assert.equal(await late.result, 'picture');
});

test('another commit can take the second capture too: a third is asked for', async () => {
  const c = setup();
  c.commit();
  await wait(40);
  c.commit();
  await wait(40);
  assert.equal(c.answers.length, 3);
  c.answers[2].resolve('the last page');
  await assert.rejects(c.result, replaced);
});

test('nothing more is captured once the command is over or the person has the page', async () => {
  let over = false;
  const c = setup(() => over);
  c.commit();
  over = true;
  await assert.rejects(c.result, replaced);
  assert.equal(c.answers.length, 1);
  assert.equal(c.waiting.size, 0);
});

test('the error Chrome gives for a page that was just replaced says so', async () => {
  const c = setup();
  c.answers[0].reject(new Error('Page.captureScreenshot: {"code":-32000,"message":"Not attached to an active page"}'));
  await assert.rejects(c.result, replaced);
});

test('any other failure of the capture is handed on', async () => {
  const c = setup();
  c.answers[0].reject(new Error('detached'));
  await assert.rejects(c.result, /detached/);
});

// Chrome fails a capture whose page is replaced while it runs, or never answers it (up to one in
// three when a page navigates at that moment): it must not hold the Space's queue for 45 seconds.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { captureGrace, captureUnlessReplaced } from '../../extension/src/background/capture.ts';
import { ErrorCode, OvertakeError } from '../../shared/protocol.ts';

/** Captures answered by hand, and commits. */
function setup(over = () => false, holdMs = 5000, graceMs = 20) {
  const answers: { resolve: (v: string) => void; reject: (e: Error) => void }[] = [];
  const waiting = new Set<() => void>();
  const result = captureUnlessReplaced(() => new Promise<string>((resolve, reject) => { answers.push({ resolve, reject }); }), {
    onCommit: (fn) => { waiting.add(fn); return () => { waiting.delete(fn); }; }, over, graceMs, holdMs: () => holdMs,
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
  late.answers[1].resolve('the same page');
  assert.equal(await late.result, 'picture');
});

for (const [what, answer] of [['picture', 'picture'], ['failure', new Error('Not attached to an active page')]] as const) {
  test(`a ${what} is handed on only once the second capture is over, so no command runs beside it`, async () => {
    const c = setup();
    let answered = false;
    c.result.then(() => { answered = true; }, () => { answered = true; });
    c.commit();
    await wait(40);
    assert.equal(c.answers.length, 2);
    if (typeof answer === 'string') c.answers[0].resolve(answer);
    else c.answers[0].reject(answer);
    await wait(40);
    assert.equal(answered, false, 'the second one still runs');
    c.answers[1].reject(new Error('whatever it says'));
    if (typeof answer === 'string') assert.equal(await c.result, answer);
    else await assert.rejects(c.result, replaced);
  });
}

test('a second capture that never ends holds the picture only for so long', async () => {
  const c = setup(undefined, 30);
  c.commit();
  await wait(40);
  c.answers[0].resolve('picture');
  assert.equal(await c.result, 'picture');
});

test('a second capture waits longer where two at once can leave the page at the wrong size', () => {
  assert.equal(captureGrace({ format: 'png' }, false), 300);
  assert.equal(captureGrace({ format: 'png' }, true), 2000);
  assert.equal(captureGrace({ clip: { x: 0, y: 0, width: 10, height: 10, scale: 1 } }, false), 2000);
  assert.equal(captureGrace({ captureBeyondViewport: true }, false), 2000);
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

test('a page that keeps being replaced faster than the grace still gets its second capture', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const c = setup(undefined, undefined, 2000);
  const commits = (n: number) => { for (let i = 0; i < n; i++) { c.commit(); t.mock.timers.tick(1000); } };
  commits(3);
  assert.equal(c.answers.length, 1, 'each commit starts the grace again');
  commits(1);
  assert.equal(c.answers.length, 2, 'for twice the grace at most');
  // That one is lost as well: the next commits get a grace of their own.
  commits(3);
  assert.equal(c.answers.length, 2);
  commits(1);
  assert.equal(c.answers.length, 3);
  c.answers[2].resolve('the page now');
  await assert.rejects(c.result, replaced);
  assert.equal(c.waiting.size, 0);
});

test('a second commit gives its page the whole grace', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const c = setup(undefined, undefined, 2000);
  c.commit();
  t.mock.timers.tick(1000);
  c.commit();
  t.mock.timers.tick(1999);
  assert.equal(c.answers.length, 1);
  t.mock.timers.tick(1);
  assert.equal(c.answers.length, 2);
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

test('a capture Chrome gives up on is a replaced page only when one was replaced', async () => {
  const unable = () => new Error('Page.captureScreenshot: {"code":-32000,"message":"Unable to capture screenshot"}');
  const c = setup();
  c.commit();
  c.answers[0].reject(unable());
  await assert.rejects(c.result, replaced);

  const still = setup();
  still.answers[0].reject(unable());
  await assert.rejects(still.result, /Unable to capture/);
});

test('any other failure of the capture is handed on', async () => {
  const c = setup();
  c.answers[0].reject(new Error('detached'));
  await assert.rejects(c.result, /detached/);
});

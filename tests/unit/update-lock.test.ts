// The update lock (bridge/layout.ts withUpdateLock) never has two holders. Based on the security
// review's reproduction (scratchpad sec-release/lock-orphan.ts), which found two holders with
// an owner-less leftover; plus a live holder past 30 s, and a waiter that judged a holder stale
// just before that holder released.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { withUpdateLock } from '../../bridge/layout.ts';

function counter() {
  let inside = 0;
  let max = 0;
  const body = (ms = 200, onEnter?: () => void) => async () => {
    inside++;
    max = Math.max(max, inside);
    onEnter?.();
    await new Promise((r) => setTimeout(r, ms));
    inside--;
  };
  return { body, max: () => max };
}

function home() {
  const h = mkdtempSync(join(tmpdir(), 'ot-lock-'));
  const lock = join(h, 'run', 'update.lock');
  return { h, lock };
}

test('an owner-less leftover lock is taken by one waiter only', async () => {
  const { h, lock } = home();
  try {
    mkdirSync(lock, { recursive: true });
    const old = (Date.now() - 60_000) / 1000;
    utimesSync(lock, old, old); // no owner file, older than 30 s
    const c = counter();
    let aHolds!: () => void;
    const aHasLock = new Promise<void>((r) => { aHolds = r; });
    // B would pause before a takeover until A holds the lock.
    const B = withUpdateLock(h, c.body(), { beforeTakeover: () => aHasLock });
    await new Promise((r) => setTimeout(r, 20));
    const A = withUpdateLock(h, c.body(200, () => aHolds()));
    await Promise.all([A, B]);
    assert.equal(c.max(), 1, 'max simultaneous holders');
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
});

test('a live holder keeps its lock past 30 s', async () => {
  const { h, lock } = home();
  try {
    // This process holds the lock, taken 60 s ago.
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'owner'), `${process.pid} ${'cd'.repeat(8)} ${Date.now() - 60_000}\n`);
    let entered = false;
    const waiter = withUpdateLock(h, () => { entered = true; });
    await new Promise((r) => setTimeout(r, 400));
    assert.equal(entered, false, 'the waiter does not take a live holder\'s lock');
    rmSync(lock, { recursive: true, force: true }); // the holder releases
    await waiter;
    assert.equal(entered, true);
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
});

test('a waiter that judged a holder stale just before it released cannot take the next holder\'s lock', async () => {
  const { h, lock } = home();
  try {
    const c = counter();
    // D holds the lock and looks older than any holder keeps it (11 minutes).
    let dHolds!: () => void;
    const dHasLock = new Promise<void>((r) => { dHolds = r; });
    let releaseD!: () => void;
    const dRelease = new Promise<void>((r) => { releaseD = r; });
    const D = withUpdateLock(h, async () => { dHolds(); await dRelease; });
    await dHasLock;
    const { readFileSync } = await import('node:fs');
    const [pid, nonce] = readFileSync(join(lock, 'owner'), 'utf8').trim().split(' ');
    writeFileSync(join(lock, 'owner'), `${pid} ${nonce} ${Date.now() - 11 * 60_000}\n`);
    // B judges D stale and pauses right before the takeover.
    let resumeB!: () => void;
    const bPaused = new Promise<void>((r) => { resumeB = r; });
    let bJudged!: () => void;
    const judged = new Promise<void>((r) => { bJudged = r; });
    const B = withUpdateLock(h, c.body(), { beforeTakeover: () => { bJudged(); return bPaused; } });
    await judged;
    // D releases, and C takes the lock.
    releaseD();
    await D;
    let cHolds!: () => void;
    const cHasLock = new Promise<void>((r) => { cHolds = r; });
    const C = withUpdateLock(h, c.body(300, () => cHolds()));
    await cHasLock;
    resumeB();
    await Promise.all([B, C]);
    assert.equal(c.max(), 1, 'max simultaneous holders');
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
});

test('one holder after another, released cleanly', async () => {
  const { h } = home();
  try {
    const c = counter();
    await Promise.all([1, 2, 3, 4, 5].map(() => withUpdateLock(h, c.body(30))));
    assert.equal(c.max(), 1);
  } finally {
    rmSync(h, { recursive: true, force: true });
  }
});

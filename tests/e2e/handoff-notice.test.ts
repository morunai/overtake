// An optional desktop notification when an agent hands a Space to the person.
//
// The harness cannot grant the optional "notifications" permission: chrome.permissions.request
// needs Chrome's own prompt, which only settles when the browser window is active at OS level
// (it never does headless, and not reliably headful). So the permission is stood in for inside
// the service worker: a fake chrome.notifications and a permissions.contains that says yes. The
// real code path from space_handoff to the notification calls is exercised; the real prompt and
// the real notification are not (tests/unit/handoff-notice.test.ts covers the calls themselves).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, sleep } from './harness.ts';

const h = new Harness();
let ext: string;
let sw: string;
let A: Awaited<ReturnType<Harness['agent']>>;

const shown = () => h.eval<Array<{ id: string; options: Record<string, unknown> }>>(sw, `[...globalThis.__notes.entries()].map(([id, options]) => ({ id, options }))`);
async function waitShown(n: number) {
  for (let i = 0; i < 50; i++) { const s = await shown(); if (s.length === n) return s; await sleep(100); }
  return shown();
}
const switchState = () => h.eval<string>(ext, `document.getElementById('notify').getAttribute('aria-checked')`);
const grant = (on: boolean) => h.eval(sw, `(() => {
  globalThis.__notes ??= new Map();
  chrome.notifications = ${on} ? { create: (id, o) => { globalThis.__notes.set(id, o); return Promise.resolve(id); }, clear: (id) => Promise.resolve(globalThis.__notes.delete(id)), getAll: () => Promise.resolve(Object.fromEntries([...globalThis.__notes.keys()].map((id) => [id, true]))) } : undefined;
  chrome.permissions.contains = () => Promise.resolve(${on});
  return chrome.storage.local.set({ handoffNotify: ${on} });
})()`);

before(async () => {
  await h.start();
  ext = await h.extensionPage('overview.html');
  const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
  const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url === `chrome-extension://${h.extensionId}/background.js`)!;
  sw = (await h.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: worker.targetId, flatten: true })).sessionId;
  A = await h.agent('notice');
  await h.eval(sw, `globalThis.__notes = new Map()`);
});
after(() => h.stop());

let n = 0;
async function newSpace() {
  const s = await A.call('spaces_create', { name: `notice ${++n}` });
  return s.spaceId as number;
}

test('off by default: the switch is off and a hand-off shows nothing', async () => {
  assert.equal(await switchState(), 'false');
  assert.equal(await h.eval(ext, `chrome.permissions.contains({ permissions: ['notifications'] })`), false);
  const id = await newSpace();
  await A.call('space_handoff', { spaceId: id, reason: 'Solve the CAPTCHA' });
  await sleep(500);
  assert.deepEqual(await shown(), []);
  await h.humanAction(ext, 'giveback', id);
  await A.call('spaces_close', { spaceId: id });
});

test('the Notify me button asks for the permission and stores the setting', async () => {
  // The real prompt cannot be answered here, so the page's request is stubbed; the click is real.
  await h.eval(ext, `(() => { window.__granted = false; chrome.permissions.request = async () => (window.__granted = true); chrome.permissions.contains = async () => window.__granted; chrome.permissions.remove = async () => { window.__granted = false; return true; }; })()`);
  const press = async () => {
    // The header moves the button when the list of Spaces changes (the test before closed one):
    // click once it has stayed in place for a while.
    const where = () => h.eval<{ x: number; y: number }>(ext, `(() => { const r = document.getElementById('notify').getBoundingClientRect(); return { x: r.left + r.width / 2, y: r.top + r.height / 2 }; })()`);
    let box = await where();
    for (let still = 0, i = 0; still < 5 && i < 50; i++) {
      await sleep(100);
      const now = await where();
      still = now.x === box.x && now.y === box.y ? still + 1 : 0;
      box = now;
    }
    await h.humanClick(ext, box.x, box.y);
  };
  const stored = () => h.eval(ext, `chrome.storage.local.get('handoffNotify').then((r) => r.handoffNotify ?? null)`);
  assert.equal(await switchState(), 'false');
  await press();
  for (let i = 0; i < 40 && (await switchState()) !== 'true'; i++) await sleep(100);
  assert.equal(await switchState(), 'true');
  assert.equal(await stored(), true);
  await press();
  for (let i = 0; i < 40 && (await switchState()) !== 'false'; i++) await sleep(100);
  assert.equal(await switchState(), 'false');
  assert.equal(await stored(), false);
  await h.eval(ext, `location.reload()`);
  await sleep(900);
});

test('on: a hand-off shows one notification with a fixed title and the reason only', async () => {
  await grant(true);
  const id = await newSpace();
  await A.call('space_handoff', { spaceId: id, reason: 'Enter the 2FA code' });
  const up = await waitShown(1);
  // One id per hand-off: the Space id and a random part, nothing else.
  assert.match(up[0]?.id ?? '', new RegExp(`^overtake-handoff:${id}:[0-9a-f]{32}$`));
  assert.deepEqual(up, [{ id: up[0].id, options: {
    type: 'basic', iconUrl: 'icons/icon128.png', title: 'An agent handed you a Space', message: 'Enter the 2FA code',
    contextMessage: 'Reason given by the agent', priority: 1,
  } }]);
  // Giving control back clears it.
  await h.humanAction(ext, 'giveback', id);
  assert.deepEqual(await waitShown(0), []);
  // A repeated hand-off of the same Space replaces rather than stacks.
  await A.call('space_resume', { spaceId: id });
  await A.call('space_handoff', { spaceId: id, reason: 'first' });
  await waitShown(1);
  await A.call('space_resume', { spaceId: id });
  await A.call('space_handoff', { spaceId: id, reason: 'second' });
  await sleep(300);
  assert.deepEqual((await shown()).map((n) => n.options.message), ['second']);
  // Closing the Space clears it.
  await A.call('spaces_close', { spaceId: id });
  assert.deepEqual(await waitShown(0), []);
});

test('no notification when the person takes over, and release clears it', async () => {
  const id = await newSpace();
  await h.humanAction(ext, 'takeover', id);
  await sleep(500);
  assert.deepEqual(await shown(), []);
  await h.humanAction(ext, 'giveback', id);
  await A.call('space_handoff', { spaceId: id, reason: 'then released' });
  assert.equal((await waitShown(1)).length, 1, 'the notification is up before the release');
  await A.call('space_release', { spaceId: id });
  assert.deepEqual(await waitShown(0), []);
  await A.call('spaces_close', { spaceId: id }).catch(() => {});
});

test('a failing notification API never fails the hand-off', async () => {
  await h.eval(sw, `chrome.notifications.create = () => { throw new Error('boom'); }`);
  const id = await newSpace();
  const r = await A.call('space_handoff', { spaceId: id, reason: 'still works' });
  assert.ok(r);
  assert.match(JSON.stringify(r), /USER_CONTROL/);
  await h.humanAction(ext, 'giveback', id);
  await A.call('spaces_close', { spaceId: id });
});

test('revoked permission: the hand-off works and nothing is shown', async () => {
  await grant(false);
  const id = await newSpace();
  await A.call('space_handoff', { spaceId: id, reason: 'after revoke' });
  await sleep(500);
  assert.deepEqual(await shown(), []);
  await A.call('spaces_close', { spaceId: id });
});

for (const theme of ['light', 'dark'] as const) {
  test(`the switch is visible and readable in the ${theme} theme`, async () => {
    await h.eval(ext, `chrome.storage.local.set({ overviewTheme: '${theme}' })`);
    await sleep(400);
    const r = await h.eval<{ theme: string; w: number; h: number; color: string; knob: string; on: string }>(ext, `(() => {
      const b = document.getElementById('notify'); const k = b.querySelector('.knob');
      const r = b.getBoundingClientRect();
      return { theme: document.documentElement.dataset.theme, w: r.width, h: r.height, color: getComputedStyle(b).color, knob: getComputedStyle(k).backgroundColor, on: b.getAttribute('aria-checked') };
    })()`);
    assert.equal(r.theme, theme);
    assert.ok(r.w > 60 && r.h >= 28, JSON.stringify(r));
    assert.notEqual(r.color, r.knob);
  });
}

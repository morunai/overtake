// GNOME focus guard, end to end. On GNOME Wayland (CI runs this in the pass under GNOME's
// mutter), a new agent Space opens without taking the focus from another application, and
// the user's focus-new-windows value is back afterwards. Elsewhere the guard does not apply
// and these tests are skipped.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Harness, SITE, sleep } from './harness.ts';
import { gnomeWayland } from '../../bridge/focus-guard.ts';
import { browserPath } from '../../scripts/platform.mjs';

const KEY = ['org.gnome.desktop.wm.preferences', 'focus-new-windows'];
const gs = (...a: string[]) => execFileSync('gsettings', a, { encoding: 'utf8' }).trim();
function gsettingsWorks() {
  try {
    return /^'(smart|strict)'$/.test(gs('get', ...KEY));
  } catch {
    return false;
  }
}
// Headful only: a headless browser takes no part in the compositor's focus. In a Wayland
// session headful Chrome runs on Wayland.
const skip = gnomeWayland() && process.env.E2E_HEADFUL === '1' && gsettingsWorks()
  ? false
  : 'needs headful Chrome (E2E_HEADFUL=1) in a GNOME Wayland session with gsettings (CI: the mutter pass)';

let h: Harness | null = null;
let other: ChildProcess | null = null;
let otherProfile = '';
let original = '';

after(async () => {
  other?.kill();
  await h?.stop();
  if (otherProfile) rmSync(otherProfile, { recursive: true, force: true });
  if (original) gs('set', ...KEY, original.replace(/'/g, ''));
});

/** Ids of this Chrome's windows that have the focus (none while another application has it). */
async function focusedWindows(sw: string): Promise<number[]> {
  return JSON.parse(String(await h!.eval(sw, `(async () => JSON.stringify((await chrome.windows.getAll()).filter((w) => w.focused).map((w) => w.id)))()`)));
}

test('a new agent Space opens without taking the focus, and focus-new-windows is put back', { skip }, async (t) => {
  original = gs('get', ...KEY);
  gs('set', ...KEY, 'smart');
  h = new Harness();
  await h.start();
  const A = await h.agent('focus guard');
  const { targetInfos } = await h.browser.send('Target.getTargets');
  const worker = targetInfos.find((t: { url: string; type: string }) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h!.extensionId}/`));
  assert.ok(worker);
  const { sessionId: sw } = await h.browser.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });

  // Another application takes the focus: a second Chrome with its own profile stands in for it.
  otherProfile = mkdtempSync(join(tmpdir(), 'overtake-other-app-'));
  other = spawn(browserPath(process.env.E2E_BROWSER || 'chrome')!, [`--user-data-dir=${otherProfile}`, '--no-first-run', '--no-default-browser-check', '--ozone-platform=wayland', 'data:text/html,<title>OTHER-APP</title>other'], { stdio: 'ignore' });
  for (let i = 0; i < 100 && (await focusedWindows(sw)).length; i++) await sleep(100);
  assert.deepEqual(await focusedWindows(sw), [], 'the other application has the focus');

  const lease = join(h.home, 'run', 'focus-guard.json');
  for (const n of [1, 2]) {
    const s = await A.call('spaces_create', { name: `quiet ${n}`, url: `${SITE}/?quiet=${n}` });
    await A.call('browser_wait', { tabId: s.tabId, load: true });
    // The broker removes its record after verifying the restore. Allow one 1 s lease
    // plus get/reset/get and the fallback set/get, each capped at 2 s.
    await t.waitFor(() => {
      assert.ok(!existsSync(lease), `Space ${n} still has a pending focus restore`);
    }, { timeout: 1000 + 5 * 2000 });
    assert.deepEqual(await focusedWindows(sw), [], `Space ${n} opened behind the other application`);
    assert.equal(gs('get', ...KEY), "'smart'", 'the user value is back after the lease');
    // The agent works in it without bringing it forward.
    await A.call('browser_click', { tabId: s.tabId, target: '#btn' });
    assert.deepEqual(await focusedWindows(sw), []);
  }
});

test('a user who chose strict keeps it', { skip }, async () => {
  assert.ok(h, 'runs after the first test');
  const A = await h!.agent('focus guard strict');
  gs('set', ...KEY, 'strict');
  const s = await A.call('spaces_create', { name: 'quiet strict', url: `${SITE}/?quiet=strict` });
  await A.call('browser_wait', { tabId: s.tabId, load: true });
  await sleep(1500); // No lease for a user's own 'strict'. Check it stays set past a lease.
  assert.equal(gs('get', ...KEY), "'strict'");
});

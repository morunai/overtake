// Manual: screenshots of the Spaces overview in each theme, in every state.
//   node tests/e2e/theme-shots.manual.ts <outDir>
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { Harness, SITE, sleep } from './harness.ts';

const out = process.argv[2];
mkdirSync(out, { recursive: true });
const h = new Harness();
await h.start();
try {
  const a = await h.agent('claude-code-1');
  const b = await h.agent('codex-2');
  const c = await h.agent('gemini-3');
  const d = await h.agent('cursor-4');
  const s1 = await a.call('spaces_create', { name: 'Research', url: `${SITE}/` });
  await a.call('space_status', { spaceId: s1.spaceId, text: 'Reading the pricing page' });
  const s2 = await b.call('spaces_create', { name: 'Checkout', url: `${SITE}/` });
  await b.call('space_handoff', { spaceId: s2.spaceId, reason: 'Sign in to continue' });
  const s3 = await c.call('spaces_create', { name: 'Inbox', url: `${SITE}/` });
  const s4 = await d.call('spaces_create', { name: 'Broken', url: `${SITE}/` });
  await d.call('space_mark_error', { spaceId: s4.spaceId, message: 'The page never loaded' }).catch((e: Error) => console.log('mark_error', e.message));
  const ext = await h.extensionPage('overview.html');
  await h.browser.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false }, ext);
  await h.humanAction(ext, 'takeover', s3.spaceId);
  await sleep(1500);
  const media = (v: string | null) => h.browser.send('Emulation.setEmulatedMedia', { features: v ? [{ name: 'prefers-color-scheme', value: v }] : [] }, ext);
  const choose = async (c: string) => { await h.eval(ext, `chrome.storage.local.set({ overviewTheme: '${c}' })`); await sleep(200); };
  const shot = async (name: string) => { await sleep(500); await h.screenshot(ext, join(out, name)); };
  for (const [choice, sys, name] of [['light', 'dark', 'light'], ['dark', 'light', 'dark'], ['auto', 'dark', 'auto-system-dark'], ['auto', 'light', 'auto-system-light']] as const) {
    await media(sys);
    await choose(choice);
    await shot(`${name}.png`);
  }
  for (const t of ['light', 'dark']) {
    await choose(t);
    await h.eval(ext, `document.getElementById('agents').click(); 1`);
    await shot(`${t}-details.png`);
    await h.eval(ext, `document.getElementById('agents').click(); document.querySelector('.card .ico.more')?.click(); 1`);
    await shot(`${t}-menu.png`);
    await h.eval(ext, `document.body.click(); document.querySelector('.card.needs, .card')?.focus(); 1`);
  }
  // Empty state.
  for (const id of [s1, s2, s3, s4]) await h.humanAction(ext, 'close', id.spaceId).catch(() => {});
  await sleep(1500);
  for (const t of ['light', 'dark']) { await choose(t); await shot(`${t}-empty.png`); }
} finally {
  await h.stop();
}

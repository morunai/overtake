// The Spaces overview follows the system colour scheme (Auto) unless the user picked Light or
// Dark; the choice lives in chrome.storage.local and is applied before first paint.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, sleep } from './harness.ts';

const h = new Harness();
let ext: string;

before(async () => {
  await h.start();
  ext = await h.extensionPage('overview.html');
});
after(() => h.stop());

const system = (v: 'light' | 'dark') => h.browser.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: v }] }, ext);
const store = (v: string | null) => h.eval(ext, v === null
  ? `chrome.storage.local.remove('overviewTheme').then(() => localStorage.removeItem('overviewTheme'), () => 0)`
  : `chrome.storage.local.set({ overviewTheme: '${v}' }).then(() => localStorage.setItem('overviewTheme', '${v}'))`);
const theme = () => h.eval<{ theme: string; choice: string; bg: string; checked: string }>(ext, `({
  theme: document.documentElement.dataset.theme, choice: document.documentElement.dataset.choice,
  bg: getComputedStyle(document.body).backgroundColor,
  checked: document.querySelector('#theme [aria-checked=true]')?.dataset.themeChoice })`);
const reload = async () => { await h.browser.send('Page.reload', {}, ext); await sleep(900); };
const LIGHT_BG = 'rgb(245, 245, 247)';
const DARK_BG = 'rgb(11, 11, 12)';

test('Auto follows the system setting, live', async () => {
  await store(null);
  await system('dark');
  await reload();
  assert.deepEqual(await theme(), { theme: 'dark', choice: 'auto', bg: DARK_BG, checked: 'auto' });
  await system('light');
  await sleep(300);
  assert.deepEqual(await theme(), { theme: 'light', choice: 'auto', bg: LIGHT_BG, checked: 'auto' });
});

test('a stored choice beats the system and is applied before first paint', async () => {
  await store('light');
  await system('dark');
  // Record every theme the document has while it loads.
  await h.browser.send('Page.enable', {}, ext);
  await h.browser.send('Page.addScriptToEvaluateOnNewDocument', { source: `(() => {
    window.__seen = [];
    const note = () => { const r = document.documentElement; if (r?.dataset.theme) window.__seen.push(r.dataset.theme + (r.classList.contains('theme-pending') ? ':pending' : '')); };
    new MutationObserver(note).observe(document, { attributes: true, subtree: true, childList: true });
    document.addEventListener('DOMContentLoaded', note);
    addEventListener('load', note);
  })()` }, ext);
  await reload();
  const seen = await h.eval<string[]>(ext, 'window.__seen');
  assert.ok(seen.length > 0);
  assert.ok(seen.every((s) => s === 'light'), `only light was ever shown: ${seen}`);
  assert.deepEqual(await theme(), { theme: 'light', choice: 'light', bg: LIGHT_BG, checked: 'light' });
});

test('first run without the local copy: never visible as the wrong theme', async () => {
  await store('light');
  await h.eval(ext, `localStorage.removeItem('overviewTheme')`);
  await system('dark');
  await reload();
  const seen = await h.eval<string[]>(ext, 'window.__seen');
  assert.ok(seen.every((s) => s === 'light' || s.endsWith(':pending')), `dark was only set while hidden: ${seen}`);
  assert.deepEqual(await theme(), { theme: 'light', choice: 'light', bg: LIGHT_BG, checked: 'light' });
  assert.equal(await h.eval(ext, `document.documentElement.classList.contains('theme-pending')`), false);
});

test('the control stores the choice in chrome.storage.local and applies it', async () => {
  await store(null);
  await system('dark');
  await reload();
  await h.eval(ext, `document.querySelector('[data-theme-choice=light]').click()`);
  await sleep(300);
  assert.deepEqual(await theme(), { theme: 'light', choice: 'light', bg: LIGHT_BG, checked: 'light' });
  assert.equal(await h.eval(ext, `chrome.storage.local.get('overviewTheme').then((r) => r.overviewTheme)`), 'light');
  await h.eval(ext, `document.querySelector('[data-theme-choice=dark]').click()`);
  await system('light');
  await sleep(300);
  assert.equal((await theme()).theme, 'dark', 'a fixed choice ignores the system');
  await h.eval(ext, `document.querySelector('[data-theme-choice=auto]').click()`);
  await sleep(300);
  assert.deepEqual(await theme(), { theme: 'light', choice: 'auto', bg: LIGHT_BG, checked: 'auto' });
  await reload();
  assert.equal((await theme()).choice, 'auto');
});

test('an unknown stored value is treated as Auto', async () => {
  await h.eval(ext, `chrome.storage.local.set({ overviewTheme: 'purple' }).then(() => localStorage.setItem('overviewTheme', 'purple'))`);
  await system('dark');
  await reload();
  assert.deepEqual(await theme(), { theme: 'dark', choice: 'auto', bg: DARK_BG, checked: 'auto' });
});

test('arrow keys move the choice inside the group', async () => {
  await store(null);
  await system('dark');
  await reload();
  await h.eval(ext, `document.querySelector('[data-theme-choice=auto]').focus()`);
  await h.browser.send('Input.dispatchKeyEvent', { type: 'keyDown', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 }, ext);
  await h.browser.send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'ArrowRight', code: 'ArrowRight', windowsVirtualKeyCode: 39 }, ext);
  await sleep(300);
  assert.equal((await theme()).choice, 'light');
  assert.equal(await h.eval(ext, `document.activeElement?.dataset.themeChoice`), 'light');
});

test('a failed save puts the previous choice back', async () => {
  await store('dark');
  await system('light');
  await reload();
  await h.eval(ext, `chrome.storage.local.set = () => Promise.reject(new Error('quota'))`);
  await h.eval(ext, `document.querySelector('[data-theme-choice=light]').click()`);
  await sleep(300);
  assert.equal((await theme()).choice, 'dark', 'reverted');
  assert.equal(await h.eval(ext, `localStorage.getItem('overviewTheme')`), 'dark', 'the local copy matches the stored choice');
});

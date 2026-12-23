// Storage isolation, measured rather than assumed:
//  * two Spaces in one Chrome profile share cookies/localStorage
//  * a Space in the optional isolated Chrome (separate process + profile) shares nothing
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { E2E_BROWSER, Harness, SITE, stopProcess, type Agent } from './harness.ts';
import { isolatedProfileRefusal } from '../../scripts/platform.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
const h = new Harness();
const isoRoot = mkdtempSync(join(tmpdir(), 'overtake-iso-'));
let iso: ChildProcess;
let isoInfo: { ready: boolean; overtakeHome: string; pid: number };
let M: Agent;
let I: Agent;

const readStore = (a: Agent, tabId: number) => a.call('browser_evaluate', { tabId, expression: `({ ls: localStorage.getItem('who'), cookie: document.cookie })` }).then((r) => {
  // A page that threw comes back as ok:false with no value: say so instead of failing on undefined.
  if (!r.ok) throw new Error(`evaluate failed in tab ${tabId}: ${r.exception}`);
  return r.value;
});

// Isolated mode refuses Brave on macOS (its profile would lose Keychain protection); then
// only the refusal is checked here.
const refusal = isolatedProfileRefusal(E2E_BROWSER);
// A skip reason, even an empty one, skips: pass false when isolated mode is supported.
const needsIsolated = { skip: refusal ? `isolated mode refuses ${E2E_BROWSER} on ${process.platform}` : false };

before(async () => {
  await h.start();
  if (refusal) return;
  iso = spawn(process.execPath, [join(ROOT, 'scripts', 'isolated-chrome.mjs'), 'e2e', '--browser', E2E_BROWSER, '--headless'], { env: { ...process.env, OVERTAKE_ISOLATED_ROOT: isoRoot }, stdio: ['ignore', 'pipe', 'inherit'] });
  isoInfo = await new Promise((resolve, reject) => {
    let out = '';
    iso.stdout!.on('data', (d) => {
      out += d;
      const line = out.split('\n').find((l) => l.startsWith('{'));
      if (line) resolve(JSON.parse(line));
    });
    iso.on('exit', (c) => reject(new Error(`isolated launcher exited ${c}`)));
  });
  M = await h.agent('main-agent');
  I = await h.agent('isolated-agent', isoInfo.overtakeHome);
});

after(async () => {
  // The launcher forwards SIGTERM to Chrome and exits when Chrome does.
  if (iso) await stopProcess(iso);
  await h.stop();
  rmSync(isoRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

test('isolated launcher refuses a browser it cannot isolate safely', { skip: refusal ? false : `isolated mode supports ${E2E_BROWSER} on ${process.platform}` }, () => {
  const r = spawnSync(process.execPath, [join(ROOT, 'scripts', 'isolated-chrome.mjs'), 'e2e', '--browser', E2E_BROWSER, '--headless'], { env: { ...process.env, OVERTAKE_ISOLATED_ROOT: isoRoot }, encoding: 'utf8', timeout: 15_000 });
  assert.equal(r.status, 1, r.stderr);
  assert.equal(r.stderr.trim(), refusal);
});

test('isolated launcher starts its own broker', needsIsolated, () => {
  assert.equal(isoInfo.ready, true);
});

test('Spaces in one profile share storage', needsIsolated, async () => {
  const s1 = await M.call('spaces_create', { name: 'shared 1', url: `${SITE}/?s=1` });
  const s2 = await M.call('spaces_create', { name: 'shared 2', url: `${SITE}/?s=2` });
  await M.call('browser_wait', { tabId: s1.tabId, load: true });
  await M.call('browser_wait', { tabId: s2.tabId, load: true });
  await M.call('browser_evaluate', { tabId: s1.tabId, expression: `localStorage.setItem('who', 'space-1'); document.cookie = 'who=space-1; path=/'; true` });
  const seen = await readStore(M, s2.tabId);
  assert.equal(seen.ls, 'space-1');
  assert.match(seen.cookie, /who=space-1/);
});

test('a Space in the isolated Chrome sees none of it', needsIsolated, async () => {
  const s = await I.call('spaces_create', { name: 'isolated', url: `${SITE}/?iso=1` });
  await I.call('browser_wait', { tabId: s.tabId, load: true });
  const seen = await readStore(I, s.tabId);
  assert.equal(seen.ls, null);
  assert.doesNotMatch(seen.cookie, /who=/);
  // And the main agent cannot see or touch the isolated browser's spaces.
  const mainList = await M.call('spaces_list');
  assert.ok(!mainList.spaces.some((x: { name: string }) => x.name === 'isolated'));
});

// Input whose own handler replaces the top document mid-action: the action already worked, so
// the call must succeed, and the new document must still keep human input out.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let tabId: number;

before(async () => {
  await h.start();
  A = await h.agent('navigate-input');
  ({ tabId } = await A.call('spaces_create', { name: 'navigate-input' }));
});
after(async () => {
  await h.stop();
});

async function setup(html: string, script: string) {
  await A.call('browser_navigate', { tabId, url: `${SITE}/index.html` });
  await A.call('browser_evaluate', { tabId, expression: `(() => { const d = document.createElement('div'); d.innerHTML = ${JSON.stringify(html)}; document.body.prepend(d); ${script}; return 1; })()` });
}

async function landedOn(hash: string) {
  for (let i = 0; i < 40; i++) {
    const r = await A.call('browser_evaluate', { tabId, expression: 'location.href' }).catch(() => null);
    if (r && r.value === `about:blank#${hash}`) return true;
    await sleep(100);
  }
  return false;
}

test('Enter whose keydown navigates the page succeeds', async () => {
  await setup('<input id="navk">', `document.getElementById('navk').addEventListener('keydown', (e) => { if (e.key === 'Enter') location.href = 'about:blank#enter'; })`);
  await A.call('browser_click', { tabId, target: '#navk' });
  await A.call('browser_press', { tabId, keys: 'Enter' });
  assert.ok(await landedOn('enter'), 'the page navigated');
});

test('the document an action navigated to still keeps human input out', async () => {
  await setup('<input id="navh">', `document.getElementById('navh').addEventListener('keydown', (e) => { if (e.key === 'Enter') location.href = '/index.html?landed=1'; })`);
  await A.call('browser_click', { tabId, target: '#navh' });
  await A.call('browser_press', { tabId, keys: 'Enter' });
  await A.call('browser_wait', { tabId, urlIncludes: 'landed=1', timeoutMs: 5000 });
  // Count only input that reaches the page's own content, not the shield's blocker.
  await A.call('browser_evaluate', { tabId, expression: `(() => { window.__human = 0; const pad = document.createElement('div'); pad.style.cssText = 'position:fixed;inset:0'; pad.addEventListener('mousedown', () => window.__human++); document.body.append(pad); return 1; })()` });
  const human = await h.humanSession('landed=1');
  await h.humanClick(human, 40, 40);
  await sleep(200);
  assert.equal((await A.call('browser_evaluate', { tabId, expression: 'location.search + ":" + window.__human' })).value, '?landed=1:0', 'a human click is blocked in the new document');
});

test('typing with submit: true succeeds when the submit navigates at once', async () => {
  await setup('<form id="navf"><input id="navq"><button>Go</button></form>', `document.getElementById('navf').addEventListener('submit', (e) => { e.preventDefault(); location.href = 'about:blank#submit'; })`);
  await A.call('browser_type', { tabId, target: '#navq', text: 'kettle', submit: true });
  assert.ok(await landedOn('submit'), 'the form submitted and the page navigated');
});

test('a click whose mousedown navigates the page succeeds', async () => {
  await setup('<button id="navm" style="padding:20px">Leave</button>', `document.getElementById('navm').addEventListener('mousedown', () => { location.href = 'about:blank#press'; })`);
  await A.call('browser_click', { tabId, target: '#navm' });
  assert.ok(await landedOn('press'), 'the page navigated');
});

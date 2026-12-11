import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let tabId: number;
let human: string;
let ext: string;

before(async () => {
  await h.start();
  A = await h.agent('dock-preferences');
  ({ tabId } = await A.call('spaces_create', { name: 'Dock preferences', url: `${SITE}/?dock=persistence` }));
  await A.call('browser_wait', { tabId, load: true });
  human = await h.humanSession('?dock=persistence');
  ext = await h.extensionPage('overview.html');
  await sleep(300);
});
after(() => h.stop());

async function gripBox() {
  const grip = await h.overlayElement(human, n => n.attributes?.some((a: string, i: number, all: string[]) => a === 'class' && all[i + 1] === 'grip'));
  assert.ok(grip);
  const { model } = await h.browser.send('DOM.getBoxModel', { backendNodeId: grip.backendNodeId }, human);
  const c = model.content;
  return { x: (c[0] + c[4]) / 2, y: (c[1] + c[5]) / 2 };
}
async function drag(dx: number, dy: number) {
  const from = await gripBox();
  await h.browser.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: from.x, y: from.y, button: 'left', clickCount: 1 }, human);
  for (let i = 1; i <= 8; i++) await h.browser.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: from.x + dx * i / 8, y: from.y + dy * i / 8, button: 'left', buttons: 1 }, human);
  await h.browser.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: from.x + dx, y: from.y + dy, button: 'left', clickCount: 1 }, human);
  await sleep(200);
}
async function reload() {
  await A.call('browser_navigate', { tabId, reload: true });
  await sleep(400);
}

test('dock position and stashed side survive navigation with checkpoint storage restricted', async () => {
  await drag(200, 130);
  const moved = await gripBox();
  const saved = await h.eval(ext, `chrome.storage.local.get('overtake.dockPos').then(v => v['overtake.dockPos'])`);
  assert.ok(saved.x > 100 && saved.y > 100, JSON.stringify(saved));
  await reload();
  const restored = await gripBox();
  assert.ok(Math.abs(restored.x - moved.x) < 2 && Math.abs(restored.y - moved.y) < 2, JSON.stringify({ moved, restored }));
  await drag(-2000, 0);
  assert.match(await h.overlayClasses(human, 'wrap'), /\bstashed\b/);
  await reload();
  assert.match(await h.overlayClasses(human, 'wrap'), /\bstashed\b/);
  assert.match(await h.overlayClasses(human, 'stash'), /\bleft\b/);
});

// Chrome finds the frame for mouse input by what it last drew. A cross-site frame that has just
// appeared is not in that yet: a click there must wait for it, not go to the page around it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, REMOTE_SITE, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let tabId: number;
const evaluate = async (expression: string) => (await A.call('browser_evaluate', { tabId, expression })).value;

before(async () => {
  await h.start();
  A = await h.agent('fresh');
  ({ tabId } = await A.call('spaces_create', { name: 'fresh' }));
});
after(() => h.stop());

test('a click on a cross-site iframe that appears as the pointer gets there lands in it', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/input-blocked.html` });
  await evaluate(`new Promise((resolve) => {
    window.seen = [];
    const el = document.createElement('iframe');
    el.style = 'position:fixed;display:none;left:200px;top:200px;width:80px;height:40px;border:0';
    el.onload = () => resolve(1);
    el.src = '${REMOTE_SITE}/input-blocked-frame.html?in=doc&busy=80';
    // The place it goes to: the page puts it there once the pointer comes.
    const slot = document.createElement('div');
    slot.id = 'slot';
    slot.style = 'position:fixed;left:200px;top:200px;width:40px;height:30px;background:teal';
    slot.onmousemove = () => { el.style.display = 'block'; };
    document.body.append(slot, el);
    window.away = () => { el.style.display = 'none'; window.seen.length = 0; };
  })`);
  const missed: number[] = [];
  for (let i = 0; i < 12; i++) {
    await A.call('browser_hover', { tabId, target: '#slow' });
    await evaluate('window.away()');
    await sleep(60);
    await A.call('browser_click', { tabId, target: '#slot' });
    for (let k = 0; k < 10 && !(await evaluate('window.seen.length')); k++) await sleep(50);
    if (!(await evaluate('window.seen.length'))) missed.push(i);
  }
  assert.deepEqual(missed, []);
});

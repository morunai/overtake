// A viewport screenshot whose window changes size between reading the viewport and the capture
// (the "debugging this browser" bar sliding in, a window manager settling a new window) must
// still come back with an image of the size it reports.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, pngSize, sleep } from './harness.ts';
import type { Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let space: { spaceId: number; tabId: number };

before(async () => {
  await h.start();
  A = await h.agent('screenshot-settle');
  space = await A.call('spaces_create', { name: 'settle', url: `${SITE}/` });
  await sleep(500);
});
after(() => h.stop());

test('a window that changes size just before the capture does not leave an image the size of the old viewport', async () => {
  const { targetInfos } = await h.browser.send('Target.getTargets');
  const worker = targetInfos.find((t: { url: string; type: string }) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  assert.ok(worker);
  const { sessionId: sw } = await h.browser.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  try {
    const before = await A.call('browser_screenshot', { tabId: space.tabId });
    const first = before.viewport;
    // Once, right before the first capture, the window gets smaller and the page has
    // seen it. The capture then differs from the viewport read earlier.
    await h.eval(sw, `(() => {
      const send = chrome.debugger.sendCommand;
      globalThis.shrinkTest = { shrunk: 0, restore: () => { chrome.debugger.sendCommand = send; } };
      chrome.debugger.sendCommand = async (...args) => {
        if (args[1] === 'Page.captureScreenshot' && !shrinkTest.shrunk) {
          shrinkTest.shrunk = 1;
          const tab = await chrome.tabs.get(args[0].tabId);
          const win = await chrome.windows.get(tab.windowId);
          await chrome.windows.update(tab.windowId, { left: 0, top: 0, width: 700, height: 500 });
          const read = async () => (await send.call(chrome.debugger, args[0], 'Runtime.evaluate', { expression: 'innerHeight', returnByValue: true })).result.value;
          for (let i = 0; i < 100 && (await read()) === ${first.height}; i++) await new Promise((r) => setTimeout(r, 50));
          shrinkTest.shrunk = 2;
        }
        return send.apply(chrome.debugger, args);
      };
    })()`);
    const r = await A.callRaw('browser_screenshot', { tabId: space.tabId });
    assert.ok(!r.isError, JSON.stringify(r.content));
    assert.equal(await h.eval(sw, 'shrinkTest.shrunk'), 2, 'the window was resized before the capture');
    const img = r.content.find((c: { type: string }) => c.type === 'image');
    const meta = JSON.parse(r.content.find((c: { type: string }) => c.type === 'text').text);
    assert.ok(meta.viewport.height < first.height, `the viewport reported is the new one: ${meta.viewport.height} vs ${first.height}`);
    assert.equal(pngSize(img.data).height, meta.viewport.height);
  } finally {
    await h.eval(sw, 'shrinkTest.restore()').catch(() => {});
  }
});

test('a screenshot whose page is replaced while it is taken shows the new page, and does not wait for the deadline', async () => {
  const { targetInfos } = await h.browser.send('Target.getTargets');
  const worker = targetInfos.find((t: { url: string; type: string }) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  const { sessionId: sw } = await h.browser.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  try {
    // Chrome gives no answer to such a capture, but only when the moment is right: here the first
    // capture gets none for sure, and the page is replaced.
    await h.eval(sw, `(() => {
      const send = chrome.debugger.sendCommand;
      globalThis.lostTest = { captures: 0, restore: () => { chrome.debugger.sendCommand = send; } };
      chrome.debugger.sendCommand = (...args) => {
        if (args[1] !== 'Page.captureScreenshot' || lostTest.captures++) return send.apply(chrome.debugger, args);
        void send.call(chrome.debugger, args[0], 'Page.navigate', { url: '${SITE}/shop?replaced=1' });
        return new Promise(() => {});
      };
    })()`);
    const from = Date.now();
    const r = await A.callRaw('browser_screenshot', { tabId: space.tabId });
    const took = Date.now() - from;
    assert.ok(!r.isError, JSON.stringify(r.content));
    assert.ok(took < 20_000, `${took} ms`);
    assert.ok(await h.eval<number>(sw, 'lostTest.captures') >= 3, 'the lost one, the one that shows it is lost, and the picture');
    assert.match((await A.call('browser_evaluate', { tabId: space.tabId, expression: 'location.href' })).value, /replaced=1/);
  } finally {
    await h.eval(sw, 'lostTest.restore()').catch(() => {});
  }
});

test('a screenshot that is only slow after a new page came up is answered once the second capture is over', async () => {
  const { targetInfos } = await h.browser.send('Target.getTargets');
  const worker = targetInfos.find((t: { url: string; type: string }) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  const { sessionId: sw } = await h.browser.send('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
  try {
    // The first capture is taken on the new page and answered once a second one was asked for,
    // which takes a second longer.
    await h.eval(sw, `(() => {
      const send = chrome.debugger.sendCommand;
      const pause = (ms) => new Promise((r) => setTimeout(r, ms));
      globalThis.slowTest = { captures: 0, running: 0, restore: () => { chrome.debugger.sendCommand = send; } };
      chrome.debugger.sendCommand = async (...args) => {
        if (args[1] !== 'Page.captureScreenshot') return send.apply(chrome.debugger, args);
        const first = !slowTest.captures++;
        slowTest.running++;
        try {
          if (!first) await pause(1000);
          else {
            await send.call(chrome.debugger, args[0], 'Page.navigate', { url: '${SITE}/shop?slow=1' });
            for (let i = 0; i < 500 && slowTest.captures < 2; i++) await pause(10);
          }
          return await send.apply(chrome.debugger, args);
        } finally { slowTest.running--; }
      };
    })()`);
    const r = await A.callRaw('browser_screenshot', { tabId: space.tabId });
    const { captures, running } = await h.eval<{ captures: number; running: number }>(sw, '({ captures: slowTest.captures, running: slowTest.running })');
    assert.ok(!r.isError, JSON.stringify(r.content));
    assert.equal(captures, 2, 'the slow one and the second one, whose picture is not used');
    assert.equal(running, 0, 'no capture runs beside the next command');
  } finally {
    await h.eval(sw, 'slowTest.restore()').catch(() => {});
  }
});

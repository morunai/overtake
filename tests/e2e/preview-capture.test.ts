// While an overview page is open, the extension captures each Space's page every few seconds for
// its card, beside whatever the agent does. A CDP capture (Page.captureScreenshot) changes how
// Chrome treats the page while it runs: with an emulated device, input coordinates are divided by
// its pixel ratio, and the emulation in force at the start is put back at the end. A preview
// captured that way made an agent click land elsewhere (and its typing go nowhere), and undid a
// reset of the emulation.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let tabId: number;
let sw: string; // harness session on the extension's service worker
let ext: string; // harness session on the overview page

before(async () => {
  await h.start();
  A = await h.agent('preview-capture');
  ({ tabId } = await A.call('spaces_create', { name: 'captured' }));
  const { targetInfos } = await h.browser.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
  const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  assert.ok(worker);
  ({ sessionId: sw } = await h.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: worker.targetId, flatten: true }));
  // Note each preview capture, by either API, as it starts, and the input and emulation
  // commands sent for the tab while a CDP capture runs.
  await h.eval(sw, `(() => {
    globalThis.shots = { running: 0, started: 0, beside: [] };
    const send = chrome.debugger.sendCommand;
    chrome.debugger.sendCommand = async (...args) => {
      const [target, method] = args;
      if (target.tabId === ${tabId} && method === 'Page.captureScreenshot') {
        shots.running++; shots.started++;
        try { return await send.apply(chrome.debugger, args); } finally { shots.running--; }
      }
      if (target.tabId === ${tabId} && shots.running && /^(Input|Emulation)\\./.test(method)) shots.beside.push(method);
      return send.apply(chrome.debugger, args);
    };
    const copy = chrome.tabs.captureVisibleTab;
    chrome.tabs.captureVisibleTab = (...args) => { shots.started++; return copy.apply(chrome.tabs, args); };
  })()`);
  ext = await h.extensionPage('overview.html', { background: true });
});
after(() => h.stop());

/** Wait until the next preview capture has just started. */
async function captureStarts() {
  const from = await h.eval<number>(sw, 'shots.started');
  for (let i = 0; i < 1000; i++) {
    if (await h.eval(sw, `shots.started > ${from}`)) return;
    await sleep(2);
  }
  assert.fail('the overview captured no preview');
}

const evaluate = (expression: string) => A.call('browser_evaluate', { tabId, expression }).then((r: { value: unknown }) => r.value);

test('resetting an emulated device while a preview is captured sticks', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/?reset=1` });
  await A.call('browser_emulate', { tabId, device: 'iPhone 15' });
  assert.deepEqual(await evaluate('[innerWidth, devicePixelRatio]'), [393, 3]);
  await captureStarts();
  await A.call('browser_emulate', { tabId, reset: true });
  await sleep(500);
  await A.call('browser_navigate', { tabId, url: `${SITE}/?reset=2` });
  const [width, ratio] = (await evaluate('[innerWidth, devicePixelRatio]')) as number[];
  assert.ok(width > 393 && ratio !== 3, `still emulated: ${width} px wide at ratio ${ratio}`);
  assert.deepEqual(await h.eval(sw, 'shots.beside'), [], 'no command ran beside a capture');
  // The overview still shows the Space's page.
  assert.match(await h.eval<string>(ext, `document.querySelector('.card .shot img')?.src ?? ''`), /^data:image\/jpeg;base64,/);
});

test('typing and clicking on an emulated device land while previews are captured', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/?phone=1` });
  await A.call('browser_emulate', { tabId, device: 'iPhone 15' });
  for (let i = 1; i <= 3; i++) {
    await captureStarts();
    await A.call('browser_click', { tabId, target: '#btn' });
    assert.equal(await evaluate(`document.getElementById('count').dataset.count`), String(i));
  }
  await captureStarts();
  assert.equal((await A.call('browser_type', { tabId, target: '#name', text: 'hello', slowly: true })).value, 'hello');
  assert.deepEqual(await h.eval(sw, 'shots.beside'), [], 'no command ran beside a capture');
  await A.call('browser_emulate', { tabId, reset: true });
});

test('browser_type says so when the field it clicked did not take the focus', async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/?no-focus=1` });
  await evaluate(`(() => { document.getElementById('name').addEventListener('focus', (e) => e.target.blur()); window.keys = ''; addEventListener('keydown', (e) => { keys += e.key; }); })()`);
  for (const slowly of [true, false]) {
    await assert.rejects(A.call('browser_type', { tabId, target: '#name', text: 'hello', slowly }), (e: Error & { code?: string }) => {
      assert.equal(e.code, 'ELEMENT_NOT_ACTIONABLE', e.message);
      assert.match(e.message, /did not take the focus, so nothing was typed/);
      return true;
    });
  }
  assert.equal(await evaluate('keys'), '');
  // A target that is not a text field may leave the focus anywhere: the keys still go out.
  assert.equal((await A.call('browser_type', { tabId, target: '#title', text: 'ab', slowly: true })).value, null);
  assert.equal(await evaluate('keys'), 'ab');
});

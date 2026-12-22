// An HTML document in an <object> or <embed> has an input shield of its own, like one in an iframe:
// the agent's input must be routed to it, or it is reported as done and never lands. The same
// elements also hold pictures, whose input belongs to the page around them.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { Harness, REMOTE_SITE, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let tabId: number;
const evaluate = async (expression: string) => (await A.call('browser_evaluate', { tabId, expression })).value;

before(async () => {
  await h.start();
  A = await h.agent('embedded');
  ({ tabId } = await A.call('spaces_create', { name: 'embedded' }));
});
after(() => h.stop());

/** Puts `url` in the page as `tag`, off the page's corner and with a border and padding. */
async function put(tag: 'object' | 'embed', url: string, type: string, width = 320, height = 90) {
  await A.call('browser_navigate', { tabId, url: `${SITE}/input-blocked.html` });
  await evaluate(`new Promise((resolve) => {
    window.seen = []; window.hits = 0;
    const el = document.createElement('${tag}');
    el.id = 'doc'; el.type = '${type}';
    el.style = 'display:block;width:${width}px;height:${height}px;margin:30px;border:7px solid;padding:5px';
    el.addEventListener('click', () => window.hits++);
    el.addEventListener('load', () => resolve(1));
    el.${tag === 'object' ? 'data' : 'src'} = '${url}';
    document.body.prepend(el);
    setTimeout(resolve, 3000, 0);
  })`);
}

for (const tag of ['iframe', 'embed'] as const) test(`a click on a PDF in an <${tag}> goes through to Chrome's viewer`, async () => {
  await A.call('browser_navigate', { tabId, url: `${SITE}/input-blocked.html` });
  await evaluate(`(() => { const el = document.createElement('${tag}'); el.id = 'doc'; el.src = '/doc.pdf'; el.width = 320; el.height = 200; document.body.prepend(el); return 1; })()`);
  // Chrome ends the debugger session when the viewer's frame comes up, and Overtake attaches again.
  const viewer = () => A.call('browser_frames', { tabId }).then((r) => r.frames.filter((f: { url: string }) => f.url.startsWith('chrome-extension://')).length, () => 0);
  for (let i = 0, up = 0; i < 50 && up < 3; i++, await sleep(100)) up = await viewer() >= 2 ? up + 1 : 0;
  await A.call('browser_click', { tabId, target: '#doc' });
  assert.equal(await evaluate('document.activeElement.id'), 'doc');
});

for (const tag of ['object', 'embed'] as const) for (const [where, site] of [['same-site', SITE], ['cross-site', REMOTE_SITE]] as const) {
  test(`a click and keys reach a ${where} document in an <${tag}>`, async () => {
    const url = `${site}/input-blocked-frame.html?in=doc`;
    const seen = async () => await evaluate('window.seen') as string[];
    // A cross-site document that has just loaded can miss input (#143): try again, a few times. The
    // shield this file is about keeps out every try.
    const reaches = async (what: string, act: () => Promise<unknown>) => {
      for (let i = 0; i < 4 && !(await seen()).includes(what); i++) {
        await act();
        for (let k = 0; k < 20 && !(await seen()).includes(what); k++) await sleep(50);
      }
      assert.ok((await seen()).includes(what), `${what} did not arrive: ${JSON.stringify(await seen())}`);
    };
    // A click goes to the element's center: sized so that the button is there, then the field.
    await put(tag, url, 'text/html', 70, 34);
    await reaches('doc:click', () => A.call('browser_click', { tabId, target: '#doc' }));
    await put(tag, url, 'text/html', 300, 34);
    await reaches('doc:key z', async () => {
      await A.call('browser_click', { tabId, target: '#doc' });
      await A.call('browser_press', { tabId, keys: 'z' });
    });
    await reaches('doc:key q', () => A.call('browser_type', { tabId, text: 'q', slowly: true }));
    // And the page around it still takes input.
    await A.call('browser_type', { tabId, target: '#slow', text: 'after' });
    assert.equal(await evaluate(`document.getElementById('slow').value`), 'after');
  });

  if (where === 'same-site') test(`a click on a picture in an <${tag}> reaches the page`, async () => {
    await put(tag, `data:image/svg+xml,<svg xmlns='http://www.w3.org/2000/svg' width='300' height='80'><rect width='300' height='80' fill='teal'/></svg>`.replaceAll("'", '%22').replaceAll('<', '%3C').replaceAll('>', '%3E'), 'image/svg+xml');
    await A.call('browser_click', { tabId, target: '#doc' });
    await put(tag, 'data:image/gif;base64,R0lGODlhAQABAAAAACH5BAEKAAEALAAAAAABAAEAAAICTAEAOw==', 'image/gif');
    await A.call('browser_click', { tabId, target: '#doc' });
    assert.equal(await evaluate('window.hits'), 1);
  });
}

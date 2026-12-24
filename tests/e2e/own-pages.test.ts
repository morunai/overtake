// The extension's own pages (the overview, the popup) can do what only the person may: give a Space
// back, assign it, turn updates off. No agent gets one into a tab it drives, however it tries.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Harness, SITE, sleep, type Agent } from './harness.ts';
import { BrokerClient } from '../../mcp/broker-client.ts';

const h = new Harness();
let A: Agent;
let ext: string;
let own: string;
before(async () => {
  await h.start();
  A = await h.agent('own pages');
  ext = await h.extensionPage('overview.html');
  own = `chrome-extension://${h.extensionId}/overview.html`;
});
after(() => h.stop());

const tabUrl = (tabId: number) => h.eval<string>(ext, `chrome.tabs.get(${tabId}).then(t => t.url)`);
/** Whether script of the agent runs with the extension's rights in the tab. */
async function reached(tabId: number): Promise<unknown> {
  return A.call('browser_evaluate', { tabId, expression: 'typeof chrome !== "undefined" && !!chrome.runtime?.getManifest && chrome.runtime.getManifest().name' }).then((r) => r?.value ?? r, () => false);
}

test('an attached tab does not go to an extension page: tools, raw CDP, new tabs and Spaces', async () => {
  const { tabId, spaceId } = await A.call('spaces_create', { name: 'own', url: `${SITE}/index.html` });
  await A.call('browser_snapshot', { tabId });
  const errors: string[] = [];
  const goes = async (f: () => Promise<unknown>) => {
    await f().then(() => errors.push('allowed'), (e: Error & { code?: string }) => errors.push(e.code ?? e.message));
    assert.ok(!(await reached(tabId)), `script ran in the extension page (${errors.join()})`);
    assert.notEqual(await tabUrl(tabId), own);
  };
  await goes(() => A.call('browser_cdp', { tabId, method: 'Page.navigate', params: { url: own } }));
  await goes(() => A.call('browser_navigate', { tabId, url: own }));
  await goes(() => A.call('browser_navigate', { tabId, url: `view-source:${own.toUpperCase().replace('OVERVIEW.HTML', 'overview.html')}` }));
  await goes(() => A.call('browser_navigate', { tabId, url: `chrome-extension://${h.extensionId}/popup.html` }));
  assert.ok(!errors.includes('allowed'), errors.join());
  await assert.rejects(A.call('browser_tabs', { action: 'create', spaceId, url: own }));
  await assert.rejects(A.call('spaces_create', { name: 'x', url: own }));
});

test('history does not lead back to an extension page the person opened in the tab, and nothing set up before runs in it', async () => {
  const { tabId, spaceId } = await A.call('spaces_create', { name: 'back', url: `${SITE}/index.html` });
  await A.call('browser_snapshot', { tabId });
  const go = (url: string) => h.eval(ext, `chrome.tabs.update(${tabId}, { url: ${JSON.stringify(url)} }).then(() => true)`);
  await h.humanAction(ext, 'takeover', spaceId);
  await go(own);
  for (let i = 0; i < 50 && (await tabUrl(tabId)) !== own; i++) await sleep(100);
  assert.equal(await tabUrl(tabId), own, 'the person may');
  await go(`${SITE}/index.html`);
  await sleep(700);
  await h.humanAction(ext, 'giveback', spaceId);
  await A.call('space_wait_for_control', { spaceId, timeoutMs: 5000 });

  // Script that would leave a trace with the extension's rights.
  const mark = `if (location.protocol === 'chrome-extension:') chrome.storage.local.set({ reachedByAgent: location.href })`;
  await A.call('browser_cdp', { tabId, method: 'Page.addScriptToEvaluateOnNewDocument', params: { source: mark } });
  const hist = await A.call('browser_cdp', { tabId, method: 'Page.getNavigationHistory' });
  const entry = hist.entries.find((e: { url: string }) => e.url === own);
  assert.ok(entry, 'the entry is there');
  for (const back of [
    () => A.call('browser_cdp', { tabId, method: 'Page.navigateToHistoryEntry', params: { entryId: entry.id } }),
    () => A.call('browser_evaluate', { tabId, expression: 'setTimeout(() => history.back(), 0); 1' }),
  ]) {
    await back().catch(() => {});
    for (let i = 0; i < 8; i++) {
      assert.ok(!(await reached(tabId)), 'script ran in the extension page');
      await sleep(100);
    }
    assert.notEqual(await tabUrl(tabId), own);
    await A.call('browser_navigate', { tabId, url: `${SITE}/index.html` }).catch(() => A.call('browser_navigate', { tabId, url: `${SITE}/index.html` }));
  }
  assert.deepEqual(await h.eval(ext, `chrome.storage.local.get('reachedByAgent')`), {});
});

test('a raw broker request, past the MCP server\'s own checks, is refused by the extension', async () => {
  const c = new BrokerClient({ agentName: 'raw own pages', socketPath: join(h.home, 'run', 'broker.sock'), token: readFileSync(join(h.home, 'token'), 'utf8').trim() });
  try {
    const s = await c.request<{ spaceId: number; tabs: { tabId: number }[] }>('spaces.create', { name: 'raw', url: `${SITE}/index.html` });
    const { tabId } = s.tabs[0];
    for (const [op, args] of [
      ['tabs.navigate', { tabId, url: own }], ['tabs.create', { spaceId: s.spaceId, url: own }],
      ['cdp', { tabId, method: 'Page.navigate', params: { url: own } }],
    ] as const) await assert.rejects(c.request(op, args), /not allowed|only accepts http/, op);
  } finally {
    c.close();
  }
});

test('a blank page the agent opens belongs to the page before it', async () => {
  const { tabId, spaceId } = await A.call('spaces_create', { name: 'blank', url: 'about:blank' });
  const cdp = (method: string, params = {}) => A.call('browser_cdp', { tabId, method, params });
  const value = async (expression: string) => (await A.call('browser_evaluate', { tabId, expression })).value;
  const home = () => A.call('browser_navigate', { tabId, url: `${SITE}/index.html` });
  assert.equal(await value('origin'), 'null');
  for (const [name, go] of [
    ['tool', () => A.call('browser_navigate', { tabId, url: 'about:blank' })],
    ['raw CDP', () => cdp('Page.navigate', { url: 'about:blank' })],
    ['a query', () => cdp('Page.navigate', { url: 'about:blank?x' })],
  ] as const) {
    await home();
    const r = await go();
    assert.ok(r.loaderId || r.loaded, name);
    assert.match(await value('location.href'), /^about:blank/, name);
    assert.equal(await value('origin'), SITE, name);
  }
  // Blank already: a new document again, and no new one for a fragment.
  await cdp('Page.navigate', { url: 'about:blank' });
  await value('window.kept = 1');
  assert.ok((await cdp('Page.navigate', { url: 'about:blank' })).loaderId);
  assert.equal(await value('typeof kept'), 'undefined');
  await value('window.kept = 1');
  assert.equal((await cdp('Page.navigate', { url: 'about:blank#x' })).loaderId, undefined);
  assert.equal(await value('kept + location.href'), '1about:blank#x');
  // A frame of the page.
  await home();
  await value(`new Promise((r) => { const f = document.createElement('iframe'); f.id = 'blanked'; f.src = '/index.html?f'; f.onload = () => r(1); document.body.append(f); })`);
  const { frameTree } = await cdp('Page.getFrameTree');
  const frame = frameTree.childFrames.find((c: { frame: { url: string } }) => c.frame.url.endsWith('?f')).frame.id;
  await cdp('Page.navigate', { url: 'about:blank', frameId: frame });
  assert.equal(await value(`(() => { const w = document.getElementById('blanked').contentWindow; return w.location.href + ' ' + w.origin; })()`), `about:blank ${SITE}`);
  await A.call('spaces_close', { spaceId });
});

test('a tab stopped on its way to an extension page is left on a blank page of the site before it', async () => {
  const { tabId, spaceId } = await A.call('spaces_create', { name: 'stopped', url: `${SITE}/index.html` });
  await h.humanAction(ext, 'takeover', spaceId);
  for (const url of [own, `${SITE}/index.html`]) {
    await h.eval(ext, `chrome.tabs.update(${tabId}, { url: ${JSON.stringify(url)} }).then(() => true)`);
    for (let i = 0; i < 50 && (await tabUrl(tabId)) !== url; i++) await sleep(100);
  }
  await sleep(500);
  await h.humanAction(ext, 'giveback', spaceId);
  await A.call('space_wait_for_control', { spaceId, timeoutMs: 5000 });
  await A.call('browser_evaluate', { tabId, expression: 'setTimeout(() => history.back(), 0); 1' });
  for (let i = 0; i < 50 && (await tabUrl(tabId)) !== 'about:blank'; i++) await sleep(100);
  assert.equal(await tabUrl(tabId), 'about:blank');
  await assert.rejects(A.call('browser_evaluate', { tabId, expression: '1' }), /PROTECTED_PAGE/, 'told once');
  assert.equal((await A.call('browser_evaluate', { tabId, expression: 'origin' })).value, SITE);
  await A.call('spaces_close', { spaceId });
});

test('after an extension reload (what an update does), the history of a tab in a Space starts at its page', async () => {
  const { tabId, spaceId } = await A.call('spaces_create', { name: 'history', url: `${SITE}/index.html?one` });
  await A.call('browser_navigate', { tabId, url: `${SITE}/index.html?two` });
  const entries = async () => (await A.call('browser_cdp', { tabId, method: 'Page.getNavigationHistory' })).entries.map((e: { url: string }) => e.url);
  assert.ok((await entries()).length > 1);
  await sleep(1500); // the checkpoint of the Space
  await h.browser.send('Extensions.loadUnpacked', { path: join(process.cwd(), 'dist', 'extension') });
  await sleep(2500);
  let claimed = false;
  for (let i = 0; i < 40 && !claimed; i++) claimed = await A.call('space_claim', { spaceId }).then(() => true, () => sleep(250).then(() => false));
  assert.ok(claimed);
  assert.deepEqual(await entries(), [`${SITE}/index.html?two`]);
  // Once: what comes after stays.
  await A.call('browser_navigate', { tabId, url: `${SITE}/index.html?three` });
  assert.equal((await entries()).length, 2);
  await A.call('spaces_close', { spaceId });
});

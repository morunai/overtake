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

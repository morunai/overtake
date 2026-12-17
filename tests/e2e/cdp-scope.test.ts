// Raw CDP methods that name a site act on that site's data across the whole profile.
// An agent may only aim them at the site of the tab it owns (evaluation report A-1).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { Harness, REMOTE_SITE, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
const OTHER = REMOTE_SITE;
const code = (e: unknown) => (e as { code?: string }).code;
let A: Agent;
let V: Agent;

before(async () => {
  await h.start();
  A = await h.agent('scope-agent');
  V = await h.agent('other-site-owner');
});
after(() => h.stop());

test('raw CDP cannot clear, write, delete or read another origin\'s storage and cookies', async () => {
  // Another site, open in a tab this agent does not own.
  const other = await V.call('spaces_create', { name: 'other site', url: `${OTHER}/` });
  await V.call('browser_wait', { tabId: other.tabId, load: true });
  await V.call('browser_evaluate', { tabId: other.tabId, expression: `localStorage.setItem('outside', 'kept'); true` });
  await V.call('browser_cdp', { tabId: other.tabId, method: 'Network.setCookie', params: { name: 'victim', value: 'v1', url: `${OTHER}/`, httpOnly: true } });

  const own = await A.call('spaces_create', { name: 'scope', url: `${SITE}/` });
  await A.call('browser_wait', { tabId: own.tabId, load: true });
  const denied = async (method: string, params: Record<string, unknown>) => {
    await assert.rejects(A.call('browser_cdp', { tabId: own.tabId, method, params }), (e) => code(e) === 'CDP_METHOD_DENIED', method);
  };
  await denied('Storage.clearDataForOrigin', { origin: OTHER, storageTypes: 'local_storage' });
  await denied('Storage.clearDataForOrigin', { origin: OTHER, storageTypes: 'all' });
  await denied('Storage.clearDataForStorageKey', { storageKey: `${OTHER}/`, storageTypes: 'all' });
  await denied('Network.setCookie', { name: 'planted', value: 'x', url: `${OTHER}/` });
  await denied('Network.setCookie', { name: 'planted', value: 'x', domain: 'localhost' });
  await denied('Network.deleteCookies', { name: 'victim', url: `${OTHER}/` });
  await denied('Network.deleteCookies', { name: 'victim', domain: 'localhost' });
  await denied('Network.getCookies', { urls: [`${OTHER}/`] });
  await denied('Storage.clearCookies', {});

  // The other site's data is untouched.
  const ls = await V.call('browser_evaluate', { tabId: other.tabId, expression: `localStorage.getItem('outside')` });
  assert.equal(ls.value, 'kept');
  const jar = await V.call('browser_cdp', { tabId: other.tabId, method: 'Network.getCookies', params: {} });
  const names = jar.cookies.map((c: { name: string }) => c.name);
  assert.ok(names.includes('victim'), 'the HttpOnly cookie survives');
  assert.ok(!names.includes('planted'), 'no cookie was planted');
});

test('raw CDP still works on the tab\'s own origin', async () => {
  const own = await A.call('spaces_create', { name: 'own site', url: `${SITE}/` });
  await A.call('browser_wait', { tabId: own.tabId, load: true });
  await A.call('browser_evaluate', { tabId: own.tabId, expression: `localStorage.setItem('mine', '1'); true` });
  await A.call('browser_cdp', { tabId: own.tabId, method: 'Network.setCookie', params: { name: 'mine', value: 'm1', url: `${SITE}/` } });
  let jar = await A.call('browser_cdp', { tabId: own.tabId, method: 'Network.getCookies', params: { urls: [`${SITE}/`] } });
  assert.ok(jar.cookies.some((c: { name: string }) => c.name === 'mine'));
  await A.call('browser_cdp', { tabId: own.tabId, method: 'Network.deleteCookies', params: { name: 'mine', url: `${SITE}/` } });
  jar = await A.call('browser_cdp', { tabId: own.tabId, method: 'Network.getCookies', params: {} });
  assert.ok(!jar.cookies.some((c: { name: string }) => c.name === 'mine'));
  await A.call('browser_cdp', { tabId: own.tabId, method: 'Storage.clearDataForOrigin', params: { origin: SITE, storageTypes: 'local_storage' } });
  // The browser clears its copy before replying; the page's cached copy hears of it a moment
  // later (slow on software-rendered runners). Give that notice up to 3 s to arrive.
  let ls = await A.call('browser_evaluate', { tabId: own.tabId, expression: `localStorage.getItem('mine')` });
  for (let end = Date.now() + 3000; ls.value !== null && Date.now() < end; await sleep(100)) {
    ls = await A.call('browser_evaluate', { tabId: own.tabId, expression: `localStorage.getItem('mine')` });
  }
  assert.equal(ls.value, null);
});

test('raw CDP cannot load another site with its credentials or clear profile-wide background data', async () => {
  const own = await A.call('spaces_create', { name: 'loads', url: `${SITE}/` });
  await A.call('browser_wait', { tabId: own.tabId, load: true });
  const tree = await A.call('browser_cdp', { tabId: own.tabId, method: 'Page.getFrameTree', params: {} });
  const frameId = tree.frameTree.frame.id;
  const options = { disableCache: true, includeCredentials: true };
  const denied = async (method: string, params: Record<string, unknown>) => {
    await assert.rejects(A.call('browser_cdp', { tabId: own.tabId, method, params }), (e) => code(e) === 'CDP_METHOD_DENIED', method);
  };
  await denied('Network.loadNetworkResource', { frameId, url: `${OTHER}/`, options });
  await denied('BackgroundService.clearEvents', { service: 'pushMessaging' });
  await denied('BackgroundService.setRecording', { shouldRecord: true, service: 'pushMessaging' });
  await denied('PWA.uninstall', { manifestId: `${OTHER}/manifest.json` });

  const r = await A.call('browser_cdp', { tabId: own.tabId, method: 'Network.loadNetworkResource', params: { frameId, url: `${SITE}/`, options } });
  assert.equal(r.resource.success, true, 'the tab\'s own origin still loads');
});

test('a Space whose page is slow to commit is ready for a scoped call and for page script once spaces_create returns', async () => {
  // The response headers come late, so the tab sits on its empty initial document for a while.
  // A slow browser does the same with an ordinary page; here the delay is forced.
  const slow = createServer((_req, res) => {
    setTimeout(() => { res.setHeader('content-type', 'text/html'); res.end('<!doctype html><title>slow</title><p>slow page</p>'); }, 1500);
  });
  await new Promise<void>((r) => slow.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(slow.address() as AddressInfo).port}`;
  try {
    const own = await A.call('spaces_create', { name: 'slow commit', url: `${origin}/` });
    // At once, as an agent would: no wait in between.
    const set = await A.call('browser_cdp', { tabId: own.tabId, method: 'Network.setCookie', params: { name: 'slow', value: '1', url: `${origin}/` } });
    assert.equal(set.success, true, 'the cookie of the tab\'s own site is set');
    const r = await A.call('browser_evaluate', { tabId: own.tabId, expression: `localStorage.setItem('slow', '1'); location.href` });
    assert.equal(r.ok, true, `evaluate ran in the page, not its empty initial document: ${r.exception}`);
    assert.equal(r.value, `${origin}/`);
  } finally {
    slow.closeAllConnections();
    await new Promise((r) => slow.close(r));
  }
});

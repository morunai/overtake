import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BrokerClient } from '../../mcp/broker-client.ts';
import { PROTOCOL_VERSION } from '../../shared/protocol.ts';
import { Harness, SITE, sleep, type Agent } from './harness.ts';

const h = new Harness();
let A: Agent;
let B: Agent;
let ext: string;

before(async () => { await h.start(); A = await h.agent('restart-owner'); });
after(() => h.stop());

async function eventually<T>(fn: () => Promise<T>, accept: (v: T) => boolean): Promise<T> {
  let last: unknown;
  for (let i = 0; i < 150; i++) {
    try { const value = await fn(); last = value; if (accept(value)) return value; } catch (e) { last = e; /* Chrome/broker is still starting */ }
    await sleep(100);
  }
  throw new Error(`recovery did not finish; last: ${String(JSON.stringify(last) ?? last).slice(0, 600)}`);
}

async function ui() { return h.eval(ext, `chrome.runtime.sendMessage({ type: 'overtake:ui:get' })`); }

test('after a Chrome quit, Spaces wait until their original session or the human reopens them, released and with protected human tabs', async () => {
  const s = await A.call('spaces_create', { name: 'Before rename', url: `${SITE}/?restore=agent` });
  const takeover = await A.call('spaces_create', { name: 'Human takeover', url: `${SITE}/?restore=takeover` });
  const paused = await A.call('spaces_create', { name: 'Human pause', url: `${SITE}/?restore=pause` });
  const closed = await A.call('spaces_create', { name: 'Closed permanently', url: `${SITE}/` });
  await A.call('spaces_close', { spaceId: closed.spaceId });
  await A.call('spaces_rename', { spaceId: s.spaceId, name: 'Recovered task' });
  ext = await h.extensionPage('overview.html');
  const humanTab = await h.eval<number>(ext, `chrome.tabs.create({ windowId: ${s.windowId}, url: '${SITE}/?restore=human', active: false }).then(t => t.id)`);
  const untouched = await h.eval<number>(ext, `chrome.tabs.create({ windowId: ${s.windowId}, url: '${SITE}/?restore=untouched', active: false }).then(t => t.id)`);
  await eventually(() => A.call('browser_tabs', { action: 'list', spaceId: s.spaceId }), (r) => r.tabs?.length === 3);
  await A.call('browser_tabs', { action: 'adopt', tabId: humanTab });
  // Persist the latest navigation and strip order, not the original create URL.
  await A.call('browser_navigate', { tabId: s.tabId, url: `${SITE}/?restore=latest` });
  await h.eval(ext, `chrome.tabs.move(${untouched}, { index: 0 })`);
  await h.humanAction(ext, 'takeover', takeover.spaceId);
  await h.humanAction(ext, 'pause', paused.spaceId);
  await A.call('browser_report', { action: 'start', tabId: s.tabId, title: 'Report must not persist' });
  await A.call('browser_report', { action: 'step', tabId: s.tabId, step: 'Interrupted step' });
  await A.call('browser_record', { action: 'start', tabId: s.tabId });
  await sleep(700);
  const originalKey = (await A.call('spaces_list')).you;
  const checkpoint = await eventually(() => h.eval<any>(ext, `chrome.storage.local.get('spaceCheckpoint').then(v => v.spaceCheckpoint)`), (c) => c.spaces.find((x: any) => x.id === s.spaceId)?.tabs[0].tabId === untouched);
  assert.doesNotMatch(JSON.stringify(checkpoint), /Report must not persist|Interrupted step|recording|cookie|statusText|ownerName/);
  assert.ok(checkpoint.spaces.find((x: any) => x.id === s.spaceId).reclaim.proof);
  assert.doesNotMatch(JSON.stringify(await ui()), /reconnectProof|reclaim|ownerProof/);

  await h.quitChrome();
  await eventually(() => A.call('browser_record', { action: 'status', tabId: s.tabId }), (r) => r.recording === false);
  // Reports remain exportable in this MCP process, but cannot collect from reused ids.
  await assert.rejects(A.call('browser_report', { action: 'step', tabId: s.tabId, step: 'Must not continue' }), /TAB_CLOSED/);
  await h.launchChrome();
  B = await h.agent('restart-owner'); // same display name is not the same session
  // Nothing opens on launch by itself, and a new session does not reopen anything.
  assert.deepEqual((await eventually(() => B.call('spaces_list'), (r) => Array.isArray(r.spaces))).spaces, []);
  ext = await h.extensionPage('overview.html');
  assert.equal((await ui()).saved.length, 3);
  // The original session reconnecting reopens its own Space before its first answer; the
  // ones the human took over or paused wait in the overview.
  const reopened = await A.call('spaces_list');
  assert.deepEqual(reopened.spaces.map((x: any) => x.spaceId), [s.spaceId]);
  const saved = (await ui()).saved;
  assert.deepEqual(saved.map((x: any) => x.spaceId).sort(), [takeover.spaceId, paused.spaceId].sort());
  assert.doesNotMatch(JSON.stringify(saved), /https?:|proof|reclaim/);
  assert.equal((await h.humanAction(ext, 'restore', takeover.spaceId)).ok, true);
  assert.equal((await h.humanAction(ext, 'restore', paused.spaceId)).ok, true);
  assert.deepEqual((await ui()).saved, []);
  const list = await eventually(() => B.call('spaces_list'), (r) => r.spaces?.length === 3);
  for (const space of list.spaces) {
    assert.equal(space.control, 'USER_CONTROL');
    assert.equal(space.userReason, 'released');
    assert.equal(space.owner, null);
    assert.equal(space.ownerConnected, false);
    await assert.rejects(B.call('space_claim', { spaceId: space.spaceId }), /NOT_OWNER/);
  }
  const recovered = list.spaces.find((x: any) => x.spaceId === s.spaceId);
  assert.equal(recovered.name, 'Recovered task');
  assert.deepEqual(recovered.tabs.map((t: any) => [t.url, t.openedBy, t.managed]), [
    [undefined, 'user', false], // no agent has adopted it: its address is the person's
    [`${SITE}/?restore=latest`, 'agent', true],
    [`${SITE}/?restore=human`, 'user', true],
  ]);
  assert.equal(await h.eval(ext, `chrome.tabs.get(${recovered.tabs[0].tabId}).then((t) => t.pendingUrl || t.url)`), `${SITE}/?restore=untouched`);
  const targets = await h.eval<any[]>(ext, 'chrome.debugger.getTargets()');
  assert.ok(targets.filter(t => recovered.tabs.some((x: any) => x.tabId === t.tabId)).every(t => !t.attached));
  const human = await h.humanSession('?restore=latest');
  await sleep(400);
  assert.doesNotMatch(await h.overlayClasses(human, 'blocker'), /\bon\b/);
  // A client copying the old public key still cannot reclaim. Its private secret differs.
  // (The original session is connected again here, so the copy is also refused as a
  // duplicate; the next test covers a copy made after the original disconnected.)
  const spoof = new BrokerClient({ socketPath: join(h.home, 'run', 'broker.sock'), token: readFileSync(join(h.home, 'token'), 'utf8').trim(), agentKey: originalKey });
  try {
    await assert.rejects(spoof.request('space.claim', { spaceId: s.spaceId }), /original session|human|already connected/);
    await assert.rejects(spoof.request('cdp', { tabId: recovered.tabs[1].tabId, method: 'Runtime.evaluate', params: { expression: '1' } }), /not owned|already connected/);
  } finally { spoof.close(); await sleep(150); }

  await A.call('space_claim', { spaceId: s.spaceId });
  const tab = recovered.tabs.find((t: any) => t.openedBy === 'agent').tabId;
  assert.equal((await A.call('browser_evaluate', { tabId: tab, expression: 'location.search' })).value, '?restore=latest');
  await assert.rejects(A.call('space_claim', { spaceId: takeover.spaceId }), /NOT_OWNER/);
  await assert.rejects(A.call('space_claim', { spaceId: paused.spaceId }), /NOT_OWNER/);
  await assert.rejects(A.call('browser_tabs', { action: 'close', tabId: recovered.tabs[2].tabId }), /TAB_PROTECTED/);
  const result = await A.call('spaces_close', { spaceId: s.spaceId });
  assert.equal(result.released, true);
  assert.deepEqual(result.keptUserTabs.sort(), [recovered.tabs[0].tabId, recovered.tabs[2].tabId].sort());
  // Human assignment is the explicit way to authorize a new session.
  const keyB = (await B.call('spaces_list')).you;
  const wait = B.call('space_wait_for_control', { spaceId: takeover.spaceId, timeoutMs: 10_000 });
  await sleep(500);
  assert.equal((await h.humanAction(ext, 'assign', takeover.spaceId, { agentKey: keyB })).ok, true);
  assert.equal((await wait).inControl, true, 'a Space that only an assignment frees is waited for');
  const assigned = (await B.call('spaces_list')).spaces.find((x: any) => x.spaceId === takeover.spaceId);
  assert.equal((await B.call('browser_evaluate', { tabId: assigned.tabs[0].tabId, expression: '1+1' })).value, 2);
});

test('service-worker restart reuses live ids, detaches debugger and never restores agent control', async () => {
  const s = await A.call('spaces_create', { name: 'Worker restart', url: `${SITE}/?restore=worker` });
  await A.call('browser_evaluate', { tabId: s.tabId, expression: '1' });
  ext = await h.extensionPage('overview.html');
  // The browser owns this domain. Stop the real worker, then wake it through the UI.
  let versionId = '';
  const listener = (m: any) => {
    if (m.method === 'ServiceWorker.workerVersionUpdated') {
      for (const v of m.params.versions) if (v.scriptURL === `chrome-extension://${h.extensionId}/background.js`) versionId = v.versionId;
    }
  };
  h.browser.listeners.add(listener);
  await h.browser.send('ServiceWorker.enable', {}, ext);
  await eventually(async () => versionId, Boolean);
  await h.browser.send('ServiceWorker.stopWorker', { versionId }, ext);
  h.browser.listeners.delete(listener);
  await sleep(400);
  await ui();
  const state = await eventually(ui, (v) => v.spaces?.some((x: any) => x.spaceId === s.spaceId && x.owner === null));
  const restored = state.spaces.find((x: any) => x.spaceId === s.spaceId);
  assert.equal(restored.control, 'USER_CONTROL');
  assert.equal(restored.windowId, s.windowId);
  assert.equal(restored.tabs[0].tabId, s.tabId);
  assert.equal((await h.eval<any[]>(ext, 'chrome.debugger.getTargets()')).find(t => t.tabId === s.tabId)?.attached, false);
  await eventually(() => A.call('space_claim', { spaceId: s.spaceId }), (r) => r.control === 'AGENT_CONTROL');
  assert.equal((await A.call('browser_evaluate', { tabId: s.tabId, expression: 'location.search' })).value, '?restore=worker');
});

test('a legacy connection copying the reclaimed owner key cannot inherit its cached private proof', async () => {
  const { default: net } = await import('node:net');
  const list = await A.call('spaces_list');
  const s = list.spaces.find((x: any) => x.name === 'Worker restart');
  assert.ok(s);
  await A.close();
  await eventually(ui, (state) => state.spaces.find((x: any) => x.spaceId === s.spaceId)?.ownerConnected === false);
  const raw = net.connect(join(h.home, 'run', 'broker.sock'));
  const messages: any[] = [];
  let buffered = '';
  raw.setEncoding('utf8');
  raw.on('data', (chunk: string) => {
    buffered += chunk;
    let end: number;
    while ((end = buffered.indexOf('\n')) >= 0) {
      messages.push(JSON.parse(buffered.slice(0, end)));
      buffered = buffered.slice(end + 1);
    }
  });
  try {
    await new Promise(resolve => raw.once('connect', resolve));
    raw.write(JSON.stringify({ t: 'hello', protocol: PROTOCOL_VERSION, token: readFileSync(join(h.home, 'token'), 'utf8').trim(), agentKey: list.you, agentName: 'legacy copy' }) + '\n');
    await eventually(async () => messages.find(m => m.t === 'welcome'), Boolean);
    const requests = [
      ['space.claim', { spaceId: s.spaceId }], ['space.resume', { spaceId: s.spaceId }], ['spaces.close', { spaceId: s.spaceId }],
      ['cdp', { tabId: s.tabs[0].tabId, method: 'Runtime.evaluate', params: { expression: '1' } }],
    ];
    for (const [i, [op, args]] of requests.entries()) {
      raw.write(JSON.stringify({ t: 'req', id: i + 1, op, args }) + '\n');
      const reply = await eventually<any>(async () => messages.find(m => m.t === 'res' && m.id === i + 1), Boolean);
      assert.equal(reply.ok, false, String(op));
      assert.equal(reply.error.code, 'NOT_OWNER', String(op));
    }
    const human = await h.humanSession('?restore=worker');
    await h.eval(human, "console.log('private worker activity after disconnect')");
    await sleep(250);
    assert.ok(!messages.some(m => m.t === 'evt' && m.event.type === 'cdp' && m.event.tabId === s.tabs[0].tabId), 'unverified connection receives no page events');
    // Explicit human assignment of a legacy connection creates its own reservation.
    assert.equal((await h.humanAction(ext, 'assign', s.spaceId, { agentKey: list.you })).ok, true);
    raw.write(JSON.stringify({ t: 'req', id: 99, op: 'cdp', args: { tabId: s.tabs[0].tabId, method: 'Runtime.evaluate', params: { expression: '2+2', returnByValue: true } } }) + '\n');
    const allowed = await eventually<any>(async () => messages.find(m => m.t === 'res' && m.id === 99), Boolean);
    assert.equal(allowed.result.result.value, 4);
  } finally { raw.destroy(); }
});

test('human assignment preserves proof protection, and a human may explicitly authorize a copied-key connection', async () => {
  const list = await B.call('spaces_list');
  const space = list.spaces.find((s: any) => s.name === 'Human takeover');
  const tabId = space.tabs[0].tabId;
  await B.close();
  await eventually(ui, (state) => state.spaces.find((s: any) => s.spaceId === space.spaceId)?.ownerConnected === false);
  const copy = new BrokerClient({ socketPath: join(h.home, 'run', 'broker.sock'), token: readFileSync(join(h.home, 'token'), 'utf8').trim(), agentKey: list.you });
  const events: any[] = [];
  copy.on('event', e => events.push(e));
  try {
    await copy.connect();
    await assert.rejects(copy.request('space.claim', { spaceId: space.spaceId }), /restored Space|human/);
    await assert.rejects(copy.request('cdp', { tabId, method: 'Runtime.evaluate', params: { expression: '1' } }), /not owned/);
    const human = await h.humanSession('?restore=takeover');
    await h.eval(human, "console.log('private assigned-owner activity')");
    await sleep(250);
    assert.ok(!events.some(e => e.type === 'cdp' && e.tabId === tabId));
    // Assignment to the same public key must replace the old proof and report success accurately.
    assert.equal((await h.humanAction(ext, 'assign', space.spaceId, { agentKey: list.you })).ok, true);
    const allowed: any = await copy.request('cdp', { tabId, method: 'Runtime.evaluate', params: { expression: '3+3', returnByValue: true } });
    assert.equal(allowed.result.value, 6);
  } finally { copy.close(); }
});

test('a checkpoint with a page Chrome refuses and malformed entries still connects the bridge', async () => {
  ext = await h.extensionPage('overview.html');
  const cp = await h.eval<any>(ext, `chrome.storage.local.get('spaceCheckpoint').then(v => v.spaceCheckpoint)`);
  const before = cp.spaces.length;
  cp.spaces.push(
    { id: 900, name: 'Refused page', windowId: 1, createdBy: 'user', createdAt: 1, reclaim: { agentKey: null, proof: null },
      tabs: [{ tabId: 1, openedBy: 'user', managed: false, url: 'chrome://kill/', active: true }, { tabId: 2, openedBy: 'user', managed: false, url: `${SITE}/?restore=kept`, active: false }] },
    'junk', { id: 'bad' }, null,
  );
  await h.eval(ext, `chrome.storage.local.set({ spaceCheckpoint: ${JSON.stringify(cp)} })`);
  await h.quitChrome();
  await h.launchChrome();
  const C = await h.agent('after-bad-checkpoint');
  try {
    await eventually(() => C.call('spaces_list'), (r) => Array.isArray(r.spaces));
    ext = await h.extensionPage('overview.html');
    const state = await eventually(ui, (v) => v.brokerConnected && v.saved?.some((x: any) => x.spaceId === 900));
    assert.ok(state.saved.length >= Math.min(before, 1) + 1, 'the other saved Spaces are kept');
    assert.equal((await h.humanAction(ext, 'restore', 900)).ok, true);
    const list = await eventually(() => C.call('spaces_list'), (r) => r.spaces?.some((x: any) => x.spaceId === 900));
    const restored = list.spaces.find((x: any) => x.spaceId === 900);
    assert.deepEqual(restored.tabs.map((t: any) => t.url), ['about:blank', `${SITE}/?restore=kept`]);
    assert.equal((await h.humanAction(ext, 'close', 900)).ok, true);
  } finally { await C.close(); }
});

test('an extension reload while Chrome runs keeps Space windows instead of opening copies', async () => {
  const D = await h.agent('reload-owner');
  try {
    const s = await D.call('spaces_create', { name: 'Survives reload', url: `${SITE}/?restore=reload` });
    ext = await h.extensionPage('overview.html');
    await eventually(() => h.eval<any>(ext, `chrome.storage.local.get('spaceCheckpoint').then(v => v.spaceCheckpoint)`), (c) => c.spaces.some((x: any) => x.id === s.spaceId && x.tabs[0]?.url.includes('restore=reload')));
    const windowsBefore = await h.eval<number>(ext, `chrome.windows.getAll().then(w => w.length)`);
    // Loading the unpacked extension again reloads it in place, as an update would.
    await h.browser.send('Extensions.loadUnpacked', { path: join(process.cwd(), 'dist', 'extension') });
    await sleep(2500);
    ext = await eventually(() => h.extensionPage('overview.html'), Boolean);
    const state = await eventually(ui, (v) => v.spaces?.some((x: any) => x.spaceId === s.spaceId));
    const kept = state.spaces.find((x: any) => x.spaceId === s.spaceId);
    assert.equal(kept.windowId, s.windowId, 'the live window is adopted');
    assert.equal(kept.tabs[0].tabId, s.tabId);
    assert.equal(kept.owner, null, 'a reload hands the Space back to the human');
    assert.ok(!state.saved.some((x: any) => x.spaceId === s.spaceId), 'not left waiting as a saved Space');
    assert.equal(await h.eval<number>(ext, `chrome.windows.getAll().then(w => w.length)`), windowsBefore, 'no copy was opened');
  } finally { await D.close(); }
});

test('after an extension reload (what an update does), a Space tab loaded before it gets its overlay back: agent clicks land, human input stays blocked', async () => {
  const E = await h.agent('reload-input');
  try {
    const s = await E.call('spaces_create', { name: 'Reload input', url: `${SITE}/?reload=input` });
    ext = await h.extensionPage('overview.html');
    await eventually(() => h.eval<any>(ext, `chrome.storage.local.get('spaceCheckpoint').then(v => v.spaceCheckpoint)`), (c) => c.spaces.some((x: any) => x.id === s.spaceId && x.tabs[0]?.url.includes('reload=input')));
    // A keyboard-driven page (a game, an editor) that takes its keys in a capture listener on
    // window and stops them there. The overlay injected again after the reload comes after that
    // listener, so it never sees the key, which still reached the page.
    const early = await h.humanSession('?reload=input');
    await h.eval(early, `(addEventListener('keydown', (e) => { if (e.key !== 'w') return; e.preventDefault(); e.stopImmediatePropagation(); window.__w = (window.__w || 0) + 1; }, true), 1)`);
    // An update ends in chrome.runtime.reload(). An extension loaded through CDP (as here) is
    // unloaded for good by that call, so the test reloads it the other way Chrome offers:
    // loading the same folder again. Both invalidate the content scripts of loaded pages and
    // start the worker with reason 'update'.
    await h.browser.send('Extensions.loadUnpacked', { path: join(process.cwd(), 'dist', 'extension') });
    await sleep(2500);
    ext = await eventually(() => h.extensionPage('overview.html'), Boolean);
    await eventually(ui, (v) => v?.brokerConnected && v.spaces?.some((x: any) => x.spaceId === s.spaceId));
    const human = await h.humanSession('?reload=input');
    assert.equal(await h.eval(human, 'performance.getEntriesByType("navigation").length'), 1, 'the page itself was not reloaded');
    await eventually(() => E.call('space_claim', { spaceId: s.spaceId }), Boolean);
    const count = () => h.eval<string>(human, `document.getElementById('count').dataset.count`).then(Number);
    const before = await count();
    await E.call('browser_click', { tabId: s.tabId, target: '#btn' });
    assert.equal(await count(), before + 1, 'the agent click lands');
    // Not INPUT_BLOCKED: the overlay saw nothing, but the page took the key.
    await E.call('browser_press', { tabId: s.tabId, keys: 'w' });
    assert.equal(await h.eval(human, 'window.__w'), 1, 'the page took the key');
    assert.match(await h.overlayClasses(human, 'wrap'), /\bon\b/, 'the shield is back');
    assert.ok(await h.overlayButton(human, 'Take over'), 'the dock is back');
    const box = await h.eval<{ x: number; y: number }>(human, `(() => { const r = document.getElementById('btn').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    await h.humanClick(human, box.x, box.y);
    await sleep(200);
    assert.equal(await count(), before + 1, 'a human click is blocked');
  } finally { await E.close(); }
});

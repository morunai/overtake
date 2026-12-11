import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialControl, transition } from '../../shared/control.ts';
import { reclaimFor, mayReclaim, restorableUrl, parseCheckpoint, liveMatch, expired, DORMANT_TTL_MS } from '../../extension/src/background/space-recovery.ts';

test('recovery requires both the original process key and private proof', () => {
  const saved = reclaimFor(initialControl('original-key'), 'private-proof');
  assert.equal(mayReclaim(saved, 'original-key', 'private-proof'), true);
  assert.equal(mayReclaim(saved, 'different-key', 'private-proof'), false);
  assert.equal(mayReclaim(saved, 'original-key', 'copied-public-key'), false);
  assert.equal(mayReclaim(saved, 'original-key'), false);
  assert.equal(mayReclaim(reclaimFor(initialControl('old-client')), 'old-client'), false);
});

test('human takeover, pause, stop and release cannot be bypassed by restarting', () => {
  for (const type of ['HUMAN_TAKEOVER', 'HUMAN_PAUSE', 'HUMAN_STOP', 'AGENT_RELEASE'] as const) {
    const result = transition(initialControl('original-key'), { type, agent: 'original-key' });
    assert.ok(result.ok);
    assert.deepEqual(reclaimFor(result.state, 'private-proof'), { agentKey: null, proof: null });
    if (type !== 'AGENT_RELEASE') assert.deepEqual(reclaimFor(result.state, 'private-proof', { agentKey: 'original-key', proof: 'private-proof' }), { agentKey: null, proof: null });
  }
  assert.deepEqual(reclaimFor(initialControl(null), 'private-proof'), { agentKey: null, proof: null });
});

test('a disconnected or handed off owner may explicitly reclaim with proof', () => {
  for (const type of ['AGENT_HANDOFF', 'AGENT_DISCONNECTED'] as const) {
    const result = transition(initialControl('original-key'), { type, agent: 'original-key' });
    assert.ok(result.ok);
    assert.equal(mayReclaim(reclaimFor(result.state, 'private-proof'), 'original-key', 'private-proof'), true);
  }
});

test('only web pages are persisted, never inline page data, scripts or browser pages', () => {
  for (const url of ['https://example.test/path?q=1#hash', 'http://localhost:3000/', 'about:blank']) {
    assert.equal(restorableUrl(url), url);
  }
  for (const url of ['data:text/html,private page', 'javascript:alert(1)', 'blob:https://example.test/secret', 'file:///tmp/test.html',
    'chrome://restart', 'chrome://kill/', 'chrome://newtab/', 'chrome-extension://abc/overview.html', 'about:blank#x', 'not a url', undefined]) {
    assert.equal(restorableUrl(url), 'about:blank', String(url));
  }
});

test('tokens in the query and fragment are masked before they are saved', () => {
  const saved = restorableUrl('https://shop.test/cb?token=abc123secret&state=ok#access_token=tok-secret-value&scope=read');
  assert.doesNotMatch(saved, /abc123secret|tok-secret-value/);
  assert.match(saved, /state=ok/);
  assert.match(saved, /scope=read/);
  // A checkpoint read back keeps the saved URL as it is, so it still matches the live tab.
  const s = parseCheckpoint({ version: 1, epoch: 'e', spaces: [{ id: 1, name: 'A', windowId: 5, tabs: [{ tabId: 10, url: saved }] }] })!.spaces[0];
  assert.equal(s.tabs[0].url, saved);
  assert.equal(liveMatch(s, [{ id: 5, tabs: [{ id: 10, url: 'https://shop.test/cb?token=abc123secret&state=ok#access_token=tok-secret-value&scope=read' }] }]), true);
});

test('a malformed checkpoint yields what can be kept and never throws', () => {
  assert.equal(parseCheckpoint(undefined), null);
  assert.equal(parseCheckpoint('junk'), null);
  assert.equal(parseCheckpoint({ version: 2, epoch: 'x', spaces: [] }), null);
  const c = parseCheckpoint({
    version: 1, epoch: 'e', nextSpaceId: 'nope',
    spaces: [
      null, 7, { id: 'x' }, { id: 0, name: 'zero', tabs: [] },
      { id: 3, name: 'Kept', windowId: 9, createdBy: 'agent', createdAt: 5, reclaim: { agentKey: 'k', proof: 'p' },
        tabs: [{ tabId: 1, openedBy: 'agent', managed: true, url: 'chrome://restart', active: true }, { tabId: 'bad' }, { tabId: 2, url: 'https://ok.test/', openedBy: 'evil' }] },
      { id: 3, name: 'Duplicate', tabs: [] },
      { id: 4, name: 'No proof', tabs: [], reclaim: { agentKey: 'k' } },
    ],
  })!;
  assert.equal(c.nextSpaceId, 1);
  assert.deepEqual(c.spaces.map((s) => s.id), [3, 4]);
  assert.deepEqual(c.spaces[0].tabs, [
    { tabId: 1, openedBy: 'agent', managed: true, url: 'about:blank', active: true },
    { tabId: 2, openedBy: 'user', managed: false, url: 'https://ok.test/', active: false },
  ]);
  assert.deepEqual(c.spaces[1].reclaim, { agentKey: null, proof: null });
});

test('after an extension reload only a Space whose window still holds its tabs is adopted', () => {
  const s = parseCheckpoint({ version: 1, epoch: 'e', spaces: [{ id: 1, name: 'A', windowId: 5, tabs: [
    { tabId: 10, url: restorableUrl('https://a.test/?token=abc') }, { tabId: 11, url: 'https://b.test/' }] }] })!.spaces[0];
  const win = (tabs: { id: number; url: string; pendingUrl?: string }[]) => [{ id: 5, tabs }];
  assert.equal(liveMatch(s, win([{ id: 10, url: 'https://a.test/?token=abc' }, { id: 11, url: 'https://b.test/' }, { id: 12, url: 'https://new.test/' }])), true);
  assert.equal(liveMatch(s, win([{ id: 10, url: 'https://a.test/?token=abc' }, { id: 11, url: 'https://elsewhere.test/', pendingUrl: 'https://b.test/' }])), true);
  assert.equal(liveMatch(s, win([{ id: 10, url: 'https://a.test/?token=abc' }])), false, 'a saved tab is gone');
  assert.equal(liveMatch(s, win([{ id: 10, url: 'https://a.test/?token=abc' }, { id: 11, url: 'https://c.test/' }])), false, 'another page');
  assert.equal(liveMatch(s, [{ id: 6, tabs: [{ id: 10, url: 'https://a.test/?token=abc' }, { id: 11, url: 'https://b.test/' }] }]), false, 'another window');
  assert.equal(liveMatch({ ...s, windowId: null }, win([])), false);
});

test('saved Spaces expire after the retention period', () => {
  const s = parseCheckpoint({ version: 1, epoch: 'e', spaces: [{ id: 1, name: 'A', tabs: [], dormantSince: 1000 }] })!.spaces[0];
  assert.equal(expired(s, 1000 + DORMANT_TTL_MS), false);
  assert.equal(expired(s, 1001 + DORMANT_TTL_MS), true);
  assert.equal(expired({ ...s, dormantSince: undefined }, Number.MAX_SAFE_INTEGER), false, 'a live Space never expires');
});

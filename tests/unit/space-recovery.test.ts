import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialControl, transition } from '../../shared/control.ts';
import { reclaimFor, mayReclaim, restorableUrl } from '../../extension/src/background/space-recovery.ts';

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

test('only navigable URL metadata is persisted, never inline page data or scripts', () => {
  for (const url of ['https://example.test/path?q=1#hash', 'http://localhost:3000/', 'file:///tmp/test.html', 'chrome://newtab/', 'about:blank']) {
    assert.equal(restorableUrl(url), url);
  }
  for (const url of ['data:text/html,private page', 'javascript:alert(1)', 'blob:https://example.test/secret', undefined]) {
    assert.equal(restorableUrl(url), 'about:blank');
  }
});

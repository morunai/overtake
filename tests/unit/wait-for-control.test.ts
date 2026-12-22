// space_wait_for_control waits for the person, and only while there is something to wait for.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Engine } from '../../mcp/engine.ts';
import type { BrokerClient } from '../../mcp/broker-client.ts';

async function wait(space: Record<string, unknown>) {
  const client = Object.assign(new EventEmitter(), {
    agentKey: 'me',
    request: async () => ({ spaces: [{ spaceId: 1, control: 'USER_CONTROL', owner: null, ownerConnected: false, tabs: [], ...space }] }),
  });
  const started = Date.now();
  const r = await new Engine(client as unknown as BrokerClient).waitForControl(1, 300);
  return { inControl: r.inControl, note: r.note, early: Date.now() - started < 200 };
}

test('the wait ends at once when the agent has to claim the Space', async () => {
  for (const s of [{ userReason: 'released' }, { userReason: 'agent-disconnected', owner: 'me', ownerConnected: true }]) {
    const r = await wait(s);
    assert.deepEqual([r.inControl, r.early], [false, true], JSON.stringify(s));
    assert.match(r.note ?? '', /space_claim/);
  }
});

test('the wait goes on while the person has the Space or still has to assign it', async () => {
  for (const s of [
    { userReason: 'takeover' }, { userReason: 'takeover', owner: 'me', ownerConnected: true }, { userReason: 'handoff', owner: 'me', ownerConnected: true },
    { userReason: 'released', reserved: true }, { userReason: 'unclaimed' }, { userReason: 'agent-disconnected', owner: 'other' },
    { userReason: null, control: 'AGENT_CONTROL', owner: 'other', ownerConnected: true },
  ]) assert.deepEqual(await wait(s), { inControl: false, note: undefined, early: false }, JSON.stringify(s));
});

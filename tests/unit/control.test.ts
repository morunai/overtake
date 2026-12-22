import { test } from 'node:test';
import assert from 'node:assert/strict';
import { initialControl, transition, gate, humanHolds, shieldActive, type ControlSnapshot, type ControlEvent } from '../../shared/control.ts';

const A = 'agentA_123';
const B = 'agentB_456';

function step(s: ControlSnapshot, e: ControlEvent): ControlSnapshot {
  const r = transition(s, e);
  assert.ok(r.ok, `expected ${e.type} to succeed: ${!r.ok ? r.message : ''}`);
  return r.state;
}
function refuse(s: ControlSnapshot, e: ControlEvent, code: string) {
  const r = transition(s, e);
  assert.equal(r.ok, false, `expected ${e.type} to be refused`);
  if (!r.ok) assert.equal(r.code, code);
}

test('agent-created space starts in AGENT_CONTROL owned by its creator', () => {
  const s = initialControl(A);
  assert.equal(s.control, 'AGENT_CONTROL');
  assert.equal(s.owner, A);
  assert.deepEqual(gate(s, A), { run: true });
  assert.equal(shieldActive(s), true);
});

test('only the owner can execute; others get NOT_OWNER', () => {
  const s = initialControl(A);
  const d = gate(s, B);
  assert.equal(d.run, false);
  assert.equal(!d.run && !d.wait && d.code, 'NOT_OWNER');
});

test('human take over suspends the agent and cannot be undone by the agent', () => {
  let s = step(initialControl(A), { type: 'HUMAN_TAKEOVER' });
  assert.equal(s.control, 'USER_CONTROL');
  assert.equal(s.userReason, 'takeover');
  assert.equal(shieldActive(s), false);
  const d = gate(s, A);
  assert.equal(!d.run && !d.wait && d.code, 'USER_IN_CONTROL');
  refuse(s, { type: 'AGENT_RESUME', agent: A }, 'USER_IN_CONTROL');
  refuse(s, { type: 'AGENT_CLAIM', agent: A }, 'USER_IN_CONTROL');
  s = step(s, { type: 'HUMAN_GIVE_BACK' });
  assert.equal(s.control, 'AGENT_CONTROL');
  assert.equal(s.owner, A);
});

test('agent hand-off can be resumed by the same owner, not by others', () => {
  let s = step(initialControl(A), { type: 'AGENT_HANDOFF', agent: A, reason: 'Log in please' });
  assert.equal(s.control, 'USER_CONTROL');
  assert.equal(s.actionRequired, 'Log in please');
  refuse(s, { type: 'AGENT_RESUME', agent: B }, 'NOT_OWNER');
  s = step(s, { type: 'AGENT_RESUME', agent: A });
  assert.equal(s.control, 'AGENT_CONTROL');
  assert.equal(s.actionRequired, null);
});

test('pause queues (wait) instead of refusing; resume continues', () => {
  let s = step(initialControl(A), { type: 'HUMAN_PAUSE' });
  assert.equal(s.control, 'AGENT_PAUSED');
  assert.deepEqual(gate(s, A), { run: false, wait: true });
  assert.equal(shieldActive(s), true, 'page stays shielded while paused');
  refuse(s, { type: 'AGENT_RESUME', agent: A }, 'USER_IN_CONTROL');
  s = step(s, { type: 'HUMAN_RESUME' });
  assert.deepEqual(gate(s, A), { run: true });
});

test('stop releases ownership and unblocks the page', () => {
  const s = step(initialControl(A), { type: 'HUMAN_STOP' });
  assert.equal(s.control, 'STOPPED');
  assert.equal(s.owner, null);
  assert.equal(shieldActive(s), false);
  const d = gate(s, A);
  assert.equal(!d.run && !d.wait && d.code, 'STOPPED');
  // After a stop the agent may explicitly claim again (only if the user asks).
  const again = step(s, { type: 'AGENT_CLAIM', agent: A });
  assert.equal(again.control, 'AGENT_CONTROL');
});

test('disconnect never leaves an agent state behind', () => {
  for (const [start, reason] of [[initialControl(A), 'agent-disconnected'], [step(initialControl(A), { type: 'HUMAN_PAUSE' }), 'takeover']] as const) {
    const s = step(start, { type: 'AGENT_DISCONNECTED', agent: A });
    assert.equal(s.control, 'USER_CONTROL');
    assert.equal(s.userReason, reason);
    assert.equal(s.ownerConnected, false);
    assert.equal(shieldActive(s), false);
    if (reason === 'agent-disconnected') refuse(s, { type: 'HUMAN_GIVE_BACK' }, 'BAD_REQUEST');
  }
});

/** Every state an agent alone can reach from `s`: what it and another agent can send, in any order. */
function reachableByAgents(s: ControlSnapshot): ControlSnapshot[] {
  const seen = new Map([[JSON.stringify(s), s]]);
  for (const cur of seen.values()) {
    for (const agent of [A, B]) {
      for (const type of ['AGENT_CLAIM', 'AGENT_RELEASE', 'AGENT_HANDOFF', 'AGENT_RESUME', 'AGENT_DISCONNECTED', 'AGENT_RECONNECTED'] as const) {
        const r = transition(cur, { type, agent });
        if (r.ok) seen.set(JSON.stringify(r.state), r.state);
      }
    }
  }
  return [...seen.values()];
}

test('nothing an agent does ends a human take-over or pause', () => {
  for (const type of ['HUMAN_TAKEOVER', 'HUMAN_PAUSE'] as const) {
    const states = reachableByAgents(step(initialControl(A), { type }));
    assert.ok(states.length > 2);
    for (const s of states) {
      assert.ok(humanHolds(s), `${type}: ${JSON.stringify(s)}`);
      for (const agent of [A, B]) assert.equal(gate(s, agent).run, false);
      assert.doesNotMatch(JSON.stringify(gate(s, B)), s.ownerConnected ? /^$/ : /space_claim/, 'no advice to claim it');
    }
  }
});

test('from every state a take-over or pause can end in, the human has a way back', () => {
  for (const type of ['HUMAN_TAKEOVER', 'HUMAN_PAUSE'] as const) {
    for (const s of reachableByAgents(step(initialControl(A), { type }))) {
      assert.equal(step(s, { type: 'HUMAN_ASSIGN', agent: B }).owner, B);
      assert.equal(step(s, { type: 'HUMAN_STOP' }).control, 'STOPPED');
      const back = step(s, { type: s.control === 'AGENT_PAUSED' ? 'HUMAN_RESUME' : 'HUMAN_GIVE_BACK' });
      if (s.ownerConnected) assert.deepEqual(back, initialControl(A), 'the agent that waits gets it');
      else {
        // Nobody waits: the Space stays with the human, and any agent may claim it.
        assert.equal(back.control, 'USER_CONTROL');
        // Also the old owner, when it comes back after that, is told to claim it.
        const later = step(back, { type: 'AGENT_RECONNECTED', agent: A });
        for (const agent of [A, B]) assert.match(JSON.stringify(gate(later, agent)), /NOT_OWNER.*space_claim/);
        for (const agent of [A, B]) assert.equal(step(back, { type: 'AGENT_CLAIM', agent }).owner, agent);
      }
    }
  }
});

test('reconnect restores the flag only; the agent must claim explicitly', () => {
  let s = step(initialControl(A), { type: 'AGENT_DISCONNECTED', agent: A });
  s = step(s, { type: 'AGENT_RECONNECTED', agent: A });
  assert.equal(s.ownerConnected, true);
  assert.equal(s.control, 'USER_CONTROL');
  s = step(s, { type: 'AGENT_CLAIM', agent: A });
  assert.equal(s.control, 'AGENT_CONTROL');
});

test('another agent can claim only when the owner is gone', () => {
  const s = initialControl(A);
  refuse(s, { type: 'AGENT_CLAIM', agent: B }, 'NOT_OWNER');
  const gone = step(s, { type: 'AGENT_DISCONNECTED', agent: A });
  const taken = step(gone, { type: 'AGENT_CLAIM', agent: B });
  assert.equal(taken.owner, B);
});

test('user space is unclaimed and needs an explicit claim', () => {
  const s = initialControl(null);
  assert.equal(s.control, 'USER_CONTROL');
  assert.equal(s.userReason, 'unclaimed');
  assert.equal(gate(s, A).run, false);
  const c = step(s, { type: 'AGENT_CLAIM', agent: A });
  assert.equal(c.owner, A);
});

test('release returns the space to the user', () => {
  const s = step(initialControl(A), { type: 'AGENT_RELEASE', agent: A });
  assert.equal(s.owner, null);
  assert.equal(s.userReason, 'released');
  refuse(initialControl(A), { type: 'AGENT_RELEASE', agent: B }, 'NOT_OWNER');
});

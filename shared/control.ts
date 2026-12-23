// Pure agent/human control state machine for one Space.
//
// States:   USER_CONTROL | AGENT_CONTROL | AGENT_PAUSED | STOPPED
// Rules:
//  * Only the owning agent can execute commands, and only in AGENT_CONTROL.
//  * AGENT_PAUSED queues the owner's commands (they wait, they do not run). Only the
//    human ends a pause: the agent cannot hand off meanwhile, and when it releases the
//    Space or its connection drops, the pause becomes a take-over.
//  * A human Take Over holds until the human gives back, assigns an agent or stops. No
//    agent can end it: not by a release and a claim, not by a new connection, and not
//    another agent either. Given back with no agent connected, the Space is free to claim.
//  * An agent-initiated hand-off may be resumed by the same owner.
//  * Stop cancels the owner, releases ownership and never leaves input blocked.
//  * A disconnected owner never leaves the space in an agent state.

import type { ControlState, UserControlReason } from './protocol.ts';
import { ErrorCode } from './protocol.ts';

export interface ControlSnapshot {
  control: ControlState;
  owner: string | null;
  ownerConnected: boolean;
  userReason: UserControlReason | null;
  actionRequired: string | null;
  /** The person used this handoff from their phone: only they give the Space back. */
  held?: true;
}

export type ControlEvent =
  | { type: 'HUMAN_PHONE' }
  | { type: 'AGENT_CLAIM'; agent: string; force?: boolean }
  | { type: 'AGENT_RELEASE'; agent: string }
  | { type: 'AGENT_HANDOFF'; agent: string; reason?: string }
  | { type: 'AGENT_RESUME'; agent: string }
  | { type: 'AGENT_DISCONNECTED'; agent: string }
  | { type: 'AGENT_RECONNECTED'; agent: string }
  | { type: 'HUMAN_TAKEOVER' }
  | { type: 'HUMAN_GIVE_BACK' }
  | { type: 'HUMAN_PAUSE' }
  | { type: 'HUMAN_RESUME' }
  | { type: 'HUMAN_STOP' }
  | { type: 'HUMAN_ASSIGN'; agent: string };

export type TransitionResult =
  | { ok: true; state: ControlSnapshot; changed: boolean }
  | { ok: false; code: string; message: string };

export function initialControl(createdByAgent: string | null): ControlSnapshot {
  return createdByAgent
    ? { control: 'AGENT_CONTROL', owner: createdByAgent, ownerConnected: true, userReason: null, actionRequired: null }
    : { control: 'USER_CONTROL', owner: null, ownerConnected: false, userReason: 'unclaimed', actionRequired: null };
}

const ok = (prev: ControlSnapshot, next: ControlSnapshot): TransitionResult => ({
  ok: true,
  state: next,
  changed: JSON.stringify(prev) !== JSON.stringify(next),
});
const fail = (code: string, message: string): TransitionResult => ({ ok: false, code, message });

const agentState = (agent: string): ControlSnapshot => ({
  control: 'AGENT_CONTROL', owner: agent, ownerConnected: true, userReason: null, actionRequired: null,
});

const HELD = 'The user works in this Space from their phone, or did. Only they can give it back, on the phone or in Overtake on the computer; wait with space_wait_for_control.';
const PAUSED = 'The human paused the agent; wait for Resume.';

/** The human stopped the agent for now (take over, pause): only the human lets an agent go on. */
export function humanHolds(s: ControlSnapshot): boolean {
  return s.control === 'AGENT_PAUSED' || s.userReason === 'takeover' || s.held === true;
}

export function transition(s: ControlSnapshot, e: ControlEvent): TransitionResult {
  switch (e.type) {
    case 'AGENT_CLAIM': {
      if (s.held) return fail(ErrorCode.USER_IN_CONTROL, HELD);
      if (s.userReason === 'takeover') return fail(ErrorCode.USER_IN_CONTROL, 'The human took over this space; wait until they give control back.');
      if (s.owner === e.agent) {
        if (s.control === 'AGENT_CONTROL' || s.control === 'AGENT_PAUSED') return ok(s, { ...s, ownerConnected: true });
        return ok(s, agentState(e.agent));
      }
      if (s.owner && s.ownerConnected && !e.force) {
        return fail(ErrorCode.NOT_OWNER, 'This space is owned by another connected agent.');
      }
      return ok(s, agentState(e.agent));
    }
    case 'AGENT_RELEASE': {
      if (s.owner !== e.agent) return fail(ErrorCode.NOT_OWNER, 'Only the owning agent can release this space.');
      return ok(s, { control: 'USER_CONTROL', owner: null, ownerConnected: false, userReason: humanHolds(s) ? 'takeover' : 'released', actionRequired: null });
    }
    case 'AGENT_HANDOFF': {
      if (s.owner !== e.agent) return fail(ErrorCode.NOT_OWNER, 'Only the owning agent can hand off this space.');
      if (s.control === 'AGENT_PAUSED') return fail(ErrorCode.USER_IN_CONTROL, PAUSED);
      if (s.control === 'USER_CONTROL' || s.control === 'STOPPED') {
        return fail(ErrorCode.USER_IN_CONTROL, 'The space is not under agent control.');
      }
      return ok(s, { ...s, control: 'USER_CONTROL', userReason: 'handoff', actionRequired: e.reason || 'The agent needs your action' });
    }
    case 'AGENT_RESUME': {
      if (s.owner !== e.agent) return fail(ErrorCode.NOT_OWNER, 'Only the owning agent can resume this space.');
      if (s.control === 'AGENT_CONTROL') return ok(s, s);
      if (s.held) return fail(ErrorCode.USER_IN_CONTROL, HELD);
      if (s.control === 'USER_CONTROL' && s.userReason === 'handoff') return ok(s, agentState(e.agent));
      if (s.control === 'AGENT_PAUSED') return fail(ErrorCode.USER_IN_CONTROL, PAUSED);
      return fail(ErrorCode.USER_IN_CONTROL, 'The human controls this space; wait until they give control back.');
    }
    case 'AGENT_DISCONNECTED': {
      if (s.owner !== e.agent) return ok(s, s);
      if (s.control === 'AGENT_CONTROL' || s.control === 'AGENT_PAUSED') {
        return ok(s, { ...s, ownerConnected: false, control: 'USER_CONTROL', userReason: humanHolds(s) ? 'takeover' : 'agent-disconnected', actionRequired: null });
      }
      return ok(s, { ...s, ownerConnected: false });
    }
    case 'AGENT_RECONNECTED': {
      if (s.owner !== e.agent) return ok(s, s);
      // Reconnection restores the connection flag only; control stays with the human
      // until the agent explicitly claims again (an explicit, visible transition).
      return ok(s, { ...s, ownerConnected: true });
    }
    case 'HUMAN_PHONE': {
      if (s.control !== 'USER_CONTROL' || s.userReason !== 'handoff' || !s.owner) return fail(ErrorCode.BAD_REQUEST, 'Only a handoff can be done from the phone.');
      return ok(s, s.held ? s : { ...s, held: true });
    }
    case 'HUMAN_TAKEOVER': {
      if (s.control === 'AGENT_CONTROL' || s.control === 'AGENT_PAUSED') {
        return ok(s, { ...s, control: 'USER_CONTROL', userReason: 'takeover', actionRequired: null });
      }
      if (s.control === 'USER_CONTROL') return ok(s, s);
      return fail(ErrorCode.STOPPED, 'The agent was stopped; there is nothing to take over.');
    }
    case 'HUMAN_GIVE_BACK': {
      if (s.control !== 'USER_CONTROL') return fail(ErrorCode.BAD_REQUEST, 'Only a space under human control can be given back.');
      // Nobody to give it to: the take-over ends, and any agent may claim the Space. The old owner
      // has no part in it any more, so that one coming back is told to claim it like the others.
      if ((s.userReason === 'takeover' || s.held) && !s.ownerConnected) return ok(s, { control: 'USER_CONTROL', owner: null, ownerConnected: false, userReason: 'released', actionRequired: null });
      if (!s.owner) return fail(ErrorCode.BAD_REQUEST, 'No agent owns this space; assign one first.');
      if (!s.ownerConnected) return fail(ErrorCode.BAD_REQUEST, 'The owning agent is disconnected.');
      return ok(s, agentState(s.owner));
    }
    case 'HUMAN_PAUSE': {
      if (s.control === 'AGENT_PAUSED') return ok(s, s);
      if (s.control !== 'AGENT_CONTROL') return fail(ErrorCode.BAD_REQUEST, 'Only a running agent can be paused.');
      return ok(s, { ...s, control: 'AGENT_PAUSED' });
    }
    case 'HUMAN_RESUME': {
      if (s.control === 'AGENT_CONTROL') return ok(s, s);
      if (s.control !== 'AGENT_PAUSED') return fail(ErrorCode.BAD_REQUEST, 'The agent is not paused.');
      return ok(s, { ...s, control: 'AGENT_CONTROL' });
    }
    case 'HUMAN_STOP': {
      return ok(s, { control: 'STOPPED', owner: null, ownerConnected: false, userReason: null, actionRequired: null });
    }
    case 'HUMAN_ASSIGN': {
      return ok(s, agentState(e.agent));
    }
  }
}

const HARD_STOP = 'The human has control of this space. This is a hard stop: do not retry; wait until they give control back.';

/** Gate decision for one agent command. */
export type GateDecision = { run: true } | { run: false; wait: true } | { run: false; wait: false; code: string; message: string };

export function gate(s: ControlSnapshot, agent: string): GateDecision {
  if (s.owner !== agent) {
    // Its agent is gone, but the human still has it: not a Space to claim.
    if ((s.userReason === 'takeover' || s.held) && !s.ownerConnected) return { run: false, wait: false, code: ErrorCode.USER_IN_CONTROL, message: HARD_STOP };
    if (s.control === 'STOPPED') return { run: false, wait: false, code: ErrorCode.STOPPED, message: 'The human stopped the agent in this space. Claim it again only if the user asks.' };
    return { run: false, wait: false, code: ErrorCode.NOT_OWNER, message: 'This agent does not own the space. Use space_claim first.' };
  }
  switch (s.control) {
    case 'AGENT_CONTROL':
      return { run: true };
    case 'AGENT_PAUSED':
      return { run: false, wait: true };
    case 'USER_CONTROL':
      return {
        run: false,
        wait: false,
        code: ErrorCode.USER_IN_CONTROL,
        message: s.held ? HELD : s.userReason === 'handoff'
          ? 'Control is with the user (hand-off). Wait for space_wait_for_control or resume only when the user says so.'
          : HARD_STOP,
      };
    case 'STOPPED':
      return { run: false, wait: false, code: ErrorCode.STOPPED, message: 'The agent was stopped.' };
  }
}

/** Whether page input from the human must be blocked in this state. */
export function shieldActive(s: ControlSnapshot): boolean {
  return s.control === 'AGENT_CONTROL' || s.control === 'AGENT_PAUSED';
}

/** Whether an agent holds this Space now or expects it back: in control or paused, waiting on a
 *  hand-off, or kept from it by a human take-over. A broker update waits until no Space is held. */
export function agentHolds(s: ControlSnapshot): boolean {
  if (!s.owner || !s.ownerConnected) return false;
  if (s.control === 'AGENT_CONTROL' || s.control === 'AGENT_PAUSED') return true;
  return s.control === 'USER_CONTROL' && (s.userReason === 'handoff' || s.userReason === 'takeover');
}

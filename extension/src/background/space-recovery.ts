// Only metadata needed to rebuild a Space belongs here. No titles, reports, frames,
// network results, cookies, page storage or other captured page data.
import type { ControlSnapshot } from '../../../shared/control.ts';

export interface Reclaim {
  agentKey: string | null;
  proof: string | null;
}
export interface SavedTab {
  tabId: number;
  openedBy: 'agent' | 'user';
  managed: boolean;
  url: string;
  active: boolean;
}
export interface SavedSpace {
  id: number;
  name: string;
  windowId: number | null;
  createdBy: 'agent' | 'user';
  createdAt: number;
  reclaim: Reclaim;
  tabs: SavedTab[];
}
export interface SpaceCheckpoint {
  version: 1;
  epoch: string;
  nextSpaceId: number;
  spaces: SavedSpace[];
}

export function reclaimFor(ctl: ControlSnapshot, proof?: string | null, prior?: Reclaim): Reclaim {
  // Human takeover and pause remain hard stops even after a previous recovery.
  if (ctl.control === 'STOPPED' || ctl.control === 'AGENT_PAUSED' || ctl.userReason === 'takeover') return { agentKey: null, proof: null };
  if (prior) return prior;
  return ctl.owner && proof
    ? { agentKey: ctl.owner, proof }
    : { agentKey: null, proof: null };
}

export function mayReclaim(saved: Reclaim, agentKey: string, proof?: string): boolean {
  return !!saved.proof && saved.agentKey === agentKey && saved.proof === proof;
}

export function restorableUrl(url?: string): string {
  // data: would persist page data; javascript: must never execute during recovery.
  return url && /^(https?:|file:|chrome:|chrome-extension:|about:blank$)/i.test(url) ? url : 'about:blank';
}

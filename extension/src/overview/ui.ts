// Shared rendering helpers for the Spaces overview and the toolbar popup.
import type { RemoteState } from '../background/remote-switch.ts';
import { agentIdentity, AGENT_LOGO, type AgentIdentity } from '../ui/identity.ts';

export interface SpaceTabV { tabId: number; openedBy: string; managed: boolean; url?: string; title?: string; active?: boolean }
export interface SpaceV {
  spaceId: number; name: string; windowId: number | null; createdBy: string; owner: string | null; ownerName: string | null;
  ownerConnected: boolean; control: string; userReason: string | null; statusText: string; actionRequired: string | null;
  error: string | null; tabs: SpaceTabV[]; createdAt: number; activityAt?: number;
}
export interface AgentV { agentKey: string; name: string; connected: boolean }
export interface SavedV { spaceId: number; name: string; tabCount: number; savedAt: number }
export interface UpdateV { version: string; mode: 'auto' | 'off' | 'dev'; status: string; lastCheck: number | null; pending: string | null; previous: string | null; message: string | null; offReason?: string; oldNode?: string;
  controls?: boolean; available?: string | null; availableFrom?: number | null; approved?: boolean }
export interface Snapshot { spaces: SpaceV[]; agents: AgentV[]; saved?: SavedV[]; brokerConnected: boolean; strictInputGate: boolean | null; version?: string; update?: UpdateV | null; remote?: RemoteState | null }

const RELEASES = 'https://github.com/morunai/overtake/releases/tag/v';

/** One plain line about updates for the overview, and the release it is about, if any. */
export function updateSummary(u: UpdateV | null | undefined, ago: (t: number) => string, now = Date.now()): { text: string; release: string | null } {
  if (!u) return { text: 'unknown until the bridge connects', release: null };
  if (u.mode === 'dev') return { text: 'off: development install', release: null };
  const off = u.mode === 'off';
  if (off && !u.controls) return { text: `off (${u.offReason ?? 'autoUpdate in ~/.overtake/settings.json'})`, release: null };
  const checked = u.lastCheck ? `checked ${ago(u.lastCheck)}` : 'not checked yet';
  switch (u.status) {
    case 'checking': return { text: 'checking for updates', release: null };
    case 'downloading': return { text: 'downloading an update', release: null };
    case 'switching': return { text: 'installing the update', release: null };
    case 'waiting':
      if (off && !u.approved) break;
      if (u.pending) return { text: `${u.pending} is ready; it installs once no agent holds a Space${u.message ? ` (${u.message})` : ''}`, release: RELEASES + u.pending };
      break;
    case 'updated':
      if (u.previous) return { text: `updated to ${u.version} (from ${u.previous}). What's new`, release: RELEASES + u.version };
      break;
    case 'rolled-back':
    case 'failed':
      return { text: u.message || 'the last update failed', release: null };
  }
  if (!u.message && u.available) {
    const hours = Math.ceil(((u.availableFrom ?? 0) - now) / 3_600_000);
    return { text: `${u.available} is available${hours > 0 ? `; a new release can be installed 6 hours after it came out, this one in about ${hours} h` : ''}`, release: RELEASES + u.available };
  }
  if (!u.message && off && u.pending) return { text: `${u.pending} is downloaded, not installed`, release: RELEASES + u.pending };
  if (off) return { text: u.message ? `${u.message} (${checked})` : u.lastCheck ? `no newer version found, ${checked}` : checked, release: null };
  return { text: u.message ? `${u.message} (${checked})` : `up to date, ${checked}`, release: null };
}

/** The Node version the overview warns about: Overtake works on it but cannot update itself. */
export function oldNode(u: UpdateV | null | undefined): string | null {
  return u?.mode === 'off' && u.oldNode ? u.oldNode : null;
}

/** The switch and buttons for updates in the details, or null where Overtake does not update
 *  itself (a development install, an older broker). */
export function updateControls(u: UpdateV | null | undefined, now = Date.now()): { auto: boolean; busy: boolean; install: string | null } | null {
  if (!u?.controls || u.mode === 'dev') return null;
  const auto = u.mode === 'auto';
  const ready = u.available && (u.availableFrom ?? 0) <= now ? u.available : u.approved ? null : u.pending;
  return { auto, busy: ['checking', 'downloading', 'switching'].includes(u.status), install: auto ? null : ready ?? null };
}

/** The version in the header, and what the user should know about updates before opening the
 *  details: 'has-update' for a release to install by hand, 'warn' for an update that did not work. */
export function versionChip(version: string | undefined, u: UpdateV | null | undefined, now = Date.now()): { text: string; tone: '' | 'has-update' | 'warn' } {
  const plain = version ? `v${version}` : 'Updates';
  if (!u || u.mode === 'dev') return { text: plain, tone: '' };
  // Without the controls nothing clears an old failure, and the details do not show it.
  if (u.mode === 'off' && !u.controls) return { text: `${plain} · updates off`, tone: oldNode(u) ? 'warn' : '' };
  if (u.status === 'failed') return { text: 'Update failed', tone: 'warn' };
  if (u.status === 'rolled-back') return { text: 'Update undone', tone: 'warn' };
  if (u.mode === 'auto') return { text: plain, tone: '' };
  const install = updateControls(u, now)?.install;
  return install ? { text: `${install} available`, tone: 'has-update' } : { text: `${plain} · updates off`, tone: '' };
}

/** Asks the broker's updater for something, from an extension page. */
export async function requestUpdates(request: { action: 'auto'; on: boolean } | { action: 'check' } | { action: 'install'; version: string }) {
  const r = await chrome.runtime.sendMessage({ type: 'overtake:updates', request });
  if (!r?.ok) throw new Error(r?.message || 'Action failed');
  return (r.update ?? null) as UpdateV | null;
}

/** Asks for a change of the phone's settings (remote handoff), from the overview. */
export async function requestRemote(request: Record<string, unknown>): Promise<RemoteState | null> {
  const r = await chrome.runtime.sendMessage({ type: 'overtake:remote', request });
  if (!r?.ok) throw new Error(r?.message || 'Action failed');
  return r.remote ?? null;
}

export async function human(action: string, spaceId?: number, extra: Record<string, unknown> = {}) {
  const r = await chrome.runtime.sendMessage({ type: 'overtake:human', action, spaceId, extra });
  if (!r?.ok) throw new Error(r?.error?.message || 'Action failed');
  return r.result;
}

/** Ownership at a glance: who drives this Space right now. */
export type Owner = 'agent' | 'paused' | 'human' | 'needs' | 'idle' | 'failed' | 'stopped';

export function ownerState(s: SpaceV): { key: Owner; label: string } {
  if (s.error) return { key: 'failed', label: 'Failed' };
  switch (s.control) {
    case 'AGENT_CONTROL': return { key: 'agent', label: 'Agent' };
    case 'AGENT_PAUSED': return { key: 'paused', label: 'Paused' };
    case 'STOPPED': return { key: 'stopped', label: 'Stopped' };
  }
  if (s.userReason === 'handoff') return { key: 'needs', label: 'Needs you' };
  if (s.userReason === 'takeover' || s.userReason === 'agent-disconnected') return { key: 'human', label: 'You' };
  return { key: 'idle', label: s.createdBy === 'user' ? 'Yours' : 'Idle' };
}

export function activity(s: SpaceV): string {
  const tab = activeTab(s);
  if (s.error) return s.error;
  if (s.control === 'AGENT_CONTROL') return s.statusText && s.statusText !== 'Starting' ? s.statusText : 'Browsing the web';
  if (s.control === 'AGENT_PAUSED') return 'Waiting for you to resume';
  if (s.userReason === 'handoff') return s.actionRequired || 'The agent needs your help';
  if (s.userReason === 'takeover') return s.ownerConnected ? 'You took over · agent waiting' : 'Yours until you give it back';
  if (s.userReason === 'agent-disconnected') return 'The agent disconnected';
  return tab?.title || host(tab?.url) || 'New tab';
}

/** To the agent that waits for it, or, after a take-over whose agent is gone, to any agent. */
export function canGiveBack(s: SpaceV): boolean {
  return s.control === 'USER_CONTROL' && (s.userReason === 'takeover' || !!s.owner && s.ownerConnected);
}

/** Contextual actions only: the ones that make sense in this state. */
export function controls(s: SpaceV): { action: string; label: string; kind?: 'primary' | 'accent' | 'icon'; icon?: string }[] {
  if (s.control === 'AGENT_CONTROL') return [{ action: 'takeover', label: 'Take over', kind: 'primary' }, { action: 'pause', label: 'Pause', kind: 'icon', icon: ICON.pause }, { action: 'stop', label: 'Stop', kind: 'icon', icon: ICON.stop }];
  if (s.control === 'AGENT_PAUSED') return [{ action: 'resume', label: 'Resume', kind: 'primary' }, { action: 'stop', label: 'Stop', kind: 'icon', icon: ICON.stop }];
  if (canGiveBack(s)) return [{ action: 'giveback', label: 'Give back', kind: 'accent' }];
  if (s.error) return [{ action: 'dismissError', label: 'Dismiss' }];
  return [];
}

export const ICON = {
  pause: '<svg viewBox="0 0 14 14"><rect x="3" y="2.5" width="2.6" height="9" rx="1" fill="currentColor"/><rect x="8.4" y="2.5" width="2.6" height="9" rx="1" fill="currentColor"/></svg>',
  stop: '<svg viewBox="0 0 14 14"><rect x="3" y="3" width="8" height="8" rx="1.8" fill="currentColor"/></svg>',
  close: '<svg viewBox="0 0 14 14"><path d="M3.5 3.5l7 7m0-7l-7 7" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  plus: '<svg viewBox="0 0 16 16"><path d="M8 3v10M3 8h10" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
  info: '<svg viewBox="0 0 16 16"><circle cx="8" cy="8" r="6.2" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8 7.2v4M8 4.9v.2" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>',
};

export function identityOf(s: SpaceV): AgentIdentity | null {
  return s.owner ? agentIdentity(s.ownerName) : null;
}

export function logo(id: AgentIdentity): HTMLElement {
  const span = el('span', { class: `logo logo-${id.kind}`, 'aria-hidden': 'true' });
  span.innerHTML = AGENT_LOGO[id.kind];
  return span;
}

export function el<K extends keyof HTMLElementTagNameMap>(tag: K, attrs: Record<string, string> = {}, ...children: (Node | string | null)[]): HTMLElementTagNameMap[K] {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (k === 'class') n.className = v;
    else n.setAttribute(k, v);
  }
  for (const c of children) if (c !== null) n.append(c);
  return n;
}

export function iconButton(label: string, svg: string, cls = ''): HTMLButtonElement {
  const b = el('button', { class: `icon ${cls}`.trim(), title: label, 'aria-label': label });
  b.innerHTML = svg;
  return b;
}

export function activeTab(s: SpaceV): SpaceTabV | undefined {
  return s.tabs.find((t) => t.active) || s.tabs[0];
}

export function host(url?: string): string {
  if (!url) return '';
  try {
    const u = new URL(url);
    return u.protocol.startsWith('http') ? u.host : '';
  } catch {
    return '';
  }
}

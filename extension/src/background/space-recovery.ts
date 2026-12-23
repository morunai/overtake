// Only metadata needed to rebuild a Space belongs here. No titles, reports, frames,
// network results, cookies, page storage or other captured page data.
import type { ControlSnapshot } from '../../../shared/control.ts';
import { redactUrl } from '../../../mcp/redact.ts';

/** A saved Space that was not reopened stays restorable this long. */
export const DORMANT_TTL_MS = 7 * 24 * 60 * 60 * 1000;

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
  /** Set while the Space waits in the overview after a Chrome restart. */
  dormantSince?: number;
}
export interface SpaceCheckpoint {
  version: 1;
  epoch: string;
  nextSpaceId: number;
  spaces: SavedSpace[];
}

export function reclaimFor(ctl: ControlSnapshot, proof?: string | null, prior?: Reclaim): Reclaim {
  // Human takeover and pause remain hard stops even after a previous recovery.
  if (ctl.control === 'STOPPED' || ctl.control === 'AGENT_PAUSED' || ctl.userReason === 'takeover' || ctl.held) return { agentKey: null, proof: null };
  if (prior) return prior;
  return ctl.owner && proof
    ? { agentKey: ctl.owner, proof }
    : { agentKey: null, proof: null };
}

export function mayReclaim(saved: Reclaim, agentKey: string, proof?: string): boolean {
  return !!saved.proof && saved.agentKey === agentKey && saved.proof === proof;
}

/** Only web pages are reopened. data: would persist page data, javascript: must never run,
 *  and chrome: pages such as chrome://restart or chrome://kill act on the browser (Chrome
 *  also refuses to open some of them from an extension, which used to break recovery). */
export function reopenableUrl(url?: string): string {
  return url && (/^https?:\/\//i.test(url) || /^about:blank$/i.test(url)) ? url : 'about:blank';
}

/** A live tab's URL as it is saved: a web page, with tokens in the query or fragment masked. */
export function restorableUrl(url?: string): string {
  return redactUrl(reopenableUrl(url));
}

const isObj = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
const isId = (v: unknown): v is number => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;

function savedTab(v: unknown): SavedTab | null {
  if (!isObj(v) || !isId(v.tabId)) return null;
  return {
    tabId: v.tabId,
    openedBy: v.openedBy === 'agent' ? 'agent' : 'user',
    managed: v.managed === true,
    url: reopenableUrl(typeof v.url === 'string' ? v.url : undefined),
    active: v.active === true,
  };
}

function savedReclaim(v: unknown): Reclaim {
  return isObj(v) && typeof v.agentKey === 'string' && typeof v.proof === 'string' && v.agentKey && v.proof
    ? { agentKey: v.agentKey, proof: v.proof }
    : { agentKey: null, proof: null };
}

/** A stored Space, or null when the entry is unusable. Bad tabs are dropped, not fatal. */
export function savedSpace(v: unknown): SavedSpace | null {
  if (!isObj(v) || !isId(v.id) || v.id < 1 || typeof v.name !== 'string' || !Array.isArray(v.tabs)) return null;
  const tabs = v.tabs.map(savedTab).filter((t): t is SavedTab => t !== null);
  return {
    id: v.id,
    name: v.name.slice(0, 200) || `Space ${v.id}`,
    windowId: isId(v.windowId) ? v.windowId : null,
    createdBy: v.createdBy === 'user' ? 'user' : 'agent',
    createdAt: typeof v.createdAt === 'number' ? v.createdAt : 0,
    reclaim: savedReclaim(v.reclaim),
    tabs,
    ...(typeof v.dormantSince === 'number' ? { dormantSince: v.dormantSince } : {}),
  };
}

/** The checkpoint in storage, cleaned. Malformed data yields what can be kept, never a throw. */
export function parseCheckpoint(v: unknown): SpaceCheckpoint | null {
  if (!isObj(v) || v.version !== 1 || typeof v.epoch !== 'string') return null;
  const seen = new Set<number>();
  const spaces = (Array.isArray(v.spaces) ? v.spaces : []).map(savedSpace).filter((s): s is SavedSpace => {
    if (!s || seen.has(s.id)) return false;
    seen.add(s.id);
    return true;
  });
  return { version: 1, epoch: v.epoch, nextSpaceId: isId(v.nextSpaceId) ? v.nextSpaceId : 1, spaces };
}

export function expired(s: SavedSpace, now: number): boolean {
  return s.dormantSince !== undefined && now - s.dormantSince > DORMANT_TTL_MS;
}

export interface LiveWindow { id?: number; tabs?: { id?: number; url?: string; pendingUrl?: string }[] }

/**
 * After the extension reloads while Chrome keeps running, its Space windows are still open
 * with the same ids. A saved Space is adopted only when its window still exists and holds
 * every saved tab id with the same (masked) URL; otherwise it waits in the overview.
 */
export function liveMatch(s: SavedSpace, windows: LiveWindow[]): boolean {
  if (s.windowId === null || !s.tabs.length) return false;
  const win = windows.find((w) => w.id === s.windowId);
  if (!win?.tabs) return false;
  return s.tabs.every((t) => {
    const live = win.tabs!.find((x) => x.id === t.tabId);
    if (!live) return false;
    const urls = [live.url, live.pendingUrl].map((u) => restorableUrl(u));
    return urls.includes(t.url);
  });
}

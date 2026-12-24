// Overtake service worker: the authority for Spaces, ownership, the input gate and
// every CDP command: space and ownership are validated here before any agent CDP
// message reaches a tab.

import { reclaimFor, mayReclaim, restorableUrl, reopenableUrl, parseCheckpoint, expired, liveMatch, type Reclaim, type SavedSpace, type SpaceCheckpoint } from './space-recovery.ts';
import { DebuggerManager, localError, type LocalSignal } from './debugger.ts';
import { refusedPageUrl } from '../../../shared/local-url.ts';
import { isOffLimits, isOwnPageUrl } from './off-limits.ts';
import { OVERRIDES, overrideOf } from '../../../shared/emulation.ts';
import { inHandoff, RemoteRelay } from './remote.ts';
import { fieldTask } from './remote-fields.ts';
import { RemoteSwitch } from './remote-switch.ts';
import { downloadCloseMessage, matchesDownload, type RecentDownload } from './download-close.ts';
import { closeTabs, RemovalRequests, type CloseHost, type CloseOutcome } from './close-window.ts';
import { checkCdpMethod, checkCdpScope } from './cdp-policy.ts';
import { waitForFirstCommit } from './tab-commit.ts';
import { captureGrace, captureUnlessReplaced } from './capture.ts';
import { PanelHub } from './panel-hub.ts';
import { HandoffNotices, attachNoticeListeners, chromeHost, noticeText } from './handoff-notice.ts';
import { FrameInput, focusMoved, type ClickOutcome, type FrameRoute } from './frame-input.ts';
import { gestureSteps, isSyntheticGesture, locationFor, markDrag, permitFor } from './input-permit.ts';
import { CommandDeadline, DragDecision, InputLedger } from './input-deadline.ts';
import { dialogOpenText, type PageDialog } from '../../../shared/page-dialog.ts';
import { aheadOf, inputBlocked, mayFollowPage, mayHaveActed, mustReachPage } from './input-blocked.ts';
import { scaledSize, type Size } from './scaled-size.ts';
import { drawMark, readMark, type Mark } from './mark-image.ts';
import { anyFrameLate, anyFrameSawInput, broadcastState, sendAllFramesAcked, sendTop, sendTopAcked, type OverlayState, type Point } from './overlay-link.ts';
import { initialControl, transition, gate, shieldActive, agentHolds, humanHolds, type ControlSnapshot, type ControlEvent } from '../../../shared/control.ts';
import { SpaceExecutor } from '../../../shared/executor.ts';
import { FOCUS_STATE_FN, HELD_FOCUS_STATES, IS_FOCUSED_FN } from '../../../shared/focus.ts';
import {
  OvertakeError, ErrorCode, NATIVE_HOST_NAME, PROTOCOL_VERSION, TYPING_KINDS, noneTaken, toWireError,
  type AgentEvent, type BrokerToExtension, type ExtensionToBroker, type InputStep, type Operation, type SpaceSummary, type SpaceTab, type TypedSoFar, type TypingProblem, type UpdateRequest, type UpdateState,
} from '../../../shared/protocol.ts';

// ---------------------------------------------------------------------------
// State

interface Space {
  id: number;
  name: string;
  windowId: number | null;
  groupId: number | null;
  createdBy: 'agent' | 'user';
  ctl: ControlSnapshot;
  ownerName: string | null;
  statusText: string;
  error: string | null;
  tabs: Map<number, { tabId: number; openedBy: 'agent' | 'user'; managed: boolean }>;
  createdAt: number;
  /** Last status or control change, for the overview's "2s ago". Missing in older saved state. */
  activityAt?: number;
  ownerProof?: string;
  /** Every recovered Space requires its original private proof or a human assignment. */
  reclaim?: Reclaim;
  /** When the page last went from the agent that had it: an input burst from before never goes on. */
  handedOverAt?: number;
}

interface PersistedSpace extends Omit<Space, 'tabs'> {
  tabs: { tabId: number; openedBy: 'agent' | 'user'; managed: boolean }[];
}

const spaces = new Map<number, Space>();
/** Spaces saved before Chrome restarted. They wait, without a window, until the user restores
 *  them in the overview or their original agent session reconnects. */
const dormant = new Map<number, SavedSpace>();
/** Saved Spaces being reopened: no longer dormant, and not in `spaces` until their window is there. */
const opening = new Map<number, SavedSpace>();
const executors = new Map<number, SpaceExecutor>();
const agents = new Map<string, { name: string; connected: boolean; reconnectProof?: string }>();
let nextSpaceId = 1;
let strictInputGate: boolean | null = null; // Input.setIgnoreInputEvents usable via chrome.debugger?
const busyTimers = new Map<number, ReturnType<typeof setTimeout>>();
const pendingAgentTabs = new Set<number>(); // tabs being created by tabs.create
const agentOpening = new Map<number, number>(); // spaceId -> tabs.create calls that have no tab id yet
const lastAgentAt = new Map<number, number>(); // spaceId -> last gated agent command
const spaceDownloads = new Map<number, number[]>(); // spaceId -> chrome.downloads ids
/** The tabs an agent records: the overlay hides its dock and effects there (clean also the agent
 *  cursor; the input shield stays) and REC shows. Screencast frames go out for these tabs only, so
 *  nothing is recorded without that mark. */
const recordings = new Map<number, { mode: 'live' | 'clean'; startedAt?: number }>();

/** The recording is over for good: nothing starts it again. The agent's own stop may be refused
 *  (the person has the page) or never come, so the extension stops the screencast itself. */
function endRecording(tabId: number) {
  recordings.delete(tabId);
  if (dbg.isAttached(tabId)) void dbg.sendOwn(tabId, 'Page.stopScreencast').catch(() => {});
}

const dbg = new DebuggerManager(onCdpEvent, onDebuggerDetach, (tabId) => {
  // A new attachment intercepts nothing yet.
  framePatterns.delete(tabId);
  patternFrames.delete(tabId);
  const s = spaceOfTab(tabId);
  if (s?.ctl.owner) emit(s.ctl.owner, { type: 'debugger-attached', tabId });
}, interceptInFrame, onLocalPage);

/** Request interception the agent has on each tab's own session (Fetch.enable patterns). A
 *  cross-site iframe has its own session, and its requests pause only there: a new one gets
 *  the same patterns before it starts, so it cannot make a request before they are on. The
 *  agent's MCP server enables them on it too, but only after a round trip. */
const framePatterns = new Map<number, unknown>();
/** The frame sessions of each tab that got framePatterns here. The MCP server may not know
 *  of a frame yet when it lifts the tab's interception (it started meanwhile): lifting the
 *  tab's lifts theirs too, or their requests would still pause. */
const patternFrames = new Map<number, Set<string>>();

async function interceptInFrame(tabId: number, sessionId: string, target: { type: string }) {
  const patterns = framePatterns.get(tabId);
  const s = spaceOfTab(tabId);
  // Only while the agent drives: interception is lifted while the human does.
  if (target.type !== 'iframe' || patterns === undefined || !s || !s.ctl.ownerConnected || !shieldActive(s.ctl)) return;
  // Recorded before the command goes out, so a lift that starts meanwhile covers this frame.
  const live = new Set(dbg.childSessions(tabId).map((c) => c.sessionId));
  const frames = patternFrames.get(tabId) ?? new Set<string>();
  for (const sid of frames) if (!live.has(sid)) frames.delete(sid);
  patternFrames.set(tabId, frames.add(sessionId));
  await dbg.send(tabId, 'Fetch.enable', { patterns }, sessionId);
}

/** The tab's own interception is lifted: new frames get none, and the frames that got the
 *  patterns here lose them (a session's commands run in order, so a Fetch.enable still on its
 *  way is undone too). */
async function liftFrameInterception(tabId: number) {
  framePatterns.delete(tabId);
  const frames = patternFrames.get(tabId);
  patternFrames.delete(tabId);
  if (frames && dbg.isAttached(tabId)) await Promise.all([...frames].map((sid) => dbg.sendOwn(tabId, 'Fetch.disable', {}, sid).catch(() => {})));
}

// ---------------------------------------------------------------------------
// Persistence: local holds minimal durable metadata; session binds Chrome ids to
// this browser run. Ids from a previous run are never used to adopt existing tabs, except
// after an extension reload while Chrome kept running (see liveMatch).
let restoring = true;
const recoveryEvents: (() => void)[] = [];
function lifecycle<Args extends unknown[]>(listener: (...args: Args) => void): (...args: Args) => void {
  return (...args) => {
    if (restoring) recoveryEvents.push(() => listener(...args));
    else listener(...args);
  };
}
// Why this worker started without session state: Chrome starting the profile, or the
// extension being installed, updated or reloaded while Chrome runs.
let launchedBy: 'startup' | 'installed' | null = null;
let launchSeen: () => void = () => {};
const launch = new Promise<void>((resolve) => { launchSeen = resolve; });
chrome.runtime.onStartup?.addListener(() => { launchedBy = 'startup'; launchSeen(); });
chrome.runtime.onInstalled?.addListener((d) => {
  if (launchedBy !== 'startup' && (d.reason === 'install' || d.reason === 'update')) launchedBy = 'installed';
  launchSeen();
});
let epoch = '';
let lastCheckpoint = '';
let saving: Promise<void> = Promise.resolve();
function persist() {
  if (restoring) return;
  const data: SpaceCheckpoint = {
    version: 1, epoch, nextSpaceId,
    spaces: [
      ...[...spaces.values()].map((s) => ({
        id: s.id, name: s.name, windowId: s.windowId, createdBy: s.createdBy, createdAt: s.createdAt,
        reclaim: reclaimFor(s.ctl, s.ownerProof, s.reclaim),
        tabs: [...s.tabs.values()]
          .sort((a, b) => (tabInfo.get(a.tabId)?.index ?? 0) - (tabInfo.get(b.tabId)?.index ?? 0))
          .map((t) => ({ ...t, url: restorableUrl(tabInfo.get(t.tabId)?.url), active: tabInfo.get(t.tabId)?.active === true })),
      })),
      ...dormant.values(),
    ],
  };
  const json = JSON.stringify(data);
  if (json === lastCheckpoint) return;
  lastCheckpoint = json;
  saving = saving.catch(() => {}).then(() => chrome.storage.local.set({ spaceCheckpoint: data }));
  // Event listeners have no response to reject. Requests await the same promise.
  void saving.catch(() => { lastCheckpoint = ''; console.error('Space checkpoint could not be saved'); });
}

/** Adopt a saved Space whose window and tabs are still open (same Chrome run). */
function adopt(s: SavedSpace): Space {
  const space: Space = {
    id: s.id, name: s.name, windowId: s.windowId, groupId: null,
    createdBy: s.createdBy, createdAt: s.createdAt, ctl: { ...initialControl(null), userReason: 'released' },
    ownerName: null, statusText: '', error: null, tabs: new Map(), reclaim: s.reclaim,
  };
  for (const t of s.tabs) addTab(space, { tabId: t.tabId, openedBy: t.openedBy, managed: t.managed });
  return space;
}

async function restore() {
  // Restrict durable URLs and private ownership verifiers to trusted extension contexts.
  // Older Chrome versions may lack this call; recovery must not depend on it.
  try { await chrome.storage.local.setAccessLevel?.({ accessLevel: 'TRUSTED_CONTEXTS' }); } catch { /* keep going */ }
  await resetRemoteTabs();
  try {
    const local = await chrome.storage.local.get('spaceCheckpoint');
    const session = await chrome.storage.session.get(['spaceEpoch', 'spaces', 'nextSpaceId', 'newTabsStay']);
    if (Array.isArray(session.newTabsStay)) for (const id of session.newTabsStay) newTabsStay.add(id);
    const freshSession = typeof session.spaceEpoch !== 'string';
    epoch = freshSession ? crypto.randomUUID() : session.spaceEpoch as string;
    await chrome.storage.session.set({ spaceEpoch: epoch });
    const checkpoint = parseCheckpoint(local.spaceCheckpoint);
    const sameRun = checkpoint?.epoch === epoch;
    // Session state is cleared both when Chrome starts and when the extension reloads.
    // Only the latter keeps window and tab ids, so wait briefly for Chrome to say which.
    if (checkpoint && !sameRun) await Promise.race([launch.then(() => new Promise((r) => setTimeout(r, 300))), new Promise((r) => setTimeout(r, 1500))]);
    const reloaded = !!checkpoint && !sameRun && launchedBy === 'installed';
    // Migrate old session-only metadata without inventing proof of ownership.
    const saved: SavedSpace[] = checkpoint ? checkpoint.spaces :
      ((session.spaces ?? []) as PersistedSpace[]).map((s) => ({
        id: s.id, name: s.name, windowId: s.windowId, createdBy: s.createdBy, createdAt: s.createdAt,
        reclaim: { agentKey: null, proof: null },
        tabs: s.tabs.map((t) => ({ ...t, url: 'about:blank', active: false })),
      }));
    nextSpaceId = Math.max(checkpoint?.nextSpaceId ?? (typeof session.nextSpaceId === 'number' ? session.nextSpaceId : 1), ...saved.map((s) => s.id + 1));
    const windows = await chrome.windows.getAll({ populate: true }).catch(() => [] as chrome.windows.Window[]);
    const windowIds = new Set(windows.map((w) => w.id));
    const adopting = (s: SavedSpace) => s.dormantSince === undefined && (
      (sameRun || !checkpoint) ? s.windowId !== null && windowIds.has(s.windowId) : reloaded && liveMatch(s, windows));
    // A surviving debugger can carry Fetch pauses, breakpoints, emulation and a native
    // input gate. Detach only this extension's old Space targets before reconnecting.
    const targets = await chrome.debugger.getTargets().catch(() => [] as chrome.debugger.TargetInfo[]);
    for (const target of targets) {
      if (target.tabId !== undefined && target.attached && saved.some((s) => adopting(s) && s.tabs.some((t) => t.tabId === target.tabId))) {
        await chrome.debugger.detach({ tabId: target.tabId }).catch(() => {});
      }
    }
    const now = Date.now();
    for (const s of saved) {
      try {
        if (adopting(s)) {
          const space = adopt(s);
          for (const t of s.tabs) if (t.managed && t.tabId !== undefined && t.tabId !== null) dbg.carriedOver(t.tabId);
          spaces.set(space.id, space);
          await reconcileTabs(space).catch(() => {});
          // After an extension reload (an update, or a reload by hand) the pages that stayed
          // open keep only the old content script, cut off from this worker, and Chrome
          // injects the new one into new documents only. Without it a Space tab has no shield,
          // no dock and no input acknowledgements until it navigates.
          if (reloaded) for (const tabId of space.tabs.keys()) await reinjectOverlay(tabId);
          pushOverlay(space);
        } else if (s.dormantSince !== undefined || (checkpoint && !sameRun)) {
          // A previous Chrome run (or a window gone during a reload): keep it for the overview,
          // without opening anything, until it is restored, forgotten or expires.
          const kept: SavedSpace = { ...s, windowId: null, dormantSince: s.dormantSince ?? now };
          if (!expired(kept, now)) dormant.set(s.id, kept);
        }
        // Same run but the window is gone: it was closed while the worker was absent.
      } catch (e) {
        console.error(`Space ${s.id} could not be recovered`, e);
      }
    }
    await chrome.storage.session.remove(['spaces', 'nextSpaceId']);
  } catch (e) {
    // Never leave the bridge down because of a bad checkpoint: start empty instead.
    console.error('Space recovery failed', e);
  } finally {
    restoring = false;
    for (const event of recoveryEvents.splice(0)) {
      try { event(); } catch (e) { console.error(e); }
    }
    persist();
    await saving.catch(() => {});
    pushUi();
  }
}

/** Runs the overlay content script in every frame of a tab that was loaded before this worker's
 *  extension instance existed (the manifest's content scripts reach new documents only). */
async function reinjectOverlay(tabId: number) {
  const target = { tabId, allFrames: true };
  try {
    // First marks the documents as loaded before the overlay (`late` in overlay.ts): the page's
    // own listeners may run before the overlay's, so it cannot tell that no input reached the page. A
    // document the overlay already runs in (a frame that loaded since) is not changed by the mark.
    await chrome.scripting.executeScript({ target, injectImmediately: true, func: () => { (window as { __overtakeLate?: boolean }).__overtakeLate = true; } });
    await chrome.scripting.executeScript({ target, files: ['overlay.js'], injectImmediately: true });
  } catch (e) {
    // A protected page (chrome://, the Web Store) takes no script; it takes no agent input either.
    console.warn(`overlay not restored in tab ${tabId}`, e);
  }
}

/** Reopen a saved Space in a new window, released to the human, keeping its reclaim rules. */
async function reopen(spaceId: number): Promise<Space> {
  const s = dormant.get(spaceId);
  if (!s) throw new OvertakeError(ErrorCode.SPACE_NOT_FOUND, `No saved Space ${spaceId}.`);
  dormant.delete(spaceId);
  opening.set(s.id, s);
  const space: Space = {
    id: s.id, name: s.name, windowId: null, groupId: null,
    createdBy: s.createdBy, createdAt: s.createdAt, ctl: { ...initialControl(null), userReason: 'released' },
    ownerName: null, statusText: '', error: null, tabs: new Map(), reclaim: s.reclaim,
  };
  try {
    // Never match URLs or stale Chrome ids to the user's tabs. A new dedicated window
    // avoids turning an unrelated, identical URL into an agent tab. Create an inert first
    // tab, then use only ids returned by our own creates.
    const tabs = s.tabs.length ? s.tabs : [{ tabId: 0, openedBy: 'user' as const, managed: false, url: 'about:blank', active: true }];
    await quietNewWindow();
    const win = await chrome.windows.create({ url: 'about:blank', focused: false });
    const firstId = win?.tabs?.[0]?.id;
    if (win?.id === undefined || firstId === undefined) throw new Error('Chrome did not open a window for the Space');
    space.windowId = win.id;
    spaces.set(space.id, space);
    opening.delete(s.id);
    let activeId = firstId;
    for (const [i, t] of tabs.entries()) {
      const url = reopenableUrl(t.url);
      // A page Chrome refuses to open becomes a blank tab rather than failing the Space.
      // The first tab is blank already: it stays as it is.
      const open = async (u: string) => i === 0 ? (u === 'about:blank' ? win.tabs![0]! : chrome.tabs.update(firstId, { url: u })) : chrome.tabs.create({ windowId: win.id, url: u, active: false, index: i });
      const liveTab = await open(url).catch(() => open('about:blank').catch(() => undefined));
      if (liveTab?.id === undefined) continue;
      addTab(space, { tabId: liveTab.id, openedBy: t.openedBy, managed: t.managed });
      if (t.active) activeId = liveTab.id;
    }
    await chrome.tabs.update(activeId, { active: true }).catch(() => {});
    await reconcileTabs(space).catch(() => {});
    pushOverlay(space);
  } catch (e) {
    spaces.delete(space.id);
    opening.delete(s.id);
    dormant.set(s.id, s);
    throw e;
  } finally {
    persist();
    pushUi();
  }
  return space;
}

/** Reopen the saved Spaces this agent session may reclaim, once it is back. Its requests
 *  wait for this, so its first spaces_list already shows them. */
const reopening = new Map<string, Promise<unknown>>();
function reopenFor(agentKey: string, proof?: string) {
  const mine = [...dormant.values()].filter((s) => mayReclaim(s.reclaim, agentKey, proof));
  if (!mine.length) return;
  const done = Promise.all(mine.map((s) => reopen(s.id).catch((e) => console.error(`Space ${s.id} could not be reopened`, e))));
  reopening.set(agentKey, done);
  void done.finally(() => { if (reopening.get(agentKey) === done) reopening.delete(agentKey); });
}

// ---------------------------------------------------------------------------
// Summaries and notifications

/** The Space as agents (and, with human, the extension's own pages) see it. A tab that shows a
 *  local file gives agents no title: an HTML file's title is part of the file. A tab the person
 *  opened in an agent's Space gives them neither address nor title until an agent adopts it; in a
 *  Space the person made, the tabs are there for the agent to choose from. */
function summary(s: Space, human = false): SpaceSummary {
  const tab = (t: Space['tabs'] extends Map<number, infer T> ? T : never) => {
    const info = { ...t, ...(tabInfo.get(t.tabId) || {}) };
    if (!human && (isOffLimits(info.url) || dbg.localUrl(t.tabId) !== undefined)) info.title = '';
    if (!human && remote.isPrivate(t.tabId)) info.url = info.title = ''; // an address can hold a sign-in code
    if (!human && personsOwn(s, t)) { delete info.url; delete info.title; }
    return info;
  };
  return {
    spaceId: s.id,
    name: s.name,
    windowId: s.windowId,
    groupId: s.groupId,
    createdBy: s.createdBy,
    owner: s.ctl.owner,
    ownerName: s.ctl.owner ? agents.get(s.ctl.owner)?.name || s.ownerName : null,
    ownerConnected: s.ctl.ownerConnected,
    control: s.ctl.control,
    userReason: s.ctl.userReason,
    ...(s.reclaim && !s.ctl.owner ? { reserved: true as const } : {}),
    statusText: s.statusText,
    actionRequired: s.ctl.actionRequired,
    error: s.error,
    tabs: [...s.tabs.values()].map(tab) as SpaceTab[],
    isolation: 'shared-profile',
    createdAt: s.createdAt,
  };
}

/** A tab the person opened in a Space an agent made, and no agent adopted. */
function personsOwn(s: Space, t: { managed: boolean }): boolean {
  return s.createdBy === 'agent' && !t.managed;
}

const tabInfo = new Map<number, { url?: string; title?: string; active?: boolean; index?: number }>();

/** Where the agent's pointer was last in each tab, in the page's viewport. */
const pointers = new Map<number, { x: number; y: number }>();

function overlayStateFor(s: Space | undefined, tabId?: number): OverlayState {
  // A tab the person opened next to an agent's is theirs to use as anywhere: the agent cannot
  // touch it unless it adopts it.
  if (!s || tabId === undefined || (s.ctl.owner !== null && s.tabs.get(tabId)?.managed === false)) {
    return { shield: false, control: 'NONE', spaceId: null, spaceName: '', ownerName: null, ownerConnected: false, statusText: '', actionRequired: null, userReason: null, inSpace: false, error: null, suppressForeignFrames: false, recording: null };
  }
  const sum = summary(s, true);
  return {
    shield: shieldActive(s.ctl),
    control: s.ctl.control,
    spaceId: s.id,
    spaceName: s.name,
    ownerName: sum.ownerName,
    ownerConnected: s.ctl.ownerConnected,
    statusText: s.statusText,
    actionRequired: s.ctl.actionRequired,
    userReason: s.ctl.userReason,
    inSpace: true,
    error: s.error,
    suppressForeignFrames: s.ctl.owner !== null,
    recording: recordings.get(tabId)?.mode ?? null,
    ...(remote.viewed(tabId) ? { remote: true } : {}),
    ...(recordings.get(tabId)?.mode === 'live' && pointers.has(tabId) ? { cursor: pointers.get(tabId) } : {}),
  };
}

function pushOverlay(s: Space) {
  for (const tabId of s.tabs.keys()) broadcastState(tabId, overlayStateFor(s, tabId));
}

function emit(agentKey: string | null, event: AgentEvent) {
  brokerSend({ t: 'evt', agentKey, event });
}

// Side panel: network/console of agent tabs, the agent's repro report, recording controls.
const panelHub = new PanelHub({
  space(tabId) {
    const s = spaceOfTab(tabId);
    const rec = recordings.get(tabId);
    return s ? { ...summary(s, true), recording: rec?.mode ?? null, recordingAt: rec?.startedAt } : null;
  },
  toAgent(tabId, action) {
    const s = spaceOfTab(tabId);
    if (!s?.ctl.owner || !s.ctl.ownerConnected) return false;
    emit(s.ctl.owner, { type: 'panel', tabId, action });
    return true;
  },
  agentConnected(tabId) {
    const s = spaceOfTab(tabId);
    return !!s?.ctl.owner && s.ctl.ownerConnected;
  },
  send: (tabId, method, params, sessionId) => dbg.send(tabId, method, params, sessionId),
});
const activeTabOf = async (windowId: number) => (await chrome.tabs.query({ active: true, windowId }).catch(() => []))[0]?.id ?? null;

const uiPorts = new Set<chrome.runtime.Port>();
let uiTimer: ReturnType<typeof setTimeout> | null = null;
function pushUi() {
  if (uiTimer) return;
  uiTimer = setTimeout(() => {
    uiTimer = null;
    remoteSwitch.waiting();
    const msg = uiSnapshot();
    panelHub.changed();
    for (const p of uiPorts) {
      try {
        p.postMessage(msg);
      } catch {
        uiPorts.delete(p);
      }
    }
  }, 60);
}

function uiSnapshot() {
  return {
    type: 'overtake:spaces',
    spaces: [...spaces.values()].map((s) => ({ ...summary(s, true), activityAt: s.activityAt ?? s.createdAt })),
    agents: [...agents.entries()].map(([agentKey, a]) => ({ agentKey, name: a.name, connected: a.connected })),
    // Saved Spaces show only what the overview needs: no URLs, no reclaim data.
    saved: [...dormant.values()].map((d) => ({ spaceId: d.id, name: d.name, tabCount: d.tabs.length, savedAt: d.dormantSince ?? 0 })),
    brokerConnected: brokerPort !== null,
    strictInputGate,
    version: chrome.runtime.getManifest().version,
    // The broker's updater (docs/auto-update.md); null until a broker that has one says so.
    update: updateState,
    remote: remoteSwitch.state(),
  };
}

// Optional desktop notification on hand-off (handoff-notice.ts); off until the person enables it.
const handoffNotices = new HandoffNotices(chromeHost((id) => {
  const s = spaces.get(id);
  return s ? { windowId: s.windowId, waiting: s.ctl.control === 'USER_CONTROL' && s.ctl.userReason === 'handoff' } : null;
}, extensionFocusesWindows));
attachNoticeListeners(handoffNotices);

// Remote handoff (remote.ts): the person's own phone, off until they turn it on.
const remote = new RemoteRelay({
  control: (id) => spaces.get(id)?.ctl ?? null,
  handoffTab: async (id) => {
    const s = spaces.get(id);
    if (!s || s.windowId === null) return null;
    const managed = (await chrome.tabs.query({ windowId: s.windowId })).filter((t) => t.id !== undefined && s.tabs.get(t.id)?.managed);
    return (managed.find((t) => t.active) ?? managed.sort((a, b) => (b.lastAccessed ?? 0) - (a.lastAccessed ?? 0))[0])?.id ?? null;
  },
  tabInSpace: (id, tabId) => spaces.get(id)?.tabs.has(tabId) === true,
  activate: async (tabId) => void (await chrome.tabs.update(tabId, { active: true })),
  fresh: async (tabId) => {
    await rememberRemoteTab(tabId, true);
    await detachDebugger(tabId);
    await dbg.ensureAttached(tabId);
  },
  drop: async (tabId) => {
    if (dbg.isAttached(tabId)) emulatedTabs.add(tabId); // detachDebugger clears the phone's size first
    await detachDebugger(tabId);
    await rememberRemoteTab(tabId, false);
  },
  cdp: (tabId, method, params) => dbg.send(tabId, method, params),
  url: async (tabId) => (await chrome.tabs.get(tabId).catch(() => null))?.url,
  clean: async (tabId) => {
    const s = spaceOfTab(tabId);
    const { url } = await chrome.tabs.get(tabId);
    if (!s || !url || refusedPageUrl(url)) throw new Error('This page cannot be opened again.');
    return openManagedTab(s, url, true);
  },
  blocked: async (tabId) => openDialogs.has(tabId) || !/^https?:/.test((await chrome.tabs.get(tabId)).url ?? ''),
  hold: (id) => {
    const s = spaces.get(id);
    return !!s && applyControl(s, { type: 'HUMAN_PHONE' }).ok;
  },
  fields: async (tabId, task) => (await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, injectImmediately: true, func: fieldTask, args: [task] })).flatMap((r) => (r.result ? [r.result] : [])),
  giveBack: async (id) => {
    const s = spaces.get(id);
    if (!s || !inHandoff(s.ctl)) return;
    if (!s.ctl.ownerConnected) throw new Error('The agent is not connected right now. Give back once it is, or leave this open.');
    await handleHuman('giveback', id);
  },
  changed: (id) => {
    const s = spaces.get(id);
    if (s) pushOverlay(s);
  },
  toBroker: brokerSend,
});
/** An agent may end its own handoff, but not while the person types on their phone. */
function refuseWhileOnPhone(s: Space) {
  if (remote.active(s.id)) throw new OvertakeError(ErrorCode.USER_IN_CONTROL, `The user is working in Space ${s.id} from their phone. Wait until they give it back.`);
}
/** What the phone says when a control change ended its session. */
const REMOTE_END: Partial<Record<ControlEvent['type'], string>> = { HUMAN_GIVE_BACK: 'given-back', HUMAN_TAKEOVER: 'takeover', HUMAN_STOP: 'stopped', AGENT_RESUME: 'resumed' };

/** Tabs shown on a phone, kept over a restart of this worker: they would stay at the phone's size. */
const REMOTE_TABS = 'remoteTabs';
const remoteTabs = new Set<number>();
async function rememberRemoteTab(tabId: number, on: boolean) {
  if (on) remoteTabs.add(tabId);
  else remoteTabs.delete(tabId);
  await chrome.storage.session.set({ [REMOTE_TABS]: [...remoteTabs] }).catch(() => {});
}
async function resetRemoteTabs() {
  const left = (await chrome.storage.session.get(REMOTE_TABS).catch(() => ({} as Record<string, unknown>)))[REMOTE_TABS];
  if (!Array.isArray(left)) return;
  for (const tabId of left) await chrome.debugger.detach({ tabId }).catch(() => {});
  await chrome.storage.session.remove(REMOTE_TABS).catch(() => {});
}

const remoteSwitch = new RemoteSwitch({
  send: brokerSend,
  changed: () => pushUi(),
  waiting: () => [...spaces.values()].filter((s) => inHandoff(s.ctl)).map((s) => ({ spaceId: s.id, name: s.name, reason: noticeText(s.ctl.actionRequired), agent: s.ownerName ?? '' })),
  off: () => remote.endAll('left'),
});

/** Commit a control transition: persist, update overlays, wake the executor, tell agents and UI. */
function applyControl(s: Space, ev: ControlEvent): { ok: true } | { ok: false; code: string; message: string } {
  const prevOwner = s.ctl.owner;
  const agentHadPage = !humanHasPage(s);
  if ('agent' in ev && ev.type !== 'HUMAN_ASSIGN' && ev.type !== 'AGENT_DISCONNECTED' && s.reclaim && s.ctl.owner === ev.agent && !mayReclaim(s.reclaim, ev.agent, agents.get(ev.agent)?.reconnectProof)) {
    return { ok: false, code: ErrorCode.NOT_OWNER, message: 'This session cannot control the restored Space.' };
  }
  if (s.reclaim && ev.type === 'AGENT_CLAIM' && !mayReclaim(s.reclaim, ev.agent, agents.get(ev.agent)?.reconnectProof)) {
    return { ok: false, code: ErrorCode.NOT_OWNER, message: 'This restored Space is with the human. Only its original session can reclaim it; ask the human to assign another agent in the overview.' };
  }
  const r = transition(s.ctl, ev);
  if (!r.ok) return r;
  if (ev.type === 'HUMAN_ASSIGN' && s.reclaim && !agents.get(ev.agent)?.reconnectProof) {
    return { ok: false, code: ErrorCode.UNAUTHORIZED, message: 'The native host must be updated before assigning a restored Space. Reinstall the native host and reconnect the agent.' };
  }
  s.ctl = r.state;
  if (ev.type === 'HUMAN_ASSIGN' && s.reclaim) s.reclaim = reclaimFor(s.ctl, agents.get(ev.agent)?.reconnectProof);
  // Given back with no agent connected, the Space is free for any agent: no session keeps it.
  else if (s.reclaim && ev.type === 'HUMAN_GIVE_BACK') s.reclaim = s.ctl.ownerConnected ? reclaimFor(s.ctl, agents.get(s.ctl.owner!)?.reconnectProof) : undefined;
  else if (s.reclaim && (ev.type === 'HUMAN_STOP' || ev.type === 'HUMAN_TAKEOVER' || ev.type === 'AGENT_RELEASE')) s.reclaim = { agentKey: null, proof: null };
  if (s.ctl.owner) s.ownerProof = agents.get(s.ctl.owner)?.reconnectProof;
  if (prevOwner !== s.ctl.owner || !s.ctl.ownerConnected) for (const tabId of s.tabs.keys()) if (recordings.has(tabId)) endRecording(tabId);
  if (s.ctl.owner) s.ownerName = agents.get(s.ctl.owner)?.name || s.ownerName;
  if (humanHasPage(s)) freeTabs(s);
  if (r.changed || s.reclaim && ev.type === 'HUMAN_TAKEOVER') {
    if (prevOwner !== s.ctl.owner || !shieldActive(s.ctl)) {
      for (const tabId of s.tabs.keys()) forgetInputRoutes(tabId);
      if (agentHadPage) s.handedOverAt = Date.now();
    }
    s.activityAt = Date.now();
    persist();
    pushOverlay(s);
    executors.get(s.id)?.notify();
    const sum = summary(s);
    emit(null, { type: 'control', space: sum });
    if (prevOwner && prevOwner !== s.ctl.owner) emit(prevOwner, { type: 'control', space: sum });
    pushUi();
    updateBadge();
  }
  remote.controlChanged(s.id, REMOTE_END[ev.type] ?? 'left');
  handoffNotices.onControl({ spaceId: s.id, windowId: s.windowId, type: ev.type, waiting: s.ctl.control === 'USER_CONTROL' && s.ctl.userReason === 'handoff', reason: s.ctl.actionRequired ?? undefined });
  return { ok: true };
}

function updateBadge() {
  const running = [...spaces.values()].filter((s) => s.ctl.control === 'AGENT_CONTROL').length;
  const needs = [...spaces.values()].some((s) => s.ctl.userReason === 'handoff');
  const recording = recordings.size > 0;
  void chrome.action.setBadgeText({ text: needs ? '!' : recording ? 'REC' : running ? String(running) : '' });
  void chrome.action.setBadgeBackgroundColor({ color: needs ? '#f59f00' : recording ? '#e5484d' : '#1c1c1e' });
}

// ---------------------------------------------------------------------------
// Lookup helpers

function getSpace(spaceId: unknown): Space {
  const s = typeof spaceId === 'number' ? spaces.get(spaceId) : undefined;
  if (!s) throw new OvertakeError(ErrorCode.SPACE_NOT_FOUND, `Space ${String(spaceId)} does not exist.`);
  return s;
}

function spaceOfTab(tabId: number): Space | undefined {
  for (const s of spaces.values()) if (s.tabs.has(tabId)) return s;
  return undefined;
}

// Why a tab left its Space (Space closed, tab closed, by whom). Without this, the agent's
// next call on that tab only gets TAB_NOT_IN_SPACE and has to guess what happened.
// Chrome does not reuse tab ids within a session; the map is capped and in memory only.
const goneTabs = new Map<number, { code: string; message: string }>();
function rememberGone(tabId: number, code: string, message: string) {
  if (goneTabs.has(tabId)) return; // the first, most specific reason wins
  goneTabs.set(tabId, { code, message });
  if (goneTabs.size > 500) goneTabs.delete(goneTabs.keys().next().value!);
}
function rememberSpaceGone(s: Space, code: string, message: string) {
  for (const tabId of s.tabs.keys()) rememberGone(tabId, code, message);
}
/** A live tab joins a Space: any earlier "gone" reason for it no longer applies. */
function addTab(s: Space, entry: Parameters<Space['tabs']['set']>[1]) {
  goneTabs.delete(entry.tabId);
  s.tabs.set(entry.tabId, entry);
}
// The reason for a close the extension starts itself, read by tabs.onRemoved and
// windows.onRemoved, which can fire before chrome.windows.remove() resolves. Only while the
// close runs: if the window stays open, nothing is recorded as gone.
const closingSpaces = new Map<number, { code: string; message: string }>();
/** Closes in progress, so a second one (the human's, say) waits for the first. */
const closesRunning = new Map<number, Promise<unknown>>();
/** Every removal of a Space tab (closeSpace, tabs.close) is asked through this, so no path
 *  sends a second request that would answer "Leave site?" for the person. */
const removals = new RemovalRequests();
/** The agent that owned a Space when the person's close stopped it: it still gets the
 *  tab-closed events of that close, so its reports and recordings end. */
const formerOwners = new Map<number, string>();
/** The same, per tab whose removal the person's close asked for: if the person answers
 *  "Leave site?" with Leave after that close returned, the agent still hears of it. Kept until
 *  the tab goes or loads another document. */
const removalRecipients = new Map<number, string>();
/** Who hears about a Space's tabs closing. */
const tabOwner = (s: Space) => s.ctl.owner ?? formerOwners.get(s.id) ?? null;
/** Tabs a running close removed one by one. Whether they went with their Space or only as
 *  tabs is known once the close ends, so their reason is recorded then. */
const closedWhileClosing = new Map<number, number[]>();

/** Overtake's own pages (the overview, for one) hold nothing of the user's. A tab navigating
 *  away still reports the extension URL until the navigation commits, with its destination in
 *  pendingUrl. */
function isOwnPage(t: chrome.tabs.Tab): boolean {
  const own = chrome.runtime.getURL('');
  return (t.url ?? '').startsWith(own) && (!t.pendingUrl || t.pendingUrl.startsWith(own));
}

/** Close a Space's window for its agent or for the human, tab by tab (see close-window.ts).
 *  The Space ends only once the window is gone; otherwise it stays as it is and the outcome
 *  says which tabs are still open. */
async function closeSpace(s: Space, by: { agent: string } | 'human', message: string): Promise<CloseOutcome> {
  // The person wants the agent out whether or not the window closes, and before anything
  // waits: a close the agent is running must not answer "Leave site?" for them either.
  if (by === 'human' && spaces.get(s.id) === s && s.ctl.owner && s.ctl.control !== 'STOPPED') {
    formerOwners.set(s.id, s.ctl.owner);
    await stopAgent(s);
  }
  while (closesRunning.has(s.id)) await closesRunning.get(s.id);
  const ended = () => spaces.get(s.id) !== s;
  const gone: CloseOutcome = { gone: true, kept: [], left: [] };
  if (ended()) return gone;
  if (by !== 'human') {
    requireOwner(s, by.agent); // it may have been stopped while this waited
    if (humanHolds(s.ctl)) throw new OvertakeError(ErrorCode.USER_IN_CONTROL, `The human ${s.ctl.control === 'AGENT_PAUSED' ? 'paused the agent in' : 'took over'} Space ${s.id}, so it stays open. Do not retry; wait until they let you go on.`);
  }
  const windowId = s.windowId;
  if (windowId === null) {
    endSpace(s, ErrorCode.SPACE_CLOSED, message);
    return gone;
  }
  const startControl = s.ctl.control;
  const mayContinue = () => by === 'human' || !ended() && s.ctl.owner === by.agent && !humanHolds(s.ctl) && (s.ctl.control === startControl || s.ctl.control === 'AGENT_CONTROL');
  const asked = new Set<number>();
  let wentAway = false;
  const host: CloseHost = {
    tabs: async () => {
      const w = await chrome.windows.get(windowId, { populate: true }).catch(() => null);
      // The person closing their Space closes all of it, as a window close would.
      return w && (w.tabs ?? []).flatMap((t) => t.id === undefined ? [] : [{ id: t.id, mine: by === 'human' || s.tabs.get(t.id)?.openedBy === 'agent' || isOwnPage(t) }]);
    },
    removeTab: (id) => {
      asked.add(id);
      agentClosingTabs.add(id);
      const former = by === 'human' ? formerOwners.get(s.id) : undefined;
      if (former) removalRecipients.set(id, former);
      return removals.request(id, (tab) => chrome.tabs.remove(tab));
    },
    wasAsked: (id) => removals.asked(id),
    mayContinue,
    // Only the agent's own work is dropped without asking. Once a human drives, or closes the
    // Space, the page's "Leave site?" is theirs to answer.
    mayForce: () => by !== 'human' && mayContinue() && s.ctl.control === 'AGENT_CONTROL',
    sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  };
  const close = async (): Promise<CloseOutcome> => {
    const now = await host.tabs();
    if (!now) return gone;
    const before: CloseOutcome = { gone: false, kept: now.filter((t) => !t.mine).map((t) => t.id), left: now.filter((t) => t.mine).map((t) => t.id) };
    if (by !== 'human' && before.kept.length) {
      // Human tabs are protected: close only the agent's tabs (and Overtake pages).
      executorFor(s).cancelQueued(ErrorCode.SPACE_CLOSED, 'The space is being closed.');
      return closeTabs(host);
    }
    closingSpaces.set(s.id, { code: ErrorCode.SPACE_CLOSED, message });
    return closeTabs(host);
  };
  const running = close();
  closesRunning.set(s.id, running.catch(() => {}));
  try {
    const r = await running;
    if (r.gone || ended()) {
      wentAway = true;
      endSpace(s, ErrorCode.SPACE_CLOSED, message);
      return gone;
    }
    return r;
  } finally {
    closesRunning.delete(s.id);
    closingSpaces.delete(s.id);
    for (const id of closedWhileClosing.get(s.id) ?? []) {
      // Each tab is reported as closed either way (reports and recordings end on that); the
      // reason says whether its Space went with it.
      if (wentAway) rememberGone(id, ErrorCode.SPACE_CLOSED, message);
      else rememberGone(id, ErrorCode.TAB_CLOSED, `Tab ${id} was closed while Space ${s.id} was being closed; the Space stayed open.`);
      const g = goneTabs.get(id)!;
      const owner = tabOwner(s);
      if (owner) emit(owner, { type: 'tab-closed', tabId: id, spaceId: s.id, code: g.code, reason: g.message });
    }
    closedWhileClosing.delete(s.id);
    if (by === 'human') formerOwners.delete(s.id);
    // A tab that stayed open and is closed later was not closed by this.
    for (const id of asked) if (s.tabs.has(id)) agentClosingTabs.delete(id);
  }
}

function notInSpace(tabId: number): OvertakeError {
  const g = goneTabs.get(tabId);
  if (g) return new OvertakeError(g.code, `${g.message} Tab ${tabId} is gone; check spaces_list or create a new Space if the user wants you to continue.`);
  return new OvertakeError(ErrorCode.TAB_NOT_IN_SPACE, `Tab ${tabId} is not in any agent Space. Agents only operate tabs inside their Spaces.`);
}

function spaceOfWindow(windowId: number): Space | undefined {
  for (const s of spaces.values()) if (s.windowId === windowId) return s;
  return undefined;
}

function requireOwner(s: Space, agentKey: string) {
  if (s.ctl.owner === agentKey && (!s.reclaim || mayReclaim(s.reclaim, agentKey, agents.get(agentKey)?.reconnectProof))) return;
  if (s.ctl.control === 'STOPPED') throw new OvertakeError(ErrorCode.STOPPED, `The human stopped the agent in Space ${s.id}. Claim it again only if the user asks.`);
  if (s.ctl.userReason === 'takeover' && (s.ctl.owner === agentKey || !s.ctl.ownerConnected)) throw new OvertakeError(ErrorCode.USER_IN_CONTROL, `The human took over Space ${s.id}. This is a hard stop: do not retry or claim it; wait until they give control back.`);
  throw new OvertakeError(ErrorCode.NOT_OWNER, `Space ${s.id} is not owned by this agent. Use space_claim first.`);
}

function managedTab(agentKey: string, tabId: unknown): { space: Space; tabId: number } {
  if (typeof tabId !== 'number') throw new OvertakeError(ErrorCode.BAD_REQUEST, 'tabId must be a number.');
  const space = spaceOfTab(tabId);
  if (!space) throw notInSpace(tabId);
  requireOwner(space, agentKey);
  const t = space.tabs.get(tabId)!;
  if (!t.managed) throw new OvertakeError(ErrorCode.TAB_NOT_MANAGED, `Tab ${tabId} was opened by the user; adopt it with browser_tabs {action:"adopt"} before operating it.`);
  return { space, tabId };
}

function executorFor(s: Space): SpaceExecutor {
  let ex = executors.get(s.id);
  if (!ex) {
    ex = new SpaceExecutor({ gate: (agent) => gate(spaces.get(s.id)?.ctl ?? s.ctl, agent) });
    executors.set(s.id, ex);
  }
  return ex;
}

/** Run an agent command for a space through its serialized, gated queue. */
const COMMAND_DEADLINE_MS = 45_000;

/** Run an agent command for a space through its serialized, gated queue. A command
 *  that exceeds its deadline fails with TIMEOUT and frees the queue (chrome.debugger
 *  calls cannot be cancelled, but they must never wedge a Space). */
/** browser_run runs that have ended (agentKey:runId): their queued commands must not run. */
const endedRuns = new Set<string>();
/** Commands per run still queued or running; a run's marker is kept while any remain. */
const runOutstanding = new Map<string, number>();
function endRun(runKey: string) {
  endedRuns.add(runKey);
  // Keep the set small, but never drop a marker that queued work can still look up.
  for (const k of endedRuns) {
    if (endedRuns.size <= 1000) break;
    if (!runOutstanding.get(k)) endedRuns.delete(k);
  }
}

/** JavaScript dialogs (alert, confirm, prompt, beforeunload) open now, by tab. The page answers no
 *  command until its dialog is answered, and Chrome holds back its reply to the input that opened
 *  it: a command for such a page (`needsPage`) is refused at once, and one in flight is ended by
 *  dialogStops, rather than after its whole deadline. One that leaves the page (`leavesPage`)
 *  still runs, since leaving closes the dialog; not with "Leave site?" open, which holds that one
 *  too. A setting (`setting`) is still sent, because its sender may not send it again: Chrome
 *  answers some at once and applies the others when the dialog is answered, which is not waited
 *  for longer than HELD_SETTING_MS. */
const HELD_SETTING_MS = 300;
const openDialogs = new Map<number, PageDialog>();
const dialogStops = new Map<number, (dialog: PageDialog) => void>();

/** A dialog stays open when the debugger session that saw it ends. A new session cannot answer it,
 *  and is not told when the person does. */
function loseDialog(tabId: number) {
  const dialog = openDialogs.get(tabId);
  if (dialog) openDialogs.set(tabId, { ...dialog, lost: true });
}

/** The dialog open in the tab. A lost one is over once every frame answers again: Chrome reports the
 *  dialog of a cross-site frame on the tab too, and the top document goes on answering then. */
async function openDialog(tabId: number): Promise<PageDialog | undefined> {
  const dialog = openDialogs.get(tabId);
  if (!dialog?.lost || await anyFrameLate(tabId)) return dialog;
  if (openDialogs.get(tabId) === dialog) openDialogs.delete(tabId);
  return undefined;
}

function runGated<T>(s: Space, agentKey: string, label: string, fn: (deadlineAt: number, deadline: CommandDeadline) => Promise<T>, opts: { tabId?: number; pausedTimeoutMs?: number; deadlineMs?: number; runKey?: string; needsPage?: boolean; leavesPage?: boolean; setting?: boolean } = {}): Promise<T> {
  const runKey = opts.runKey;
  if (runKey !== undefined) runOutstanding.set(runKey, (runOutstanding.get(runKey) ?? 0) + 1);
  const done = () => {
    if (runKey === undefined) return;
    const n = (runOutstanding.get(runKey) ?? 1) - 1;
    if (n > 0) runOutstanding.set(runKey, n);
    else runOutstanding.delete(runKey);
  };
  const p = executorFor(s).submit(
    agentKey,
    async () => {
      if (opts.runKey !== undefined && endedRuns.has(opts.runKey)) {
        throw new OvertakeError(ErrorCode.STOPPED, `${label} was queued by a script run that has ended, so it did not run.`);
      }
      // Re-validate at execution time: the tab may have closed or left the space while queued.
      let held: PageDialog | undefined;
      if (opts.tabId !== undefined) {
        const cur = spaceOfTab(opts.tabId);
        if (!cur) throw notInSpace(opts.tabId);
        if (cur.id !== s.id) throw new OvertakeError(ErrorCode.TAB_CLOSED, `Tab ${opts.tabId} left the Space before the command ran.`);
        const dialog = opts.needsPage ? await openDialog(opts.tabId) : undefined;
        if (dialog && opts.setting) held = dialog;
        else if (dialog && !(opts.leavesPage && dialog.type !== 'beforeunload')) throw new OvertakeError(ErrorCode.DIALOG_OPEN, dialogOpenText(dialog), { dialog });
      }
      setBusy(s, true, label);
      lastAgentAt.set(s.id, Date.now());
      const ms = opts.deadlineMs ?? COMMAND_DEADLINE_MS;
      const deadline = new CommandDeadline(ms);
      let timer: ReturnType<typeof setTimeout> | undefined;
      let stop: ((dialog: PageDialog) => void) | undefined;
      try {
        return await Promise.race([
          new Promise<T>((resolve, reject) => {
            // Expire first: the command must not start anything after this answer. Its own
            // clock check can lag this timer by a millisecond. Work whose effect was complete
            // when only its cleanup ran over answers with its result.
            const end = (fallback: OvertakeError, dialog?: PageDialog) => {
              const answer = deadline.expire(fallback, dialog);
              if ('error' in answer) reject(answer.error);
              else resolve(answer.value as T);
            };
            const endForDialog = (dialog: PageDialog, what: string) => {
              // The human's control comes first, whatever the page shows.
              const d = gate(s.ctl, agentKey);
              end(!d.run && !d.wait ? new OvertakeError(d.code, d.message) : new OvertakeError(ErrorCode.DIALOG_OPEN, `${dialogOpenText(dialog)} ${what}`, { dialog }), dialog);
            };
            timer = held
              ? setTimeout(endForDialog, HELD_SETTING_MS, held, `${label} may take effect only then.`)
              : setTimeout(() => end(new OvertakeError(ErrorCode.TIMEOUT, `${label} did not finish within ${ms} ms; the Space's queue was released.`)), ms);
            if (!opts.needsPage || opts.tabId === undefined) return;
            stop = (dialog) => endForDialog(dialog, `${label} was running when it opened, and may go on once it is answered: check the page before you repeat it.`);
            dialogStops.set(opts.tabId, stop);
          }),
          fn(deadline.at, deadline),
        ]);
      } finally {
        clearTimeout(timer);
        if (stop && dialogStops.get(opts.tabId!) === stop) dialogStops.delete(opts.tabId!);
        setBusy(s, false);
      }
    },
    { label, pausedTimeoutMs: opts.pausedTimeoutMs },
  );
  p.then(done, done);
  return p;
}

function setBusy(s: Space, busy: boolean, label?: string) {
  const prev = busyTimers.get(s.id);
  if (prev) clearTimeout(prev);
  const send = (b: boolean) => {
    for (const tabId of s.tabs.keys()) sendTop(tabId, { type: 'overtake:busy', busy: b, label });
  };
  if (busy) send(true);
  else busyTimers.set(s.id, setTimeout(() => send(false), 700));
}

// ---------------------------------------------------------------------------
// The input gate (see docs/architecture.md, "Input gate")
//
// Between actions the in-page shield blocks human input but keeps the dock
// clickable. For an agent burst:
//   1. Input.setIgnoreInputEvents(true): Chrome drops human input for the page
//   2. lower the top document's hit-test blocker (acknowledged)
//   3. per step: acknowledge a permit in the destination, check control, dispatch
//   4. restore shields, reopen native input
// If the debugger detaches at any point, Chrome resets the ignore flag, so a
// crash cannot leave the page locked.

async function setNativeIgnore(tabId: number, ignore: boolean) {
  if (strictInputGate === false) return;
  try {
    await dbg.send(tabId, 'Input.setIgnoreInputEvents', { ignore });
    strictInputGate = true;
  } catch (e) {
    if (e instanceof OvertakeError && e.code === ErrorCode.CDP_ERROR) strictInputGate = false;
    else throw e;
  }
}

// On Linux (X11 with a window manager), a press in a window that is not the active one makes
// Chrome activate it. The window manager then reports where the real mouse pointer rests, and
// Chrome delivers that as a move in the middle of the agent's press: the click is lost. Chrome
// activates the window on the press anyway, so do it first, while it ignores human input, and
// let that report arrive (and be dropped) before the press. macOS does not activate windows
// for these presses and is left alone. A Wayland compositor such as GNOME's mutter refuses
// activation requests from apps (the press then neither raises the window nor loses the
// click), so after two refused requests in a row the request is no longer made: it would only
// cost time and mark the window as needing attention on every press. With several agents at
// work on X11, another agent's press can move the focus to its own Space while this request
// waits. So a request does not count as refused when another tab's input ran meanwhile and a
// Chrome window gained focus: a compositor that refuses moves no focus at all.
let linuxDesktop: Promise<boolean> | null = null;
// The window Chrome last reported focused, so a press in the active window costs nothing.
let focusedWindowId: number | null = null;
let refusedActivations = 0;
// Times a Chrome window gained focus, and input bursts started, to tell overlapping work apart.
let chromeFocusGains = 0;
let inputBurstsStarted = 0;
/** The last focused window that is not a Space: usually the person's own. */
let lastOwnWindow: number | null = null;
chrome.windows.onFocusChanged.addListener((windowId) => {
  focusedWindowId = windowId;
  if (windowId === chrome.windows.WINDOW_ID_NONE) return;
  chromeFocusGains++;
  if (!spaceOfWindow(windowId)) lastOwnWindow = windowId;
});

/** Whether the window reports focus within `ms`. */
async function windowFocusedWithin(windowId: number, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; ;) {
    const win = await chrome.windows.get(windowId).catch(() => null);
    if (!win || win.focused) return !!win?.focused;
    if (Date.now() >= end) return false;
    await new Promise((r) => setTimeout(r, 40));
  }
}

// Whether activateBeforePress focuses a Space's window before an agent click (the same condition).
async function extensionFocusesWindows(): Promise<boolean> {
  linuxDesktop ??= chrome.runtime.getPlatformInfo().then((p) => p.os === 'linux', () => false);
  return (await linuxDesktop) && refusedActivations < 2;
}

async function activateBeforePress(tabId: number) {
  if (!(await extensionFocusesWindows())) return;
  const windowId = spaceOfTab(tabId)?.windowId;
  if (windowId == null || windowId === focusedWindowId) return;
  const tab = await chrome.tabs.get(tabId).catch(() => null);
  if (!tab?.active || tab.windowId !== windowId) return;
  const win = await chrome.windows.get(windowId).catch(() => null);
  if (!win) return;
  if (win.focused) {
    focusedWindowId = windowId;
    return;
  }
  // This tab's own burst is in activeInputBursts too.
  const othersBefore = activeInputBursts.size > 1;
  const burstsBefore = inputBurstsStarted;
  const gainsBefore = chromeFocusGains;
  await chrome.windows.update(windowId, { focused: true }).catch(() => {});
  await new Promise((r) => setTimeout(r, 120));
  if (await windowFocusedWithin(windowId, 400)) {
    refusedActivations = 0;
    return;
  }
  const overlapped = othersBefore || activeInputBursts.size > 1 || inputBurstsStarted !== burstsBefore;
  if (!overlapped || chromeFocusGains === gainsBefore) refusedActivations++;
}

// Touch stays in the document where the sequence started. Chrome sends its end and
// cancel steps without coordinates, so retain the last points and route.
const activeTouches = new Map<number, { points: Point[]; sessionId?: string; route?: FrameRoute }>();
const activeInputBursts = new Map<number, string>();
const activeMousePresses = new Map<number, { step: InputStep; route: FrameRoute }>();

function forgetInputRoutes(tabId: number) {
  activeTouches.delete(tabId);
  activeMousePresses.delete(tabId);
}

/** Tabs where an agent sent emulation commands (device metrics, touch, user agent, media,
 *  network conditions) in the current debugger session. */
const emulatedTabs = new Set<number>();

/** What agents overrode in the current debugger session (names in OVERRIDES): by tab, then by the
 *  session it was sent on, undefined for the tab's own. A cross-site iframe has its own. */
const overrides = new Map<number, Map<string | undefined, Set<string>>>();

function noteOverride(tabId: number, sessionId: string | undefined, method: string) {
  const name = overrideOf(method)?.name;
  if (!name) return;
  const sessions = overrides.get(tabId) ?? new Map<string | undefined, Set<string>>();
  overrides.set(tabId, sessions);
  sessions.set(sessionId, (sessions.get(sessionId) ?? new Set()).add(name));
}

function detachDebugger(tabId: number, now = false) {
  clickDisturbedAt.delete(tabId);
  activeInputBursts.delete(tabId);
  loseDialog(tabId);
  forgetInputRoutes(tabId);
  // Chrome drops a session's emulation with the session. But a device size dropped that way right
  // after a capture of the emulated page (Stop while a screenshot runs) can stay on the page in
  // Brave: the page keeps the device's size, in a corner of its window. Clear it first, once the
  // capture is over, as Take over does.
  const emulated = emulatedTabs.delete(tabId);
  overrides.delete(tabId);
  return dbg.detach(tabId, emulated ? () => dbg.sendOwn(tabId, 'Emulation.clearDeviceMetricsOverride', {}).then(() => {}, () => {}) : undefined, now);
}

/** Whether a native drag event at this point would land on a frame owner element. Drag events go
 *  to the top page's process, and the hit test goes through same-process frames to their
 *  content, so a frame element here is a cross-site iframe the drop cannot reach. Run during
 *  the burst, when the shield overlay is inert and not hit. */
async function overRemoteFrame(tabId: number, x: number, y: number): Promise<boolean> {
  try {
    const hit = (await dbg.send(tabId, 'DOM.getNodeForLocation', { x: Math.round(x), y: Math.round(y) })) as { backendNodeId: number };
    const d = (await dbg.send(tabId, 'DOM.describeNode', { backendNodeId: hit.backendNodeId })) as { node: { nodeName: string; frameId?: string } };
    return ['IFRAME', 'FRAME'].includes(d.node.nodeName) || (['OBJECT', 'EMBED'].includes(d.node.nodeName) && !!d.node.frameId);
  } catch {
    return false;
  }
}

/** When a page last saw a human button event get between the agent's press and release, by tab
 *  (the page says so at once, in case it cannot answer for the click later). */
const clickDisturbedAt = new Map<number, number>();

/** Native drags the page started during a drag burst (Input.dragIntercepted), by tab. */
const dragWatch = new Map<number, (data: unknown) => void>();

/** What the agent is told when its press and release went to the page but the document cannot
 *  vouch for the click: a human button event between them cost it ('lost'), they ended on
 *  different elements ('unclear'), or the document did not answer ('unknown'). The page got the
 *  press and the release either way, and its handlers may have reacted to them. */
function clickInterrupted(outcome: 'lost' | 'unclear' | 'unknown', step: InputStep, dispatched: number, steps: number): OvertakeError {
  const count = typeof step.params.clickCount === 'number' ? step.params.clickCount : 1;
  const which = count > 1 ? `click ${count} of this ${count === 2 ? 'double' : 'multiple'} click` : 'this click';
  const earlier = count > 1 ? ` The earlier ${count === 2 ? 'click' : 'clicks'} of it went through.` : '';
  const what = outcome === 'lost'
    ? `No click event reached the page for ${which}: the user pressed the mouse in the page at the same moment, so Chrome made no click of the agent's press and release.`
    : outcome === 'unclear'
      ? `The user pressed the mouse in the page at the same moment as ${which}, and the agent's press and release ended on different elements, so whether the page got a click is not known.`
      : `Whether ${which} reached the page could not be confirmed: the page did not answer in time.`;
  return new OvertakeError(ErrorCode.INPUT_INTERRUPTED,
    `${what}${earlier} The page did get the press and the release and may have reacted to them. Check the page before you retry. ${dispatched} of ${steps} input steps had been dispatched.`,
    { dispatched, steps, clickReached: outcome === 'lost' ? false : 'unknown' });
}

/** Whether a browser_type target still holds the focus the way the engine saw it, with the
 *  focus on the same element (not another field inside the target). False when the check fails
 *  (the frame went away, say): the caller then sends nothing. */
async function focusStillOn(tabId: number, f: NonNullable<InputStep['focus']>): Promise<boolean> {
  const call = async (backendNodeId: number, functionDeclaration: string) => {
    const node = await dbg.send<{ object: { objectId: string } }>(tabId, 'DOM.resolveNode', { backendNodeId }, f.sessionId).catch(() => null);
    if (!node) return null;
    const r = await dbg.send<{ result: { value?: unknown } }>(tabId, 'Runtime.callFunctionOn', {
      objectId: node.object.objectId, returnByValue: true, functionDeclaration,
    }, f.sessionId).catch(() => null);
    void dbg.send(tabId, 'Runtime.releaseObject', { objectId: node.object.objectId }, f.sessionId).catch(() => {});
    return r?.result.value;
  };
  const [where, focused] = await Promise.all([call(f.backendNodeId, FOCUS_STATE_FN), call(f.focusedNodeId, IS_FOCUSED_FN)]);
  return (where as { state?: string } | null | undefined)?.state === f.state && focused === true;
}

/** How often a step is made ready before its burst gives up on a Chrome that stalls each time. */
const READY_ATTEMPTS = 3;

/** Counts what a typing step led to, and says why the burst must stop there, if it must. */
async function typingProblem(step: InputStep, routing: FrameInput | undefined, route: FrameRoute | undefined, tally: TypedSoFar, check: () => void): Promise<TypingProblem | undefined> {
  const seen = routing?.typed;
  // The document did not answer: it was replaced (Enter that submits), or it is very slow.
  const outcome = seen?.outcome ?? 'unknown';
  if (seen) tally.fields = seen.fields;
  if (outcome === 'strayed') {
    if (seen?.refilled) return 'refilled';
    // The page got the key and moved the focus while it handled it: something may have happened.
    if (seen?.reached && step.typing === 'clear') return 'clear';
    if (seen?.reached && step.typing === 'text') tally.handled++;
    return 'moved';
  }
  if (outcome === 'elsewhere' && step.typing === 'text') {
    tally.handled++;
    return 'elsewhere';
  }
  if (step.typing === 'clear') {
    if (seen && routing && route && outcome !== 'none') tally.cleared = seen.cleared === true || await routing.cleared(route, check);
    return tally.cleared ? undefined : 'clear';
  }
  // Nothing came to the document the step was meant for: the focus went elsewhere at the last moment.
  if (outcome === 'none') {
    if (seen?.away) return 'moved';
    if (step.typing === 'submit') return 'enter';
    if (seen?.bound || step.method === 'Input.insertText') return 'nowhere';
  }
  // What the field held before Enter counts, and Enter is not sent when that is more than the text.
  tally.refilled = step.typing === 'text' && seen?.refilled === true;
  if (step.typing === 'submit') return undefined;
  // Enter in the text: that the page got it is all there is to know (a field for one line takes
  // nothing from it).
  if (step.params.key === 'Enter' && seen?.reached) tally.landed++;
  else if (outcome === 'landed' || outcome === 'refused' || outcome === 'unknown') tally[outcome]++;
  else tally.handled++;
  if (step.method !== 'Input.insertText') return undefined;
  return outcome === 'refused' ? 'refused' : undefined;
}

const TYPING_STOPPED: Record<TypingProblem, string> = {
  moved: 'The page moved the focus off the field, so the rest of the input was not sent.',
  clear: 'Whether the old text was deleted could not be confirmed, so the rest of the input was not sent.',
  refilled: 'The page put text back in the field after it was cleared, so Enter was not sent.',
  refused: 'The field took none of the text.',
  nowhere: 'The text did not reach a text field.',
  elsewhere: 'The page moved the focus as the text came, so the text may be in another field.',
  enter: 'Enter did not reach the page.',
};

function typingStopped(problem: TypingProblem, tally: TypedSoFar): OvertakeError {
  return new OvertakeError(ErrorCode.ELEMENT_NOT_ACTIONABLE, TYPING_STOPPED[problem], { ...(problem === 'moved' ? { focusMoved: true } : {}), typing: { problem, ...tally } });
}

/** What was typed before a burst with typing steps failed goes with its error. */
function withTally(e: unknown, typing: boolean, tally: TypedSoFar): unknown {
  if (!typing || !(e instanceof OvertakeError)) return e;
  const data = (e.data && typeof e.data === 'object' ? e.data : {}) as { focusMoved?: unknown; typing?: unknown };
  if (data.typing) return e;
  return new OvertakeError(e.code, e.message, { ...data, typing: { ...(data.focusMoved ? { problem: 'moved' } : {}), ...tally } });
}

async function runInputBurst(s: Space, agentKey: string, tabId: number, steps: InputStep[], deadline: CommandDeadline, label?: string, loaderId?: string): Promise<{ dispatched: number; nativeDrag?: boolean; crossFrame?: boolean; typed?: TypedSoFar }> {
  if (deadline.passed()) throw new InputLedger(steps).cutOff('deadline');
  const burstId = crypto.randomUUID();
  const burstStartedAt = Date.now();
  activeInputBursts.set(tabId, burstId);
  inputBurstsStarted++;
  // A drag burst intercepts native HTML5 drags only for its own duration: left on, the
  // interception would swallow the human's drags in this tab.
  const dragBurst = steps.some((st) => st.drag);
  let dropped = false;
  let crossFrame = false;
  let sourceChecked = false;
  let nativeWaited = false;
  let last = { x: 0, y: 0 };
  // Pointer tail or native tail, decided once: by the end of the wait for a late native drag,
  // or when this burst's debugger session ends.
  const drag = new DragDecision(() => activeInputBursts.get(tabId) === burstId);
  // Counted on the path the drag takes: pointer steps, or the native drag events instead.
  const ledger = new InputLedger(steps, () => drag.path());
  const typingBurst = steps.some((st) => st.typing);
  const tally: TypedSoFar = { landed: 0, handled: 0, refused: 0, unknown: 0, fields: 0, cleared: false };
  // Whether the text belongs in one field, once the first typing step found out.
  let typedBound: boolean | undefined;
  const result = () => {
    const dispatched = ledger.sent;
    if (typingBurst) return { dispatched, typed: { ...tally } };
    return dragBurst ? { dispatched, nativeDrag: !!drag.data, ...(crossFrame ? { crossFrame } : {}) } : { dispatched };
  };
  // The error a failed burst reports, once worded (in its catch, before the cleanup).
  let failure: OvertakeError | undefined;
  // If the command's timer answers first, its answer says what went to Chrome. Once every step
  // was dispatched and confirmed, only restoring the gate is left: that is the action's result.
  // Once the burst failed, its own error (INPUT_BLOCKED, say) is the answer, whatever cleanup is left.
  let heldByDialog = false;
  deadline.onExpire((dialog) => {
    if (failure) return { error: failure };
    if (dialog) {
      heldByDialog = true;
      // As between two steps: a take-over or a pause is reported as such.
      try { checkControl(true); } catch (e) { return { error: ledger.explain(e) as OvertakeError }; }
    }
    if (ledger.complete()) return { value: result() };
    if (dialog) return { error: ledger.heldByDialog(dialog) };
    return ledger.sent ? { error: ledger.cutOff('deadline', deadline.ms, true) } : undefined;
  });
  // A step of this burst that may have changed the page already went out (see inputBlocked).
  let actedBefore = false;
  if (label) {
    s.statusText = label;
    s.activityAt = Date.now();
    pushOverlay(s);
    pushUi();
  }
  const shield = shieldActive(s.ctl);
  let routing: FrameInput | undefined;
  let pressed: InputStep | null = null;
  let pressRoute: FrameRoute | undefined;
  /** The last touch step that left a finger down. */
  let touching: InputStep | null = null;
  /** When the last pointer move went out. */
  let lastMoveAt = 0;
  const { handedOverAt } = s;
  const stillManaged = () => spaceOfTab(tabId) === s && s.tabs.get(tabId)?.managed;
  const ownsGate = () => stillManaged() && activeInputBursts.get(tabId) === burstId;
  // Before every step in full. `relaxed`: no more input follows, so time running out or a reset
  // debugger session no longer matter. The human's control is checked either way.
  const checkControl = (relaxed = false) => {
    if (!stillManaged()) throw new OvertakeError(ErrorCode.TAB_CLOSED, 'The tab left the Space during input.');
    if (!relaxed && deadline.passed()) throw ledger.cutOff('deadline', deadline.ms);
    if (!relaxed && activeInputBursts.get(tabId) !== burstId) throw ledger.cutOff('session');
    const decision = gate(s.ctl, agentKey);
    if (!decision.run) {
      throw new OvertakeError(decision.wait ? ErrorCode.USER_IN_CONTROL : decision.code,
        decision.wait ? 'The human paused the agent mid-action.' : decision.message);
    }
    if (s.handedOverAt !== handedOverAt) throw new OvertakeError(ErrorCode.USER_IN_CONTROL, 'The human took over during the action.');
  };
  // Never once the human has the page: their input goes through from the moment they got it.
  const closeGate = async () => { if (ownsGate() && !humanHasPage(s)) await setNativeIgnore(tabId, true).catch(() => {}); };
  // Between steps: relaxed once every step on the drag's path went out and was confirmed. A
  // step that does follow (a native drag that started late) is checked in full before it is sent.
  const checkBetween = () => checkControl(ledger.complete());
  const watcher = (data: unknown) => drag.intercepted(data);
  const secret = crypto.randomUUID();
  try {
    // Set up inside the try, so the finally always undoes what was done.
    await dbg.ensureAttached(tabId);
    checkControl();
    if (dragBurst) {
      dragWatch.set(tabId, watcher);
      await dbg.send(tabId, 'Input.setInterceptDrags', { enabled: true });
    } else if (dragWatch.delete(tabId)) {
      await dbg.send(tabId, 'Input.setInterceptDrags', { enabled: false });
    }
    checkControl();
    await setNativeIgnore(tabId, true);
    checkControl();
    if (steps.some((st) => st.method === 'Input.dispatchMouseEvent' && st.params.type === 'mousePressed')) {
      await activateBeforePress(tabId);
      checkControl();
    }
    if (shield) {
      routing = new FrameInput(tabId, dbg, burstId, () => !!ownsGate());
      await routing.begin(dbg.childSessions(tabId).some((c) => c.type === 'iframe'), loaderId);
    }
    for (let index = 0; index < steps.length; index++) {
      let step = steps[index];
      // Numbered like the ledger: steps skipped off the drag path are not counted.
      ledger.stage = `step ${ledger.sent + 1} to be made ready`;
      if (step.drag === 'pointer' && drag.data) continue; // the page took it as a native drag
      // No Enter in a form that took none of the text.
      if (step.typing === 'submit' && noneTaken(tally)) throw typingStopped('refused', tally);
      if (step.drag === 'native') {
        // The drag may start on the last move: give Chrome's event a moment to arrive, once,
        // still answering to the human meanwhile.
        if (!nativeWaited) {
          nativeWaited = true;
          for (let i = 0; i < 10 && !drag.data; i++) {
            checkBetween();
            await new Promise((r) => setTimeout(r, 15));
          }
          drag.settle();
        }
        if (!drag.data) continue;
        if (crossFrame) continue; // already cancelled
        step = { ...step, params: { ...step.params, data: drag.data } };
        // A drag started inside a cross-site iframe cannot be completed from the top page.
        if (!sourceChecked) {
          sourceChecked = true;
          const pressPoint = pressed?.params as { x: number; y: number } | undefined;
          if (pressPoint && (await overRemoteFrame(tabId, pressPoint.x, pressPoint.y))) {
            crossFrame = true;
            step = { ...step, params: { ...step.params, type: 'dragCancel', x: pressPoint.x, y: pressPoint.y } };
          }
        }
      }
      if (step.method === 'Input.dispatchDragEvent') step = { ...step, params: markDrag(step.params, secret) };
      // In short parts, so that a take-over or a pause ends the burst soon.
      for (let left = Math.min(step.delayMs ?? 0, 2000); left > 0; left -= 50) {
        await new Promise((r) => setTimeout(r, Math.min(left, 50)));
        if (left > 50) checkControl();
      }
      if (step.drag === 'pointer' && drag.data) continue; // intercepted during the delay
      checkControl();
      if (step.method === 'Input.dispatchMouseEvent') {
        const p = step.params as { type: string; x: number; y: number };
        if (typeof p.x === 'number' && typeof p.y === 'number' && !step.sessionId) {
          sendTop(tabId, { type: 'overtake:cursor', x: p.x, y: p.y, kind: p.type, label });
          last = { x: p.x, y: p.y };
          pointers.set(tabId, last);
        }
      }
      if (step.method === 'Input.dispatchDragEvent') {
        const p = step.params as { type: string; x: number; y: number };
        if (typeof p.x === 'number' && typeof p.y === 'number' && !step.sessionId) {
          sendTop(tabId, { type: 'overtake:cursor', x: p.x, y: p.y, kind: 'mouseMoved', label });
          last = { x: p.x, y: p.y };
          pointers.set(tabId, last);
        }
      }
      const isDrop = step.method === 'Input.dispatchDragEvent' && step.params.type === 'drop';
      const permit = permitFor(step, pressed !== null);
      const touch = step.method === 'Input.dispatchTouchEvent' ? activeTouches.get(tabId) : undefined;
      const activeTouch = touch?.sessionId === step.sessionId ? touch : undefined;
      let route: FrameRoute | undefined;
      let stopRenewing: (() => void) | undefined;
      let click: ClickOutcome;
      // The step went out and Chrome answered for it.
      let answered = false;
      // From here on, any input a document of the tab sees shows that the tab takes input.
      const armedAt = Date.now();
      const synthetic = isSyntheticGesture(step);
      try {
        for (let attempt = 1; ; attempt++) {
          if (shield && step.method === 'Input.dispatchDragEvent') {
            if (isDrop) await sendAllFramesAcked(tabId, { type: 'overtake:permit', permit, burstId });
          } else if (routing) {
            let captured = activeTouch?.route;
            if (step.method === 'Input.dispatchMouseEvent' && step.params.type === 'mouseReleased') {
              const press = activeMousePresses.get(tabId);
              if (press && press.step.sessionId === step.sessionId) {
                captured = await routing.mouseCapture(press.route, press.step.params.pointerType === 'pen' ? 'pen' : 'mouse');
              }
            }
            let scale = 1;
            if (step.method === 'Input.emulateTouchFromMouseEvent' || (synthetic && step.params.gestureSourceType === 'touch')) {
              const [zoom, { cssVisualViewport }] = await Promise.all([
                chrome.tabs.getZoom(tabId),
                dbg.send<{ cssVisualViewport: { scale: number } }>(tabId, 'Page.getLayoutMetrics'),
              ]);
              scale = zoom * cssVisualViewport.scale;
            }
            route = await routing.arm(locationFor(step, activeTouch?.points, scale), permit, {
              sessionId: step.sessionId, captured, ahead: aheadOf(steps, index), deadline: deadline.at, check: () => checkControl(),
              ...(step.typing ? { typing: { kind: step.typing, ...(typedBound !== undefined ? { bound: typedBound } : attempt > 1 ? { again: true } : {}) } } : {}),
            });
            if (permit.loose?.includes('dragstart')) {
              const press = activeMousePresses.get(tabId);
              if (press && press.step.sessionId === step.sessionId) {
                await routing.armDragStart(press.route, route, deadline.at, () => checkControl());
              }
            }
          }
          if (isDrop && step.drag === 'native') {
            // Checked right before dispatch: an iframe may have moved under the point meanwhile.
            const p = step.params as { x: number; y: number };
            if (await overRemoteFrame(tabId, p.x, p.y)) {
              // Cancel at the press origin: a drag event sent over the remote frame goes nowhere.
              crossFrame = true;
              step = { ...step, params: { ...step.params, type: 'dragCancel', x: pressed?.params.x ?? p.x, y: pressed?.params.y ?? p.y } };
            }
          }
          if (step.typing === 'clear' && routing && route) await routing.settleSelection(route, () => checkControl());
          // Typing: the page may have moved the focus since the engine checked it. Checked last,
          // so that as little as possible runs between this and the step. The document that gets
          // the step checks once more, as the event comes (content/typing-guard.ts).
          // After a clear, that document knows the field and has judged this step already, a copy
          // the page drew in place of the field included.
          const judged = step.typing === 'text' && !!routing && typedBound === true;
          if (step.focus && !judged && !(await focusStillOn(tabId, step.focus))) throw focusMoved();
          checkControl();
          ledger.stage = 'Chrome to open the input gate';
          await setNativeIgnore(tabId, false);
          const before = steps[index - 1];
          if (routing && route && lastMoveAt && step.method === 'Input.dispatchMouseEvent' && step.params.type === 'mousePressed' && !pressed
            && before?.method === step.method && before.params.type === 'mouseMoved' && before.sessionId === step.sessionId
            && before.params.x === step.params.x && before.params.y === step.params.y) {
            checkControl();
            ledger.stage = 'the pointer to reach the frame';
            await routing.pointerReached(route, lastMoveAt, deadline.at, () => dbg.send(tabId, before.method, before.params, before.sessionId), () => checkControl());
          }
          if (!mayFollowPage(step)) await routing?.sameDocument();
          checkControl();
          // Opening the gate can stall too: the permits must still be live as the step goes out.
          // Nothing was dispatched yet, so close it again and make the step ready anew.
          if (routing && !routing.live()) {
            if (attempt >= READY_ATTEMPTS) routing.assertLive();
            await setNativeIgnore(tabId, true);
            checkControl();
            continue;
          }
          break;
        }
        if (synthetic) stopRenewing = routing?.renewUntil(deadline.at, () => !!ownsGate() && !deadline.passed() && gate(s.ctl, agentKey).run);
        const mouseDispatch = step.method === 'Input.dispatchMouseEvent' ? route?.dispatch : undefined;
        const sentAt = Date.now();
        // Counted from the moment Chrome has the command (nothing awaits since the check above):
        // an answer given before its reply must still say this input may have reached the page.
        ledger.sending(index);
        if (step.method === 'Input.dispatchMouseEvent' && step.params.type === 'mouseMoved') lastMoveAt = sentAt;
        const sentType = (step.params as { type?: unknown }).type;
        ledger.stage = `Chrome's reply to ${step.method}${typeof sentType === 'string' ? ` (${sentType})` : ''}`;
        try {
          const reply = dbg.send(tabId, step.method, mouseDispatch ? { ...step.params, ...mouseDispatch.point } : step.params,
            mouseDispatch?.sessionId ?? step.sessionId);
          // Chrome can lose its reply to a move: a press that follows does not wait for it for ever.
          if (routing && route && !mayHaveActed(step) && index < steps.length - 1) await routing.moveAnswered(route, reply, deadline.at, () => checkControl());
          else await reply;
        } catch (e) {
          // Chrome refused the command itself, so it dispatched nothing.
          if (e instanceof OvertakeError && e.code === ErrorCode.CDP_ERROR) ledger.refused();
          throw e;
        }
        answered = true;
        ledger.stage = 'the page after the step';
        // Before Chrome ignores input again and before the next step finds its route (see afterWheel).
        if (step.method === 'Input.dispatchMouseEvent' && step.params.type === 'mouseWheel' && route) await routing?.afterWheel(route, sentAt, deadline.at);
        // The legacy CDP method returns before its compositor callback forwards the event, and
        // Chrome drops it if native input is ignored again by then: wait until it arrived.
        if (step.method === 'Input.emulateTouchFromMouseEvent' && route) {
          // Only a press, a release or a move with a button held becomes touch input.
          const p = step.params as { type?: string; button?: string; buttons?: number };
          const touches = p.type === 'mousePressed' || p.type === 'mouseReleased' ||
            (p.type === 'mouseMoved' && ((p.buttons ?? 0) > 0 || (p.button !== undefined && p.button !== 'none')));
          await routing?.afterPaint(route, touches ? sentAt : undefined);
        }
        // Chrome confirmed the step (for the legacy touch method: the event arrived). A press or a
        // key that must reach the page, and a click's release, still wait for the page's word
        // (routing.clear below): Chrome may have held the step back (INPUT_BLOCKED), or a human
        // press may have cost the click. Until then the input is not complete.
        const judged = !!routing && (mustReachPage(step)
          || (step.method === 'Input.dispatchMouseEvent' && step.params.type === 'mouseReleased' && step.drag !== 'pointer'));
        ledger.confirm(judged);
        if (step.method === 'Input.dispatchDragEvent' && step.params.type === 'dragCancel') drag.cancelConfirmed();
        if (step.method === 'Input.dispatchMouseEvent') {
          if (step.params.type === 'mousePressed') {
            pressed = step;
            pressRoute = route;
            if (route && ownsGate()) activeMousePresses.set(tabId, { step, route });
          }
          if (step.params.type === 'mouseReleased') {
            pressed = null;
            pressRoute = undefined;
            if (ownsGate()) activeMousePresses.delete(tabId);
          }
        }
        if (step.method === 'Input.dispatchTouchEvent') touching = step.params.type === 'touchEnd' || step.params.type === 'touchCancel' ? null : step;
        if (step.method === 'Input.dispatchTouchEvent' && ownsGate()) {
          if (step.params.type === 'touchEnd' || step.params.type === 'touchCancel') activeTouches.delete(tabId);
          else if (Array.isArray(step.params.touchPoints)) activeTouches.set(tabId, { points: step.params.touchPoints as Point[], sessionId: step.sessionId, route });
        }
      } finally {
        stopRenewing?.();
        ledger.stage = 'Chrome and the page to release the step';
        await closeGate();
        if (ownsGate()) click = await routing?.clear(answered && mustReachPage(step) ? { since: armedAt } : undefined);
        if (ownsGate() && shield && isDrop) await sendAllFramesAcked(tabId, { type: 'overtake:permit', permit: null, burstId }).catch(() => 0);
      }
      // A pointer drag's release needs no click. Otherwise control comes first: a pause or a
      // take-over is reported as such, not as a lost click.
      // A document that does not answer for the release leaves the click in doubt only when the
      // human was in the way during this burst: a slow answer alone (a click that starts a
      // download, say) is not a lost click.
      if (click === 'unknown' && !((clickDisturbedAt.get(tabId) ?? 0) >= burstStartedAt)) click = undefined;
      if (click === 'blocked') {
        checkControl(index === steps.length - 1);
        throw inputBlocked(step, ledger.sent, steps.length, actedBefore);
      }
      if (click && step.drag !== 'pointer' && step.params.type === 'mouseReleased') {
        checkControl(index === steps.length - 1);
        throw clickInterrupted(click, step, ledger.sent, steps.length);
      }
      if (isDrop) dropped = true;
      if (answered && mayHaveActed(step)) actedBefore = true;
      if (step.typing) {
        const problem = await typingProblem(step, routing, route, tally, () => checkControl(index === steps.length - 1));
        typedBound = routing?.typed?.bound ?? typedBound ?? true;
        if (problem) throw typingStopped(problem, tally);
      }
      // Arrived as far as the page can tell: the step counts as confirmed only now.
      ledger.verified();
      ledger.stage = undefined;
      checkBetween();
    }
  } catch (e) {
    // The path is decided now, before the cleanup below waits on anything: a native drag
    // intercepted from here on is a late one, and the finally cancels it.
    drag.settle();
    // A failed burst never counts as complete, even if the timer fires during the cleanup below.
    ledger.fail();
    // Whatever failed, the human's control comes first: a look-up that ran out while they took over
    // would read as worth a retry.
    if (s.handedOverAt !== handedOverAt) try { checkControl(true); } catch (taken) { e = taken; }
    // Worded now: what went to the page before this failure, not the cleanup below.
    const reported = ledger.explain(withTally(e, typingBurst, tally), deadline.ms);
    if (reported instanceof OvertakeError) failure = reported;
    // Never leave a native drag or a held button in the page after an aborted burst.
    if (drag.data && !dropped && ownsGate()) {
      await setNativeIgnore(tabId, false).catch(() => {});
      await dbg.send(tabId, 'Input.dispatchDragEvent', { type: 'dragCancel', x: pressed?.params.x ?? last.x, y: pressed?.params.y ?? last.y, data: drag.data }).catch(() => {});
    }
    // Except when a JavaScript dialog cut the input short: the page gets nothing until it is
    // answered, and a release then could complete a click the agent was told had ended. A person's
    // release goes to the dialog too, not to the page. (The dragCancel above still goes out: the
    // page takes no mouse input while it believes a native drag is on.)
    if (pressed && ownsGate() && !heldByDialog && !openDialogs.has(tabId)) {
      const release: InputStep = { ...pressed, params: { ...pressed.params, type: 'mouseReleased', buttons: 0 } };
      await (async () => {
        // Chrome has one mouse per page: once the human pressed it, the button is theirs to let go.
        // Asked before the permit is made: a frame slow to answer would use up its short life.
        if (humanHasPage(s) && await anyFrameSawInput(tabId, s.handedOverAt ?? 0, true)) return;
        // Use the press document even after the shield is lowered by a takeover.
        const route = await routing?.arm(locationFor(release), { types: ['pointerup', 'mouseup'], cleanup: true }, {
          sessionId: release.sessionId, captured: pressRoute,
        });
        if (!ownsGate()) return;
        await setNativeIgnore(tabId, false);
        routing?.assertLive();
        const dispatch = route?.dispatch;
        await dbg.send(tabId, release.method, dispatch ? { ...release.params, ...dispatch.point } : release.params,
          dispatch?.sessionId ?? release.sessionId);
      })().catch(() => {});
      await closeGate();
      if (ownsGate()) await routing?.clear();
      if (ownsGate()) activeMousePresses.delete(tabId);
    }
    if (touching && ownsGate() && !heldByDialog && !openDialogs.has(tabId)) {
      await setNativeIgnore(tabId, false).catch(() => {});
      await dbg.send(tabId, 'Input.dispatchTouchEvent', { type: 'touchCancel', touchPoints: [] }, touching.sessionId).catch(() => {});
      await closeGate();
      if (ownsGate()) activeTouches.delete(tabId);
    }
    throw reported;
  } finally {
    // The path is decided by now, however the burst ended: a native drag intercepted from here
    // on is a late one, and is cancelled.
    drag.settle();
    // Stop intercepting first. Chrome delivers an interception ahead of this reply, so a native
    // drag the page started after the burst decided on its path is known here, and is ended
    // rather than left held in the page. The gate closes again before the shield returns.
    if (ownsGate() && dragBurst) await dbg.send(tabId, 'Input.setInterceptDrags', { enabled: false }).catch(() => {});
    if (drag.late && ownsGate()) {
      await setNativeIgnore(tabId, false).catch(() => {});
      await dbg.send(tabId, 'Input.dispatchDragEvent', { type: 'dragCancel', x: last.x, y: last.y, data: drag.late }).catch(() => {});
      await closeGate();
    }
    if (ownsGate() && shield) await sendTopAcked(tabId, { type: 'overtake:pass', pass: false, burstId });
    if (ownsGate()) await setNativeIgnore(tabId, false).catch(() => {});
    if (activeInputBursts.get(tabId) === burstId) {
      if (dragWatch.get(tabId) === watcher) dragWatch.delete(tabId);
      activeInputBursts.delete(tabId);
    }
  }
  return result();
}

// ---------------------------------------------------------------------------
// Space and tab lifecycle

// Tab groups are off by default: Chrome's "saved tab groups" keeps (and syncs) every
// group after its tabs close, and extensions cannot delete saved groups, so Spaces
// would leave clutter in the user's profile. The window, glow and dock mark a Space.
let useTabGroups = false;
void chrome.storage.local.get('useTabGroups').then((v) => (useTabGroups = v.useTabGroups === true));

async function ensureGroup(s: Space, tabIds: number[]) {
  if (!useTabGroups || !tabIds.length || s.windowId === null) return;
  try {
    const ids = tabIds as [number, ...number[]];
    const groupId: number = await (chrome.tabs.group as (o: unknown) => Promise<number>)(s.groupId !== null ? { groupId: s.groupId, tabIds: ids } : { tabIds: ids, createProperties: { windowId: s.windowId } });
    if (s.groupId !== groupId) {
      s.groupId = groupId;
      await chrome.tabGroups.update(groupId, { title: (s.createdBy === 'agent' ? '✦ ' : '') + s.name, color: s.createdBy === 'agent' ? 'blue' : 'grey' });
    }
  } catch {
    s.groupId = null; // grouping is cosmetic; a missing group never blocks automation
  }
}

async function reconcileTabs(s: Space) {
  if (s.windowId === null) return;
  const tabs = await chrome.tabs.query({ windowId: s.windowId });
  const live = new Set(tabs.map((t) => t.id!));
  for (const id of [...s.tabs.keys()]) if (!live.has(id)) s.tabs.delete(id);
  for (const t of tabs) {
    if (!s.tabs.has(t.id!)) addTab(s, { tabId: t.id!, openedBy: 'user', managed: false });
    tabInfo.set(t.id!, { url: t.pendingUrl || t.url, title: t.title, active: t.active, index: t.index });
  }
}

function refreshTabs(s: Space) {
  void reconcileTabs(s).then(() => { if (spaces.get(s.id) === s) { persist(); pushUi(); } }).catch(() => {});
}

async function createSpace(name: string, createdBy: 'agent' | 'user', agentKey: string | null, url?: string): Promise<Space> {
  const clean = name.trim().slice(0, 80);
  if (!clean) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'Space name must not be empty.');
  if ([...spaces.values()].some((s) => s.name === clean)) throw new OvertakeError(ErrorCode.SPACE_NAME_IN_USE, `A Space named "${clean}" already exists; use its spaceId or pick another name.`);
  // Same size and position as the user's current window (a maximized window cannot be
  // created unfocused, and agent Spaces must not steal focus).
  const ref = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => null);
  if (ref?.id !== undefined && !spaceOfWindow(ref.id)) lastOwnWindow = ref.id;
  const bounds = ref && ref.state !== 'minimized' && ref.width && ref.height
    ? { left: ref.left, top: ref.top, width: ref.width, height: ref.height }
    : { width: 1440, height: 900 };
  const opts = { url: url || 'about:blank', focused: createdBy === 'user' };
  if (!opts.focused) await quietNewWindow();
  // Chrome rejects bounds less than 50% on-screen (e.g. a window across monitors): fall back.
  const win = await chrome.windows.create({ ...opts, ...bounds }).catch(() => chrome.windows.create(opts));
  if (!win) throw new OvertakeError(ErrorCode.INTERNAL, 'Chrome did not create a window.');
  const tab = win.tabs?.[0];
  const s: Space = {
    id: nextSpaceId++,
    name: clean,
    windowId: win.id ?? null,
    groupId: null,
    createdBy,
    ctl: initialControl(agentKey),
    ownerName: agentKey ? agents.get(agentKey)?.name || null : null,
    ownerProof: agentKey ? agents.get(agentKey)?.reconnectProof : undefined,
    statusText: agentKey ? 'Starting' : '',
    error: null,
    tabs: new Map(),
    createdAt: Date.now(),
    activityAt: Date.now(),
  };
  if (tab?.id !== undefined) {
    addTab(s, { tabId: tab.id, openedBy: createdBy, managed: createdBy === 'agent' });
    tabInfo.set(tab.id, { url: tab.pendingUrl || tab.url, title: tab.title, active: true, index: tab.index });
  }
  spaces.set(s.id, s);
  await ensureGroup(s, [...s.tabs.keys()]);
  persist();
  pushOverlay(s);
  pushUi();
  updateBadge();
  emit(null, { type: 'control', space: summary(s) });
  // The first document is the empty initial one until the URL commits: a load wait or a scoped
  // call made before that would see no page. Brave on Linux can be slow to commit.
  // No lock is held: the Space is already registered, so a take-over or a close during the wait
  // is seen by its handlers as usual, and a close is reported below.
  if (createdBy === 'agent' && tab?.id !== undefined && url) {
    const first = await waitForFirstCommit(() => chrome.tabs.get(tab.id!), url);
    if (first === 'gone' || spaces.get(s.id) !== s || !s.tabs.has(tab.id)) {
      throw new OvertakeError(ErrorCode.SPACE_CLOSED, `Space ${s.id} was closed before its first page loaded.`);
    }
  }
  return s;
}

function endSpace(s: Space, code: string, message: string) {
  if (spaces.get(s.id) !== s) return; // already ended (window close events race with closeSpace)
  closingSpaces.delete(s.id);
  rememberSpaceGone(s, code, message);
  executors.get(s.id)?.cancelQueued(code, message);
  executors.delete(s.id);
  for (const tabId of s.tabs.keys()) {
    recordings.delete(tabId);
    void detachDebugger(tabId);
    broadcastState(tabId, overlayStateFor(undefined));
  }
  spaces.delete(s.id);
  void remote.endSpace(s.id, 'left');
  newTabsStay.delete(s.id);
  agentOpening.delete(s.id);
  handoffNotices.gone(s.id);
  spaceDownloads.delete(s.id);
  lastAgentAt.delete(s.id);
  persist();
  emit(null, { type: 'space-closed', spaceId: s.id, reason: message });
  pushUi();
  updateBadge();
}

async function stopAgent(s: Space) {
  applyControl(s, { type: 'HUMAN_STOP' });
  executorFor(s).cancelQueued(ErrorCode.STOPPED, 'The human stopped the agent.');
  s.statusText = 'Stopped';
  // The session is what stops a navigation that begins in the same moment.
  await new Promise((r) => setTimeout(r, SAME_MOMENT_MS));
  await detachSpaceDebuggers(s);
  pushOverlay(s);
}

async function detachSpaceDebuggers(s: Space) {
  for (const tabId of s.tabs.keys()) await detachDebugger(tabId);
}

chrome.tabs.onCreated.addListener(lifecycle((tab) => {
  if (tab.id === undefined) return;
  const s = spaceOfWindow(tab.windowId);
  if (!s || s.tabs.has(tab.id)) return;
  const opener = tab.openerTabId !== undefined ? s.tabs.get(tab.openerTabId) : undefined;
  // A popup opened from an agent-managed tab while the agent drives is the agent's.
  const url = tab.pendingUrl || tab.url || '';
  const agentPopup = !!opener?.managed && s.ctl.control === 'AGENT_CONTROL' && !/^(chrome|edge|about:(?!blank)|chrome-extension):/i.test(url);
  const byAgent = pendingAgentTabs.has(tab.id) || agentPopup;
  addTab(s, { tabId: tab.id, openedBy: byAgent ? 'agent' : 'user', managed: byAgent });
  tabInfo.set(tab.id, { url: tab.pendingUrl || tab.url, title: tab.title, active: tab.active, index: tab.index });
  freshTabs.add(tab.id);
  if (!byAgent) noticeNewTab(s, tab.id, url);
  void ensureGroup(s, [tab.id]);
  refreshTabs(s);
  persist();
  pushOverlay(s);
  pushUi();
}));

const NEW_TAB = 'chrome://newtab/';
/** Spaces where the person chose to open tabs of their own next to the agent's. Kept while Chrome
 *  runs (storage.session), as this worker can restart. */
const newTabsStay = new Set<number>();
/** An empty tab the person opens in a Space while its agent works is easily meant for their own
 *  window, and nothing can be shown over Chrome's page there: Overtake's page takes its place. */
function noticeNewTab(s: Space, tabId: number, url: string) {
  if (s.ctl.control !== 'AGENT_CONTROL' || newTabsStay.has(s.id) || agentOpening.get(s.id) || !/^(chrome|edge|brave):\/\/(newtab|new-tab-page)\/?$/.test(url)) return;
  void chrome.tabs.update(tabId, { url: chrome.runtime.getURL('newtab.html') }).catch(() => {});
}
/** What that page asks. `name`: the Space's, or null once its text is not true (the agent stopped,
 *  the page was reopened elsewhere), and the usual page is back. `move` opens the new tab in the
 *  person's window first, so that nothing is lost when it cannot. */
async function answerNewTab(action: unknown, tabId: number) {
  const s = spaceOfTab(tabId);
  if (action === 'move') {
    const home = await homeWindow();
    if (home === undefined) await chrome.windows.create({ focused: true });
    else {
      await chrome.tabs.create({ windowId: home, active: true });
      await chrome.windows.update(home, { focused: true }).catch(() => {});
    }
    await chrome.tabs.remove(tabId);
  } else {
    if (action === 'name' && s?.ctl.control === 'AGENT_CONTROL' && !newTabsStay.has(s.id)) return s.name;
    if (action === 'stay' && s) {
      newTabsStay.add(s.id);
      void chrome.storage.session.set({ newTabsStay: [...newTabsStay] }).catch(() => {});
    }
    await chrome.tabs.update(tabId, { url: NEW_TAB });
  }
  return null;
}

let recentDownloads: RecentDownload[] = [];
// Tabs that have not committed a document since they opened. Chrome closes a tab by itself only
// when its first navigation became a download, so only these can have closed that way: a tab
// that showed a page (the same file's URL, say) and closed was closed by someone.
const freshTabs = new Set<number>();
const recentCloses = new Map<number, { url: string; spaceId: number; at: number; owner?: string }>();
const userClosed = (tabId: number, spaceId: number) => `The user closed tab ${tabId} in Space ${spaceId}.`;

// Downloads: chrome.downloads items carry no tab id, so attribute each new download to the
// Space whose tab is its referrer, or else to a Space whose agent acted in the last 8 s.
chrome.downloads.onCreated.addListener((item) => {
  const now = Date.now();
  const download = { url: item.url, finalUrl: item.finalUrl, at: now };
  recentDownloads = recentDownloads.filter((d) => now - d.at <= 30_000).slice(-19);
  recentDownloads.push(download);
  // Correct only the default close reason, keeping the original event's recipient.
  for (const [tabId, { url, spaceId, at, owner }] of recentCloses) {
    if (now - at > 3000) { recentCloses.delete(tabId); continue; }
    if (!matchesDownload(url, at, download)) continue;
    recentCloses.delete(tabId);
    const gone = goneTabs.get(tabId);
    if (gone?.code !== ErrorCode.TAB_CLOSED || gone.message !== userClosed(tabId, spaceId)) continue;
    gone.message = downloadCloseMessage(tabId);
    if (owner) emit(owner, { type: 'tab-closed', tabId, spaceId, code: gone.code, reason: gone.message });
  }
  const all = [...spaces.values()];
  const from = item.referrer ? all.flatMap((s) => [...s.tabs.values()].filter((t) => tabInfo.get(t.tabId)?.url === item.referrer).map((t) => ({ s, t }))) : [];
  const byReferrer = from.find(({ s, t }) => !personsOwn(s, t))?.s;
  if (from.length && !byReferrer) return; // the person's own download, from their own tab
  const byRecent = all.filter((s) => now - (lastAgentAt.get(s.id) ?? 0) < 8000).sort((a, b) => (lastAgentAt.get(b.id) ?? 0) - (lastAgentAt.get(a.id) ?? 0))[0];
  const s = byReferrer ?? byRecent;
  if (!s) return;
  const list = spaceDownloads.get(s.id) ?? [];
  list.push(item.id);
  spaceDownloads.set(s.id, list.slice(-50));
});

chrome.tabs.onAttached.addListener(lifecycle((tabId, info) => {
  const s = spaceOfWindow(info.newWindowId);
  if (!s || s.tabs.has(tabId)) return;
  addTab(s, { tabId, openedBy: 'user', managed: false });
  void ensureGroup(s, [tabId]);
  refreshTabs(s);
  persist();
  broadcastState(tabId, overlayStateFor(s, tabId));
  pushUi();
}));

chrome.tabs.onDetached.addListener(lifecycle((tabId, info) => {
  const s = spaceOfWindow(info.oldWindowId);
  if (!s || !s.tabs.has(tabId)) return;
  s.tabs.delete(tabId);
  remote.gone(tabId);
  if (recordings.delete(tabId)) updateBadge();
  void detachDebugger(tabId);
  broadcastState(tabId, overlayStateFor(undefined));
  refreshTabs(s);
  persist();
  pushUi();
}));

const agentClosingTabs = new Set<number>(); // tabs closed by the agent itself (tabs.close)

// Local documents (file: pages and the like). No Space tab may show one to an agent, however the
// navigation starts: the agent's own command, page script (history.back() into an entry the human
// opened), a link, or the human. These events come before the document does, and the debugger
// session pauses its requests (debugger.ts), so the tab is marked before anything of it reaches
// the agent; onLocalPage then stops it or takes the session off the tab.
/** Local navigations started in each tab that have not committed or failed yet, by frame. */
const localPending = new Map<number, Set<number>>();
chrome.webNavigation.onBeforeNavigate.addListener(({ tabId, frameId, url, timeStamp }) => {
  const s = spaceOfTab(tabId);
  if (frameId === 0 && s?.tabs.get(tabId)?.managed) {
    // Paused, the page is still the agent's: what its last input set off counts too.
    if (!humanHasPage(s)) agentNavigations.add(tabId);
    // It began before the human got the page, or in the same moment: only the event is late.
    else if (humanTookPage(s) && timeStamp < (s.handedOverAt ?? 0) + 3 * SAME_MOMENT_MS) stopNavigation(tabId);
  }
  if (!isOffLimits(url) || !spaceOfTab(tabId)) return;
  localPending.set(tabId, (localPending.get(tabId) ?? new Set()).add(frameId));
  dbg.markLocal(tabId, { url, phase: 'pending' });
});
const settleLocal = (tabId: number, frameId: number) => {
  const pending = localPending.get(tabId);
  if (pending?.delete(frameId) && !pending.size) localPending.delete(tabId);
};
chrome.webNavigation.onErrorOccurred.addListener(({ tabId, frameId }) => {
  settleLocal(tabId, frameId);
  if (frameId === 0) agentNavigations.delete(tabId);
  // A cancelled local navigation leaves the page it started from: unmark the tab once nothing
  // local is loading or shown (a failed one shows an error page under the local URL: kept).
  const mark = dbg.localMark(tabId);
  if (!mark || localPending.has(tabId)) return;
  void Promise.all([chrome.tabs.get(tabId), chrome.webNavigation.getAllFrames({ tabId })]).then(([tab, frames]) => {
    const local = [tab.pendingUrl, tab.url, ...(frames ?? []).map((f) => f.url)].some(isOffLimits);
    if (!local && !localPending.has(tabId)) dbg.clearLocal(tabId, mark.epoch);
  }, () => {});
});

/** Captures in flight: each is told when a new top document is committed in its tab. */
const commitWaiters = new Map<number, Set<() => void>>();
function onCommit(tabId: number, fn: () => void): () => void {
  const set = commitWaiters.get(tabId) ?? new Set();
  commitWaiters.set(tabId, set.add(fn));
  return () => {
    set.delete(fn);
    if (!set.size && commitWaiters.get(tabId) === set) commitWaiters.delete(tabId);
  };
}

chrome.webNavigation.onCommitted.addListener(({ tabId, frameId, url }) => {
  settleLocal(tabId, frameId);
  if (isOffLimits(url)) {
    if (spaceOfTab(tabId)) dbg.markLocal(tabId, { url, phase: 'committed' });
  } else if (frameId === 0) {
    // A new top document, not local: whatever local frame or navigation the tab had is gone.
    dbg.clearLocal(tabId);
    localStops.delete(tabId);
    localPending.delete(tabId);
  }
  if (frameId !== 0) return;
  agentNavigations.delete(tabId);
  if (openDialogs.get(tabId)?.lost) openDialogs.delete(tabId); // it went with its document
  for (const fn of [...(commitWaiters.get(tabId) ?? [])]) fn();
  freshTabs.delete(tabId);
  forgetInputRoutes(tabId);
  removals.forget(tabId); // a new document: the question of the old one is over
  removalRecipients.delete(tabId);
});

chrome.tabs.onRemoved.addListener(lifecycle((tabId, info) => {
  forgetInputRoutes(tabId);
  agentNavigations.delete(tabId);
  openDialogs.delete(tabId);
  dbg.forgetLocal(tabId);
  localNotices.delete(tabId);
  localStops.delete(tabId);
  localPending.delete(tabId);
  removals.forget(tabId);
  const recipient = removalRecipients.get(tabId);
  removalRecipients.delete(tabId);
  const url = tabInfo.get(tabId)?.url;
  const fresh = freshTabs.delete(tabId);
  tabInfo.delete(tabId);
  panelHub.forget(tabId);
  pointers.delete(tabId);
  if (recordings.delete(tabId)) updateBadge();
  const s = spaceOfTab(tabId);
  if (!s) return;
  const wasManaged = s.tabs.get(tabId)?.managed;
  s.tabs.delete(tabId);
  remote.gone(tabId);
  const byAgent = agentClosingTabs.delete(tabId);
  // The human closed the Space's last agent tab (tab ✕, "Close group", ...): that is a
  // close of the Space. Leave any remaining window/tabs to the user as a normal window.
  const endsSpace = wasManaged && !byAgent && !info.isWindowClosing && ![...s.tabs.values()].some((t) => t.managed);
  // Tabs go before their window does, so a window close is recorded here, per tab, with the
  // reason of a close the extension started itself (closingSpaces).
  const closing = closingSpaces.get(s.id);
  if (byAgent && closing && !info.isWindowClosing) {
    // Closed one by one by closeSpace, which records the reason once it knows the outcome.
    closedWhileClosing.set(s.id, [...closedWhileClosing.get(s.id) ?? [], tabId]);
    refreshTabs(s);
    persist();
    pushUi();
    return;
  }
  const owner = tabOwner(s) ?? recipient;
  if (info.isWindowClosing) rememberGone(tabId, closing?.code ?? ErrorCode.SPACE_CLOSED, closing?.message ?? `The user closed the window of Space ${s.id}.`);
  else if (endsSpace) rememberGone(tabId, ErrorCode.SPACE_CLOSED, `The user closed the last tab of Space ${s.id}.`);
  else if (byAgent) rememberGone(tabId, ErrorCode.TAB_CLOSED, `Tab ${tabId} was closed by the agent.`);
  else {
    const at = Date.now();
    const download = fresh && url && recentDownloads.some((d) => matchesDownload(url, at, d));
    rememberGone(tabId, ErrorCode.TAB_CLOSED, download ? downloadCloseMessage(tabId) : userClosed(tabId, s.id));
    if (fresh && url && !download) {
      recentCloses.set(tabId, { url, spaceId: s.id, at, owner });
      if (recentCloses.size > 20) recentCloses.delete(recentCloses.keys().next().value!);
    }
  }
  const gone = goneTabs.get(tabId)!;
  if (owner) emit(owner, { type: 'tab-closed', tabId, spaceId: s.id, code: gone.code, reason: gone.message });
  if (endsSpace) {
    endSpace(s, ErrorCode.SPACE_CLOSED, `The user closed the last tab of Space ${s.id}.`);
    return;
  }
  if (!info.isWindowClosing) refreshTabs(s);
  persist();
  pushUi();
}));

chrome.tabs.onUpdated.addListener(lifecycle((tabId, change, tab) => {
  if (!spaceOfTab(tabId)) return;
  if (isOffLimits(change.url)) dbg.markLocal(tabId, { url: change.url!, phase: 'committed' });
  if (change.url || change.status) void remote.where(tabId);
  if (change.url || change.title || change.status) {
    tabInfo.set(tabId, { url: tab.pendingUrl || tab.url, title: tab.title, active: tab.active, index: tab.index });
    persist();
    pushUi();
  }
}));

chrome.tabs.onMoved.addListener(lifecycle(async (tabId) => {
  const s = spaceOfTab(tabId);
  if (!s) return;
  await reconcileTabs(s);
  persist();
}));

chrome.tabs.onActivated.addListener(lifecycle(({ tabId, windowId }) => {
  void panelHub.retarget(windowId, activeTabOf);
  const s = spaceOfWindow(windowId);
  if (!s) return;
  for (const id of s.tabs.keys()) {
    const info = tabInfo.get(id) || {};
    tabInfo.set(id, { ...info, active: id === tabId });
  }
  if (remote.active(s.id)) void chrome.tabs.get(tabId).then((t) => remote.activated(s.id, tabId, t.openerTabId)).catch(() => {});
  persist();
  pushUi();
}));

chrome.windows.onRemoved.addListener(lifecycle((windowId) => {
  const s = spaceOfWindow(windowId);
  if (!s) return;
  const closing = closingSpaces.get(s.id);
  endSpace(s, closing?.code ?? ErrorCode.SPACE_CLOSED, closing?.message ?? `The user closed the window of Space ${s.id}.`);
}));

// ---------------------------------------------------------------------------
// Local documents in Space tabs

/** Tabs where a local document was stopped while the agent drove, with its URL: the agent's
 *  next command on the tab fails once with that, so it learns why the page is blank. */
const localNotices = new Map<number, string>();
/** Tabs being sent to about:blank because a local document started in them while the agent
 *  drove, with when, so the several signals of one navigation send them once. */
const localStops = new Map<number, number>();

/** A Space tab got to a local document (see DebuggerManager.markLocal; it is marked already).
 *  While the agent drives, a navigation there is stopped, and the page before it goes to about:blank
 *  (see leaveForBlank). Otherwise (the human has the page, no agent owns the Space,
 *  or the tab already showed a local file before, such as one the human opened and the agent
 *  adopted) the page is left to the human: the debugger leaves the tab first, so the document
 *  loads with no session on it, and agent commands are refused until the tab shows something
 *  else. A document that did load loses the session either way: what the agent set up on it
 *  (scripts for new documents, bindings, breakpoints) goes with it. */
function onLocalPage(tabId: number, signal: LocalSignal, already: boolean) {
  const s = spaceOfTab(tabId);
  const agentDrives = !!s?.ctl.owner && !humanHasPage(s) && !!s.tabs.get(tabId)?.managed;
  const stop = agentDrives && signal.phase !== 'found' && (!already || localStops.has(tabId));
  if (!stop || signal.phase === 'committed') void detachDebugger(tabId, true);
  if (!stop) return;
  localNotices.set(tabId, signal.url);
  const last = localStops.get(tabId);
  if (last === undefined || Date.now() - last > 500) {
    localStops.set(tabId, Date.now());
    void leaveForBlank(tabId);
  }
  // Once the navigation is stopped, which cancels the request; on its own this would leave an
  // error page under the local URL.
  if (signal.paused) void dbg.failLocalRequest(tabId, signal.paused);
}

/** Stops what the tab is loading, then has the page it still shows go to about:blank by itself
 *  (see DebuggerManager.goBlank). A document that is off limits stays as it is. */
async function leaveForBlank(tabId: number) {
  if (dbg.isAttached(tabId)) await dbg.sendOwn(tabId, 'Page.stopLoading').catch(() => {});
  await chrome.scripting.executeScript({
    target: { tabId }, injectImmediately: true,
    func: () => {
      window.stop();
      if (/^(file|chrome-extension):/.test(location.protocol) || /^(file|chrome-extension):/.test(self.origin)) return;
      location.href = 'about:blank';
    },
  }).catch(() => {});
}

/** The tab's history can hold a local page the human opened: its title is part of the file. */
function withoutLocalTitles(method: string, result: unknown): unknown {
  if (method !== 'Page.getNavigationHistory') return result;
  const r = result as { entries?: { url?: string; userTypedURL?: string; title?: string }[] };
  if (!Array.isArray(r?.entries)) return result;
  return { ...r, entries: r.entries.map((e) => (isOffLimits(e.url) || isOffLimits(e.userTypedURL) ? { ...e, title: '' } : e)) };
}

/** Fails once if a local document was stopped in the tab since the agent's last command. */
function takeLocalNotice(tabId: number) {
  const url = localNotices.get(tabId);
  if (url === undefined) return;
  localNotices.delete(tabId);
  if (isOwnPageUrl(url)) throw new OvertakeError(ErrorCode.PROTECTED_PAGE, `Tab ${tabId} started to open a page of the Overtake extension, which is for the user only; Overtake stopped it and opened about:blank.`);
  throw new OvertakeError(ErrorCode.LOCAL_FILE, `Tab ${tabId} started to open a local file (${url.slice(0, 200)}), which agents may not read; Overtake stopped it and opened about:blank. Serve the folder over http and open that, or use browser_upload to give a file to a page.`);
}

// ---------------------------------------------------------------------------
// Debugger events

function onCdpEvent(tabId: number, sessionId: string | undefined, method: string, params: unknown) {
  // Every tab of the Space: a page in another one may hold a handle on the shown one.
  if (remote.isPrivate(tabId) || remote.active(spaceOfTab(tabId)?.id ?? -1)) return onRemoteEvent(tabId, sessionId, method, params);
  if (method === 'Input.dragIntercepted' && !sessionId) dragWatch.get(tabId)?.((params as { data?: unknown })?.data);
  if (method === 'Page.screencastFrame') {
    // No REC mark on this tab: the recording ended, or none was announced.
    if (!recordings.has(tabId)) return void dbg.sendOwn(tabId, 'Page.stopScreencast', {}, sessionId).catch(() => {});
    // Chrome sends the next screencast frame only after the last one is acknowledged: ack here,
    // at once, so a recording never waits on the agent's queue or the broker round trip.
    void dbg.send(tabId, 'Page.screencastFrameAck', { sessionId: (params as { sessionId?: number })?.sessionId }, sessionId).catch(() => {});
    // The person's own use of the page is not recorded. Frames go on when the agent has it again.
    const s = spaceOfTab(tabId);
    if (!s || humanHasPage(s)) return;
  } else if (spaceOfTab(tabId)) panelHub.onCdp(tabId, sessionId, method, params as Record<string, any>);
  if (method === 'Page.javascriptDialogOpening') {
    const p = params as Partial<PageDialog>;
    const dialog = { type: String(p.type), message: String(p.message ?? '').slice(0, 1000) };
    openDialogs.set(tabId, dialog);
    dialogStops.get(tabId)?.(dialog); // answered only after the event below went out
  } else if (method === 'Page.javascriptDialogClosed' || (method === 'Page.frameNavigated' && !sessionId && !(params as { frame?: { parentId?: string } }).frame?.parentId)) {
    openDialogs.delete(tabId);
  }
  const s = spaceOfTab(tabId);
  if (!s?.ctl.owner || !s.ctl.ownerConnected || s.reclaim && !mayReclaim(s.reclaim, s.ctl.owner, agents.get(s.ctl.owner)?.reconnectProof)) return;
  emit(s.ctl.owner, { type: 'cdp', tabId, sessionId, method, params });
}

/** An event of a tab the person uses from their phone: nothing of it reaches the agent or the
 *  side panel (whose reports the agent's server writes). */
function onRemoteEvent(tabId: number, sessionId: string | undefined, method: string, params: unknown) {
  if (method === 'Page.screencastFrame' && !sessionId) remote.onFrame(tabId, params as Parameters<typeof remote.onFrame>[1]);
  else if (method === 'Page.javascriptDialogOpening') {
    const p = params as Partial<PageDialog>;
    const dialog = { type: String(p.type), message: String(p.message ?? '').slice(0, 1000) };
    openDialogs.set(tabId, dialog);
    remote.dialog(tabId, dialog);
  } else if (method === 'Page.javascriptDialogClosed') {
    openDialogs.delete(tabId);
    remote.dialog(tabId, null);
  }
}

const healing = new Map<number, number>(); // tabId -> recent auto re-attach count

function onDebuggerDetach(tabId: number, reason: string) {
  activeInputBursts.delete(tabId);
  loseDialog(tabId);
  forgetInputRoutes(tabId);
  emulatedTabs.delete(tabId);
  overrides.delete(tabId);
  const s = spaceOfTab(tabId);
  if (!s) return;
  if (s.ctl.owner) emit(s.ctl.owner, { type: 'debugger-detached', tabId, reason });
  if (remote.showing(tabId)) return remote.detached(tabId, reason === 'canceled_by_user');
  // Chrome drops the session when another extension's frame commits in the page
  // (e.g. LastPass's hidden frame on every navigation). Purge and re-attach so the
  // agent's next command does not fail; bounded to avoid fighting a persistent frame.
  if (reason !== 'canceled_by_user' && s.ctl.owner && s.tabs.get(tabId)?.managed) {
    const n = (healing.get(tabId) || 0) + 1;
    healing.set(tabId, n);
    setTimeout(() => healing.set(tabId, Math.max(0, (healing.get(tabId) || 1) - 1)), 30_000);
    if (n <= 10) setTimeout(() => void dbg.ensureAttached(tabId).catch(() => {}), 50);
  }
  if (reason === 'canceled_by_user' && shieldActive(s.ctl)) {
    // The human dismissed Chrome's debugging infobar: treat it as a take-over.
    applyControl(s, { type: 'HUMAN_TAKEOVER' });
    executors.get(s.id)?.cancelQueued(ErrorCode.USER_IN_CONTROL, 'The user cancelled debugging for this tab.');
  }
}

// ---------------------------------------------------------------------------
// Agent operations (from the broker)

const PROBES: [string, Record<string, unknown>][] = [
  ['Page.captureScreenshot', { format: 'jpeg', quality: 10 }],
  ['Accessibility.getFullAXTree', { depth: 2 }],
  ['DOMSnapshot.captureSnapshot', { computedStyles: [] }],
  ['DOM.getDocument', { depth: 1 }],
  ['Runtime.evaluate', { expression: '1+1', returnByValue: true }],
  ['Network.enable', {}],
  ['Fetch.enable', { patterns: [{ urlPattern: '*__overtake_probe_never__*' }] }],
  ['Fetch.disable', {}],
  // Asks without changing anything: setting and clearing metrics resized the page, and cleared
  // the agent's own emulation.
  ['Emulation.canEmulate', {}],
  ['Performance.enable', {}],
  ['Performance.getMetrics', {}],
  ['Tracing.getCategories', {}],
  ['Profiler.enable', {}],
  ['HeapProfiler.enable', {}],
  ['Debugger.enable', {}],
  ['Debugger.disable', {}],
  ['Log.enable', {}],
  ['Audits.enable', {}],
  ['Storage.getUsageAndQuota', { origin: 'https://example.com' }],
  ['Target.getTargets', {}],
  ['Browser.getVersion', {}],
  ['SystemInfo.getInfo', {}],
];

async function probeCapabilities(tabId: number) {
  await dbg.ensureAttached(tabId);
  const results: Record<string, string> = {};
  for (const [m, p] of PROBES) {
    // A capture of an emulated device resizes the page's view in its window while it runs.
    if (m === 'Page.captureScreenshot' && emulatedTabs.has(tabId)) {
      results[m] = 'ok (not tried: the tab emulates a device)';
      continue;
    }
    try {
      await dbg.send(tabId, m, p);
      results[m] = 'ok';
    } catch (e) {
      results[m] = 'unavailable: ' + (e instanceof Error ? e.message : String(e)).slice(0, 160);
    }
  }
  // Tracing start/stop needs a round trip; test it separately.
  try {
    await dbg.send(tabId, 'Tracing.start', { transferMode: 'ReturnAsStream', traceConfig: { includedCategories: ['devtools.timeline'] } });
    await dbg.send(tabId, 'Tracing.end', {});
    results['Tracing.start'] = 'ok';
  } catch (e) {
    results['Tracing.start'] = 'unavailable: ' + (e instanceof Error ? e.message : String(e)).slice(0, 160);
  }
  await setNativeIgnore(tabId, false);
  results['Input.setIgnoreInputEvents (input gate)'] = strictInputGate ? 'ok' : 'unavailable';
  return { transport: 'chrome.debugger (extension-owned, protocol 1.3)', results, childSessions: dbg.childSessions(tabId) };
}

const IMMEDIATE = new Set([
  'Fetch.continueRequest', 'Fetch.fulfillRequest', 'Fetch.failRequest', 'Fetch.continueWithAuth', 'Fetch.continueResponse',
  'Debugger.resume', 'Debugger.stepOver', 'Debugger.stepInto', 'Debugger.stepOut', 'Debugger.evaluateOnCallFrame', 'Debugger.getScriptSource',
  'Runtime.terminateExecution', 'Page.handleJavaScriptDialog', 'Runtime.getProperties',
]);

/** The commands above that a pause does not hold: they only let go of what the page waits for, as
 *  it is. The others act on the page or read it, so they wait for Resume like any command. */
function letsGo(method: string, params: Record<string, unknown>) {
  if (method === 'Fetch.continueRequest' || method === 'Fetch.continueResponse') return Object.keys(params).every((k) => k === 'requestId' || k === 'interceptResponse');
  return ['Fetch.failRequest', 'Debugger.resume', 'Runtime.terminateExecution'].includes(method);
}

/** How long a command that skips the queue waits for Resume. Below the MCP server's own limit for a
 *  request (60 s), so that the agent hears that nothing ran and nothing runs later. */
const IMMEDIATE_PAUSED_MS = 50_000;

/** Waits out a pause beside the queue, whose head such a command may have to unblock. */
async function untilResumed(agentKey: string, tabId: number, method: string, runKey?: string) {
  // A request the page made is answered whenever the human resumes: nobody would answer it later.
  const until = method.startsWith('Fetch.') ? Infinity : Date.now() + IMMEDIATE_PAUSED_MS;
  const dialog = openDialogs.get(tabId);
  for (;; await new Promise((r) => setTimeout(r, 100))) {
    const d = gate(managedTab(agentKey, tabId).space.ctl, agentKey);
    if (runKey !== undefined && endedRuns.has(runKey)) throw new OvertakeError(ErrorCode.STOPPED, `${method} came from a script run that has ended, so it did not run.`);
    if (d.run) break;
    if (!d.wait) throw new OvertakeError(d.code, d.message);
    if (Date.now() >= until) throw new OvertakeError(ErrorCode.AGENT_PAUSED_TIMEOUT, `The human paused the agent and did not resume within ${IMMEDIATE_PAUSED_MS} ms. ${method} did not run.`);
  }
  // An answer is for the dialog that was open when it was given.
  if (method === 'Page.handleJavaScriptDialog' && openDialogs.get(tabId) !== dialog) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'The dialog changed while the agent was paused, so nothing was answered. Check the page.');
}

/** Chrome does these without the page's answer, and they close a dialog the page has open. */
const LEAVE_PAGE = new Set(['Page.navigate', 'Page.navigateToHistoryEntry', 'Page.reload']);

/** Commands that only set something up or take it back, which the engine sends once: when control
 *  returns, when a cross-site frame attaches (its process may not be the one the dialog holds), to
 *  clean up. Refused because of a dialog, they would be lost. */
function isSetting(method: string, sessionId: string | undefined) {
  return emulates(method) || !!overrideOf(method) || ['Fetch.enable', 'Fetch.disable', 'Page.setInterceptFileChooserDialog', 'Page.startScreencast', 'Page.stopScreencast'].includes(method)
    || (!!sessionId && ['Runtime.enable', 'Network.enable', 'Page.enable'].includes(method));
}

/** Managed tabs where a navigation that began while the agent had control, by a command, a click or
 *  script, has not come up yet. Steps inside one document and refused URLs are none. */
const agentNavigations = new Set<number>();
/** Each command in flight that leaves the page, with its tab: Chrome reports the navigation only once the
 *  page's beforeunload handler has answered, which a busy page does late. */
const leavingNow = new Map<symbol, number>();
/** A navigation this soon after the hand-over is still of what the agent did right before it (three
 *  times this on a slow machine, which no person's own navigation is as fast as). */
const SAME_MOMENT_MS = 100;

/** The human took the page from the agent, as against getting it by a hand-off or a disconnect. */
function humanTookPage(s: Space) {
  return s.ctl.control === 'STOPPED' || s.ctl.userReason === 'takeover';
}

function stopNavigation(tabId: number) {
  if (dbg.isAttached(tabId)) void dbg.sendOwn(tabId, 'Page.stopLoading').catch(() => {});
  // Stop took the session away: the page itself can still stop what its own script began.
  else void chrome.scripting.executeScript({ target: { tabId }, injectImmediately: true, func: () => window.stop() }).catch(() => {});
}

/** The human has the page. Sent at once, whatever a burst, a detach or a lift still waits for:
 *  Chrome takes their input again, the page's file chooser opens for them, and when they took it, a
 *  navigation of the agent does not replace the page under them. After a hand-off it goes on: it
 *  may lead to the page the human is asked to act on. */
function freeTabs(s: Space) {
  for (const tabId of s.tabs.keys()) {
    // Kept at a hand-off: the human may still take the page from the agent before it comes up.
    if (humanTookPage(s) && (agentNavigations.delete(tabId) || [...leavingNow.values()].includes(tabId))) stopNavigation(tabId);
    if (!dbg.isAttached(tabId)) continue;
    const send = (method: string, params: Record<string, unknown> = {}, sessionId?: string) => void dbg.sendOwn(tabId, method, params, sessionId).catch(() => {});
    send('Input.setIgnoreInputEvents', { ignore: false });
    for (const sid of [undefined, ...dbg.childSessions(tabId).map((c) => c.sessionId)]) send('Page.setInterceptFileChooserDialog', { enabled: false }, sid);
  }
}

/** Stop agent-installed request interception so no request hangs while the human drives. */
async function releaseInterception(s: Space) {
  for (const tabId of s.tabs.keys()) {
    framePatterns.delete(tabId);
    patternFrames.delete(tabId);
    if (!dbg.isAttached(tabId)) continue;
    // Cross-site iframes and workers have their own sessions, each with its own interception.
    const sessions = [undefined, ...dbg.childSessions(tabId).map((c) => c.sessionId)];
    await Promise.all(sessions.map((sid) => dbg.sendOwn(tabId, 'Fetch.disable', {}, sid).catch(() => {})));
  }
}

function emulates(method: string) {
  return method.startsWith('Emulation.') || method === 'Network.emulateNetworkConditions' || method === 'Network.setUserAgentOverride';
}

/** Whether the human has the page now (hand-off, take over, stop), or is about to. A pause leaves
 *  the page to the agent: its action in flight goes on when the human resumes. */
function humanHasPage(s: Space) {
  return !shieldActive(s.ctl);
}

/** Page.captureScreenshot on the tab's own session. At the end of a capture Chrome puts back the
 *  emulation it started with: lift it again when the human got the page meanwhile. The picture is
 *  then not handed out either: it can show what the human did. */
async function captureTab<T>(s: Space, agentKey: string, tabId: number, params: Record<string, unknown>, deadline: CommandDeadline): Promise<T> {
  let shot: T;
  try {
    shot = await captureUnlessReplaced(() => dbg.send<T>(tabId, 'Page.captureScreenshot', params), {
      onCommit: (fn) => onCommit(tabId, fn),
      over: () => deadline.passed() || humanHasPage(s),
      graceMs: captureGrace(params, emulatedTabs.has(tabId)),
      // Not up to the deadline: the picture is there, so the command must not time out.
      holdMs: () => Math.max(0, Math.min(5000, deadline.at - Date.now() - 500)),
    });
  } finally {
    if (humanHasPage(s)) await liftTabEmulation(s, tabId);
  }
  const d = gate(s.ctl, agentKey);
  if (!d.run && !d.wait) throw new OvertakeError(d.code, d.message);
  return shot;
}

/** Give the human the real page, without what the agent overrode in it (see OVERRIDES). The
 *  agent's engine applies it again when it gets control back. */
async function liftEmulation(s: Space) {
  for (const tabId of [...s.tabs.keys()]) {
    const lifted = liftTabEmulation(s, tabId);
    // A page with a dialog open answers only after the human's answer to it. The first command is
    // on its way; neither the other tabs nor the reply to the human wait for the rest.
    if (!openDialogs.has(tabId)) await lifted;
  }
}

async function liftTabEmulation(s: Space, tabId: number) {
  const sessions = overrides.get(tabId);
  if (!sessions) return;
  // A capture of an emulated device resizes the page's view and, when it ends, puts back the view
  // size and the emulation it started with. A clear in between is lost for the view: the next one
  // finds no emulated size to undo, and the page stays at the device's size in its window. Clear
  // once the capture is over (it is usually a matter of milliseconds).
  await dbg.capturesSettled(tabId);
  const live = new Set(dbg.childSessions(tabId).map((c) => c.sessionId));
  await Promise.all([...sessions].map(async ([sessionId, names]) => {
    if (sessionId !== undefined && !live.has(sessionId)) return void sessions.delete(sessionId);
    // Each step checks again that the human still has the page: control may have come back to the
    // agent meanwhile (Take over then Give back, or a reconnect), and its engine then applies the
    // emulation again. A late clear would undo that, or leave half of it.
    for (const name of Object.keys(OVERRIDES).filter((n) => names.has(n))) {
      if (!humanHasPage(s) || !s.tabs.has(tabId) || !dbg.isAttached(tabId)) return;
      await dbg.sendOwn(tabId, ...OVERRIDES[name], sessionId).catch(() => {});
    }
  }));
}

/** A screenshot image scaled by `factor` (to CSS pixels), in the same format, at the view's `size`
 *  when given (see scaledSize), with `mark` drawn on it. */
async function scaleImage(data: string, factor: number, format: string, quality?: number, size?: Size, mark?: Mark): Promise<string> {
  const type = `image/${format === 'jpeg' || format === 'webp' ? format : 'png'}`;
  const bytes = Uint8Array.from(atob(data), (c) => c.charCodeAt(0));
  const bitmap = await createImageBitmap(new Blob([bytes], { type }));
  try {
    const { width: w, height: h } = scaledSize(bitmap.width, bitmap.height, factor, size);
    const canvas = new OffscreenCanvas(w, h);
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('no 2d context');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, 0, 0, w, h);
    if (mark) drawMark(ctx, w, h, mark);
    const blob = await canvas.convertToBlob({ type, ...(type !== 'image/png' && quality ? { quality: quality / 100 } : {}) });
    const out = new Uint8Array(await blob.arrayBuffer());
    let bin = '';
    for (let i = 0; i < out.length; i += 0x8000) bin += String.fromCharCode(...out.subarray(i, i + 0x8000));
    return btoa(bin);
  } finally {
    bitmap.close();
  }
}

/** A tab the agent may use, in the Space's window. */
async function openManagedTab(s: Space, url: string, active: boolean): Promise<number> {
  // Chrome can report the tab before this call returns its id.
  agentOpening.set(s.id, (agentOpening.get(s.id) ?? 0) + 1);
  const tab = await chrome.tabs.create({ windowId: s.windowId!, url, active })
    .finally(() => { if (agentOpening.has(s.id)) agentOpening.set(s.id, agentOpening.get(s.id)! - 1); });
  const tabId = tab.id!;
  pendingAgentTabs.add(tabId);
  setTimeout(() => pendingAgentTabs.delete(tabId), 5000);
  addTab(s, { tabId, openedBy: 'agent', managed: true });
  tabInfo.set(tabId, { url: tab.pendingUrl || tab.url, title: tab.title, active: tab.active, index: tab.index });
  await ensureGroup(s, [tabId]);
  persist();
  broadcastState(tabId, overlayStateFor(s, tabId));
  pushUi();
  return tabId;
}

async function handleRequest(agentKey: string, op: Operation, args: Record<string, unknown>): Promise<unknown> {
  // Commands made for a browser_run carry its runId. Once the run ends (run.cancel), any of
  // them still queued, for example behind a pause, is refused instead of running late.
  const runKey = typeof args.runId === 'string' ? `${agentKey}:${args.runId}` : undefined;
  const gated = <T>(s: Space, key: string, label: string, fn: (deadlineAt: number, deadline: CommandDeadline) => Promise<T>, opts: Parameters<typeof runGated>[4] = {}) => runGated(s, key, label, fn, { ...opts, runKey });
  switch (op) {
    case 'run.cancel': {
      if (typeof args.runId !== 'string') throw new OvertakeError(ErrorCode.BAD_REQUEST, 'runId must be a string.');
      endRun(`${agentKey}:${args.runId}`);
      return { cancelled: true };
    }
    case 'hello':
      return { extensionVersion: chrome.runtime.getManifest().version, agentKey };

    case 'capabilities': {
      const { space, tabId } = managedTab(agentKey, args.tabId);
      return gated(space, agentKey, 'probing capabilities', () => { takeLocalNotice(tabId); return probeCapabilities(tabId); }, { tabId, needsPage: true });
    }

    case 'spaces.list': {
      // Spaces that were this agent's before a restart or reload and are still kept for it alone,
      // open, saved or just being reopened: only their ids, and only to the session that can claim them.
      const proof = agents.get(agentKey)?.reconnectProof;
      const mine = (r?: Reclaim) => !!r && mayReclaim(r, agentKey, proof);
      const reclaimable = [...[...spaces.values()].filter((s) => !s.ctl.owner && mine(s.reclaim)), ...[...dormant.values(), ...opening.values()].filter((s) => mine(s.reclaim))].map((s) => s.id);
      return { spaces: [...spaces.values()].map((s) => summary(s)), you: agentKey, reclaimable };
    }

    case 'spaces.create': {
      const refused = refusedPageUrl(args.url);
      if (refused) throw new OvertakeError(ErrorCode.BAD_REQUEST, refused);
      const s = await createSpace(String(args.name ?? ''), 'agent', agentKey, typeof args.url === 'string' ? args.url : undefined);
      return summary(s);
    }

    case 'spaces.close': {
      const s = getSpace(args.spaceId);
      requireOwner(s, agentKey);
      refuseWhileOnPhone(s);
      const r = await closeSpace(s, { agent: agentKey }, `Space ${s.id} was closed by its agent.`);
      if (r.gone) return { closed: true };
      requireOwner(s, agentKey); // stopped or reassigned meanwhile
      if (r.kept.length) {
        applyControl(s, { type: 'AGENT_RELEASE', agent: agentKey });
        await detachSpaceDebuggers(s);
        return {
          closed: false, released: true, keptUserTabs: r.kept, ...(r.left.length ? { openTabs: r.left } : {}),
          note: r.left.length
            ? 'User-opened tabs are protected, so the Space was released instead of closed. The openTabs of yours did not close: the browser may be asking in that window. Tell the user.'
            : 'User-opened tabs are protected, so the Space was released instead of closed.',
        };
      }
      return {
        closed: false, released: false, openTabs: r.left,
        note: 'The window is still open and the Space is still yours. The browser may be asking a question in it, such as "Leave site?" for unsaved changes. Ask the user to answer it or close the window, then check spaces_list.',
      };
    }

    case 'spaces.switch': {
      const s = getSpace(args.spaceId);
      requireOwner(s, agentKey);
      if (s.windowId === null) return { switched: false };
      await chrome.windows.update(s.windowId, { focused: true });
      // A Wayland compositor may refuse focus requests that do not follow the person's own input.
      if (await windowFocusedWithin(s.windowId, 500)) return { switched: true };
      return { switched: false, note: 'The window manager kept another window in front (Wayland compositors refuse focus requests from apps). The Space is unchanged; ask the user to switch to it if they need to see it.' };
    }

    case 'spaces.rename': {
      const s = getSpace(args.spaceId);
      requireOwner(s, agentKey);
      refuseWhileOnPhone(s);
      return renameSpace(s, String(args.name ?? ''));
    }

    case 'space.claim': {
      const s = getSpace(args.spaceId);
      refuseWhileOnPhone(s);
      const r = applyControl(s, { type: 'AGENT_CLAIM', agent: agentKey });
      if (!r.ok) throw new OvertakeError(r.code, r.message);
      s.error = null;
      if (s.createdBy === 'user') for (const t of s.tabs.values()) if (t.openedBy === 'agent') t.managed = true;
      pushOverlay(s);
      persist();
      return summary(s);
    }

    case 'space.release': {
      const s = getSpace(args.spaceId);
      refuseWhileOnPhone(s);
      const r = applyControl(s, { type: 'AGENT_RELEASE', agent: agentKey });
      if (!r.ok) throw new OvertakeError(r.code, r.message);
      executorFor(s).cancelQueued(ErrorCode.NOT_OWNER, 'The space was released.');
      await detachSpaceDebuggers(s);
      return summary(s);
    }

    case 'space.handoff': {
      const s = getSpace(args.spaceId);
      const r = applyControl(s, { type: 'AGENT_HANDOFF', agent: agentKey, reason: typeof args.reason === 'string' ? args.reason.slice(0, 200) : undefined });
      if (!r.ok) throw new OvertakeError(r.code, r.message);
      executorFor(s).cancelQueued(ErrorCode.USER_IN_CONTROL, 'Control was handed to the user.');
      await releaseInterception(s);
      await liftEmulation(s);
      return { ...summary(s), ...(remoteSwitch.ready() ? { phone: 'The user can also do this from their paired phone: the Space waits on the Overtake page there.' } : {}) };
    }

    case 'space.resume': {
      const s = getSpace(args.spaceId);
      refuseWhileOnPhone(s);
      const r = applyControl(s, { type: 'AGENT_RESUME', agent: agentKey });
      if (!r.ok) throw new OvertakeError(r.code, r.message);
      return summary(s);
    }

    case 'space.setStatus': {
      const s = getSpace(args.spaceId);
      requireOwner(s, agentKey);
      const d = gate(s.ctl, agentKey);
      if (!d.run && !d.wait) throw new OvertakeError(d.code, d.message);
      s.statusText = String(args.text ?? '').slice(0, 120);
      s.activityAt = Date.now();
      persist();
      pushOverlay(s);
      pushUi();
      return { ok: true };
    }

    case 'space.markError': {
      const s = getSpace(args.spaceId);
      requireOwner(s, agentKey);
      s.error = String(args.message ?? 'Task failed').slice(0, 300);
      persist();
      pushOverlay(s);
      pushUi();
      return summary(s);
    }

    case 'downloads.list': {
      const s = getSpace(args.spaceId);
      requireOwner(s, agentKey);
      refuseWhileOnPhone(s);
      const ids = spaceDownloads.get(s.id) ?? [];
      const items = (await Promise.all(ids.map((id) => chrome.downloads.search({ id })))).flat();
      return {
        downloads: items.map((d) => ({
          downloadId: d.id, url: d.finalUrl || d.url, filename: d.filename, state: d.state, mime: d.mime,
          bytesReceived: d.bytesReceived, totalBytes: d.totalBytes, startTime: d.startTime, endTime: d.endTime,
          error: d.error, danger: d.danger,
        })),
      };
    }

    case 'tabs.list': {
      const s = getSpace(args.spaceId);
      await reconcileTabs(s);
      return { tabs: summary(s).tabs };
    }

    case 'tabs.create': {
      const s = getSpace(args.spaceId);
      requireOwner(s, agentKey);
      const refused = refusedPageUrl(args.url);
      if (refused) throw new OvertakeError(ErrorCode.BAD_REQUEST, refused);
      return gated(s, agentKey, 'opening a tab', async () => {
        if (s.windowId === null) throw new OvertakeError(ErrorCode.SPACE_CLOSED, 'Space has no window.');
        return { tabId: await openManagedTab(s, typeof args.url === 'string' ? args.url : 'about:blank', args.active !== false) };
      });
    }

    case 'tabs.close': {
      const { space, tabId } = managedTab(agentKey, args.tabId);
      if (space.tabs.get(tabId)!.openedBy !== 'agent') throw new OvertakeError(ErrorCode.TAB_PROTECTED, `Tab ${tabId} was opened by the user and is protected.`);
      return gated(space, agentKey, 'closing a tab', async () => {
        agentClosingTabs.add(tabId);
        await detachDebugger(tabId);
        // The detach can wait for the page, and the human may have taken it or paused the agent meanwhile.
        const d = gate(space.ctl, agentKey);
        if (!d.run) {
          agentClosingTabs.delete(tabId);
          throw d.wait ? new OvertakeError(ErrorCode.USER_IN_CONTROL, 'The human paused the agent, so the tab stays open.') : new OvertakeError(d.code, d.message);
        }
        await removals.request(tabId, (tab) => chrome.tabs.remove(tab));
        return { closed: true };
      }, { tabId });
    }

    case 'tabs.activate': {
      const { space, tabId } = managedTab(agentKey, args.tabId);
      return gated(space, agentKey, 'switching tab', async () => {
        await chrome.tabs.update(tabId, { active: true });
        return { active: true };
      }, { tabId });
    }

    case 'tabs.navigate': {
      // Fallback for tabs the debugger cannot drive: Chrome's own error and warning pages (for
      // example the certificate interstitial) refuse CDP, including Page.navigate.
      const { space, tabId } = managedTab(agentKey, args.tabId);
      const url = args.url;
      if (typeof url !== 'string' || !/^https?:\/\//i.test(url)) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'tabs.navigate only accepts http(s) URLs.');
      return gated(space, agentKey, 'navigating', async () => {
        await chrome.tabs.update(tabId, { url });
        return { navigating: true };
      }, { tabId });
    }

    case 'tabs.adopt': {
      if (typeof args.tabId !== 'number') throw new OvertakeError(ErrorCode.BAD_REQUEST, 'tabId must be a number.');
      const tabId = args.tabId;
      const space = spaceOfTab(tabId);
      if (!space) throw notInSpace(tabId);
      requireOwner(space, agentKey);
      return gated(space, agentKey, 'adopting a tab', async () => {
        space.tabs.get(tabId)!.managed = true;
        broadcastState(tabId, overlayStateFor(space, tabId)); // from here on shielded, with the dock
        persist();
        pushUi();
        const tab = await chrome.tabs.get(tabId).catch(() => null);
        const local = dbg.localUrl(tabId) ?? [tab?.pendingUrl, tab?.url].find(isOffLimits);
        return {
          adopted: true, openedBy: space.tabs.get(tabId)!.openedBy,
          ...(local ? { note: localError(tabId, local).message } : {}),
        };
      });
    }

    case 'cdp': {
      const { space, tabId } = managedTab(agentKey, args.tabId);
      const method = args.method as string;
      const params = (args.params as Record<string, unknown> | undefined) || {};
      const sessionId = typeof args.sessionId === 'string' ? args.sessionId : undefined;
      const policy = checkCdpMethod(method, params);
      const deadlineMs = typeof args.deadlineMs === 'number' ? Math.min(Math.max(args.deadlineMs, 1000), 300_000) : undefined;
      if (IMMEDIATE.has(method) && !policy.scoped) {
        // Unblocking commands bypass the FIFO (they resolve work the queue head may be
        // waiting on, e.g. a paused fetch or breakpoint) but are still ownership-gated.
        const d = gate(space.ctl, agentKey);
        if (!d.run && !d.wait) throw new OvertakeError(d.code, d.message);
        if (!d.run && !letsGo(method, params)) await untilResumed(agentKey, tabId, method, runKey);
        takeLocalNotice(tabId);
        const dialog = method === 'Page.handleJavaScriptDialog' ? await openDialog(tabId) : undefined;
        if (dialog?.lost) throw new OvertakeError(ErrorCode.DIALOG_OPEN, dialogOpenText(dialog), { dialog });
        await dbg.ensureAttached(tabId);
        await dbg.knowWorlds(tabId, method, params, sessionId);
        const still = gate(space.ctl, agentKey);
        if (!still.run && !still.wait) throw new OvertakeError(still.code, still.message);
        return dbg.sendForAgent(tabId, method, params, sessionId).catch((e) => {
          // Chrome says none is open: no command is refused for one any longer. After another
          // error (a bad parameter) it still is.
          if (method === 'Page.handleJavaScriptDialog' && !sessionId && /No dialog is showing/i.test(e instanceof Error ? e.message : String(e))) openDialogs.delete(tabId);
          throw e;
        });
      }
      return gated(space, agentKey, method, async (_deadlineAt, deadline) => {
        takeLocalNotice(tabId);
        // Checked against the tab's URL at send time, after any queued navigation ran.
        const sent = policy.scoped ? checkCdpScope(method, params, (await chrome.tabs.get(tabId)).url) : params;
        if (policy.input) {
          deadline.shapeValue(() => ({}));
          await runInputBurst(space, agentKey, tabId, gestureSteps({ method: method as InputStep['method'], params, sessionId }), deadline);
          return {};
        }
        await dbg.ensureAttached(tabId);
        await dbg.knowWorlds(tabId, method, sent, sessionId);
        const ifHumanHasPage = () => {
          if (!humanHasPage(space)) return;
          const d = gate(space.ctl, agentKey);
          throw d.run || d.wait ? new OvertakeError(ErrorCode.USER_IN_CONTROL, 'The human has control of this space.') : new OvertakeError(d.code, d.message);
        };
        // They may have got it while the debugger attached: what is lifted then (freeTabs,
        // liftEmulation) would not cover this command.
        ifHumanHasPage();
        if (!sessionId && emulates(method)) emulatedTabs.add(tabId);
        noteOverride(tabId, sessionId, method);
        if (!sessionId && method === 'Page.captureScreenshot') return captureTab(space, agentKey, tabId, sent, deadline);
        // Before the tab's own: a frame that starts meanwhile gets no patterns.
        if (!sessionId && method === 'Fetch.disable') await liftFrameInterception(tabId);
        const leaves = !sessionId && LEAVE_PAGE.has(method);
        const leaving = Symbol();
        if (leaves) leavingNow.set(leaving, tabId);
        const result = withoutLocalTitles(method, await dbg.sendForAgent(tabId, method, sent, sessionId).finally(() => {
          if (!leaves) return;
          // Chrome answers a reload or a step in the history at once, whatever the page still does:
          // such a one counts as in flight until the page answers.
          const begun = method === 'Page.navigate' ? Promise.resolve() : dbg.sendOwn(tabId, 'Runtime.evaluate', { expression: '0' });
          void begun.catch(() => {}).then(() => leavingNow.delete(leaving));
        }));
        if (LEAVE_PAGE.has(method) && humanTookPage(space)) ifHumanHasPage(); // that stopped it, if it had not come up yet
        if (!sessionId && method === 'Fetch.enable') framePatterns.set(tabId, (sent as { patterns?: unknown }).patterns ?? [{ urlPattern: '*' }]);
        return result;
      }, {
        tabId,
        needsPage: true,
        leavesPage: !sessionId && LEAVE_PAGE.has(method),
        setting: isSetting(method, sessionId),
        pausedTimeoutMs: typeof args.pausedTimeoutMs === 'number' ? args.pausedTimeoutMs : undefined,
        deadlineMs,
      });
    }

    case 'input.batch': {
      const { space, tabId } = managedTab(agentKey, args.tabId);
      const given = args.steps as InputStep[];
      const checkCount = (n: InputStep[]) => { if (!Array.isArray(n) || n.length === 0 || n.length > 2000) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'steps must be a non-empty array (max 2000).'); };
      checkCount(given);
      for (const st of given) {
        const pol = checkCdpMethod(st?.method, st?.params ?? {});
        if (!pol.input) throw new OvertakeError(ErrorCode.BAD_REQUEST, `${st.method} is not an input method.`);
        if (st.focus !== undefined) {
          const f = st.focus;
          const ok = !!f && typeof f === 'object' && Number.isSafeInteger(f.backendNodeId) && Number.isSafeInteger(f.focusedNodeId) && (f.sessionId === undefined || typeof f.sessionId === 'string')
            && (HELD_FOCUS_STATES as readonly string[]).includes(f.state) && (st.method === 'Input.insertText' || st.method === 'Input.dispatchKeyEvent');
          if (!ok) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'focus checks go on key or text steps, with a backendNodeId, a focus state and a focusedNodeId.');
        }
        if (st.typing !== undefined && !((TYPING_KINDS as readonly string[]).includes(st.typing) && (st.method === 'Input.insertText' || (st.method === 'Input.dispatchKeyEvent' && st.params?.type !== 'keyUp')))) {
          throw new OvertakeError(ErrorCode.BAD_REQUEST, 'typing marks go on steps that press a key or insert text.');
        }
        if (st.drag !== undefined) {
          const ok = (st.drag === 'pointer' && st.method === 'Input.dispatchMouseEvent') || (st.drag === 'native' && st.method === 'Input.dispatchDragEvent');
          if (!ok || st.sessionId) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'drag steps are mouse events (pointer) or drag events (native) in the top frame.');
        }
      }
      const steps = given.flatMap(gestureSteps);
      checkCount(steps);
      const label = typeof args.label === 'string' ? args.label.slice(0, 80) : undefined;
      const loaderId = typeof args.loaderId === 'string' ? args.loaderId : undefined;
      return gated(space, agentKey, label || 'input', (_deadlineAt, deadline) => {
        takeLocalNotice(tabId);
        return runInputBurst(space, agentKey, tabId, steps, deadline, label, loaderId);
      }, { tabId, needsPage: true });
    }

    case 'record.state': {
      const { space, tabId } = managedTab(agentKey, args.tabId);
      refuseWhileOnPhone(space);
      const mode = args.mode === 'live' || args.mode === 'clean' ? args.mode : null;
      if (mode) recordings.set(tabId, { mode, startedAt: typeof args.startedAt === 'number' ? args.startedAt : undefined });
      else endRecording(tabId);
      pushOverlay(space);
      updateBadge();
      pushUi();
      // The recording's first frame is the page as last painted: answer once the page has painted
      // without the dock and effects, or they are in that frame. Sent like the broadcast above
      // (frames looked up first), so an older state still on its way does not arrive after it.
      if (mode) await sendAllFramesAcked(tabId, { type: 'overtake:state', state: overlayStateFor(space, tabId), paint: true });
      return { recording: mode };
    }

    case 'panel.report': {
      const { tabId } = managedTab(agentKey, args.tabId);
      panelHub.setData(tabId, { report: args.report, recording: args.recording });
      return { shown: true };
    }

    case 'screenshot': {
      const { space, tabId } = managedTab(agentKey, args.tabId);
      const params = (args.params as Record<string, unknown> | undefined) || {};
      const includeOverlay = args.includeOverlay === true;
      // Above 1 at a browser zoom below 100%, where the page's pixels are smaller than CSS pixels.
      const rescale = typeof args.rescale === 'number' && args.rescale > 0 && args.rescale <= 4 && Math.abs(args.rescale - 1) > 0.001 ? args.rescale : undefined;
      const sz = args.size as { width?: unknown; height?: unknown } | undefined;
      const size: Size | undefined = sz && Number.isSafeInteger(sz.width) && Number.isSafeInteger(sz.height) && (sz.width as number) > 0 && (sz.height as number) > 0
        ? { width: sz.width as number, height: sz.height as number } : undefined;
      const mark = readMark(args.mark);
      return gated(space, agentKey, 'screenshot', async (_deadlineAt, deadline) => {
        takeLocalNotice(tabId);
        await dbg.ensureAttached(tabId);
        const hide = !includeOverlay && shieldActive(space.ctl);
        if (hide) await sendTopAcked(tabId, { type: 'overtake:hidden', hidden: true });
        let shot: { data: string };
        try {
          shot = await captureTab<{ data: string }>(space, agentKey, tabId, params, deadline);
        } finally {
          if (hide) sendTop(tabId, { type: 'overtake:hidden', hidden: false });
        }
        const format = typeof params.format === 'string' ? params.format : 'png';
        const quality = typeof params.quality === 'number' ? params.quality : undefined;
        const data = rescale ? await scaleImage(shot.data, rescale, format, quality, size).catch(() => null) : shot.data;
        if (!data) return shot;
        // The marked picture is a second one: the picture as captured stays as it is.
        const marked = mark && await scaleImage(data, 1, format, quality, undefined, mark).catch(() => null);
        return { data, ...(rescale ? { rescaled: true } : {}), ...(marked ? { marked } : {}) };
      }, { tabId, needsPage: true });
    }
  }
  throw new OvertakeError(ErrorCode.BAD_REQUEST, `Unsupported operation ${op}`);
}

async function renameSpace(s: Space, name: string) {
  const clean = name.trim().slice(0, 80);
  if (!clean) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'Name must not be empty.');
  if ([...spaces.values()].some((o) => o !== s && o.name === clean)) throw new OvertakeError(ErrorCode.SPACE_NAME_IN_USE, `A Space named "${clean}" already exists.`);
  s.name = clean;
  if (s.groupId !== null) await chrome.tabGroups.update(s.groupId, { title: (s.createdBy === 'agent' ? '✦ ' : '') + clean }).catch(() => {});
  persist();
  pushOverlay(s);
  pushUi();
  return summary(s);
}

// ---------------------------------------------------------------------------
// Human operations (dock, popup, overview, keyboard command)

type HumanAction = 'takeover' | 'giveback' | 'pause' | 'resume' | 'stop' | 'close' | 'rename' | 'assign' | 'switch' | 'create' | 'dismissError' | 'restore' | 'forget';

async function handleHuman(action: HumanAction, spaceId: number | undefined, extra: Record<string, unknown> = {}): Promise<unknown> {
  if (action === 'create') {
    const s = await createSpace(String(extra.name || `Space ${nextSpaceId}`), 'user', null, typeof extra.url === 'string' ? extra.url : NEW_TAB);
    return summary(s);
  }
  if (action === 'restore') return summary(await reopen(Number(spaceId)));
  if (action === 'forget') {
    if (!dormant.delete(Number(spaceId))) throw new OvertakeError(ErrorCode.SPACE_NOT_FOUND, `No saved Space ${spaceId}.`);
    persist();
    pushUi();
    return { forgotten: true };
  }
  const s = getSpace(spaceId);
  switch (action) {
    case 'takeover': {
      await remote.endSpace(s.id, 'takeover'); // in a handoff the person has the page already: this is them, at the computer
      const r = applyControl(s, { type: 'HUMAN_TAKEOVER' });
      if (!r.ok) throw new OvertakeError(r.code, r.message);
      executorFor(s).cancelQueued(ErrorCode.USER_IN_CONTROL, 'The human took over this space.');
      await releaseInterception(s);
      await liftEmulation(s);
      return summary(s);
    }
    case 'giveback': {
      if (remote.active(s.id) && transition(s.ctl, { type: 'HUMAN_GIVE_BACK' }).ok) {
        // First the phone's debugger session goes, so the agent starts with one of its own.
        const { control, userReason } = s.ctl;
        await remote.endSpace(s.id, 'given-back');
        if (s.ctl.control !== control || s.ctl.userReason !== userReason) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'The control of this Space changed meanwhile.');
      }
      const r = applyControl(s, { type: 'HUMAN_GIVE_BACK' });
      if (!r.ok) throw new OvertakeError(r.code, r.message);
      return summary(s);
    }
    case 'pause': {
      const r = applyControl(s, { type: 'HUMAN_PAUSE' });
      if (!r.ok) throw new OvertakeError(r.code, r.message);
      return summary(s);
    }
    case 'resume': {
      const r = applyControl(s, { type: 'HUMAN_RESUME' });
      if (!r.ok) throw new OvertakeError(r.code, r.message);
      return summary(s);
    }
    case 'stop': {
      await stopAgent(s);
      return summary(s);
    }
    case 'close': {
      const r = await closeSpace(s, 'human', `Space ${s.id} was closed by the user.`);
      if (r.gone) return { closed: true };
      throw new OvertakeError(ErrorCode.TIMEOUT, 'The window is still open: the browser may be asking a question in it. Answer it there, or close the window yourself. The agent was stopped.');
    }
    case 'rename':
      return renameSpace(s, String(extra.name ?? ''));
    case 'assign': {
      if (updateReserved()) throw new OvertakeError(ErrorCode.UNSUPPORTED, 'Overtake is installing an update. Try again in a few seconds.');
      await remote.endSpace(s.id, 'left');
      const agentKey = String(extra.agentKey ?? '');
      if (!agents.get(agentKey)?.connected) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'That agent is not connected.');
      const r = applyControl(s, { type: 'HUMAN_ASSIGN', agent: agentKey });
      if (!r.ok) throw new OvertakeError(r.code, r.message);
      for (const t of s.tabs.values()) t.managed = true; // the human handed the whole space over
      pushOverlay(s); // with the shield and the dock now also on tabs that were the person's
      persist();
      pushUi();
      return summary(s);
    }
    case 'switch': {
      if (s.windowId !== null) await chrome.windows.update(s.windowId, { focused: true });
      return { switched: true };
    }
    case 'dismissError': {
      s.error = null;
      persist();
      pushOverlay(s);
      pushUi();
      return summary(s);
    }
  }
}

/** What the dock in a page can ask for; the rest is on the extension's own pages. */
const DOCK_ACTIONS = new Set(['takeover', 'giveback', 'pause', 'resume', 'stop', 'dismissError']);
const EXTENSION_ORIGIN = `chrome-extension://${chrome.runtime.id}/`;

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg.type !== 'string' || !msg.type.startsWith('overtake:')) return false;
  // Extension pages (overview/popup) have our origin even when opened in a tab;
  // content scripts report the web page's URL and never our origin.
  const fromExtensionPage = sender.id === chrome.runtime.id && typeof sender.url === 'string' && sender.url.startsWith(EXTENSION_ORIGIN);
  const tabId = sender.tab?.id;
  if (msg.type === 'overtake:dock') {
    // Content scripts cannot read trusted storage. Relay this one preference only;
    // no caller-supplied storage key or object is ever forwarded to storage.
    if (sender.id !== chrome.runtime.id || !fromExtensionPage && (tabId === undefined || sender.frameId !== 0)) return false;
    const key = 'overtake.dockPos';
    const position = (value: unknown) => {
      const p = value as { x?: unknown; y?: unknown; stash?: unknown } | null;
      if (!p || typeof p.x !== 'number' || !Number.isFinite(p.x) || typeof p.y !== 'number' || !Number.isFinite(p.y)) return null;
      const stash = p.stash ?? null;
      if (stash !== null && stash !== 'left' && stash !== 'right') return null;
      return { x: Math.round(Math.max(0, Math.min(100_000, p.x))), y: Math.round(Math.max(0, Math.min(100_000, p.y))), stash };
    };
    if (msg.action === 'get') {
      void chrome.storage.local.get(key).then(v => sendResponse(position(v[key]))).catch(() => sendResponse(null));
      return true;
    }
    if (msg.action === 'set') {
      const p = position(msg.position);
      if (!p) { sendResponse({ ok: false }); return false; }
      void chrome.storage.local.set({ [key]: p }).then(() => sendResponse({ ok: true })).catch(() => sendResponse({ ok: false }));
      return true;
    }
    return false;
  }
  if (msg.type === 'overtake:click-disturbed' && sender.id === chrome.runtime.id && tabId !== undefined && !fromExtensionPage) {
    clickDisturbedAt.set(tabId, Date.now());
    return false;
  }
  if (msg.type === 'overtake:document-id' && sender.id === chrome.runtime.id && tabId !== undefined && !fromExtensionPage && sender.documentLifecycle === 'active') {
    sendResponse(sender.documentId);
    return false;
  }
  if (msg.type === 'overtake:hello') {
    sendResponse(overlayStateFor(tabId !== undefined && !fromExtensionPage ? spaceOfTab(tabId) : undefined, tabId));
    return false;
  }
  if (msg.type === 'overtake:panel:open') {
    // Must run within the user's click: open synchronously from this handler.
    const target = !fromExtensionPage && tabId !== undefined ? { tabId } : typeof msg.windowId === 'number' ? { windowId: msg.windowId } : null;
    if (target) chrome.sidePanel.open(target).then(() => sendResponse({ ok: true }), (e) => sendResponse({ ok: false, error: String(e?.message ?? e) }));
    return !!target;
  }
  if (msg.type === 'overtake:ui:get') {
    if (!fromExtensionPage) return false; // it names every Space and agent
    sendResponse(uiSnapshot());
    return false;
  }
  if (msg.type === 'overtake:updates') {
    // The overview page only: not the content scripts, which live in the agents' pages.
    if (!fromExtensionPage || new URL(sender.url!).pathname !== '/overview.html') return false;
    void askUpdater(msg.request).then((r) => sendResponse({ ...r, update: updateState }));
    return true;
  }
  if (msg.type === 'overtake:remote') {
    // The overview page only, as above.
    if (!fromExtensionPage || new URL(sender.url!).pathname !== '/overview.html') return false;
    void remoteSwitch.request(msg.request).then(() => sendResponse({ ok: true, remote: remoteSwitch.state() }), (e) => sendResponse({ ok: false, message: String((e as Error)?.message ?? e) }));
    return true;
  }
  if (msg.type === 'overtake:newtab') {
    if (!fromExtensionPage || tabId === undefined || new URL(sender.url!).pathname !== '/newtab.html') return false;
    void ready.then(() => answerNewTab(msg.action, tabId)).then(sendResponse, () => sendResponse(null));
    return true;
  }
  if (msg.type === 'overtake:human') {
    // Content scripts may only act on the space of their own tab; extension pages on any.
    let spaceId: number | undefined = msg.spaceId;
    if (!fromExtensionPage) {
      if (tabId === undefined || !DOCK_ACTIONS.has(msg.action)) return false;
      spaceId = spaceOfTab(tabId)?.id;
      if (spaceId === undefined) return false;
    }
    void ready.then(() => handleHuman(msg.action, spaceId, msg.extra || {})).then(async (result) => {
      await saving; sendResponse({ ok: true, result });
    }).catch((e) => sendResponse({ ok: false, error: toWireError(e) }));
    return true;
  }
  return false;
});

chrome.commands.onCommand.addListener(async (command, tab) => {
  if (command === 'open-panel') {
    if (tab?.windowId !== undefined) await chrome.sidePanel.open({ windowId: tab.windowId }).catch(() => {});
    return;
  }
  if (command === 'open-overview') {
    await openOverview();
    return;
  }
  if (command === 'toggle-control') {
    const active = tab?.id !== undefined ? tab : (await chrome.tabs.query({ active: true, lastFocusedWindow: true }))[0];
    const s = active?.id !== undefined ? spaceOfTab(active.id) : undefined;
    if (!s) return;
    if (shieldActive(s.ctl)) await handleHuman('takeover', s.id).catch(() => {});
    else await handleHuman('giveback', s.id).catch(() => {});
  }
});

// ---------------------------------------------------------------------------
// Overview previews (only while an overview page is open)

const previews = new Map<number, { dataUrl: string; at: number }>();
let previewLoop: ReturnType<typeof setInterval> | null = null;
const overviewPorts = new Set<chrome.runtime.Port>();

async function capturePreview(s: Space): Promise<void> {
  if (s.windowId === null) return;
  // A copy of what the window shows, not CDP's Page.captureScreenshot: while Chrome captures a
  // page through CDP it changes how the page takes input (with an emulated device, coordinates
  // are divided by its pixel ratio, so an agent click lands elsewhere) and at the end it puts
  // back the device emulation it started with, undoing a reset made meanwhile. This copy runs
  // beside agent commands without touching the page. When Chrome refuses the copy, the card keeps
  // its last preview.
  // The first copy of a window can take seconds (seen on a fresh macOS machine): it is kept and
  // shown whenever it comes, while the loop goes on after 2.5 s.
  const copy = chrome.tabs.captureVisibleTab(s.windowId, { format: 'jpeg', quality: 62 }).then((dataUrl) => {
    if (!dataUrl) return false;
    previews.set(s.id, { dataUrl, at: Date.now() });
    postPreviews();
    return true;
  }, () => false);
  const copied = await Promise.race([copy, new Promise<false>((res) => setTimeout(() => res(false), 2500))]);
  if (copied || previews.has(s.id)) return;
  // No copy and no preview yet: a window Chrome has never drawn gives no copy at all (seen under
  // openbox for a Space opened behind another window). Take one CDP capture for its first
  // preview, between the Space's commands, so it never runs beside an agent action.
  const active = [...s.tabs.keys()].find((id) => tabInfo.get(id)?.active) ?? [...s.tabs.keys()][0];
  if (active === undefined) return;
  // A tab the agent manages is attached for its commands anyway, so a Space the agent has not
  // acted in yet is attached here, as its first command would. A user's tab never is.
  if (!dbg.isAttached(active) && !(s.ctl.owner && s.tabs.get(active)?.managed)) return;
  const shot = await executorFor(s).exclusive(() => Promise.race([
    dbg.ensureAttached(active).then(() => dbg.send<{ data: string }>(active, 'Page.captureScreenshot', { format: 'jpeg', quality: 62 })).catch(() => null),
    new Promise<null>((res) => setTimeout(() => res(null), 2500)),
  ]));
  if (shot?.data && !previews.has(s.id)) {
    previews.set(s.id, { dataUrl: 'data:image/jpeg;base64,' + shot.data, at: Date.now() });
    postPreviews();
  }
}

function postPreviews() {
  const msg = { type: 'overtake:previews', previews: Object.fromEntries([...previews].map(([k, v]) => [k, v])) };
  for (const p of overviewPorts) {
    try {
      p.postMessage(msg);
    } catch {
      overviewPorts.delete(p);
    }
  }
}

function startPreviews() {
  if (previewLoop) return;
  let ticking = false;
  const tick = async () => {
    if (ticking) return;
    ticking = true;
    try {
      await capturePreviews();
    } finally {
      ticking = false;
    }
  };
  const capturePreviews = async () => {
    // Chrome allows two window copies a second per extension.
    for (const s of spaces.values()) {
      await capturePreview(s);
      await new Promise((r) => setTimeout(r, 500));
    }
  };
  void tick();
  previewLoop = setInterval(tick, 2500);
}

chrome.runtime.onConnect.addListener((port) => {
  if (!port.sender?.url?.startsWith(EXTENSION_ORIGIN)) {
    port.disconnect();
    return;
  }
  if (port.name === 'overtake-panel') {
    panelHub.connect(port, activeTabOf);
    return;
  }
  if (port.name === 'overtake-ui' || port.name === 'overtake-overview') {
    uiPorts.add(port);
    port.postMessage(uiSnapshot());
    if (port.name === 'overtake-overview') {
      overviewPorts.add(port);
      startPreviews();
    }
    port.onDisconnect.addListener(() => {
      uiPorts.delete(port);
      overviewPorts.delete(port);
      if (!overviewPorts.size && previewLoop) {
        clearInterval(previewLoop);
        previewLoop = null;
      }
    });
  }
});

// ---------------------------------------------------------------------------
// Broker link (native messaging)

let brokerPort: chrome.runtime.Port | null = null;
let brokerBackoff = 1000;
let updateState: UpdateState | null = null;
// Set while the broker switches to an update (it asked 'idle?' with reserve): no Space is
// handed to an agent until the switch ends, so the reload cannot interrupt one.
let updateReservedUntil = 0;
const updateReserved = () => Date.now() < updateReservedUntil;
// Loaded from ~/.overtake/extension, the folder the updater replaces (it holds release.json),
// or from a development build. Checked once: the folder does not change under a running worker.
let extensionLayoutCheck: Promise<'release' | 'dev'> | null = null;
function extensionLayout(): Promise<'release' | 'dev'> {
  try {
    extensionLayoutCheck ??= fetch(chrome.runtime.getURL('release.json'))
      .then((r) => (r.ok ? 'release' as const : 'dev' as const), () => 'dev' as const);
  } catch {
    extensionLayoutCheck = Promise.resolve('dev');
  }
  return extensionLayoutCheck;
}
// GNOME focus guard (see bridge/focus-guard.ts): the broker says whether it applies.
let focusGuard = false;
let nextQuietId = 1;
const quietWaiters = new Map<number, () => void>();
const updateWaiters = new Map<number, (r: { ok: boolean; message?: string }) => void>();
let nextUpdateRequest = 1;

/** Passes what the user asked for in the overview on to the broker's updater. */
function askUpdater(request: UpdateRequest): Promise<{ ok: boolean; message?: string }> {
  if (!brokerPort || !updateState?.controls) return Promise.resolve({ ok: false, message: 'The local bridge is not connected.' });
  return new Promise((resolve) => {
    const id = nextUpdateRequest++;
    const done = (r: { ok: boolean; message?: string }) => {
      clearTimeout(timer);
      updateWaiters.delete(id);
      resolve(r);
    };
    // Above the wait for the update lock (40 s).
    const timer = setTimeout(() => done({ ok: false, message: 'The local bridge did not answer.' }), 45_000);
    updateWaiters.set(id, done);
    brokerSend({ t: 'updates', id, request });
  });
}

/** Before opening a window that must not take the focus: on GNOME, the broker holds
 *  focus-new-windows at 'strict' for a moment. Elsewhere, or if it does not answer, this
 *  returns at once and the window opens as before. */
async function quietNewWindow() {
  if (!focusGuard || !brokerPort) return;
  const id = nextQuietId++;
  await new Promise<void>((resolve) => {
    const wait = 1500;
    const timer = setTimeout(done, wait);
    function done() {
      clearTimeout(timer);
      quietWaiters.delete(id);
      resolve();
    }
    quietWaiters.set(id, done);
    brokerSend({ t: 'quiet', id, ms: 1000, expires: Date.now() + wait - 100 });
  });
}

function brokerSend(msg: ExtensionToBroker) {
  try {
    brokerPort?.postMessage(msg);
  } catch {
    /* port died; onDisconnect handles it */
  }
}

function connectBroker() {
  if (brokerPort) return;
  let port: chrome.runtime.Port;
  try {
    port = chrome.runtime.connectNative(NATIVE_HOST_NAME);
  } catch {
    scheduleReconnect();
    return;
  }
  brokerPort = port;
  port.onMessage.addListener((msg: BrokerToExtension) => {
    brokerBackoff = 1000;
    if (msg.t === 'ping') brokerSend({ t: 'pong', n: msg.n });
    else if (msg.t === 'features') {
      focusGuard = msg.focusGuard === true;
      void ready.then(() => remoteSwitch.connected(msg.remote === true));
    } else if (msg.t === 'remote') void ready.then(() => remote.on(msg.sid, msg.op));
    else if (msg.t === 'remotePaired') void remoteSwitch.paired(msg.device);
    else if (msg.t === 'remotePairingOver') remoteSwitch.pairingOver(msg.reason);
    else if (msg.t === 'remoteStatus') remoteSwitch.status(msg);
    else if (msg.t === 'quietDone') quietWaiters.get(msg.id)?.();
    else if (msg.t === 'updatesDone') updateWaiters.get(msg.id)?.({ ok: msg.ok === true, message: msg.message });
    else if (msg.t === 'update') {
      updateState = msg.state;
      pushUi();
    } else if (msg.t === 'idle?') brokerSend({ t: 'idle', id: msg.id, idle: !remote.size && ![...spaces.values()].some((s) => agentHolds(s.ctl)) });
    else if (msg.t === 'prepare') void prepareForReload().then((r) => brokerSend({ t: 'prepared', id: msg.id, ...r }));
    else if (msg.t === 'unreserve') updateReservedUntil = 0;
    else if (msg.t === 'reload') void reloadForBroker(msg.reason);
    else if (msg.t === 'agent') onAgent(msg.agentKey, msg.agentName, msg.connected, msg.reconnectProof);
    else if (msg.t === 'req') {
      void (reopening.get(msg.agentKey) ?? Promise.resolve()).then(() => handleRequest(msg.agentKey, msg.op, msg.args || {})).then(async (result) => {
        await saving; brokerSend({ t: 'res', id: msg.id, ok: true, result });
      }).catch((e) => brokerSend({ t: 'res', id: msg.id, ok: false, error: toWireError(e) }));
    }
  });
  port.onDisconnect.addListener(() => {
    void chrome.runtime.lastError;
    brokerPort = null;
    focusGuard = false;
    remoteSwitch.connected(false);
    void remote.endAll('left');
    for (const done of [...quietWaiters.values()]) done();
    for (const done of [...updateWaiters.values()]) done({ ok: false, message: 'The local bridge went away.' });
    for (const [key, a] of agents) if (a.connected) onAgent(key, a.name, false);
    pushUi();
    scheduleReconnect();
  });
  void extensionLayout().then((layout) => {
    if (brokerPort === port) brokerSend({ t: 'ready', extensionVersion: chrome.runtime.getManifest().version, protocol: PROTOCOL_VERSION, layout });
  });
  pushUi();
}

/** Before the broker switches files: agree only with no Space held by an agent and a freshly
 *  saved Space checkpoint, and from then on hand no Space to an agent until the switch ends. */
async function prepareForReload(): Promise<{ ok: boolean; reason?: string }> {
  if ([...spaces.values()].some((s) => agentHolds(s.ctl))) return { ok: false, reason: 'an agent holds a Space' };
  if (remote.size) return { ok: false, reason: 'the person is using a Space from their phone' };
  updateReservedUntil = Date.now() + 30_000;
  lastCheckpoint = ''; // write the checkpoint now, even if it looks unchanged
  persist();
  try {
    await saving;
  } catch {
    updateReservedUntil = 0;
    return { ok: false, reason: 'the Space checkpoint could not be saved' };
  }
  // Reserved since before the write: nothing could have been handed over meanwhile.
  return { ok: true };
}

/** The broker switched to a new release (or back): load its files. Only with a current Space
 *  checkpoint (the reloaded worker adopts the windows from it, released) and no Space held by
 *  an agent; otherwise the broker hears why and puts its version back. */
async function reloadForBroker(reason: string) {
  const decline = (why: string) => {
    updateReservedUntil = 0;
    brokerSend({ t: 'reloadDeclined', reason: why });
  };
  if ([...spaces.values()].some((s) => agentHolds(s.ctl))) return decline('an agent holds a Space');
  if (remote.size) return decline('the person is using a Space from their phone');
  lastCheckpoint = ''; // write the checkpoint now, even if it looks unchanged
  persist();
  try {
    await saving;
  } catch {
    return decline('the Space checkpoint could not be saved');
  }
  console.info('Overtake: reloading for', reason);
  chrome.runtime.reload();
}

function scheduleReconnect() {
  setTimeout(connectBroker, brokerBackoff);
  brokerBackoff = Math.min(brokerBackoff * 2, 30_000);
}

function onAgent(agentKey: string, name: string, connected: boolean, reconnectProof?: string) {
  agents.set(agentKey, { name, connected, reconnectProof: connected ? reconnectProof : agents.get(agentKey)?.reconnectProof });
  if (connected && reconnectProof) reopenFor(agentKey, reconnectProof);
  for (const s of spaces.values()) {
    if (s.ctl.owner !== agentKey) continue;
    if (connected && s.reclaim && !mayReclaim(s.reclaim, agentKey, reconnectProof)) continue;
    if (!connected) {
      applyControl(s, { type: 'AGENT_DISCONNECTED', agent: agentKey });
      executors.get(s.id)?.cancelQueued(ErrorCode.USER_IN_CONTROL, 'The owning agent disconnected.');
      void releaseInterception(s).then(() => liftEmulation(s));
    } else {
      applyControl(s, { type: 'AGENT_RECONNECTED', agent: agentKey });
    }
  }
  if (!connected) {
    // Forget disconnected agents that own nothing, to keep the roster small.
    if (![...spaces.values()].some((s) => s.ctl.owner === agentKey)) agents.delete(agentKey);
  }
  pushUi();
}

chrome.alarms.create('overtake-keepalive', { periodInMinutes: 0.5 });
chrome.alarms.onAlarm.addListener((a) => {
  if (a.name === 'overtake-keepalive') {
    if (!brokerPort) void ready.then(connectBroker);
    else brokerSend({ t: 'pong', n: Date.now() });
  }
});

chrome.action.onClicked.addListener(() => {
  void openOverview();
});

/** The person's window: the last focused normal one that is not a Space. */
async function homeWindow(): Promise<number | undefined> {
  const last = await chrome.windows.getLastFocused({ windowTypes: ['normal'] }).catch(() => undefined);
  const others = await chrome.windows.getAll({ windowTypes: ['normal'] }).catch(() => [] as chrome.windows.Window[]);
  // Asked from inside a Space, that is the last focused one.
  return [last, others.find((w) => w.id === lastOwnWindow), ...others].find((w) => w?.id !== undefined && !w.incognito && !spaceOfWindow(w.id))?.id;
}

/** Show the overview, never inside a Space window: a tab opened there would count as the
 *  user's and keep the agent from closing its Space. An open overview outside Spaces is
 *  focused; otherwise it opens in the last focused normal window that is not a Space, or in
 *  a new window when every window is a Space. */
async function openOverview() {
  const url = chrome.runtime.getURL('overview.html');
  const open = (await chrome.tabs.query({ url }).catch(() => [])).find((t) => t.id !== undefined && !spaceOfWindow(t.windowId));
  if (open?.id !== undefined) {
    await chrome.tabs.update(open.id, { active: true }).catch(() => {});
    await chrome.windows.update(open.windowId, { focused: true }).catch(() => {});
    return;
  }
  const home = await homeWindow();
  if (home !== undefined) {
    await chrome.tabs.create({ windowId: home, url, active: true });
    await chrome.windows.update(home, { focused: true }).catch(() => {});
  } else {
    await chrome.windows.create({ url, focused: true });
  }
}

// ---------------------------------------------------------------------------
// Boot

// restore() never rejects: a bad checkpoint must not keep the agent bridge down.
const ready = restore().catch((e) => console.error('Space recovery failed', e));
void ready.then(() => handoffNotices.sweep());
void ready.then(() => {
  connectBroker();
  updateBadge();
});

// Wire protocol shared by the MCP server, the broker (native messaging host)
// and the extension service worker. Kept free of runtime dependencies so it can
// be bundled into the extension and imported directly by Node (type stripping).

import type { HeldFocusState } from './focus.ts';

export const PROTOCOL_VERSION = 2;
/** Usually the broker also accepts the protocol of the release before (PROTOCOL_VERSION - 1), so
 *  an MCP server started before an update keeps working with the updated broker until its agent
 *  session restarts. Protocol 2 does not: servers of 0.2.0 and earlier speak protocol 1 and lack
 *  the browser_run sandbox and the host path rules of this release, so the broker refuses them
 *  and they ask for an agent restart. The next protocol goes back to PROTOCOL_VERSION - 1. */
export const MIN_PROTOCOL_VERSION = 2;
/** `min`: the lowest protocol to accept at all. An installed broker takes it from its release's
 *  manifest.json (protocol.min), so a release can drop the previous protocol, say for a
 *  security fix, by raising it. */
export function protocolSupported(p: unknown, current = PROTOCOL_VERSION, min = MIN_PROTOCOL_VERSION): boolean {
  return typeof p === 'number' && Number.isInteger(p) && p >= 1 && p >= min && (p === current || p === current - 1);
}
export const NATIVE_HOST_NAME = 'dev.overtake.broker';

/** Stable error codes. Every refusal carries one; nothing fails silently. */
export const ErrorCode = {
  BAD_REQUEST: 'BAD_REQUEST',
  UNAUTHORIZED: 'UNAUTHORIZED',
  EXTENSION_NOT_CONNECTED: 'EXTENSION_NOT_CONNECTED',
  SPACE_NOT_FOUND: 'SPACE_NOT_FOUND',
  TAB_NOT_FOUND: 'TAB_NOT_FOUND',
  TAB_NOT_IN_SPACE: 'TAB_NOT_IN_SPACE',
  TAB_NOT_MANAGED: 'TAB_NOT_MANAGED',
  TAB_PROTECTED: 'TAB_PROTECTED',
  SPACE_NAME_IN_USE: 'SPACE_NAME_IN_USE',
  NOT_OWNER: 'NOT_OWNER',
  USER_IN_CONTROL: 'USER_IN_CONTROL',
  AGENT_PAUSED_TIMEOUT: 'AGENT_PAUSED_TIMEOUT',
  STOPPED: 'STOPPED',
  SPACE_CLOSED: 'SPACE_CLOSED',
  TAB_CLOSED: 'TAB_CLOSED',
  DEBUGGER_ATTACH_FAILED: 'DEBUGGER_ATTACH_FAILED',
  DEBUGGER_DETACHED: 'DEBUGGER_DETACHED',
  PROTECTED_PAGE: 'PROTECTED_PAGE',
  /** The tab shows (or was about to show) a file from this computer's disk: agents may not read it. */
  LOCAL_FILE: 'LOCAL_FILE',
  CDP_ERROR: 'CDP_ERROR',
  CERT_ERROR: 'CERT_ERROR',
  CDP_METHOD_DENIED: 'CDP_METHOD_DENIED',
  UNSUPPORTED: 'UNSUPPORTED',
  TIMEOUT: 'TIMEOUT',
  /** Input ended early after some of it reached the page; data.dispatched says how much. */
  INPUT_INTERRUPTED: 'INPUT_INTERRUPTED',
  /** Chrome did not pass the agent's input to the page (a browser dialog over the tab, say). */
  INPUT_BLOCKED: 'INPUT_BLOCKED',
  /** A JavaScript dialog (alert, confirm, prompt, beforeunload) holds the page until it is answered. */
  DIALOG_OPEN: 'DIALOG_OPEN',
  ELEMENT_NOT_FOUND: 'ELEMENT_NOT_FOUND',
  ELEMENT_AMBIGUOUS: 'ELEMENT_AMBIGUOUS',
  ELEMENT_NOT_ACTIONABLE: 'ELEMENT_NOT_ACTIONABLE',
  PAGE_NAVIGATED: 'PAGE_NAVIGATED',
  /** The call ran, but its result was over what the client can read (mcp/result-size.ts). */
  RESULT_TOO_LARGE: 'RESULT_TOO_LARGE',
  FFMPEG_MISSING: 'FFMPEG_MISSING',
  INTERNAL: 'INTERNAL',
} as const;
export type ErrorCode = (typeof ErrorCode)[keyof typeof ErrorCode];

export interface WireError {
  code: ErrorCode | string;
  message: string;
  data?: unknown;
}

export class OvertakeError extends Error {
  code: string;
  data?: unknown;
  constructor(code: string, message: string, data?: unknown) {
    super(message);
    this.name = 'OvertakeError';
    this.code = code;
    this.data = data;
  }
  toWire(): WireError {
    return { code: this.code, message: this.message, ...(this.data === undefined ? {} : { data: this.data }) };
  }
}

export function toWireError(err: unknown): WireError {
  if (err instanceof OvertakeError) return err.toWire();
  if (err && typeof err === 'object' && 'code' in err && 'message' in err) {
    return { code: String((err as WireError).code), message: String((err as WireError).message) };
  }
  return { code: ErrorCode.INTERNAL, message: err instanceof Error ? err.message : String(err) };
}

// ---------------------------------------------------------------------------
// Control model (see shared/control.ts for the transition rules)

export type ControlState = 'USER_CONTROL' | 'AGENT_CONTROL' | 'AGENT_PAUSED' | 'STOPPED';

/** Why a space is in USER_CONTROL. Determines who may move it back to the agent. */
export type UserControlReason =
  | 'unclaimed' // never owned by an agent (user-created space)
  | 'takeover' // human pressed Take Over (or paused an agent that then left): only the human can end it
  | 'handoff' // agent asked the human to act — the owner may resume
  | 'released' // owner released it
  | 'agent-disconnected'; // owning agent's connection dropped

export interface SpaceTab {
  tabId: number;
  openedBy: 'agent' | 'user';
  /** Agent may operate this tab (agent-opened, agent popup, or explicitly adopted). */
  managed: boolean;
  url?: string;
  title?: string;
  active?: boolean;
}

export interface SpaceSummary {
  spaceId: number;
  name: string;
  windowId: number | null;
  groupId: number | null;
  createdBy: 'agent' | 'user';
  owner: string | null; // agentKey
  ownerName: string | null;
  ownerConnected: boolean;
  control: ControlState;
  userReason: UserControlReason | null;
  /** Without an owner, but kept after a restart for its old session or an assignment: not free to claim. */
  reserved?: true;
  statusText: string;
  actionRequired: string | null;
  error: string | null;
  tabs: SpaceTab[];
  isolation: 'shared-profile';
  createdAt: number;
}

// ---------------------------------------------------------------------------
// MCP server <-> broker (unix socket, newline-delimited JSON)

export interface HelloMessage {
  t: 'hello';
  protocol: number;
  token: string;
  agentKey: string;
  agentName: string;
  /** Private per-process reconnect secret. Never returned in summaries or logs. */
  reconnectSecret?: string;
}

export type ClientMessage = HelloMessage | RequestMessage;

export interface BrowserIdentity {
  key: string;
  name: string;
}

export interface WelcomeMessage {
  t: 'welcome';
  agentKey: string;
  extensionReady: boolean;
  browser: BrowserIdentity;
  /** The broker's release version (older brokers send none). */
  version?: string;
}

/** What the broker's updater is doing, for the overview (see docs/auto-update.md). */
export interface UpdateState {
  /** Version of the running broker. */
  version: string;
  /** off: settings.json turns it off; dev: not an installed release (development layout). */
  mode: 'auto' | 'off' | 'dev';
  status: 'idle' | 'checking' | 'downloading' | 'waiting' | 'switching' | 'updated' | 'rolled-back' | 'failed';
  /** Epoch ms of the last completed check. */
  lastCheck: number | null;
  /** The version downloaded and verified, waiting for agents to finish. */
  pending: string | null;
  /** Set after an update: the version before it. */
  previous: string | null;
  /** A short, human-readable reason when status is failed or rolled-back. */
  message: string | null;
  /** Why updates are off when that is not the settings switch (an unsupported Node). */
  offReason?: string;
  /** The broker's Node version, when it cannot verify releases: the overview warns about it. */
  oldNode?: string;
  /** This broker takes 'updates' messages: the overview shows its switch and buttons. */
  controls?: boolean;
  /** A newer release that is not downloaded: updates are off, or it is in its cool-down. */
  available?: string | null;
  /** Epoch ms from which that release can be installed. */
  availableFrom?: number | null;
  /** With updates off: the user asked to install `pending`. */
  approved?: boolean;
}

/** What the user can ask of the updater in the overview: the switch, a check now, and, with
 *  updates off, the install of the version shown. */
export type UpdateRequest = { action: 'auto'; on: boolean } | { action: 'check' } | { action: 'install'; version: string };

export interface RequestMessage {
  t: 'req';
  id: number;
  op: Operation;
  args: Record<string, unknown>;
}

export interface ResponseMessage {
  t: 'res';
  id: number;
  ok: boolean;
  result?: unknown;
  error?: WireError;
}

export interface EventMessage {
  t: 'evt';
  event: AgentEvent;
}

export type AgentEvent =
  | { type: 'cdp'; tabId: number; sessionId?: string; method: string; params: unknown }
  | { type: 'control'; space: SpaceSummary }
  | { type: 'space-closed'; spaceId: number; reason?: string }
  | { type: 'tab-closed'; tabId: number; spaceId: number; code?: string; reason?: string }
  | { type: 'debugger-detached'; tabId: number; reason: string }
  | { type: 'debugger-attached'; tabId: number } // fresh session: CDP domain state must be rebuilt
  | { type: 'extension'; connected: boolean }
  /** The human pressed a button in the side panel that the agent's server carries out. */
  | { type: 'panel'; tabId: number; action: 'save-report' | 'stop-recording' };

/** Operations the extension serves. `agentKey` is attached by the broker, never by the client. */
export type Operation =
  | 'hello'
  | 'capabilities'
  | 'spaces.list'
  | 'spaces.create'
  | 'spaces.close'
  | 'spaces.switch'
  | 'spaces.rename'
  | 'space.claim'
  | 'space.release'
  | 'space.handoff'
  | 'space.resume'
  | 'space.setStatus'
  | 'space.markError'
  | 'tabs.list'
  | 'downloads.list'
  | 'tabs.create'
  | 'tabs.close'
  | 'tabs.activate'
  | 'tabs.navigate'
  | 'tabs.adopt'
  | 'cdp'
  | 'input.batch'
  | 'screenshot'
  | 'record.state'
  | 'panel.report'
  | 'run.cancel';

export const OPERATIONS: readonly Operation[] = [
  'hello', 'capabilities', 'spaces.list', 'spaces.create', 'spaces.close', 'spaces.switch', 'spaces.rename',
  'space.claim', 'space.release', 'space.handoff', 'space.resume', 'space.setStatus', 'space.markError',
  'tabs.list', 'downloads.list', 'tabs.create', 'tabs.close', 'tabs.activate', 'tabs.navigate', 'tabs.adopt', 'cdp', 'input.batch', 'screenshot', 'record.state', 'panel.report', 'run.cancel',
];

// ---------------------------------------------------------------------------
// broker <-> extension (Chrome native messaging, 32-bit length-prefixed JSON)

export type BrokerToExtension =
  | { t: 'req'; id: number; agentKey: string; op: Operation; args: Record<string, unknown> }
  | { t: 'agent'; agentKey: string; agentName: string; connected: boolean; reconnectProof?: string }
  | { t: 'ping'; n: number }
  // Sent after 'ready': what the host can do for the extension (older brokers send nothing).
  // remote: this broker can serve the phone page (docs/remote-handoff.md).
  | { t: 'features'; focusGuard: boolean; remote?: boolean }
  | { t: 'quietDone'; id: number; ok: boolean }
  // Auto-update (docs/auto-update.md). Older extensions ignore these.
  | { t: 'update'; state: UpdateState }
  // Is any Space held by an agent? Answered with 'idle' at once, from the extension's own state.
  | { t: 'idle?'; id: number }
  // Get ready for a reload: confirm no Space is held, save the Space checkpoint, and hand no
  // Space to an agent until 'unreserve' or 30 s. Answered with 'prepared'.
  | { t: 'prepare'; id: number }
  | { t: 'unreserve' }
  // The answer to 'updates': taken up, or why not. Progress comes as 'update'.
  | { t: 'updatesDone'; id: number; ok: boolean; message?: string }
  // The new release is in place: reload the extension (chrome.runtime.reload), which starts the new broker.
  | { t: 'reload'; reason: string }
  // Remote handoff (docs/remote-handoff.md). Older extensions ignore these.
  | { t: 'remote'; sid: string; op: RemoteOp }
  | { t: 'remotePaired'; device: RemoteDevice }
  | { t: 'remotePairingOver'; reason: 'paired' | 'expired' | 'tries' }
  | { t: 'remoteStatus'; listening: boolean; port: number; error?: string };

export type ExtensionToBroker =
  | { t: 'res'; id: number; ok: boolean; result?: unknown; error?: WireError }
  | { t: 'evt'; agentKey: string | null; event: AgentEvent } // null = broadcast to every agent
  | { t: 'pong'; n: number }
  // layout: 'release' when loaded from ~/.overtake/extension (it holds release.json), the folder
  // the updater replaces; 'dev' for a development build (older extensions send none).
  | { t: 'ready'; extensionVersion: string; protocol: number; layout?: 'release' | 'dev' }
  // Keep new windows from taking the focus for `ms` (GNOME focus guard), before opening a Space.
  // `expires` (epoch ms): the extension stops waiting then, so a later start changes nothing.
  | { t: 'quiet'; id: number; ms: number; expires?: number }
  | { t: 'idle'; id: number; idle: boolean }
  | { t: 'prepared'; id: number; ok: boolean; reason?: string }
  // From the overview page only. No agent operation leads here.
  | { t: 'updates'; id: number; request: UpdateRequest }
  // The extension did not reload: an agent holds a Space, or its checkpoint could not be saved.
  | { t: 'reloadDeclined'; reason: string }
  // Remote handoff (docs/remote-handoff.md). No agent operation leads here.
  | { t: 'remoteConfig'; config: RemoteConfig | null }
  | { t: 'remotePair'; code: string | null; ttlMs: number }
  | { t: 'remoteWaiting'; spaces: RemoteWaiting[] }
  | { t: 'remoteFrame'; sid: string; data: string; width: number; height: number }
  | { t: 'remotePage'; sid: string; page: RemotePage }
  | { t: 'remoteEnded'; sid: string; reason: string };

// ---------------------------------------------------------------------------
// Remote handoff: a paired phone shows the tab of a Space that waits in a handoff

/** A phone the person paired. `hash`: SHA-256 of the key in its cookie, in hex. */
export interface RemoteDevice { id: string; hash: string; name: string }
/** The switch and the devices live in the extension; the broker keeps them in memory only. */
export interface RemoteConfig { port: number; publicUrl: string | null; devices: RemoteDevice[] }
export interface RemoteWaiting { spaceId: number; name: string; reason: string; agent: string }
export interface RemoteViewport { width: number; height: number; dpr: number }
export type RemoteKey = 'Enter' | 'Backspace' | 'Tab' | 'Escape' | 'ArrowUp' | 'ArrowDown' | 'ArrowLeft' | 'ArrowRight';
/** All a phone can do to the page. Positions are CSS pixels of the shown tab. */
export type RemoteInput =
  | { type: 'tap'; x: number; y: number }
  | { type: 'scroll'; x: number; y: number; dx: number; dy: number }
  /** Zoom the page around a point, by a factor, and then move it by dx, dy. */
  | { type: 'zoom'; x: number; y: number; by: number; dx: number; dy: number }
  /** back: how many characters before the caret to take away first (the phone's keyboard corrects). */
  | { type: 'text'; text: string; back?: number }
  | { type: 'key'; key: RemoteKey }
  | { type: 'dialog'; accept: boolean }
  | { type: 'clean' };
export type RemoteOp =
  | { op: 'open'; spaceId: number; viewport: RemoteViewport }
  | { op: 'view'; viewport: RemoteViewport }
  | { op: 'unview' }
  | { op: 'input'; input: RemoteInput }
  | { op: 'giveback'; fields: 'ask' | 'clear' | 'keep' }
  | { op: 'end'; reason: string };
export interface RemoteSpot { x: number; y: number; w: number; h: number; kind: 'password' | 'code' | 'email' | 'text' | 'frame' }
/** What the phone shows around the picture. Only what changed is sent. */
export interface RemotePage {
  /** The address, from Chrome and not from the page. */
  host?: string;
  secure?: boolean;
  /** The kind of field that has the caret. */
  field?: 'password' | 'code' | 'email' | 'text' | null;
  /** Where a tap wants the phone's keyboard, in points of the picture: the text fields in view, and
   *  frames, whose fields the top page cannot see. */
  spots?: RemoteSpot[];
  /** The zoom the phone asked for is done: pictures from here on show it. */
  zoomed?: true;
  dialog?: { type: string; message: string } | null;
  /** Give back found a field that still holds a secret, or could not look. */
  left?: boolean | 'unknown';
  notice?: string;
}

const inputMethods = [
  'Input.dispatchMouseEvent', 'Input.dispatchKeyEvent', 'Input.insertText', 'Input.dispatchDragEvent',
  'Input.dispatchTouchEvent', 'Input.synthesizeScrollGesture', 'Input.imeSetComposition', 'Input.emulateTouchFromMouseEvent',
  'Input.synthesizePinchGesture', 'Input.synthesizeTapGesture',
] as const;
export const INPUT_METHODS: ReadonlySet<string> = new Set(inputMethods);

/** What a step of browser_type does: delete the old text, put in some of the new, press Enter. */
export const TYPING_KINDS = ['clear', 'text', 'submit'] as const;
export type TypingKind = (typeof TYPING_KINDS)[number];

/** What became of the text of a burst with typing steps, in steps (a character, or a whole text
 *  that goes in at once). */
export interface TypedSoFar {
  /** The field took it (for Enter in the text: the page got the key). */
  landed: number;
  /** The page got it and may have used it itself: it cancelled the key, or no text field had the focus. */
  handled: number;
  /** The field took nothing of it. */
  refused: number;
  /** Not known. */
  unknown: number;
  /** How many fields it went to. */
  fields: number;
  /** The old text was deleted. */
  cleared: boolean;
  /** But the field holds more than the new text: the page put something back. */
  refilled?: boolean;
}

/** One step of an agent input burst executed atomically behind the input gate. */
export interface InputStep {
  method: (typeof inputMethods)[number];
  params: Record<string, unknown>;
  sessionId?: string;
  /** Delay before this step, ms (used for natural cursor motion). */
  delayMs?: number;
  /** Drag steps (browser_drag). The burst intercepts native HTML5 drags: once the page starts
   *  one, 'pointer' steps are skipped and 'native' steps (Input.dispatchDragEvent, without
   *  data) run with the intercepted drag data. Without a native drag, 'native' steps are skipped. */
  drag?: 'pointer' | 'native';
  /** Typing (browser_type): right before this step goes out, the target element (in the given
   *  frame session) must still hold the focus the way the engine saw after its click: `state`
   *  as FOCUS_STATE_FN (shared/focus.ts) gives it, with the focus still on the element
   *  `focusedNodeId` (in the same session; FOCUSED_FROM_FN gave it, IS_FOCUSED_FN checks it), so
   *  not on another field inside the target. Otherwise the burst ends there with
   *  ELEMENT_NOT_ACTIONABLE and data.focusMoved, and this step and the rest are not sent. */
  focus?: { backendNodeId: number; sessionId?: string; state: HeldFocusState; focusedNodeId: number };
  /** Typing (browser_type), on the step that presses the key or inserts the text. The document that
   *  gets it turns it away when the focus is not where the text belongs, and says what it led to
   *  (extension/src/content/typing-guard.ts). The burst stops when the step went astray, when the
   *  old text did not go, or when a whole text was refused; its error carries
   *  data.typing: { problem, ...TypedSoFar }, its result `typed`. */
  typing?: TypingKind;
}

/** The text reached the field, and the field took nothing of it. */
export const noneTaken = (t: TypedSoFar): boolean => t.refused > 0 && t.landed + t.handled + t.unknown === 0;

/** Why a burst with typing steps stopped. moved: the focus left the field. clear: the old text did
 *  not go. refilled: it went, but was back before Enter. refused: the field took nothing. nowhere: the
 *  text reached no text field. elsewhere: the page led it into another field, or may have. enter: the
 *  page did not get Enter although the focus is where it was. */
export type TypingProblem = 'moved' | 'clear' | 'refilled' | 'refused' | 'nowhere' | 'elsewhere' | 'enter';

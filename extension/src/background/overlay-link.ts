// Messaging between the service worker and the in-page overlay content script.

import type { TypingKind } from '../../../shared/protocol.ts';

export interface OverlayState {
  shield: boolean; // block human page input + show glow
  control: string;
  spaceId: number | null;
  spaceName: string;
  ownerName: string | null;
  ownerConnected: boolean;
  statusText: string;
  actionRequired: string | null;
  userReason: string | null;
  inSpace: boolean;
  error: string | null;
  /** Remove other extensions' frames: Chrome refuses chrome.debugger on tabs that contain them. */
  suppressForeignFrames: boolean;
  /** The agent is recording this page: the dock and effects hide (the human's mouse peeks the
   *  dock), clean also hides the agent cursor. The shield keeps blocking input. */
  recording: 'live' | 'clean' | null;
  /** The person uses this tab from their phone: nothing of Overtake is drawn on it. */
  remote?: boolean;
  /** While recording live: where the agent's cursor was last in this tab, for a page that has not
   *  shown it yet (a new document, or one the agent has not acted on). */
  cursor?: { x: number; y: number };
}

export type PointerKind = 'mouse' | 'pen';
export interface Point { x: number; y: number }
export type InputLocation = { points: Point[]; paths?: Point[][] } | { focus: true };

/** Trusted events the destination document should admit for the current agent step. */
export interface Permit {
  types: string[]; // DOM event types
  points?: Point[]; // viewport coordinates in the recipient document
  paths?: Point[][]; // synthetic touch-scroll trajectory in the recipient document
  touch?: boolean; // pointer events must come from the touch device
  cleanup?: boolean; // release a button without activating the interrupted click
  key?: string; // keyboard: KeyboardEvent.key
  /** Types admitted without the coordinate check: dragstart, which Chrome fires at the press
   *  origin when a held-button move starts a native drag. */
  loose?: string[];
  /** For a drop: the drag data it must carry (the agent's intercepted drag). */
  drop?: { mimeType: string; data?: string }[];
  /** Each type is admitted once: one wheel step is one wheel event, and the step's permit stays
   *  up while the worker waits for the page to handle it (a human wheel at the same point then
   *  must not pass too). */
  once?: boolean;
  /** For a wheel step: the signs of its deltas (-1, 0 or 1), which the admitted wheel must have. */
  wheel?: { x: number; y: number };
}

/** A step of browser_type that puts something in a field, for the document that gets it (see
 *  content/typing-guard.ts). `bound`: what the step before it found, whether the text belongs in
 *  one field; undefined for the first such step of a burst. */
export interface TypingStep {
  kind: TypingKind;
  bound?: boolean;
  /** The first step is made ready once more: the document that was asked before knows the field, and
   *  no other one may take the text. */
  again?: true;
}

/** What a typing step led to in its document. */
export interface TypingEvidence {
  /**
   * - landed: an input event, so the field took it.
   * - handled: the page cancelled the key or the text, and may have used it itself.
   * - refused: the field took nothing (read-only, full, a letter in a number field).
   * - keyed: the page got the key, and no text field was there to take it.
   * - strayed: the focus was not where the text belongs, or `refilled`, and the text or the key was
   *   turned away.
   * - elsewhere: the page moved the focus as it got the text, which went into another field, or may
   *   have.
   * - none: nothing of the step came to this document.
   * - unknown: this document cannot tell.
   */
  outcome: 'landed' | 'handled' | 'refused' | 'keyed' | 'strayed' | 'elsewhere' | 'none' | 'unknown';
  bound: boolean;
  /** The text belongs in one field, and the focus is not on it now. */
  away: boolean;
  /** The page got the key or the text, or its start (a strayed step whose keydown moved the focus). */
  reached: boolean;
  /** How many fields the text went to so far. */
  fields: number;
  /** For the clearing key: whether the old text is gone. */
  cleared?: boolean;
  /** The field was cleared, and holds more than the new text now: the page put something back. */
  refilled?: boolean;
}

export type OverlayMessage =
  // paint: the top frame answers once it has painted the new state.
  | { type: 'overtake:state'; state: OverlayState; paint?: boolean }
  | { type: 'overtake:pass'; pass: boolean; burstId: string; paint?: boolean } // agent burst in progress
  // A native drop, or a revocation. `expect`: the step went out and must have produced a page
  // event (a press, a key down); the answer is 'blocked' when no input reached the document
  // while this permit was current.
  // `typing`: the answer carries what the typing step led to ({ reply, typing }).
  | { type: 'overtake:permit'; permit: Permit | null; burstId: string; expect?: boolean; typing?: boolean }
  // Answered true once the document has drawn a frame (or is hidden, and draws none), false when
  // none came within a moment.
  | { type: 'overtake:frame' }
  // Whether the clearing key of this burst did its work by now.
  | { type: 'overtake:cleared'; burstId: string }
  // Whether trusted input reached the document since `since` (answered true or false).
  // `press`: only a mouse press the shield was not up for, which is the person's.
  | { type: 'overtake:input-seen'; since: number; press?: boolean }
  // Whether a pointer move since `since` came to the document, at the point of this burst's permit
  // or (`anywhere`) at all. Answered at once when it did or with `anywhere`, else after a moment.
  | { type: 'overtake:pointer-here'; burstId: string; since: number; anywhere?: true }
  | { type: 'overtake:mouse-capture'; pointerType: PointerKind }
  // Whether the element that was at the step's point when its permit came is still there (answered
  // true or false; false also when the document does not hold a permit of this burst).
  | { type: 'overtake:same-target'; burstId: string }
  // The same for `ahead` of the last 'overtake:route-input' this document got: whether what was there
  // is still there, and is another element than the one the step itself was at.
  | { type: 'overtake:same-ahead'; burstId: string }
  | { type: 'overtake:renew-permit'; burstId: string; until: number }
  | { type: 'overtake:paint'; since?: number; timeoutMs?: number }
  // `ahead`: for a move, the point the rest of the action is for (with `root` only). `leaf`: the
  // <embed> or <object> there holds no document that takes a permit, so this document is the destination.
  | { type: 'overtake:route-input'; location: InputLocation; ahead?: Point; root?: boolean; captured?: string | true; leaf?: true; permit: Permit; burstId: string; until: number; typing?: TypingStep }
  | { type: 'overtake:hidden'; hidden: boolean } // hide visuals for agent screenshots
  | { type: 'overtake:cursor'; x: number; y: number; kind: string; label?: string }
  | { type: 'overtake:busy'; busy: boolean; label?: string }
  | { type: 'overtake:purge' }; // remove foreign extension frames now (acknowledged)

/** 'focus-moved': the focus is not where the text of the typing step belongs; no permit was given. */
export type RouteReply = 'ack' | 'unavailable' | 'focus-moved' | { ownerKey: string; location: InputLocation; maybe?: true };

const FRAME_TIMEOUT_MS = 400;

export function askFrame<T>(tabId: number, target: { frameId: number } | { documentId: string }, msg: OverlayMessage): Promise<T | undefined> {
  return withFrameTimeout(chrome.tabs.sendMessage(tabId, msg, target).catch(() => undefined));
}

/** Like askFrame, but says whether the frame gave no answer in time (`late`), as against
 *  answering nothing or being gone (undefined). */
export async function askFrameOnce<T>(tabId: number, target: { frameId: number } | { documentId: string }, msg: OverlayMessage, timeoutMs = FRAME_TIMEOUT_MS): Promise<T | undefined | 'late'> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    chrome.tabs.sendMessage(tabId, msg, target).catch(() => undefined) as Promise<T | undefined>,
    new Promise<'late'>((r) => { timer = setTimeout(() => r('late'), Math.min(timeoutMs, FRAME_TIMEOUT_MS)); }),
  ]).finally(() => clearTimeout(timer));
}

export function withFrameTimeout<T>(p: Promise<T>, ms = FRAME_TIMEOUT_MS): Promise<T | undefined> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<undefined>((r) => { timer = setTimeout(() => r(undefined), ms); })])
    .finally(() => clearTimeout(timer));
}

async function frameIds(tabId: number): Promise<number[]> {
  try {
    const frames = await chrome.webNavigation.getAllFrames({ tabId });
    return frames ? frames.map((f) => f.frameId) : [0];
  } catch {
    return [0];
  }
}

/** Send to every frame and wait for each live content script to acknowledge. */
export async function sendAllFramesAcked(tabId: number, msg: OverlayMessage): Promise<number> {
  const ids = await frameIds(tabId);
  const acks = await Promise.all(ids.map((frameId) => askFrame(tabId, { frameId }, msg)));
  return acks.filter((ack) => ack === 'ack').length;
}

/** Whether any document of the tab says trusted input reached it since `since`. A frame that does
 *  not answer says nothing. */
export async function anyFrameSawInput(tabId: number, since: number, press = false): Promise<boolean> {
  const ids = await frameIds(tabId);
  const seen = await Promise.all(ids.map((frameId) => askFrame<boolean>(tabId, { frameId }, { type: 'overtake:input-seen', since, press })));
  return seen.includes(true);
}

/** Whether a pointer move since `since` came to any document of the tab. */
export async function anyFrameSawMove(tabId: number, burstId: string, since: number): Promise<boolean> {
  const ids = await frameIds(tabId);
  return (await Promise.all(ids.map((frameId) => askFrame<boolean>(tabId, { frameId }, { type: 'overtake:pointer-here', burstId, since, anywhere: true })))).includes(true);
}

/** Whether any document of the tab gives no answer in time, such as one held by a dialog. */
export async function anyFrameLate(tabId: number): Promise<boolean> {
  const ids = await frameIds(tabId);
  return (await Promise.all(ids.map((frameId) => askFrameOnce(tabId, { frameId }, { type: 'overtake:input-seen', since: 0 })))).includes('late');
}

export async function sendTopAcked(tabId: number, msg: OverlayMessage): Promise<boolean> {
  return await askFrame(tabId, { frameId: 0 }, msg) === 'ack';
}

/** Fire-and-forget to the top frame (cursor animation must never delay actions). */
export function sendTop(tabId: number, msg: OverlayMessage): void {
  chrome.tabs.sendMessage(tabId, msg, { frameId: 0 }).catch(() => {});
}

export function broadcastState(tabId: number, state: OverlayState): void {
  void frameIds(tabId).then((ids) => {
    for (const frameId of ids) chrome.tabs.sendMessage(tabId, { type: 'overtake:state', state } satisfies OverlayMessage, { frameId }).catch(() => {});
  });
}

// chrome.debugger ownership: one attachment per agent-managed tab, flat child
// sessions for out-of-process iframes, and event fan-out.

import { OvertakeError, ErrorCode } from '../../../shared/protocol.ts';

export type CdpEventListener = (tabId: number, sessionId: string | undefined, method: string, params: unknown) => void;
export type DetachListener = (tabId: number, reason: string) => void;
export type AttachListener = (tabId: number) => void;
export interface ChildTarget { targetId: string; type: string; url: string }
/** Runs on a new child session (a cross-site iframe or a worker) while it waits to start. */
export type ChildSetup = (tabId: number, sessionId: string, target: ChildTarget) => Promise<void>;

/** How long a new child may wait on its setup before it is started anyway. */
const CHILD_SETUP_MS = 2000;
/** How long detach waits for what must happen right before it (see detach). */
const BEFORE_DETACH_MS = 1000;
export interface OverlayContext { id: number; uniqueId: string; frameId: string; sessionId?: string }

const PROTECTED_RE = /^(chrome|chrome-extension|devtools|edge|about:(?!blank)|view-source|chrome-search|chrome-untrusted):/i;

export class DebuggerManager {
  #attached = new Set<number>();
  #attaching = new Map<number, Promise<void>>();
  /** Page captures in flight, by tab (see detach). */
  #captures = new Map<number, Set<Promise<unknown>>>();
  /** Tabs whose session is going: no new capture starts on them (see detach). */
  #detaching = new Set<number>();
  #childSessions = new Map<number, Map<string, { targetId: string; type: string; url: string }>>();
  #overlayContexts = new Map<number, Map<string, OverlayContext>>();
  #onEvent: CdpEventListener;
  #onDetach: DetachListener;

  #onAttach: AttachListener;
  #setupChild: ChildSetup;

  constructor(onEvent: CdpEventListener, onDetach: DetachListener, onAttach: AttachListener, setupChild: ChildSetup = async () => {}) {
    this.#onEvent = onEvent;
    this.#onDetach = onDetach;
    this.#onAttach = onAttach;
    this.#setupChild = setupChild;
    chrome.debugger.onEvent.addListener((source, method, params) => {
      const tabId = source.tabId;
      if (tabId === undefined || !this.#attached.has(tabId)) return;
      const sessionId = (source as { sessionId?: string }).sessionId;
      if (method === 'Runtime.executionContextCreated') {
        const { context } = params as { context: { id: number; uniqueId: string; origin: string; auxData?: { frameId?: string; type?: string } } };
        const frameId = context.auxData?.frameId;
        if (frameId && context.auxData?.type === 'isolated' && context.origin === `chrome-extension://${chrome.runtime.id}`) {
          let contexts = this.#overlayContexts.get(tabId);
          if (!contexts) this.#overlayContexts.set(tabId, (contexts = new Map()));
          contexts.set(context.uniqueId, { id: context.id, uniqueId: context.uniqueId, frameId, sessionId });
        }
      } else if (method === 'Runtime.executionContextsCleared') {
        this.#clearContexts(tabId, sessionId);
      } else if (method === 'Runtime.executionContextDestroyed') {
        const p = params as { executionContextUniqueId?: string; executionContextId: number };
        if (p.executionContextUniqueId) this.#overlayContexts.get(tabId)?.delete(p.executionContextUniqueId);
        else this.#clearContexts(tabId, sessionId, p.executionContextId);
      } else if (method === 'Target.attachedToTarget') {
        const p = params as { sessionId: string; targetInfo: ChildTarget; waitingForDebugger?: boolean };
        let m = this.#childSessions.get(tabId);
        if (!m) this.#childSessions.set(tabId, (m = new Map()));
        const child = { targetId: p.targetInfo.targetId, type: p.targetInfo.type, url: p.targetInfo.url };
        m.set(p.sessionId, child);
        void this.#startChild(tabId, p.sessionId, child, p.waitingForDebugger === true);
      } else if (method === 'Page.frameNavigated' && sessionId) {
        // A child attaches before it commits, so its URL is known only once it does.
        const { frame } = params as { frame: { id: string; url: string } };
        const child = this.#childSessions.get(tabId)?.get(sessionId);
        if (child && child.targetId === frame.id) child.url = frame.url;
      } else if (method === 'Target.detachedFromTarget') {
        const p = params as { sessionId: string };
        this.#childSessions.get(tabId)?.delete(p.sessionId);
        this.#clearContexts(tabId, p.sessionId);
      }
      this.#onEvent(tabId, sessionId, method, params);
    });
    chrome.debugger.onDetach.addListener((source, reason) => {
      const tabId = source.tabId;
      if (tabId === undefined) return;
      const was = this.#attached.delete(tabId);
      this.#childSessions.delete(tabId);
      this.#overlayContexts.delete(tabId);
      if (was) this.#onDetach(tabId, reason);
    });
  }

  /** A new child waits to start (waitForDebuggerOnStart), so that what must be on it before
   *  its first request (request interception) is: set it up, give it its own auto-attach for
   *  nested children, then let it run. It always runs, setup or not. A frame has not committed
   *  yet (its URL is empty): Page events tell when it does. */
  async #startChild(tabId: number, sessionId: string, child: ChildTarget, waiting: boolean) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<void>((r) => { timer = setTimeout(r, CHILD_SETUP_MS); });
    try {
      await Promise.race([Promise.all([
        this.#setupChild(tabId, sessionId, child).catch(() => {}),
        this.send(tabId, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId).catch(() => {}),
        child.type === 'iframe' ? this.send(tabId, 'Page.enable', {}, sessionId).catch(() => {}) : undefined,
      ]), late]);
    } finally {
      clearTimeout(timer);
      if (waiting) await this.send(tabId, 'Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
    }
  }

  #clearContexts(tabId: number, sessionId: string | undefined, id?: number) {
    const contexts = this.#overlayContexts.get(tabId);
    if (!contexts) return;
    for (const [key, ctx] of contexts) {
      if (ctx.sessionId === sessionId && (id === undefined || ctx.id === id)) contexts.delete(key);
    }
  }

  overlayContexts(tabId: number): OverlayContext[] {
    return [...(this.#overlayContexts.get(tabId)?.values() ?? [])];
  }

  isAttached(tabId: number): boolean {
    return this.#attached.has(tabId);
  }

  childSessions(tabId: number) {
    return [...(this.#childSessions.get(tabId) || new Map()).entries()].map(([sessionId, v]) => ({ sessionId, ...v }));
  }

  async ensureAttached(tabId: number): Promise<void> {
    if (this.#attached.has(tabId)) return;
    const inflight = this.#attaching.get(tabId);
    if (inflight) return inflight;
    const p = this.#attach(tabId).finally(() => this.#attaching.delete(tabId));
    this.#attaching.set(tabId, p);
    return p;
  }

  async #attach(tabId: number): Promise<void> {
    let tab: chrome.tabs.Tab;
    try {
      tab = await chrome.tabs.get(tabId);
    } catch {
      throw new OvertakeError(ErrorCode.TAB_NOT_FOUND, `Tab ${tabId} does not exist.`);
    }
    const url = tab.pendingUrl || tab.url || '';
    if (PROTECTED_RE.test(url)) {
      throw new OvertakeError(ErrorCode.PROTECTED_PAGE, `Chrome does not allow extensions to debug ${url.split('?')[0]}. Navigate the tab to a web page first.`);
    }
    try {
      await chrome.debugger.attach({ tabId }, '1.3');
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (/already attached/i.test(msg)) {
        // A previous service-worker instance may still hold it: reset cleanly
        // (detaching also clears any input-ignore state left behind).
        await chrome.debugger.detach({ tabId }).catch(() => {});
        try {
          await chrome.debugger.attach({ tabId }, '1.3');
        } catch (e2) {
          throw new OvertakeError(ErrorCode.DEBUGGER_ATTACH_FAILED, `Could not attach to tab ${tabId}: ${e2 instanceof Error ? e2.message : String(e2)}`);
        }
      } else if (/different extension/i.test(msg)) {
        // Another extension (password manager, translator, AI sidebar...) put its own
        // chrome-extension:// frame into the page; Chrome forbids attaching while it is there.
        // Space tabs suppress such frames; purge now and retry once.
        await this.#purge(tabId);
        try {
          await chrome.debugger.attach({ tabId }, '1.3');
        } catch (e2) {
          throw new OvertakeError(ErrorCode.DEBUGGER_ATTACH_FAILED,
            `Could not attach to tab ${tabId}: another extension keeps a frame in this page (${e2 instanceof Error ? e2.message : String(e2)}). Disable that extension's site access for this site, or use the isolated Chrome mode.`);
        }
      } else {
        throw new OvertakeError(ErrorCode.DEBUGGER_ATTACH_FAILED, `Could not attach to tab ${tabId}: ${msg}`);
      }
    }
    this.#attached.add(tabId);
    // Announce before auto-attach so child-session events arrive after the reset.
    this.#onAttach(tabId);
    // New children wait to start until #startChild has set them up.
    await this.send(tabId, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch(() => {});
    // Agent windows open without focus, usually behind the user's window. macOS occlusion
    // then marks the page hidden: rAF and input acks crawl (clicks took 1-12 s in the
    // benchmark) and focus-aware sites pause ("paused while you were away"). Focus emulation
    // keeps the page visible and focused while attached, without taking real focus.
    await this.send(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
  }

  async #purge(tabId: number): Promise<void> {
    const frames = (await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null)) || [{ frameId: 0 }];
    await Promise.all(frames.map((f) => chrome.tabs.sendMessage(tabId, { type: 'overtake:purge' }, { frameId: f.frameId }).catch(() => {})));
    await new Promise((r) => setTimeout(r, 150)); // let the removed frames' hosts go away
  }

  /** Resolves when the tab's page captures in flight (Page.captureScreenshot on its own session)
   *  have ended, or after `ms`. */
  async capturesSettled(tabId: number, ms = 5000): Promise<void> {
    const captures = this.#captures.get(tabId);
    if (!captures?.size) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.allSettled([...captures]), new Promise((r) => (timer = setTimeout(r, ms)))]);
    clearTimeout(timer);
  }

  /** `before` runs once the captures are over, right before the session goes (bounded: a command
   *  that gets no answer does not hold the detach). */
  async detach(tabId: number, before?: () => Promise<void>): Promise<void> {
    if (!this.#attached.has(tabId)) return;
    // For a capture Chrome resizes the page's view and puts the size back when the capture ends,
    // but not when the session goes first: the page would stay at the capture's size, in a corner
    // of its window. Let a capture in flight end (it takes well under a second, usually), and start
    // no other one meanwhile.
    this.#detaching.add(tabId);
    try {
      await this.capturesSettled(tabId);
      if (!this.#attached.has(tabId)) return;
      if (before) {
        let timer: ReturnType<typeof setTimeout> | undefined;
        await Promise.race([before().catch(() => {}), new Promise((r) => (timer = setTimeout(r, BEFORE_DETACH_MS)))]);
        clearTimeout(timer);
      }
    } finally {
      this.#detaching.delete(tabId);
    }
    if (!this.#attached.has(tabId)) return;
    this.#attached.delete(tabId);
    this.#childSessions.delete(tabId);
    this.#overlayContexts.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }

  async send<T = unknown>(tabId: number, method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (!this.#attached.has(tabId)) throw new OvertakeError(ErrorCode.DEBUGGER_DETACHED, `Debugger is not attached to tab ${tabId}.`);
    if (method === 'Page.captureScreenshot' && !sessionId && this.#detaching.has(tabId)) {
      throw new OvertakeError(ErrorCode.DEBUGGER_DETACHED, `The debugger is detaching from tab ${tabId}.`);
    }
    const target: chrome.debugger.Debuggee & { sessionId?: string } = { tabId };
    if (sessionId) target.sessionId = sessionId;
    try {
      const sent = chrome.debugger.sendCommand(target, method, params);
      if (method === 'Page.captureScreenshot' && !sessionId) {
        let set = this.#captures.get(tabId);
        if (!set) this.#captures.set(tabId, (set = new Set()));
        set.add(sent);
        void sent.catch(() => {}).finally(() => {
          set.delete(sent);
          if (!set.size && this.#captures.get(tabId) === set) this.#captures.delete(tabId);
        });
      }
      const result = (await sent) as T;
      if (method === 'Runtime.disable') this.#clearContexts(tabId, sessionId);
      return result;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!this.#attached.has(tabId)) throw new OvertakeError(ErrorCode.DEBUGGER_DETACHED, `Debugger detached from tab ${tabId} during ${method}.`);
      throw new OvertakeError(ErrorCode.CDP_ERROR, `${method}: ${msg}`);
    }
  }
}

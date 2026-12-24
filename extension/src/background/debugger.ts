// chrome.debugger ownership: one attachment per agent-managed tab, flat child
// sessions for out-of-process iframes, and event fan-out.

import { OvertakeError, ErrorCode } from '../../../shared/protocol.ts';
import { ExtensionWorlds, reachesOthers, type BindingReach } from './extension-worlds.ts';
import { isBlankUrl } from '../../../shared/local-url.ts';
import { isOffLimits, isOwnPageUrl } from './off-limits.ts';

export type CdpEventListener = (tabId: number, sessionId: string | undefined, method: string, params: unknown) => void;
export type DetachListener = (tabId: number, reason: string) => void;
export type AttachListener = (tabId: number) => void;
export interface ChildTarget { targetId: string; type: string; url: string }
/** Runs on a new child session (a cross-site iframe or a worker) while it waits to start. */
export type ChildSetup = (tabId: number, sessionId: string, target: ChildTarget) => Promise<void>;
/** A tab got to a document from this computer's disk (see LocalListener). */
export interface LocalSignal {
  url: string;
  /** pending: a navigation to it started. paused: its request is held here (requestId on
   *  sessionId) until the listener decides. committed: it is the frame's document now. found:
   *  the tab already showed it when an attach was asked for. */
  phase: 'pending' | 'paused' | 'committed' | 'found';
  paused?: { requestId: string; sessionId?: string };
}
/** Told of every signal, synchronously; by then the tab is marked: no agent command reaches it
 *  and no event from it is passed on, until a new top document that is not local commits.
 *  `already`: the tab was marked before this signal. */
export type LocalListener = (tabId: number, signal: LocalSignal, already: boolean) => void;

/** Every session pauses requests for local files and this extension's pages, so none loads while a session is attached
 *  without the extension deciding first (see LocalListener). Agent interception is added on top. */
const LOCAL_PATTERNS = ['file:*', `chrome-extension://${globalThis.chrome?.runtime?.id ?? 'none'}/*`].map((urlPattern) => ({ urlPattern, requestStage: 'Request' }));

type FrameTree = { frame: { url: string; securityOrigin?: string }; childFrames?: FrameTree[] };
/** The off-limits origin of a document in the tree, if one has it. */
function offLimitsOrigin(t: FrameTree): string | undefined {
  if (isOffLimits(t.frame.securityOrigin)) return t.frame.securityOrigin;
  for (const c of t.childFrames ?? []) { const o = offLimitsOrigin(c); if (o) return o; }
  return undefined;
}

/** The URL a CDP event says a frame is going to or now shows, and which. */
function eventUrl(method: string, params: unknown): { url: string; phase: LocalSignal['phase'] } | null {
  const p = (params ?? {}) as Record<string, any>;
  switch (method) {
    case 'Page.frameNavigated': {
      const f = p.frame ?? {};
      // An about:blank or srcdoc frame made by a local page has its origin.
      return { url: isOffLimits(f.url) ? f.url : isOffLimits(f.securityOrigin) ? f.securityOrigin : f.url, phase: 'committed' };
    }
    // Started in the browser. (Page.frameRequestedNavigation is not used: the page asks for it
    // before Chrome checks the URL, and Chrome refuses a web page's own way to a local file.)
    case 'Page.frameStartedNavigating':
      return { url: p.url, phase: 'pending' };
    case 'Network.requestWillBeSent':
      return p.type === 'Document' ? { url: p.request?.url, phase: 'pending' } : null;
    case 'Target.attachedToTarget':
    case 'Target.targetInfoChanged':
    case 'Target.targetCreated':
      return { url: p.targetInfo?.url, phase: 'committed' };
  }
  return null;
}

export function localError(tabId: number, url: string): OvertakeError {
  if (isOwnPageUrl(url)) return new OvertakeError(ErrorCode.PROTECTED_PAGE, `Tab ${tabId} shows a page of the Overtake extension, which is for the user only. Navigate the tab to a web page (browser_navigate) or use another tab.`);
  return new OvertakeError(ErrorCode.LOCAL_FILE, `Tab ${tabId} shows a local file (${url.slice(0, 200)}): agents may not read pages opened from this computer's disk. Navigate the tab to a web page (browser_navigate) or use another tab.`);
}

/** How long a new child may wait on its setup before it is started anyway. */
const CHILD_SETUP_MS = 2000;
/** How long detach waits for what must happen right before it (see detach). */
const BEFORE_DETACH_MS = 1000;
/** How long a page has to go to about:blank when asked (see DebuggerManager.goBlank). */
const BLANK_MS = 5000;
/** How long an attach waits for the page: one held by a dialog answers only after it. */
const ATTACH_SETUP_MS = 5000;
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
  #onLocal: LocalListener;
  /** Tabs marked as showing (or going to) a local document, with its URL. */
  #local = new Map<number, string>();
  /** Bumped at every mark: a command whose tab was marked while it ran gives no result. */
  #localEpoch = new Map<number, number>();
  /** Sessions ("tabId:sessionId") where the agent's request interception is on. */
  #agentFetch = new Set<string>();
  /** Sessions (same key) where Runtime is on, so that their contexts are known. */
  #runtimeOn = new Set<string>();
  #worlds = new ExtensionWorlds(chrome.runtime.getManifest().name);
  /** Tabs whose history was looked at (see #startHistory). Kept for as long as the extension runs
   *  (storage.session), as this worker can restart. */
  #historySeen: Promise<Set<number>> = chrome.storage.session.get('historySeen').then((v) => new Set(Array.isArray(v.historySeen) ? v.historySeen as number[] : []), () => new Set());
  /** Tabs of Spaces that were there before this worker. */
  #carriedOver = new Set<number>();
  #starting = new Map<number, Promise<void>>();
  /** Blank frames that were there when their session ("tabId:sessionId") began: being looked at. */
  #frameChecks = new Map<string, Promise<void>>();

  constructor(onEvent: CdpEventListener, onDetach: DetachListener, onAttach: AttachListener, setupChild: ChildSetup = async () => {}, onLocal: LocalListener = () => {}) {
    this.#onEvent = onEvent;
    this.#onDetach = onDetach;
    this.#onAttach = onAttach;
    this.#setupChild = setupChild;
    this.#onLocal = onLocal;
    chrome.debugger.onEvent.addListener((source, method, params) => {
      const tabId = source.tabId;
      if (tabId === undefined || !this.#attached.has(tabId)) return;
      const sessionId = (source as { sessionId?: string }).sessionId;
      if (method === 'Fetch.requestPaused' && isOffLimits((params as { request?: { url?: string } })?.request?.url)) {
        // Ours (LOCAL_PATTERNS), or the agent's that matched a local file: the listener decides.
        const p = params as { requestId: string; request: { url: string } };
        this.markLocal(tabId, { url: p.request.url, phase: 'paused', paused: { requestId: p.requestId, sessionId } });
        return;
      }
      this.#worlds.onEvent(tabId, sessionId, method, params);
      const nav = eventUrl(method, params);
      if (nav && isOffLimits(nav.url)) this.markLocal(tabId, { url: nav.url, phase: nav.phase });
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
        if (child.type === 'iframe' && isBlankUrl(child.url)) this.#checkFrame(tabId, p.sessionId);
        void this.#startChild(tabId, p.sessionId, child, p.waitingForDebugger === true);
      } else if (method === 'Page.frameNavigated' && sessionId) {
        // A child attaches before it commits, so its URL is known only once it does.
        const { frame } = params as { frame: { id: string; url: string } };
        const child = this.#childSessions.get(tabId)?.get(sessionId);
        if (child && child.targetId === frame.id) child.url = frame.url;
      } else if (method === 'Target.detachedFromTarget') {
        const p = params as { sessionId: string };
        this.#childSessions.get(tabId)?.delete(p.sessionId);
        this.#agentFetch.delete(`${tabId}:${p.sessionId}`);
        this.#runtimeOn.delete(`${tabId}:${p.sessionId}`);
        this.#frameChecks.delete(`${tabId}:${p.sessionId}`);
        this.#clearContexts(tabId, p.sessionId);
      }
      // Nothing from a local document, or from the old one while a local one loads.
      if (this.#local.has(tabId)) return;
      this.#onEvent(tabId, sessionId, method, params);
    });
    chrome.debugger.onDetach.addListener((source, reason) => {
      const tabId = source.tabId;
      if (tabId === undefined) return;
      const was = this.#attached.delete(tabId);
      this.#forgetSessions(tabId);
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
        // After the setup, which may have turned on the agent's interception (local files are
        // paused with it); without it, pause local files alone.
        this.#setupChild(tabId, sessionId, child).catch(() => {}).then(() => (child.type !== 'iframe' || this.#agentFetch.has(`${tabId}:${sessionId}`)
          ? undefined : this.#command(tabId, 'Fetch.enable', { patterns: LOCAL_PATTERNS }, sessionId).catch(() => {}))),
        this.send(tabId, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId).catch(() => {}),
        child.type === 'iframe' ? this.send(tabId, 'Page.enable', {}, sessionId).catch(() => {}) : undefined,
      ]), late]);
    } finally {
      clearTimeout(timer);
      // Also while the tab is marked local: a child held forever would hang its page.
      if (waiting) await this.#command(tabId, 'Runtime.runIfWaitingForDebugger', {}, sessionId).catch(() => {});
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

  /** Marks the tab as showing, or loading, a local document and tells the listener. */
  markLocal(tabId: number, signal: LocalSignal) {
    const already = this.#local.has(tabId);
    this.#local.set(tabId, signal.url);
    this.#localEpoch.set(tabId, (this.#localEpoch.get(tabId) ?? 0) + 1);
    this.#onLocal(tabId, signal, already);
  }

  /** A top document that is not local committed in the tab, or nothing local is left in it: the
   *  mark is over. With epoch, only if no signal came since localMark gave it. */
  clearLocal(tabId: number, epoch?: number) {
    if (epoch !== undefined && this.#localEpoch.get(tabId) !== epoch) return;
    this.#local.delete(tabId);
  }

  localMark(tabId: number): { url: string; epoch: number } | undefined {
    const url = this.#local.get(tabId);
    return url === undefined ? undefined : { url, epoch: this.#localEpoch.get(tabId) ?? 0 };
  }

  /** The tab was in a Space before this worker started. */
  carriedOver(tabId: number) {
    this.#carriedOver.add(tabId);
  }

  /** The commands of the session wait for this, and are refused when the frame does not answer. */
  #checkFrame(tabId: number, sessionId: string) {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new OvertakeError(ErrorCode.CDP_ERROR, 'A frame of the page did not answer.')), ATTACH_SETUP_MS); });
    const check = Promise.race([this.#command<{ frameTree: FrameTree }>(tabId, 'Page.getFrameTree', {}, sessionId), late]).then(({ frameTree }) => {
      const origin = offLimitsOrigin(frameTree);
      if (origin) this.markLocal(tabId, { url: origin, phase: 'found' });
    }).finally(() => clearTimeout(timer));
    check.catch(() => {});
    this.#frameChecks.set(`${tabId}:${sessionId}`, check);
  }

  /** Before the first command in a tab: a tab from before this worker, or with blank pages behind
   *  it, starts its history at the page it shows, and that page must not be off limits. Refused when
   *  Chrome does not do it. */
  async #startHistory(tabId: number): Promise<void> {
    const seen = await this.#historySeen;
    if (seen.has(tabId)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const late = new Promise<never>((_, no) => { timer = setTimeout(() => no(new Error('the page does not answer; it may be busy or have a dialog open')), ATTACH_SETUP_MS); });
    late.catch(() => {});
    try {
      type History = { currentIndex: number; entries: { url: string }[] };
      const history = () => Promise.race([this.#command<History>(tabId, 'Page.getNavigationHistory', {}), late]);
      for (let h = await history(), i = 0; h.entries.length > 1 && (this.#carriedOver.has(tabId) || h.entries.some((e) => isBlankUrl(e.url))); h = await history(), i++) {
        // Chrome refuses it while the tab goes somewhere.
        if (i) await Promise.race([new Promise((r) => setTimeout(r, 100)), late]);
        await Promise.race([this.#command(tabId, 'Page.resetNavigationHistory', {}).catch(() => {}), late]);
      }
      // The page answers this one, so it is asked only where it matters.
      if (this.#carriedOver.has(tabId) || (await history()).entries.some((e) => isBlankUrl(e.url))) {
        const { frameTree } = await Promise.race([this.#command<{ frameTree: FrameTree }>(tabId, 'Page.getFrameTree', {}), late]);
        const origin = offLimitsOrigin(frameTree);
        if (origin) {
          this.markLocal(tabId, { url: origin, phase: 'found' });
          throw localError(tabId, origin);
        }
      }
    } catch (e) {
      if (e instanceof OvertakeError) throw e;
      throw new OvertakeError(ErrorCode.DEBUGGER_ATTACH_FAILED, `Could not prepare tab ${tabId}: ${e instanceof Error ? e.message : String(e)}. Try again, or open a new tab.`);
    } finally {
      clearTimeout(timer);
    }
    seen.add(tabId);
    this.#carriedOver.delete(tabId);
    await chrome.storage.session.set({ historySeen: [...seen] }).catch(() => {});
  }

  /** The tab is gone. */
  forgetLocal(tabId: number) {
    this.#carriedOver.delete(tabId);
    void this.#historySeen.then((seen) => { if (seen.delete(tabId)) return chrome.storage.session.set({ historySeen: [...seen] }); }).catch(() => {});
    this.#local.delete(tabId);
    this.#localEpoch.delete(tabId);
  }

  localUrl(tabId: number): string | undefined {
    return this.#local.get(tabId);
  }

  /** Fails a request for a local file that LOCAL_PATTERNS paused (the tab is marked by then). */
  async failLocalRequest(tabId: number, paused: { requestId: string; sessionId?: string }) {
    if (!this.#attached.has(tabId)) return;
    await this.#command(tabId, 'Fetch.failRequest', { requestId: paused.requestId, errorReason: 'BlockedByClient' }, paused.sessionId).catch(() => {});
  }

  #forgetSessions(tabId: number) {
    for (const set of [this.#agentFetch, this.#runtimeOn, this.#frameChecks]) for (const key of set.keys()) if (key.startsWith(`${tabId}:`)) set.delete(key);
    this.#worlds.forget(tabId);
  }

  /** The URL of a local document the tab shows: its own URL, a pending one, or any frame's. */
  async #localDocument(tabId: number, tab: chrome.tabs.Tab): Promise<string | undefined> {
    const marked = this.#local.get(tabId);
    if (marked !== undefined) return marked;
    const own = [tab.pendingUrl, tab.url].find(isOffLimits);
    if (own) return own;
    const frames = await chrome.webNavigation.getAllFrames({ tabId }).catch(() => null);
    return frames?.find((f) => isOffLimits(f.url))?.url;
  }

  isAttached(tabId: number): boolean {
    return this.#attached.has(tabId);
  }

  childSessions(tabId: number) {
    return [...(this.#childSessions.get(tabId) || new Map()).entries()].map(([sessionId, v]) => ({ sessionId, ...v }));
  }

  async ensureAttached(tabId: number): Promise<void> {
    // Attached, but not ready for commands before #startHistory is over.
    if (this.#attached.has(tabId)) return this.#starting.get(tabId);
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
    // First: view-source: of a local file is protected too, but the agent may leave this one.
    const local = await this.#localDocument(tabId, tab);
    if (local !== undefined) {
      if (!this.#local.has(tabId)) this.markLocal(tabId, { url: local, phase: 'found' });
      throw localError(tabId, local);
    }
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
    this.#forgetSessions(tabId);
    // Before anything else: from here on no local file loads in the tab unseen. A navigation
    // that started before this is seen by the webNavigation events (see main).
    const started = this.#command(tabId, 'Fetch.enable', { patterns: LOCAL_PATTERNS }).catch(() => {}).then(() => this.#startHistory(tabId));
    this.#starting.set(tabId, started);
    try {
      await started;
    } catch (e) {
      await this.detach(tabId, undefined, true);
      throw e;
    } finally {
      this.#starting.delete(tabId);
    }
    // Announce before auto-attach so child-session events arrive after the reset.
    this.#onAttach(tabId);
    // New children wait to start until #startChild has set them up.
    const autoAttach = this.send(tabId, 'Target.setAutoAttach', { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }).catch(() => {});
    // Agent windows open without focus, usually behind the user's window. macOS occlusion
    // then marks the page hidden: rAF and input acks crawl (clicks took 1-12 s in the
    // benchmark) and focus-aware sites pause ("paused while you were away"). Focus emulation
    // keeps the page visible and focused while attached, without taking real focus.
    const focus = this.send(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }).catch(() => {});
    let timer: ReturnType<typeof setTimeout> | undefined;
    await Promise.race([Promise.all([autoAttach, focus]), new Promise((r) => (timer = setTimeout(r, ATTACH_SETUP_MS)))]);
    clearTimeout(timer);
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
   *  that gets no answer does not hold the detach). `now`: neither waits, for a tab that got to a
   *  local document: what the agent set up on the session must not stay on it meanwhile. */
  async detach(tabId: number, before?: () => Promise<void>, now = false): Promise<void> {
    if (!this.#attached.has(tabId)) return;
    if (now) {
      this.#attached.delete(tabId);
      this.#forgetSessions(tabId);
      this.#childSessions.delete(tabId);
      this.#overlayContexts.delete(tabId);
      await chrome.debugger.detach({ tabId }).catch(() => {});
      return;
    }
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
    this.#forgetSessions(tabId);
    this.#childSessions.delete(tabId);
    this.#overlayContexts.delete(tabId);
    await chrome.debugger.detach({ tabId }).catch(() => {});
  }

  /** A command for the agent or for the extension's own work on the tab. Refused while the tab is
   *  marked local, and its result dropped when the tab was marked while it ran. */
  async send<T = unknown>(tabId: number, method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (!this.#attached.has(tabId)) throw new OvertakeError(ErrorCode.DEBUGGER_DETACHED, `Debugger is not attached to tab ${tabId}.`);
    const first = [this.#starting.get(tabId), sessionId && this.#frameChecks.get(`${tabId}:${sessionId}`)].filter(Boolean);
    if (first.length) await Promise.all(first);
    const local = this.#local.get(tabId);
    if (local !== undefined) throw localError(tabId, local);
    const epoch = this.#localEpoch.get(tabId);
    const result = await this.#command<T>(tabId, method, params, sessionId);
    const now = this.#local.get(tabId);
    if (now !== undefined || this.#localEpoch.get(tabId) !== epoch) throw localError(tabId, now ?? 'a local file');
    return result;
  }

  async #contextsKnown(tabId: number, method: string, params: Record<string, unknown>, sessionId?: string): Promise<void> {
    if (ExtensionWorlds.concerns(method, params) && !this.#runtimeOn.has(`${tabId}:${sessionId ?? ''}`)) await this.send(tabId, 'Runtime.enable', {}, sessionId);
  }

  /** What has to be asked of the page before sendForAgent. Every caller of that calls this first, and
   *  checks control after it: it can wait for the page, and sendForAgent does not ask again. */
  async knowWorlds(tabId: number, method: string, params: Record<string, unknown>, sessionId?: string): Promise<void> {
    await this.#contextsKnown(tabId, method, params, sessionId);
    // Such a binding also goes into worlds that come later, over a global there, and a world name can
    // be that of an extension that was not seen yet.
    if (method === 'Runtime.addBinding' && reachesOthers(params, this.#bindingReach(tabId, sessionId)) && (await this.#isGlobal(tabId, String(params.name), sessionId))) {
      throw new OvertakeError(ErrorCode.CDP_METHOD_DENIED, `${method} is not allowed here: "${String(params.name).slice(0, 80)}" is already a global, and the binding could replace it in a browser extension's world. Use another name.`);
    }
  }

  #bindingReach(tabId: number, sessionId?: string): BindingReach {
    const type = sessionId && this.#childSessions.get(tabId)?.get(sessionId)?.type;
    if (type && /worker|worklet/.test(type)) return 'worker';
    // Older versions refuse an empty world name (V8 before 14.4).
    return Number(/Chrome\/(\d+)/.exec(navigator.userAgent)?.[1]) >= 145 ? 'page' : 'every';
  }

  /** Whether every window has a global of that name. Asked in a new world: the page or the agent can
   *  have deleted it in the ones that are there. */
  async #isGlobal(tabId: number, name: string, sessionId?: string): Promise<boolean> {
    // Some are missing in a page that is not a secure context; the worker has those.
    if (name in globalThis) return true;
    const tree = await this.send<{ frameTree: { frame: { id: string } } }>(tabId, 'Page.getFrameTree', {}, sessionId).catch((e) => {
      // A worker: no extension has a script world there.
      if (sessionId && /wasn't found/.test(e instanceof Error ? e.message : '')) return null;
      throw e;
    });
    if (!tree) return false;
    const { executionContextId } = await this.send<{ executionContextId: number }>(tabId, 'Page.createIsolatedWorld', { frameId: tree.frameTree.frame.id, worldName: crypto.randomUUID() }, sessionId);
    const r = await this.send<{ result: { value?: unknown } }>(tabId, 'Runtime.evaluate', { contextId: executionContextId, expression: `${JSON.stringify(name)} in globalThis`, returnByValue: true }, sessionId);
    return r.result.value !== false;
  }

  /** A raw command of the agent: as send, but not into the script world of an extension (this one's
   *  overlay, or another's content script). Every raw command goes through here. */
  async sendForAgent<T = unknown>(tabId: number, method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    await this.#contextsKnown(tabId, method, params, sessionId);
    if (method === 'Page.navigate' && isBlankUrl(params.url)) return (await this.goBlank(tabId, String(params.url), params.frameId, sessionId)) as T;
    const checked = ExtensionWorlds.concerns(method, params) ? this.#worlds.check(tabId, sessionId, method, params, this.#bindingReach(tabId, sessionId)) : params;
    return this.send<T>(tabId, method, checked, sessionId).catch((e) => {
      // The agent named the context by number; answer as Chrome does for one that is gone.
      if (checked !== params && /uniqueContextId not found/i.test(e instanceof Error ? e.message : '')) throw new OvertakeError(ErrorCode.CDP_ERROR, `${method}: Cannot find context with specified id`);
      throw e;
    });
  }

  /** Page.navigate to about:blank, started by the page in the tab: the blank page then belongs to
   *  the page before it, as on the web. Keep it this way, never through Page.navigate or chrome.tabs. */
  async goBlank(tabId: number, url: string, frame?: unknown, sessionId?: string): Promise<{ frameId: string; loaderId?: string }> {
    type Tree = { frame: { id: string; loaderId: string; url: string }; childFrames?: Tree[] };
    const find = (t: Tree, id: unknown): Tree['frame'] | undefined => (id === undefined || t.frame.id === id ? t.frame : t.childFrames?.map((c) => find(c, id)).find(Boolean));
    const now = async () => find((await this.send<{ frameTree: Tree }>(tabId, 'Page.getFrameTree', {}, sessionId)).frameTree, frame);
    let over = false;
    const go = async () => {
      const from = await now();
      if (!from) throw new OvertakeError(ErrorCode.CDP_ERROR, 'Page.navigate: No frame with given id found');
      const { executionContextId } = await this.send<{ executionContextId: number }>(tabId, 'Page.createIsolatedWorld', { frameId: from.id, worldName: crypto.randomUUID() }, sessionId);
      if (over) return null;
      // As Page.navigate does: a new document also when the page is blank already, except when
      // only the fragment changes.
      const expression = `((to) => {
        if (/^(file|chrome-extension):/.test(self.origin) || /^(file|chrome-extension):/.test(location.protocol)) return 'refused';
        const bare = (u) => u.split('#')[0];
        const same = to.includes('#') && location.href !== to && bare(location.href) === bare(to);
        if (location.href === to) location.reload(); else location.href = to;
        return same;
      })(${JSON.stringify(new URL(url).href)})`;
      const r = await this.send<{ result: { value?: unknown } }>(tabId, 'Runtime.evaluate', { contextId: executionContextId, expression, returnByValue: true }, sessionId);
      if (r.result.value === 'refused') throw new OvertakeError(ErrorCode.PROTECTED_PAGE, 'Page.navigate: about:blank opens only from a web page here. Navigate the tab to a web page first.');
      if (r.result.value === true) return { frameId: from.id };
      while (!over) {
        const f = await now();
        if (f && f.loaderId !== from.loaderId) return { frameId: f.id, loaderId: f.loaderId };
        await new Promise((r) => setTimeout(r, 25));
      }
      return null;
    };
    let timer: ReturnType<typeof setTimeout> | undefined;
    const done = await Promise.race([go(), new Promise<null>((r) => { timer = setTimeout(() => r(null), BLANK_MS); })]).finally(() => { over = true; clearTimeout(timer); });
    if (!done) throw new OvertakeError(ErrorCode.CDP_ERROR, `Page.navigate: the page did not go to about:blank within ${BLANK_MS} ms. Navigate the tab to a web page instead, or open a new tab.`);
    return done;
  }

  /** For the extension's own clean-up that reads nothing from the page (lifting interception or
   *  emulation when the human gets the page): runs also while the tab is marked local. */
  sendOwn<T = unknown>(tabId: number, method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    return this.#command<T>(tabId, method, params, sessionId);
  }

  async #command<T = unknown>(tabId: number, method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    if (!this.#attached.has(tabId)) throw new OvertakeError(ErrorCode.DEBUGGER_DETACHED, `Debugger is not attached to tab ${tabId}.`);
    if (method === 'Page.captureScreenshot' && !sessionId && this.#detaching.has(tabId)) {
      throw new OvertakeError(ErrorCode.DEBUGGER_DETACHED, `The debugger is detaching from tab ${tabId}.`);
    }
    const target: chrome.debugger.Debuggee & { sessionId?: string } = { tabId };
    if (sessionId) target.sessionId = sessionId;
    // Interception keeps pausing local files: the agent's patterns are added to LOCAL_PATTERNS,
    // and turning the agent's off turns them back on alone. Fetch.disable also lets every paused
    // request go, which Fetch.enable would not; the two are sent together, with no answer
    // awaited between them.
    const key = `${tabId}:${sessionId ?? ''}`;
    let sendParams = params;
    let after: Promise<unknown> | undefined;
    const agentFetch = params.patterns !== LOCAL_PATTERNS;
    if (method === 'Fetch.enable' && agentFetch) {
      const own = Array.isArray(params.patterns) ? params.patterns : [{ urlPattern: '*' }];
      sendParams = { ...params, patterns: [...own, ...LOCAL_PATTERNS] };
    }
    try {
      const sent = chrome.debugger.sendCommand(target, method, sendParams);
      if (method === 'Fetch.disable') after = chrome.debugger.sendCommand(target, 'Fetch.enable', { patterns: LOCAL_PATTERNS }).catch(() => {});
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
      await after;
      if (method === 'Fetch.enable' && agentFetch) this.#agentFetch.add(key);
      else if (method === 'Fetch.disable') this.#agentFetch.delete(key);
      if (method === 'Runtime.enable') this.#runtimeOn.add(key);
      return result;
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      if (!this.#attached.has(tabId)) throw new OvertakeError(ErrorCode.DEBUGGER_DETACHED, `Debugger detached from tab ${tabId} during ${method}.`);
      throw new OvertakeError(ErrorCode.CDP_ERROR, `${method}: ${msg}`);
    }
  }
}

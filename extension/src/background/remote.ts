// Remote handoff, extension side (prototype, off unless the broker enables it). While a Space
// waits for the person after the agent's handoff, the broker's one-time page can show the tab
// that was handed off and send the person's input to it. See bridge/remote.ts.
//
// The input is the person's own. It goes straight to the tab through chrome.debugger, never
// through the agent's queue, input gate or cursor, and nothing of it reaches the agent: the
// screencast frames go only to the broker, and no event is emitted for the input. It is
// accepted only while the Space is still in the handoff the session was made for (same handoff,
// same owner, the same managed tab still in the Space). Anything else ends the session.

import type { ControlSnapshot } from '../../../shared/control.ts';
import type { ExtensionToBroker, RemoteInput, RemoteViewport } from '../../../shared/protocol.ts';

export interface RemoteDeps {
  /** The Space's control state, or null when the Space is gone. */
  control(spaceId: number): ControlSnapshot | null;
  /** Which handoff the Space is in: a number that changes with every agent handoff. */
  handoffId(spaceId: number): number | null;
  /** The managed tab the handoff is about: the Space window's active tab, if the agent manages it. */
  handoffTab(spaceId: number): Promise<number | null>;
  /** Whether a tab is still in the Space, and whether the agent manages it. */
  tabInSpace(spaceId: number, tabId: number): { managed: boolean } | null;
  /** Bring the tab to the front of its window (a background tab paints no frames). */
  activate(tabId: number): Promise<void>;
  /** The agent records this Space: a second screencast would disturb its recording. */
  recording(spaceId: number): boolean;
  /** Attach if needed and send one CDP command to the tab. */
  cdp(tabId: number, method: string, params?: Record<string, unknown>): Promise<unknown>;
  /** Send only if the debugger is still attached (teardown must not attach again). */
  cdpIfAttached(tabId: number, method: string, params?: Record<string, unknown>): Promise<unknown>;
  /** The human Give back (the same as the dock's button). */
  giveBack(spaceId: number): Promise<void>;
  /** The page size the agent set with Emulation.setDeviceMetricsOverride, to put back. */
  agentMetrics(tabId: number): Record<string, unknown> | null;
  /** A session started or ended for a Space (the dock shows it). */
  changed(spaceId: number): void;
  toBroker(msg: ExtensionToBroker): void;
  now?: () => number;
}

interface Session {
  sid: string;
  spaceId: number;
  owner: string | null;
  handoffId: number;
  /** The tab shown: the handed-off tab, or one the person switched to in the Space. */
  tabId: number;
  /** Tabs the session may show: the Space's managed tabs, and tabs opened from a shown tab
   *  during the session (a sign-in popup). Never another tab of the person's. */
  allowed: Set<number>;
  viewport: RemoteViewport | null;
  /** Bumped by view and unview: work started for an older value stops. */
  gen: number;
  viewing: boolean;
  /** Set while the tab carries this session's mobile viewport (or a command for it is out). */
  emulated: boolean;
  /** The viewport last sent, so a page that comes back at the same size sends nothing again. */
  emulatedAs: string | null;
  /** Showing the tab (view, unview, tab switches) runs one after another. */
  queue: Promise<unknown>;
  /** The person's input runs one after another, and Give back after the input sent before it.
   *  Kept apart from showing: a slow screencast start never holds Give back. */
  inputs: Promise<unknown>;
}

const KEY_CODES: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Backspace: { code: 'Backspace', vk: 8 },
  Tab: { code: 'Tab', vk: 9 },
  Escape: { code: 'Escape', vk: 27 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
};

/** Frames that arrive this long after a session stopped are still kept from the agent. */
const QUIET_MS = 3000;
/** Chrome can hold a command for a tab whose window it does not paint (covered, unfocused)
 *  until it paints again. No step waits longer than this, so a session never wedges. */
const STEP_MS = 4000;
const TEARDOWN_MS = 1500;
/** How long a teardown waits for the tab to paint at its restored size. */
const PAINT_MS = 1000;

/** What the relay did lately, for diagnosis: step names, timings, end reasons and Chrome's
 *  error messages. Never input, text or frames. The service worker keeps the last 100. */
export const remoteLog: string[] = [];
function note(text: string) {
  remoteLog.push(`${new Date().toISOString()} ${text}`);
  if (remoteLog.length > 100) remoteLog.shift();
  console.warn(`overtake remote handoff: ${text}`);
}

class StepTimeout extends Error {}

function bounded<T>(p: Promise<T>, ms: number, what = 'a step'): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  const started = Date.now();
  return Promise.race([p, new Promise<T>((_, reject) => {
    timer = setTimeout(() => {
      note(`${what} took over ${ms} ms`);
      reject(new StepTimeout(`${what} timed out`));
    }, ms);
  })]).finally(() => {
    clearTimeout(timer);
    if (Date.now() - started > 500) note(`${what} took ${Date.now() - started} ms`);
  });
}

/** Whether a Space still waits for the person in the handoff its session was made for. */
export function inHandoff(c: ControlSnapshot | null, owner: string | null): boolean {
  return !!c && c.control === 'USER_CONTROL' && c.userReason === 'handoff' && c.owner === owner && owner !== null;
}

export class RemoteRelay {
  #sessions = new Map<string, Session>();
  /** Arms still looking up their tab: the page's first messages wait for them. */
  #arming = new Map<string, Promise<void>>();
  #ending = new Map<number, Promise<unknown>>(); // spaceId -> teardown awaited by control actions
  #quiet = new Map<number, number>(); // tabId -> time until which its frames stay private
  /** Teardowns waiting for the tab to paint once more before its screencast stops. */
  #painted = new Map<number, Set<(width: number | undefined) => void>>();
  #deps: RemoteDeps;
  #now: () => number;

  constructor(deps: RemoteDeps) {
    this.#deps = deps;
    this.#now = deps.now ?? Date.now;
  }

  /** The broker made a session for the handoff `handoffId` of a Space. */
  arm(sid: string, spaceId: number, handoffId: number): Promise<void> {
    const p = this.#arm(sid, spaceId, handoffId).finally(() => this.#arming.delete(sid));
    this.#arming.set(sid, p);
    return p;
  }

  async #arm(sid: string, spaceId: number, handoffId: number) {
    const c = this.#deps.control(spaceId);
    const owner = c?.owner ?? null;
    if (!inHandoff(c, owner) || this.#deps.handoffId(spaceId) !== handoffId) {
      this.#deps.toBroker({ t: 'remoteEnded', sid, reason: 'left' });
      return;
    }
    const tabId = await this.#deps.handoffTab(spaceId);
    // The Space may have moved on while the tab was looked up.
    if (tabId === null || !inHandoff(this.#deps.control(spaceId), owner) || this.#deps.handoffId(spaceId) !== handoffId) {
      this.#deps.toBroker({ t: 'remoteEnded', sid, reason: tabId === null ? 'no-tab' : 'left' });
      return;
    }
    for (const s of [...this.#sessions.values()]) if (s.spaceId === spaceId) void this.end(s.sid, 'replaced', true);
    this.#sessions.set(sid, { sid, spaceId, owner, handoffId, tabId, allowed: new Set([tabId]), viewport: null, gen: 0, viewing: false, emulated: false, emulatedAs: null, queue: Promise.resolve(), inputs: Promise.resolve() });
    note(`session opened for Space ${spaceId}`);
    this.#deps.changed(spaceId);
  }

  /** The session, if it may still act; otherwise it ends. */
  #live(sid: string): Session | null {
    const s = this.#sessions.get(sid);
    if (!s) return null;
    if (!inHandoff(this.#deps.control(s.spaceId), s.owner) || this.#deps.handoffId(s.spaceId) !== s.handoffId) {
      void this.end(sid, 'left', true);
      return null;
    }
    if (!this.#deps.tabInSpace(s.spaceId, s.tabId) || !s.allowed.has(s.tabId)) {
      void this.end(sid, 'detached', true);
      return null;
    }
    return s;
  }

  #enqueue<T>(s: Session, op: () => Promise<T>): Promise<T | undefined> {
    const run = s.queue.then(op, op).catch(() => undefined);
    s.queue = run;
    return run;
  }

  #enqueueInput<T>(s: Session, op: () => Promise<T>): Promise<T | undefined> {
    const run = s.inputs.then(op, op).catch(() => undefined);
    s.inputs = run;
    return run;
  }

  /** The person's page is open: show the tab at the phone's size. */
  async view(sid: string, viewport: RemoteViewport): Promise<unknown> {
    await this.#arming.get(sid);
    const s = this.#sessions.get(sid);
    if (!s) return Promise.resolve();
    const gen = ++s.gen;
    s.viewport = viewport;
    return this.#enqueue(s, async () => {
      const ok = () => this.#live(sid) === s && s.gen === gen;
      if (!ok()) return;
      if (this.#deps.recording(s.spaceId)) return this.end(sid, 'recording', true);
      let started = false;
      try {
        await bounded(this.#deps.activate(s.tabId), STEP_MS, 'activate');
        if (!ok()) return;
        await bounded(this.#deps.cdp(s.tabId, 'Page.enable'), STEP_MS, 'Page.enable');
        if (!ok()) return;
        // The screencast first: while it runs Chrome paints the tab, and a covered or
        // unfocused window then applies the page size below without waiting for a repaint.
        // A screencast that still runs (the page came back before its old connection closed,
        // or the phone turned) is stopped first: Chrome refuses a second one.
        if (s.viewing) await bounded(this.#deps.cdp(s.tabId, 'Page.stopScreencast'), STEP_MS, 'stopScreencast');
        if (!ok()) return;
        s.viewing = true;
        await bounded(this.#deps.cdp(s.tabId, 'Page.startScreencast', {
          format: 'jpeg', quality: 60, everyNthFrame: 1,
          maxWidth: Math.round(Math.min(viewport.width * viewport.dpr, 1280)),
          maxHeight: Math.round(Math.min(viewport.height * viewport.dpr, 2400)),
        }), STEP_MS, 'startScreencast');
        started = true;
        if (!ok()) return;
        const size = JSON.stringify([viewport.width, viewport.height, viewport.dpr]);
        note(`showing at ${viewport.width}x${viewport.height}`);
        if (s.emulatedAs !== size) {
          // Marked before it is sent: if Chrome holds it, the teardown still puts the size back.
          s.emulated = true;
          s.emulatedAs = size;
          await bounded(this.#deps.cdp(s.tabId, 'Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.dpr, mobile: true }), STEP_MS, 'setDeviceMetricsOverride');
        }
      } catch (e) {
        // A held command is not the end: Chrome runs it when it paints the tab again, and the
        // page's next size or reconnect tries again. Anything else means the tab is gone.
        if (e instanceof StepTimeout) {
          s.emulatedAs = null;
          return;
        }
        note(`showing the tab failed: ${e instanceof Error ? e.message : String(e)}`);
        return this.end(sid, 'detached', true);
      } finally {
        // An unview or the end came while this ran: undo what it started after they cleaned up.
        if (!this.#sessions.has(sid)) {
          if (started) s.viewing = true;
          await this.#stop(s);
        } else if (s.gen !== gen && (started || s.viewing)) {
          s.viewing = false;
          await bounded(this.#deps.cdpIfAttached(s.tabId, 'Page.stopScreencast'), TEARDOWN_MS, 'stopScreencast').catch(() => {});
        }
      }
    });
  }

  /** The person switched tabs in the Space window. Follow to a managed tab of the Space or one
   *  opened from a shown tab; another tab of theirs is not shown (the page keeps the last one). */
  async tabActivated(spaceId: number, tabId: number, openerTabId?: number) {
    for (const s of [...this.#sessions.values()]) {
      if (s.spaceId !== spaceId || s.tabId === tabId) continue;
      const info = this.#deps.tabInSpace(spaceId, tabId);
      if (!info) continue;
      if (!info.managed && !s.allowed.has(tabId) && !(openerTabId !== undefined && s.allowed.has(openerTabId))) continue;
      s.allowed.add(tabId);
      const old = { ...s };
      const viewport = s.viewport;
      await this.#enqueue(s, async () => {
        await this.#stop(old as Session);
        s.viewing = false;
        s.emulated = false;
        s.emulatedAs = null;
        s.tabId = tabId;
      });
      if (viewport && this.#sessions.get(s.sid) === s) await this.view(s.sid, viewport);
    }
  }

  /** The page went away; it may come back with its resume key. Keep the session and its
   *  phone-sized page, stop sending frames. */
  async unview(sid: string): Promise<unknown> {
    await this.#arming.get(sid);
    const s = this.#sessions.get(sid);
    if (!s) return Promise.resolve();
    s.gen++;
    return this.#enqueue(s, async () => {
      if (s.viewing) await this.#stop(s, false);
    });
  }

  /** A screencast frame from a tab: true when the caller must not pass it to the agent. */
  onFrame(tabId: number, params: { data?: string; metadata?: { deviceWidth?: number; deviceHeight?: number } }): boolean {
    for (const done of [...(this.#painted.get(tabId) ?? [])]) done(params.metadata?.deviceWidth);
    let mine = false;
    for (const s of this.#sessions.values()) {
      if (s.tabId !== tabId) continue;
      mine = true;
      // The screencast starts before the resize. A desktop frame (or one from the
      // previous orientation) would map a tap to the wrong point on the resized tab.
      // Consume it here so it reaches neither the phone nor the agent. Only the width is
      // compared: it is what changes with the page size or a turned phone.
      if (!s.viewing || !s.viewport || typeof params.data !== 'string') continue;
      const { deviceWidth: width = 0, deviceHeight: height = 0 } = params.metadata ?? {};
      if (Math.round(width) !== s.viewport.width) continue;
      this.#deps.toBroker({ t: 'remoteFrame', sid: s.sid, data: params.data, width, height });
    }
    return mine || this.showing(tabId);
  }

  /** A tab is (or just was) shown remotely: its events must be kept from the agent. */
  showing(tabId: number): boolean {
    for (const s of this.#sessions.values()) if (s.tabId === tabId) return true;
    const until = this.#quiet.get(tabId);
    if (until === undefined) return false;
    if (this.#now() < until) return true;
    this.#quiet.delete(tabId);
    return false;
  }

  /** Whether a Space has a remote session (the dock offers Take over then). */
  active(spaceId: number): boolean {
    for (const s of this.#sessions.values()) if (s.spaceId === spaceId) return true;
    return false;
  }

  /** The person's input from the page, in order. Refused unless the session may still act;
   *  checked again before every step. */
  async input(sid: string, input: RemoteInput): Promise<boolean> {
    await this.#arming.get(sid);
    const s = this.#sessions.get(sid);
    if (!s) return false;
    // Input waits for the tab to be shown (what the person tapped on); Give back only for input.
    const shown = s.queue;
    return this.#enqueueInput(s, async () => {
      await shown;
      const send = async (method: string, params: Record<string, unknown>) => {
        if (this.#live(sid) !== s || !s.viewing) {
          note(`input refused (${input.type}): ${this.#sessions.get(sid) === s ? 'the tab is not shown yet' : 'the session ended'}`);
          throw new Error('ended');
        }
        await bounded(this.#deps.cdpIfAttached(s.tabId, method, params), STEP_MS, method);
      };
      note(`input ${input.type}`);
      switch (input.type) {
        case 'tap': {
          const at = { x: input.x, y: input.y };
          await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
          await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount: 1 });
          // Release whatever was pressed, even if the session ended in between.
          await bounded(this.#deps.cdpIfAttached(s.tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount: 1 }), STEP_MS);
          break;
        }
        case 'scroll':
          await send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: input.x, y: input.y, deltaX: input.dx, deltaY: input.dy });
          break;
        case 'text':
          await send('Input.insertText', { text: input.text });
          break;
        case 'key': {
          const k = KEY_CODES[input.key];
          if (!k) return false;
          await send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', key: input.key, code: k.code, windowsVirtualKeyCode: k.vk, ...(k.text ? { text: k.text } : {}) });
          await bounded(this.#deps.cdpIfAttached(s.tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', key: input.key, code: k.code, windowsVirtualKeyCode: k.vk }), STEP_MS);
          break;
        }
      }
      return true;
    }).then((r) => r === true);
  }

  /** The page's Give back: the human Give back, after the input sent before it. */
  async giveBack(sid: string): Promise<unknown> {
    await this.#arming.get(sid);
    const s = this.#sessions.get(sid);
    if (!s) return Promise.resolve();
    return this.#enqueueInput(s, async () => {
      if (this.#live(sid) !== s) return;
      await this.#deps.giveBack(s.spaceId).catch(() => this.end(sid, 'left', true));
    });
  }

  /** A Space's control changed. Anything but the same handoff ends its session. */
  controlChanged(spaceId: number, reason: string) {
    for (const s of [...this.#sessions.values()]) {
      if (s.spaceId === spaceId && (!inHandoff(this.#deps.control(spaceId), s.owner) || this.#deps.handoffId(spaceId) !== s.handoffId)) {
        void this.end(s.sid, reason, true);
      }
    }
  }

  /** End every session of a Space (Take over, Stop, close). */
  endSpace(spaceId: number, reason: string): Promise<unknown> {
    // end() revokes input and closes the phone before waiting for a restored
    // frame. A Give back during that wait must still finish after Take over.
    const pending = this.#ending.get(spaceId);
    const sessions = [...this.#sessions.values()].filter((s) => s.spaceId === spaceId);
    if (!sessions.length) return pending ?? Promise.resolve();
    const done = Promise.all([pending, ...sessions.map((s) => this.end(s.sid, reason, true))]).finally(() => {
      if (this.#ending.get(spaceId) === done) this.#ending.delete(spaceId);
    });
    this.#ending.set(spaceId, done);
    return done;
  }

  /** The tab left its Space, closed, or lost its debugger. */
  tabGone(tabId: number) {
    for (const s of [...this.#sessions.values()]) if (s.tabId === tabId) void this.end(s.sid, 'detached', true);
  }

  /** The broker went away: its timers and pages are gone, so end everything here too. */
  endAll(reason: string): Promise<unknown> {
    return Promise.all([...this.#sessions.keys()].map((sid) => this.end(sid, reason, false)));
  }

  async end(sid: string, reason: string, tellBroker: boolean) {
    await this.#arming.get(sid);
    const s = this.#sessions.get(sid);
    if (!s) return;
    this.#sessions.delete(sid);
    s.gen++;
    this.#quiet.set(s.tabId, this.#now() + QUIET_MS);
    note(`session for Space ${s.spaceId} ended: ${reason}`);
    if (tellBroker) this.#deps.toBroker({ t: 'remoteEnded', sid, reason });
    this.#deps.changed(s.spaceId);
    await this.#stop(s);
    this.#quiet.set(s.tabId, this.#now() + QUIET_MS);
  }

  /** Wait for a frame no longer at the phone's width (frames already on their way come first). */
  #nextPaint(tabId: number, ms: number, phoneWidth: number | undefined): Promise<void> {
    return new Promise<void>((resolve) => {
      let set = this.#painted.get(tabId);
      if (!set) this.#painted.set(tabId, (set = new Set()));
      const finish = () => {
        clearTimeout(timer);
        set!.delete(check);
        if (!set!.size) this.#painted.delete(tabId);
        resolve();
      };
      const check = (width: number | undefined) => {
        if (width === undefined || width !== phoneWidth) finish();
      };
      const timer = setTimeout(() => {
        note('no frame at the restored size came in time');
        finish();
      }, ms);
      set.add(check);
    });
  }

  get size() {
    return this.#sessions.size;
  }

  /** Stop the screencast and, unless the page may come back, put the agent's page size back.
   *  Only on a tab that still has the debugger: teardown never attaches again. */
  async #stop(s: Session, restore = true) {
    // The page size first, while the screencast still keeps the tab painted: Chrome applies
    // it at once then. Waited for only briefly, so Give back never hangs on a covered window.
    if (restore && s.emulated) {
      s.emulated = false;
      s.emulatedAs = null;
      const agent = this.#deps.agentMetrics(s.tabId);
      const restored = await bounded(agent
        ? this.#deps.cdpIfAttached(s.tabId, 'Emulation.setDeviceMetricsOverride', agent)
        : this.#deps.cdpIfAttached(s.tabId, 'Emulation.clearDeviceMetricsOverride'), TEARDOWN_MS, 'restore page size').then(() => true, () => false);
      // Chrome hands a tab it does not show (a covered window) its new size only when it paints
      // it. The screencast still makes it paint: let one frame come at the new size first.
      if (restored && s.viewing) await this.#nextPaint(s.tabId, PAINT_MS, s.viewport?.width);
    }
    if (s.viewing) {
      s.viewing = false;
      await bounded(this.#deps.cdpIfAttached(s.tabId, 'Page.stopScreencast'), TEARDOWN_MS, 'stopScreencast').catch(() => {});
    }
  }
}

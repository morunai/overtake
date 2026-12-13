// Remote handoff, extension side (prototype, off unless the broker enables it). While a Space
// waits for the person after the agent's handoff, the broker's one-time page can show the
// Space's active tab and send the person's input to it. See bridge/remote.ts.
//
// The input is the person's own. It goes straight to the tab through chrome.debugger, never
// through the agent's queue, input gate or cursor, and nothing of it reaches the agent: the
// screencast frames go only to the broker, and no event is emitted for the input. It is
// accepted only while the Space is still in the agent's handoff (USER_CONTROL, reason handoff,
// same owner). Anything else ends the session.

import type { ControlSnapshot } from '../../../shared/control.ts';
import type { ExtensionToBroker, RemoteInput, RemoteViewport } from '../../../shared/protocol.ts';

export interface RemoteDeps {
  /** The Space's control state, or null when the Space is gone. */
  control(spaceId: number): ControlSnapshot | null;
  /** The tab to show: the Space window's active tab, or null. */
  activeTab(spaceId: number): Promise<number | null>;
  /** The agent records this Space: a second screencast would disturb its recording. */
  recording(spaceId: number): boolean;
  /** Attach if needed and send one CDP command to the tab. */
  cdp(tabId: number, method: string, params?: Record<string, unknown>): Promise<unknown>;
  /** The human Give back (the same as the dock's button). */
  giveBack(spaceId: number): Promise<void>;
  /** The page size the agent set with Emulation.setDeviceMetricsOverride, to put back. */
  agentMetrics(tabId: number): Record<string, unknown> | null;
  toBroker(msg: ExtensionToBroker): void;
}

interface Session {
  sid: string;
  spaceId: number;
  owner: string | null;
  tabId: number | null;
  viewport: RemoteViewport | null;
  viewing: boolean;
  /** Set while the tab carries this session's mobile viewport. */
  emulated: number | null;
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

/** Whether a Space still waits for the person in the handoff its session was made for. */
export function inHandoff(c: ControlSnapshot | null, owner: string | null): boolean {
  return !!c && c.control === 'USER_CONTROL' && c.userReason === 'handoff' && c.owner === owner;
}

export class RemoteRelay {
  #sessions = new Map<string, Session>();
  #deps: RemoteDeps;

  constructor(deps: RemoteDeps) {
    this.#deps = deps;
  }

  /** The broker made a session for a handoff that just happened. */
  arm(sid: string, spaceId: number) {
    const c = this.#deps.control(spaceId);
    if (!c || !inHandoff(c, c.owner)) {
      this.#deps.toBroker({ t: 'remoteEnded', sid, reason: 'left' });
      return;
    }
    for (const s of [...this.#sessions.values()]) if (s.spaceId === spaceId) void this.end(s.sid, 'replaced', false);
    this.#sessions.set(sid, { sid, spaceId, owner: c.owner, tabId: null, viewport: null, viewing: false, emulated: null });
  }

  #live(sid: string): Session | null {
    const s = this.#sessions.get(sid);
    if (!s) return null;
    if (!inHandoff(this.#deps.control(s.spaceId), s.owner)) {
      void this.end(sid, 'left', true);
      return null;
    }
    return s;
  }

  /** The person's page is open: show the active tab at the phone's size. */
  async view(sid: string, viewport: RemoteViewport) {
    const s = this.#live(sid);
    if (!s) return;
    if (this.#deps.recording(s.spaceId)) return this.end(sid, 'recording', true);
    const tabId = await this.#deps.activeTab(s.spaceId);
    if (tabId === null) return this.end(sid, 'no-tab', true);
    if (s.viewing && s.tabId !== null && s.tabId !== tabId) await this.#stop(s);
    s.tabId = tabId;
    s.viewport = viewport;
    try {
      await this.#deps.cdp(tabId, 'Emulation.setDeviceMetricsOverride', { width: viewport.width, height: viewport.height, deviceScaleFactor: viewport.dpr, mobile: true });
      s.emulated = tabId;
      await this.#deps.cdp(tabId, 'Page.enable');
      await this.#deps.cdp(tabId, 'Page.startScreencast', {
        format: 'jpeg', quality: 60, everyNthFrame: 1,
        maxWidth: Math.round(Math.min(viewport.width * viewport.dpr, 1280)),
        maxHeight: Math.round(Math.min(viewport.height * viewport.dpr, 2400)),
      });
      s.viewing = true;
    } catch {
      return this.end(sid, 'detached', true);
    }
    if (!this.#sessions.has(sid)) await this.#stop(s); // ended while starting
  }

  /** The page went away; it may come back with its resume key. Keep the session. */
  async unview(sid: string) {
    const s = this.#sessions.get(sid);
    if (s?.viewing) await this.#stop(s, false);
  }

  /** A screencast frame from a tab: true when it belongs to a remote session (the caller must
   *  then not pass it to the agent). */
  onFrame(tabId: number, params: { data?: string; metadata?: { deviceWidth?: number; deviceHeight?: number } }): boolean {
    let mine = false;
    for (const s of this.#sessions.values()) {
      if (s.tabId !== tabId || !s.viewing) continue;
      mine = true;
      if (typeof params.data === 'string') {
        this.#deps.toBroker({ t: 'remoteFrame', sid: s.sid, data: params.data, width: params.metadata?.deviceWidth ?? s.viewport?.width ?? 0, height: params.metadata?.deviceHeight ?? s.viewport?.height ?? 0 });
      }
    }
    return mine;
  }

  /** A tab shown remotely. */
  showing(tabId: number): boolean {
    for (const s of this.#sessions.values()) if (s.tabId === tabId && (s.viewing || s.emulated !== null)) return true;
    return false;
  }

  /** The person's input from the page. Refused unless the Space still waits in the handoff. */
  async input(sid: string, input: RemoteInput): Promise<boolean> {
    const s = this.#live(sid);
    if (!s || !s.viewing || s.tabId === null) return false;
    const tab = s.tabId;
    const send = (method: string, params: Record<string, unknown>) => this.#deps.cdp(tab, method, params);
    try {
      switch (input.type) {
        case 'tap': {
          const at = { x: input.x, y: input.y };
          await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
          await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount: 1 });
          await send('Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount: 1 });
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
          await send('Input.dispatchKeyEvent', { type: 'keyUp', key: input.key, code: k.code, windowsVirtualKeyCode: k.vk });
          break;
        }
      }
      return true;
    } catch {
      return false;
    }
  }

  /** The page's Give back: the human Give back, which then ends the session. */
  async giveBack(sid: string) {
    const s = this.#live(sid);
    if (!s) return;
    await this.#deps.giveBack(s.spaceId).catch(() => this.end(sid, 'left', true));
  }

  /** A Space's control changed. Anything but the same handoff ends its session. */
  controlChanged(spaceId: number, reason: string) {
    for (const s of [...this.#sessions.values()]) {
      if (s.spaceId === spaceId && !inHandoff(this.#deps.control(spaceId), s.owner)) void this.end(s.sid, reason, true);
    }
  }

  /** End every session of a Space (Take over, Stop, close). */
  endSpace(spaceId: number, reason: string) {
    for (const s of [...this.#sessions.values()]) if (s.spaceId === spaceId) void this.end(s.sid, reason, true);
  }

  /** The debugger left a tab: its session cannot show it any more. */
  tabDetached(tabId: number) {
    for (const s of [...this.#sessions.values()]) {
      if (s.tabId === tabId) {
        s.viewing = false;
        s.emulated = null;
        void this.end(s.sid, 'detached', true);
      }
    }
  }

  async end(sid: string, reason: string, tellBroker: boolean) {
    const s = this.#sessions.get(sid);
    if (!s) return;
    this.#sessions.delete(sid);
    if (tellBroker) this.#deps.toBroker({ t: 'remoteEnded', sid, reason });
    await this.#stop(s);
  }

  get size() {
    return this.#sessions.size;
  }

  /** Stop the screencast and, unless the page may come back, put the agent's page size back. */
  async #stop(s: Session, restore = true) {
    const tab = s.tabId;
    if (tab === null) return;
    if (s.viewing) {
      s.viewing = false;
      await this.#deps.cdp(tab, 'Page.stopScreencast').catch(() => {});
    }
    if (restore && s.emulated !== null) {
      const tabId = s.emulated;
      s.emulated = null;
      const agent = this.#deps.agentMetrics(tabId);
      await (agent
        ? this.#deps.cdp(tabId, 'Emulation.setDeviceMetricsOverride', agent)
        : this.#deps.cdp(tabId, 'Emulation.clearDeviceMetricsOverride')
      ).catch(() => {});
    }
  }
}

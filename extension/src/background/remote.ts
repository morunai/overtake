// Remote handoff, extension side (experimental, off until the person turns it on). While a Space
// waits for the person after an agent's handoff, a phone they paired can show the handed-off tab
// and send their input to it. See bridge/remote.ts and docs/remote-handoff.md.
//
// The input is the person's own: it goes straight to the tab, never through the agent's queue,
// input gate or cursor. A session starts and ends with a new debugger session on the tab, so
// nothing the agent set up in the old one (bindings, scripts for new documents, traces, request
// interception) sees what is typed, and no event of the tab in between reaches the agent.

import type { DebuggerManager } from './debugger.ts';
import type { ControlSnapshot } from '../../../shared/control.ts';
import type { ExtensionToBroker, RemoteInput, RemoteOp, RemotePage, RemoteViewport } from '../../../shared/protocol.ts';
import { fieldTask, type FieldKind, type FieldTask } from './remote-fields.ts';

export interface RemoteDeps {
  control(spaceId: number): ControlSnapshot | null;
  /** The managed tab the handoff is about. */
  handoffTab(spaceId: number): Promise<number | null>;
  tabInSpace(spaceId: number, tabId: number): boolean;
  /** Bring the tab to the front of its window (a background tab paints nothing). */
  activate(tabId: number): Promise<void>;
  /** A new debugger session on the tab: the old one, with all the agent did in it, is dropped. */
  fresh(tabId: number): Promise<void>;
  /** Drop the debugger session, with the phone's page size. */
  drop(tabId: number): Promise<void>;
  /** One command, only while the debugger is attached. */
  cdp(tabId: number, method: string, params?: Record<string, unknown>, sessionId?: string): Promise<unknown>;
  /** The debugger session of the cross-site frame that has the caret, if one has it. */
  focusedSession(tabId: number): Promise<string | undefined>;
  /** The tab's address, from Chrome and not from the page. */
  url(tabId: number): Promise<string | undefined>;
  reload(tabId: number): Promise<void>;
  /** Run fieldTask in every frame, in the extension's own world. */
  fields(tabId: number, task: FieldTask): Promise<Awaited<ReturnType<typeof fieldTask>>[]>;
  /** The human Give back (the same as the dock's button). */
  giveBack(spaceId: number): Promise<void>;
  changed(spaceId: number): void;
  toBroker(msg: ExtensionToBroker): void;
}

interface Session {
  sid: string;
  spaceId: number;
  owner: string;
  tabId: number;
  /** Tabs the session may show: the handed-off tab, and tabs opened from a shown one. */
  tabs: Set<number>;
  viewport: RemoteViewport;
  viewing: boolean;
  detaches: number;
  /** A picture of the phone's size came since the size was set. */
  sized: boolean;
  frame: { data: string; width: number; height: number } | null;
  sentAt: number;
  /** Everything about a session runs one after another, input too: it needs what came before. */
  queue: Promise<unknown>;
}

const KEYS: Record<string, { code: string; vk: number; text?: string }> = {
  Enter: { code: 'Enter', vk: 13, text: '\r' },
  Backspace: { code: 'Backspace', vk: 8 },
  Tab: { code: 'Tab', vk: 9 },
  Escape: { code: 'Escape', vk: 27 },
  ArrowLeft: { code: 'ArrowLeft', vk: 37 },
  ArrowUp: { code: 'ArrowUp', vk: 38 },
  ArrowRight: { code: 'ArrowRight', vk: 39 },
  ArrowDown: { code: 'ArrowDown', vk: 40 },
};
/** Chrome can hold a command for a window it does not paint. No step waits longer than this. */
const STEP_MS = 4000;
/** At most about eight pictures a second: they share the native port with the agents' work. */
const FRAME_MS = 120;

function bounded<T>(p: Promise<T>, ms = STEP_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<T>((_, no) => { timer = setTimeout(() => no(new Error('timed out')), ms); })]).finally(() => clearTimeout(timer));
}

/** Chrome gives keys sent to the tab to its top document only. A form in a cross-site frame has its
 *  own session. Asked in a world of its own, so a page cannot claim the caret and get a password
 *  meant for another one. */
export async function focusedFrameSession(dbg: Pick<DebuggerManager, 'childSessions' | 'send'>, tabId: number): Promise<string | undefined> {
  const found = await Promise.all(dbg.childSessions(tabId).filter((c) => c.type === 'iframe').map(async (c) => {
    try {
      const { executionContextId } = await bounded(dbg.send<{ executionContextId: number }>(tabId, 'Page.createIsolatedWorld', { frameId: c.targetId, worldName: 'overtake-remote' }, c.sessionId), 1000);
      const { result } = await bounded(dbg.send<{ result: { value?: string } }>(tabId, 'Runtime.evaluate', { contextId: executionContextId, returnByValue: true, expression: "document.hasFocus() ? (/^I?FRAME$/.test(document.activeElement?.tagName ?? '') ? 'inside' : 'here') : 'no'" }, c.sessionId), 1000);
      return { id: c.sessionId, at: result.value };
    } catch {
      return { id: c.sessionId, at: 'no' };
    }
  }));
  // 'inside': the caret is in a frame of that frame, with a session of its own or of the same site.
  return (found.find((f) => f.at === 'here') ?? found.find((f) => f.at === 'inside'))?.id;
}

/** Whether a Space waits for the person in an agent's handoff. */
export function inHandoff(c: ControlSnapshot | null): c is ControlSnapshot & { owner: string } {
  return !!c && c.control === 'USER_CONTROL' && c.userReason === 'handoff' && c.owner !== null;
}

/** What the phone shows as the address: scheme and host only. */
export function whereOf(url: string | undefined): { host: string; secure: boolean } {
  try {
    const u = new URL(url ?? '');
    if (u.protocol === 'https:' || u.protocol === 'http:') return { host: u.host, secure: u.protocol === 'https:' };
    return { host: u.protocol, secure: false };
  } catch {
    return { host: 'unknown', secure: false };
  }
}

export class RemoteRelay {
  #sessions = new Map<string, Session>();
  #deps: RemoteDeps;

  constructor(deps: RemoteDeps) {
    this.#deps = deps;
  }

  on(sid: string, op: RemoteOp): Promise<unknown> {
    if (op.op === 'open') return this.#open(sid, op.spaceId, op.viewport);
    const s = this.#sessions.get(sid);
    if (!s) return Promise.resolve();
    switch (op.op) {
      case 'view': return this.#run(s, async () => {
        s.viewport = op.viewport;
        await this.#show(s);
      });
      case 'unview': return this.#run(s, async () => {
        s.viewing = false;
        await bounded(this.#deps.cdp(s.tabId, 'Page.stopScreencast')).catch(() => {});
      });
      case 'input': return this.#run(s, () => this.#input(s, op.input));
      case 'giveback': return this.#run(s, () => this.#giveBack(s, op.fields));
      case 'end': return this.end(s, op.reason, false);
    }
  }

  async #open(sid: string, spaceId: number, viewport: RemoteViewport) {
    await this.endSpace(spaceId, 'replaced');
    const c = this.#deps.control(spaceId);
    const tabId = inHandoff(c) ? await this.#deps.handoffTab(spaceId) : null;
    if (!inHandoff(c) || tabId === null || !this.#waits(spaceId, c.owner)) {
      this.#deps.toBroker({ t: 'remoteEnded', sid, reason: inHandoff(c) ? 'no-tab' : 'left' });
      return;
    }
    const s: Session = { sid, spaceId, owner: c.owner, tabId, tabs: new Set([tabId]), viewport, viewing: false, detaches: 0, sized: false, frame: null, sentAt: 0, queue: Promise.resolve() };
    this.#sessions.set(sid, s);
    this.#deps.changed(spaceId);
    await this.#run(s, () => this.#enter(s, tabId));
  }

  #waits(spaceId: number, owner: string) {
    const c = this.#deps.control(spaceId);
    return inHandoff(c) && c.owner === owner;
  }

  /** The session may still act. Checked before every step: control can change at any time. */
  #live(s: Session): boolean {
    return this.#sessions.get(s.sid) === s && this.#waits(s.spaceId, s.owner) && this.#deps.tabInSpace(s.spaceId, s.tabId);
  }

  #run(s: Session, op: () => Promise<unknown>): Promise<unknown> {
    const run = s.queue.then(() => (this.#live(s) ? op() : undefined)).catch(() => {});
    s.queue = run;
    return run;
  }

  async #enter(s: Session, tabId: number) {
    s.tabId = tabId;
    s.tabs.add(tabId);
    try {
      await bounded(this.#deps.activate(tabId));
      await bounded(this.#deps.fresh(tabId), 8000);
      if (!this.#live(s)) return void (await this.#deps.drop(tabId));
      await bounded(this.#deps.cdp(tabId, 'Page.enable'));
      // The Space's window is rarely the focused one: without this the page has no caret.
      await bounded(this.#deps.cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }));
    } catch {
      return void this.end(s, 'detached', true);
    }
    await this.#show(s);
    await this.where(tabId);
  }

  /** Show the tab at the phone's size. */
  async #show(s: Session) {
    const { width, height, dpr } = s.viewport;
    const start = () => bounded(this.#deps.cdp(s.tabId, 'Page.startScreencast', { format: 'jpeg', quality: 60, everyNthFrame: 1, maxWidth: Math.round(Math.min(width * dpr, 1200)), maxHeight: Math.round(Math.min(height * dpr, 2600)) })).catch(() => {});
    const stop = () => bounded(this.#deps.cdp(s.tabId, 'Page.stopScreencast')).catch(() => {});
    if (s.viewing) await stop();
    s.viewing = true;
    s.sized = false;
    s.frame = null;
    // The screencast first: while it runs Chrome paints the tab, also in a covered window, and
    // applies the page size at once.
    await start();
    if (!this.#live(s)) return;
    // The screen's own pixel ratio (0): with another one Chrome lays out cross-site frames at a
    // wrong size, and taps in them miss.
    const size = () => bounded(this.#deps.cdp(s.tabId, 'Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 0, mobile: true })).catch(() => {});
    await size();
    // Now and then the pictures stay at the old size. Setting it once more, from the start, helps.
    for (let i = 0; i < 50 && !s.sized && this.#live(s); i++) {
      if (i % 8 === 7) {
        await stop();
        await bounded(this.#deps.cdp(s.tabId, 'Emulation.clearDeviceMetricsOverride')).catch(() => {});
        await start();
        await size();
      }
      await new Promise((r) => setTimeout(r, 60));
    }
    await this.#tell(s, { field: await this.#kind(s) });
  }

  async #tell(s: Session, page: RemotePage) {
    if (this.#sessions.get(s.sid) === s) this.#deps.toBroker({ t: 'remotePage', sid: s.sid, page });
  }

  /** A picture of the tab from Chrome. */
  onFrame(tabId: number, params: { data?: string; sessionId?: number; metadata?: { deviceWidth?: number; deviceHeight?: number } }) {
    const s = [...this.#sessions.values()].find((x) => x.tabId === tabId);
    // At once: a picture Chrome holds back for a late acknowledgement is lost, and on a page that
    // stands still no other one follows.
    void this.#deps.cdp(tabId, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
    const { deviceWidth: width = 0, deviceHeight: height = 0 } = params.metadata ?? {};
    // A picture from before the resize would put a tap in the wrong place.
    if (!s?.viewing || typeof params.data !== 'string' || Math.round(width) !== s.viewport.width) return;
    s.sized = true;
    // The latest one always goes out, the ones in between do not.
    const first = s.frame === null;
    s.frame = { data: params.data, width, height };
    if (first) setTimeout(() => this.#sendFrame(s), Math.max(0, s.sentAt + FRAME_MS - Date.now()));
  }

  #sendFrame(s: Session) {
    const { frame } = s;
    s.frame = null;
    if (!frame || !s.viewing || this.#sessions.get(s.sid) !== s) return;
    s.sentAt = Date.now();
    this.#deps.toBroker({ t: 'remoteFrame', sid: s.sid, ...frame });
  }

  /** The tab is shown on a phone: its events are the person's. */
  showing(tabId: number): boolean {
    for (const s of this.#sessions.values()) if (s.tabs.has(tabId)) return true;
    return false;
  }

  active(spaceId: number): boolean {
    for (const s of this.#sessions.values()) if (s.spaceId === spaceId) return true;
    return false;
  }

  get size() {
    return this.#sessions.size;
  }

  dialog(tabId: number, dialog: { type: string; message: string } | null) {
    for (const s of this.#sessions.values()) if (s.tabId === tabId) void this.#tell(s, { dialog });
  }

  /** The tab's address may have changed. */
  async where(tabId: number) {
    for (const s of this.#sessions.values()) if (s.tabId === tabId) await this.#tell(s, whereOf(await this.#deps.url(tabId)));
  }

  async #kind(s: Session): Promise<FieldKind | null> {
    const r = await bounded(this.#deps.fields(s.tabId, 'kind'), 1500).catch(() => []);
    return r.find((x) => x.kind)?.kind ?? null;
  }

  async #input(s: Session, input: RemoteInput) {
    if (!s.viewing) return;
    const send = async (method: string, params: Record<string, unknown>, sessionId?: string) => {
      if (!this.#live(s)) throw new Error('ended');
      await bounded(this.#deps.cdp(s.tabId, method, params, sessionId));
    };
    // The frame with the caret, once per input: a code typed in one go stays in one frame.
    const frame = input.type === 'text' || input.type === 'key' ? await this.#deps.focusedSession(s.tabId) : undefined;
    const key = async (k: { key: string; code?: string; vk: number; text?: string }) => {
      const base = { key: k.key, ...(k.code ? { code: k.code } : {}), windowsVirtualKeyCode: k.vk };
      await send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...base, ...(k.text ? { text: k.text } : {}) }, frame);
      // Let go of what was pressed, also when the session ended in between.
      await bounded(this.#deps.cdp(s.tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base }, frame)).catch(() => {});
    };
    switch (input.type) {
      case 'dialog':
        return send('Page.handleJavaScriptDialog', { accept: input.accept });
      case 'reload':
        return this.#deps.reload(s.tabId);
      case 'scroll':
        return send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: input.x, y: input.y, deltaX: input.dx, deltaY: input.dy });
      case 'tap': {
        const at = { x: input.x, y: input.y, pointerType: 'mouse' };
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount: 1 });
        await bounded(this.#deps.cdp(s.tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount: 1 })).catch(() => {});
        break;
      }
      case 'text':
        // Before it is typed: the field may send itself off with the last character.
        await bounded(this.#deps.fields(s.tabId, 'typed'), 1500).catch(() => {});
        // Real keys for plain text: a code split into one box per digit moves on by itself.
        if (/^[\x20-\x7e]{1,64}$/.test(input.text)) {
          for (const c of input.text) await key({ key: c, vk: /[a-z0-9]/i.test(c) ? c.toUpperCase().charCodeAt(0) : 0, text: c });
        } else await send('Input.insertText', { text: input.text }, frame);
        await bounded(this.#deps.fields(s.tabId, 'typed'), 1500).catch(() => {});
        break;
      case 'key':
        await key({ key: input.key, ...KEYS[input.key] });
        break;
    }
    await this.#tell(s, { field: await this.#kind(s) });
  }

  async #giveBack(s: Session, fields: 'ask' | 'clear' | 'keep') {
    if (fields === 'clear') await bounded(this.#deps.fields(s.tabId, 'clear'), 2000).catch(() => {});
    else if (fields === 'ask') {
      const left = await bounded(this.#deps.fields(s.tabId, 'left'), 2000).catch(() => []);
      if (left.some((x) => x.left)) return this.#tell(s, { left: true });
    }
    if (!this.#live(s)) return;
    // Not awaited: it ends this session, which waits for this step.
    void this.#deps.giveBack(s.spaceId).catch((e) => this.#tell(s, { notice: e instanceof Error ? e.message : 'That did not work.' }));
  }

  /** A tab came to the front of a Space's window. Follow to one opened from a shown tab. */
  activated(spaceId: number, tabId: number, openerTabId?: number) {
    for (const s of this.#sessions.values()) {
      if (s.spaceId !== spaceId || s.tabId === tabId) continue;
      if (!s.tabs.has(tabId) && !(openerTabId !== undefined && s.tabs.has(openerTabId))) continue;
      void this.#run(s, async () => {
        if (s.tabId === tabId) return;
        const old = s.tabId;
        s.viewing = false;
        await this.#deps.drop(old).catch(() => {});
        await this.#enter(s, tabId);
      });
    }
  }

  /** A tab closed or left its Space: go back to the one before it, if there is one. */
  gone(tabId: number) {
    for (const s of [...this.#sessions.values()]) {
      if (!s.tabs.delete(tabId) || s.tabId !== tabId) continue;
      const back = [...s.tabs].filter((id) => this.#deps.tabInSpace(s.spaceId, id)).pop();
      if (back === undefined) {
        void this.end(s, 'detached', true);
        continue;
      }
      s.viewing = false;
      s.tabId = back;
      void this.#run(s, () => this.#enter(s, back));
    }
  }

  /** Chrome ended the debugger session of a shown tab: the person closed its infobar, or another
   *  extension's frame came into the page (a password manager's, say). After that, go on. */
  detached(tabId: number, byPerson: boolean) {
    for (const s of [...this.#sessions.values()]) {
      if (s.tabId !== tabId) continue;
      if (byPerson || ++s.detaches > 10) void this.end(s, 'detached', true);
      else void this.#run(s, () => this.#enter(s, tabId));
    }
  }

  /** A Space's control changed: only the same handoff keeps its session. */
  controlChanged(spaceId: number, reason: string) {
    for (const s of [...this.#sessions.values()]) if (s.spaceId === spaceId && !this.#waits(spaceId, s.owner)) void this.end(s, reason, true);
  }

  async endSpace(spaceId: number, reason: string) {
    await Promise.all([...this.#sessions.values()].filter((s) => s.spaceId === spaceId).map((s) => this.end(s, reason, true)));
  }

  async endAll(reason: string) {
    await Promise.all([...this.#sessions.values()].map((s) => this.end(s, reason, false)));
  }

  /** From here on nothing of the phone is accepted; resolves once the tab has its own size back. */
  async end(s: Session, reason: string, tellBroker: boolean) {
    if (this.#sessions.get(s.sid) !== s) return;
    s.viewing = false;
    // The events of the tab stay private until its debugger session is gone.
    const ended: Session = { ...s, sid: `ended:${s.sid}` };
    this.#sessions.delete(s.sid);
    this.#ending.add(ended);
    if (tellBroker) this.#deps.toBroker({ t: 'remoteEnded', sid: s.sid, reason });
    try {
      for (const tabId of ended.tabs) await bounded(this.#deps.drop(tabId)).catch(() => {});
    } finally {
      this.#ending.delete(ended);
      this.#deps.changed(s.spaceId);
    }
  }

  #ending = new Set<Session>();

  /** The tab is shown, or its session is just being taken down. */
  isPrivate(tabId: number): boolean {
    for (const s of this.#ending) if (s.tabs.has(tabId)) return true;
    return this.showing(tabId);
  }
}

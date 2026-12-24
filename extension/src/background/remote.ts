// Remote handoff, extension side (experimental, off until the person turns it on). While a Space
// waits for the person after an agent's handoff, a phone they paired can show the handed-off tab
// and send their input to it. See bridge/remote.ts and docs/remote-handoff.md.
//
// The input is the person's own: it goes straight to the tab, never through the agent's queue,
// input gate or cursor. A session starts and ends with a new debugger session on the tab, so
// nothing the agent set up in the old one (bindings, scripts for new documents, traces, request
// interception) sees what is typed, and no event of the tab in between reaches the agent.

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
  cdp(tabId: number, method: string, params?: Record<string, unknown>): Promise<unknown>;
  /** The tab's address, from Chrome and not from the page. */
  url(tabId: number): Promise<string | undefined>;
  /** The same address in a new tab of the Space, which no page has a handle on. */
  clean(tabId: number): Promise<number>;
  /** Why Chrome will not let the tab be shown: a dialog is open in it, or it is no web page. */
  blocked(tabId: number): Promise<boolean>;
  /** From here on only the person can give the Space back. False: not in a handoff any more. */
  hold(spaceId: number): boolean;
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
  /** Where the fields were when the phone was last told, and the wait before the next look. */
  spots: string;
  /** How far Chrome has the page zoomed. */
  scale: number;
  looking: boolean;
  /** A page dialog is open: Chrome holds every other command. */
  dialog: boolean;
  /** Stops the steps that wait for the page when a dialog opens. */
  stops: Set<() => void>;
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
/** Between two looks for the fields of a page that keeps changing. */
const LOOK_MS = 250;
/** Chrome can hold a command for a window it does not paint. No step waits longer than this. */
const STEP_MS = 4000;
/** At most about eight pictures a second: they share the native port with the agents' work. */
const FRAME_MS = 120;

function bounded<T>(p: Promise<T>, ms = STEP_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout>;
  return Promise.race([p, new Promise<T>((_, no) => { timer = setTimeout(() => no(new Error('timed out')), ms); })]).finally(() => clearTimeout(timer));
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
  #opening = new Map<string, Promise<unknown>>();
  #deps: RemoteDeps;

  constructor(deps: RemoteDeps) {
    this.#deps = deps;
  }

  on(sid: string, op: RemoteOp): Promise<unknown> {
    if (op.op === 'open') {
      const opening = this.#open(sid, op.spaceId, op.viewport).catch(() => this.#deps.toBroker({ t: 'remoteEnded', sid, reason: 'detached' })).finally(() => this.#opening.delete(sid));
      this.#opening.set(sid, opening);
      return opening;
    }
    const s = this.#sessions.get(sid);
    if (!s) {
      const opening = this.#opening.get(sid);
      if (opening) return opening.then(() => (this.#sessions.has(sid) ? this.on(sid, op) : undefined));
      if (op.op !== 'end') this.#deps.toBroker({ t: 'remoteEnded', sid, reason: 'left' });
      return Promise.resolve();
    }
    switch (op.op) {
      case 'view': return this.#run(s, async () => {
        s.viewport = op.viewport;
        await this.#show(s);
        await this.where(s.tabId);
      });
      case 'unview': return this.#run(s, async () => {
        s.viewing = false;
        await bounded(this.#deps.cdp(s.tabId, 'Page.stopScreencast')).catch(() => {});
        // The computer gets the page back as it was, with the dock and its Give back.
        await bounded(this.#deps.cdp(s.tabId, 'Emulation.clearDeviceMetricsOverride')).catch(() => {});
        this.#deps.changed(s.spaceId);
      });
      case 'input':
        // Not in the queue: what is in there may wait for this very answer.
        if (op.input.type === 'dialog') return this.#live(s) ? bounded(this.#deps.cdp(s.tabId, 'Page.handleJavaScriptDialog', { accept: op.input.accept })).catch(() => {}) : Promise.resolve();
        return this.#run(s, () => this.#input(s, op.input));
      case 'giveback': return this.#run(s, () => this.#giveBack(s, op.fields));
      case 'end': return this.end(s, op.reason, false);
    }
  }

  async #open(sid: string, spaceId: number, viewport: RemoteViewport) {
    await this.endSpace(spaceId, 'replaced');
    await Promise.all(this.#endings);
    const c = this.#deps.control(spaceId);
    const tabId = inHandoff(c) ? await this.#deps.handoffTab(spaceId) : null;
    if (!inHandoff(c) || tabId === null || !this.#waits(spaceId, c.owner) || !this.#deps.hold(spaceId)) {
      this.#deps.toBroker({ t: 'remoteEnded', sid, reason: inHandoff(c) ? 'no-tab' : 'left' });
      return;
    }
    const s: Session = { sid, spaceId, owner: c.owner, tabId, tabs: new Set([tabId]), viewport, viewing: false, detaches: 0, sized: false, frame: null, sentAt: 0, spots: '', scale: 1, looking: false, dialog: false, stops: new Set(), queue: Promise.resolve() };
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
    s.dialog = false;
    try {
      await bounded(this.#deps.activate(tabId));
      if (await bounded(this.#deps.blocked(tabId))) return void this.end(s, 'computer', true);
      const fresh = this.#deps.fresh(tabId);
      // Attached only after this gave up: nobody would take it down again.
      void fresh.then(() => { if (!this.isPrivate(tabId)) return this.#deps.drop(tabId); }).catch(() => {});
      await bounded(fresh, 8000);
      if (!this.#live(s)) return void (await this.#deps.drop(tabId));
      await bounded(this.#deps.cdp(tabId, 'Page.enable'));
      // The Space's window is rarely the focused one: without this the page has no caret.
      await bounded(this.#deps.cdp(tabId, 'Emulation.setFocusEmulationEnabled', { enabled: true }));
    } catch {
      return void this.end(s, 'computer', true);
    }
    await this.#show(s);
    await this.where(tabId);
  }

  /** Show the tab at the phone's size. */
  async #show(s: Session) {
    const { width, height, dpr } = s.viewport;
    const start = () => bounded(this.#deps.cdp(s.tabId, 'Page.startScreencast', { format: 'jpeg', quality: 85, everyNthFrame: 1, maxWidth: Math.round(Math.min(width * dpr, 1200)), maxHeight: Math.round(Math.min(height * dpr, 2600)) })).catch(() => {});
    const stop = () => bounded(this.#deps.cdp(s.tabId, 'Page.stopScreencast')).catch(() => {});
    if (s.viewing) await stop();
    s.viewing = true;
    this.#deps.changed(s.spaceId); // hides the dock, which would be in the picture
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
    this.#look(s);
  }

  async #tell(s: Session, page: RemotePage) {
    if (this.#sessions.get(s.sid) === s) this.#deps.toBroker({ t: 'remotePage', sid: s.sid, page });
  }

  /** A picture of the tab from Chrome. */
  onFrame(tabId: number, params: { data?: string; sessionId?: number; metadata?: { deviceWidth?: number; deviceHeight?: number; pageScaleFactor?: number } }) {
    const s = [...this.#sessions.values()].find((x) => x.tabId === tabId);
    // At once: a picture Chrome holds back for a late acknowledgement is lost, and on a page that
    // stands still no other one follows.
    void this.#deps.cdp(tabId, 'Page.screencastFrameAck', { sessionId: params.sessionId }).catch(() => {});
    const { deviceWidth: width = 0, deviceHeight: height = 0 } = params.metadata ?? {};
    // A picture from before the resize would put a tap in the wrong place.
    if (!s?.viewing || typeof params.data !== 'string') return;
    if (Math.round(width) !== s.viewport.width) {
      // Chrome forgot the size (it does on some navigations): set it again.
      if (s.sized) {
        s.sized = false;
        void this.#run(s, async () => { if (s.viewing && !s.sized) await this.#show(s); });
      }
      return;
    }
    s.sized = true;
    s.scale = Math.max(0.05, params.metadata?.pageScaleFactor || 1);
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
    this.#look(s);
  }

  /** The picture changed: tell the phone where the fields are now. iOS opens the keyboard only while
   *  the finger's own event runs, so the phone has to know before the tap. */
  #look(s: Session) {
    if (s.looking) return;
    s.looking = true;
    setTimeout(async () => {
      s.looking = false;
      if (!s.viewing || s.dialog || this.#sessions.get(s.sid) !== s) return;
      const { tabId } = s;
      const found = (await this.#step(s, this.#deps.fields(tabId, 'spots'), 1500).catch(() => [])).find((x) => x.spots)?.spots;
      if (!found || !s.viewing || s.tabId !== tabId) return;
      const now = JSON.stringify(found);
      if (now === s.spots) return;
      s.spots = now;
      await this.#tell(s, { spots: found });
    }, LOOK_MS);
  }

  /** The tab is shown on a phone: its events are the person's. */
  showing(tabId: number): boolean {
    for (const s of this.#sessions.values()) if (s.tabs.has(tabId)) return true;
    return false;
  }

  /** The phone has the picture of this tab right now. */
  viewed(tabId: number): boolean {
    for (const s of this.#sessions.values()) if (s.tabId === tabId && s.viewing) return true;
    return false;
  }

  /** A phone uses the Space, or its session is just being taken down. */
  active(spaceId: number): boolean {
    for (const s of [...this.#sessions.values(), ...this.#ending]) if (s.spaceId === spaceId) return true;
    return false;
  }

  get size() {
    return this.#sessions.size;
  }

  dialog(tabId: number, dialog: { type: string; message: string } | null) {
    for (const s of this.#sessions.values()) if (s.tabId === tabId) {
      s.dialog = dialog !== null;
      if (dialog) for (const stop of s.stops) stop();
      void this.#tell(s, { dialog });
    }
  }

  /** The tab's address may have changed, and the field with the caret with it. */
  async where(tabId: number) {
    for (const s of this.#sessions.values()) if (s.tabId === tabId) {
      await this.#tell(s, whereOf(await this.#deps.url(tabId)));
      if (s.viewing) await this.#tell(s, { field: await this.#kind(s) });
    }
  }

  async #kind(s: Session): Promise<FieldKind | null> {
    if (s.dialog) return null;
    const r = await this.#step(s, this.#deps.fields(s.tabId, 'kind'), 1500).catch(() => []);
    return r.find((x) => x.kind)?.kind ?? null;
  }

  /** Wait for the page, but not past a dialog: it answers nothing until that is closed. */
  #step<T>(s: Session, p: Promise<T>, ms = STEP_MS): Promise<T> {
    let stop!: () => void;
    const dialog = new Promise<T>((_, no) => { stop = () => no(new Error('a dialog opened')); });
    s.stops.add(stop);
    return bounded(Promise.race([p, dialog]), ms).finally(() => s.stops.delete(stop));
  }

  async #input(s: Session, input: RemoteInput) {
    if (!s.viewing || s.dialog) return;
    const send = async (method: string, params: Record<string, unknown>) => {
      if (!this.#live(s)) throw new Error('ended');
      await this.#step(s, this.#deps.cdp(s.tabId, method, params));
    };
    const key = async (k: { key: string; code?: string; vk: number; text?: string }) => {
      const base = { key: k.key, ...(k.code ? { code: k.code } : {}), windowsVirtualKeyCode: k.vk };
      await send('Input.dispatchKeyEvent', { type: k.text ? 'keyDown' : 'rawKeyDown', ...base, ...(k.text ? { text: k.text } : {}) });
      // Let go of what was pressed, also when the session ended in between.
      await this.#step(s, this.#deps.cdp(s.tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...base })).catch(() => {});
    };
    switch (input.type) {
      case 'clean': {
        const old = s.tabId;
        const tabId = await this.#deps.clean(old);
        s.viewing = false;
        await this.#deps.drop(old).catch(() => {});
        return this.#enter(s, tabId);
      }
      case 'scroll': // Chrome counts in the page's pixels here, the phone in those of the picture
        return send('Input.dispatchMouseEvent', { type: 'mouseWheel', x: input.x / s.scale, y: input.y / s.scale, deltaX: input.dx / s.scale, deltaY: input.dy / s.scale });
      case 'zoom': {
        // Chrome's own zoom: the text stays sharp, which a bigger picture on the phone would not be.
        const look = async () => (await this.#step(s, this.#deps.fields(s.tabId, 'view'), 1500).catch(() => [])).find((x) => x.view)?.view;
        const from = await look();
        if (from) {
          await send('Emulation.setPageScaleFactor', { pageScaleFactor: Math.min(6, from.scale * input.by) }).catch(() => {});
          const to = await look();
          if (to) s.scale = to.scale;
          // It keeps the corner. Move it, so that what was between the fingers is there again.
          const dx = to && from.x + input.x / from.scale - (input.x - input.dx) / to.scale - to.x, dy = to && from.y + input.y / from.scale - (input.y - input.dy) / to.scale - to.y;
          if (to?.free && (dx || dy)) await send('Input.dispatchMouseEvent', { type: 'mouseWheel', ...to.free, deltaX: dx, deltaY: dy }).catch(() => {});
        }
        await this.#tell(s, { zoomed: true });
        return this.#look(s);
      }
      case 'tap': {
        const at = { x: input.x / s.scale, y: input.y / s.scale, pointerType: 'mouse' };
        await send('Input.dispatchMouseEvent', { type: 'mouseMoved', ...at });
        await send('Input.dispatchMouseEvent', { type: 'mousePressed', ...at, button: 'left', buttons: 1, clickCount: 1 });
        await this.#step(s, this.#deps.cdp(s.tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', ...at, button: 'left', buttons: 0, clickCount: 1 })).catch(() => {});
        break;
      }
      case 'text':
        // Without a caret in a field, the keys would be shortcuts of the page.
        if (await this.#kind(s) === null) return this.#tell(s, { field: null, notice: 'Tap a field in the page first.' });
        await this.#step(s, this.#deps.fields(s.tabId, 'typing'), 1500).catch(() => {});
        for (let i = 0; i < (input.back ?? 0); i++) await key({ key: 'Backspace', ...KEYS.Backspace });
        // Real keys for plain text: a code split into one box per digit moves on by itself.
        if (/^[\x20-\x7e]{1,64}$/.test(input.text)) {
          for (const c of input.text) await key({ key: c, vk: /[a-z0-9]/i.test(c) ? c.toUpperCase().charCodeAt(0) : 0, text: c });
        } else if (input.text) await send('Input.insertText', { text: input.text });
        await this.#step(s, this.#deps.fields(s.tabId, 'typed'), 1500).catch(() => {});
        break;
      case 'key':
        await key({ key: input.key, ...KEYS[input.key] });
        break;
    }
    await this.#tell(s, { field: await this.#kind(s) });
  }

  async #giveBack(s: Session, fields: 'ask' | 'clear' | 'keep') {
    if (fields !== 'keep') {
      const tabs = [...s.tabs].filter((id) => this.#deps.tabInSpace(s.spaceId, id));
      const check = async (task: FieldTask) => (await Promise.all(tabs.map((id) => this.#step(s, this.#deps.fields(id, task), 2500)))).flat().some((x) => x.left);
      try {
        if (fields === 'clear') await check('clear');
        if (await check('left')) return this.#tell(s, { left: true });
      } catch {
        return this.#tell(s, { left: 'unknown' }); // the person decides, not a page that does not answer
      }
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
    for (const stop of s.stops) stop();
    if (tellBroker) this.#deps.toBroker({ t: 'remoteEnded', sid: s.sid, reason });
    const down = Promise.all([...ended.tabs].map((id) => bounded(this.#deps.drop(id)).catch(() => {}))).then(() => {
      this.#ending.delete(ended);
      this.#endings.delete(down);
      this.#deps.changed(s.spaceId);
    });
    this.#endings.add(down);
    await down;
  }

  #ending = new Set<Session>();
  #endings = new Set<Promise<unknown>>();

  /** The tab is shown, or its session is just being taken down. */
  isPrivate(tabId: number): boolean {
    for (const s of this.#ending) if (s.tabs.has(tabId)) return true;
    return this.showing(tabId);
  }
}

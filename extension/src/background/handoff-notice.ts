// A desktop notification when an agent hands a Space to the person (space_handoff), for a
// login, 2FA or a CAPTCHA that is easy to miss with several profiles and agents.
//
// The "notifications" permission is optional (optional_permissions), so an auto-update can
// never make Chrome disable the extension over a new permission. The feature is off until the
// person turns it on in the overview, which asks for the permission from a click. Without the
// permission nothing here does anything.
//
// Every browser call is best effort: the hand-off never waits for it and never fails because
// of it. The notification id carries the Space id and nothing else; the service worker can
// restart between showing and clicking, so a click is checked against the live Space.

export const NOTIFY_KEY = 'handoffNotify';
export const NOTICE_TITLE = 'An agent handed you a Space';
export const MAX_REASON = 140;
const ID_PREFIX = 'overtake-handoff:';
const FALLBACK = 'The agent needs your action';

export const noticeId = (spaceId: number) => `${ID_PREFIX}${spaceId}`;
export function spaceOfNotice(id: unknown): number | null {
  const m = typeof id === 'string' ? /^overtake-handoff:(\d{1,9})$/.exec(id) : null;
  return m ? Number(m[1]) : null;
}

const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]+/g;
// Where a URL starts inside a word: a scheme, www., or host.tld followed by a path, query or fragment.
// Also an IPv4 address or localhost, with or without a port, and a bare authority at the end of a word
// (user:secret@host.test).
// Every repetition is bounded (DNS limits for labels and names), so each position costs a bounded
// time and a search over a long word stays linear.
const URL_START = /(?:[a-z][a-z0-9+.-]{0,31}:\/\/|www\.|(?:(?:[a-z0-9-]{1,63}\.){1,127}[a-z]{2,63}|(?:\d{1,3}\.){3}\d{1,3}|localhost)(?::\d{1,5})?(?=[/?#]|$))/i;

/** Quotes, brackets and sentence punctuation that can open or close a URL in text. */
const WRAP = new Set(['(', ')', '[', ']', '<', '>', '"', "'", '`', '\u201c', '\u201d', '\u2018', '\u2019', ',', '.', ';', ':', '!', '\u2026']);
/** What can open a part of a word before a user name. */
const OPEN = new Set(['(', '[', '{', '<', '"', "'", '`', '\u201c', '\u2018']);

/** Every user:password@ of a word goes, wherever it is and whatever follows it (a host of any
 *  form, or nothing). In each part of the word between slashes, a colon before its last @ marks
 *  credentials: all from the start of the part (after opening punctuation) to that @ goes, so a
 *  password with punctuation or an @ in it goes whole. An address (a@b.com, mailto:a@b.com) has
 *  no other colon and stays; anything else with a colon before an @ goes, as it may be secret. */
function dropUserinfo(w: string): string {
  if (!w.includes('@')) return w;
  return w.split('/').map((part) => {
    const at = part.lastIndexOf('@');
    if (at < 0) return part;
    let a = 0;
    while (a < at && OPEN.has(part[a])) a++;
    const user = part.slice(a, at);
    return (/^mailto:/i.test(user) ? user.slice(7) : user).includes(':') ? part.slice(0, a) + part.slice(at + 1) : part;
  }).join('/');
}

/** One word of the text: a URL loses its user:password@, query string and fragment (tokens, codes
 *  and ids travel there). redactUrl in mcp/redact.ts only masks known-sensitive parameters and
 *  keeps the rest, which is not enough for text the person reads in a system notification. */
function cleanWord(w: string): string {
  w = dropUserinfo(w);
  // Punctuation around a URL, as in "(user:secret@host.test)," is not part of it: set it aside
  // and put it back. Scanned by hand, so a long run of it costs linear time.
  let a = 0;
  let b = w.length;
  while (a < b && WRAP.has(w[a])) a++;
  while (b > a && WRAP.has(w[b - 1])) b--;
  return w.slice(0, a) + cleanCore(w.slice(a, b)) + w.slice(b);
}

function cleanCore(w: string): string {
  if (!w) return w;
  const m = URL_START.exec(w);
  if (!m) return w;
  const head = w.slice(0, m.index);
  let url = w.slice(m.index);
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(url)?.[0] ?? '';
  const rest = url.slice(scheme.length);
  // With a scheme, userinfo is what precedes the last @ of the authority (a user name without a
  // password too). Scheme-less, user:password@ is gone already (dropUserinfo), so an address stays.
  const auth = /^[^/?#]*@/.exec(rest)?.[0];
  url = scheme + (scheme && auth ? rest.slice(auth.length) : rest);
  const cut = url.search(/[?#]/);
  return head + (cut < 0 ? url : url.slice(0, cut));
}

/** At most `max` characters (code points, so a surrogate pair is never cut), ending in an ellipsis when cut. */
function clip(t: string, max: number): string {
  const c = Array.from(t);
  return c.length > max ? `${c.slice(0, max - 1).join('').trimEnd()}\u2026` : t;
}

/** Agent- or page-supplied text as plain, short, one-line text: no control or invisible
 *  characters, no URL credentials, queries or fragments. */
export function cleanText(v: unknown, max: number): string {
  const t = (typeof v === 'string' ? v : '').replace(INVISIBLE, ' ').replace(/\s+/g, ' ').trim();
  return clip(t.split(' ').map(cleanWord).join(' '), max);
}

/** The hand-off reason, or a fallback. */
export function noticeText(reason: unknown): string {
  return cleanText(reason, MAX_REASON) || FALLBACK;
}

const CONTEXT = 'Reason given by the agent';

export interface NoticeHost {
  /** The person turned it on and the permission is still granted. */
  enabled(): Promise<boolean>;
  /** The Space's window is focused and not minimized. */
  watching(windowId: number): Promise<boolean>;
  show(id: string, message: string): Promise<unknown>;
  /** The ids of the notifications that are up. */
  list(): Promise<string[]>;
  clear(id: string): Promise<unknown>;
  focusWindow(windowId: number): Promise<unknown>;
  /** The live Space, or null. waiting: control is with the person because of a hand-off. */
  space(spaceId: number): { windowId: number | null; waiting: boolean } | null;
}

export interface ControlChange { spaceId: number; windowId: number | null; type: string; waiting: boolean; reason?: string }

/** How long one browser call may hold up the next one for the same Space. */
const STEP_MS = 5000;

export class HandoffNotices {
  // Bumped on every change of a Space, so a notification still being prepared when the person
  // gives control back (or the Space goes) is dropped instead of shown late. From one counter,
  // so a generation is never used twice, even after a Space is forgotten.
  private seq = 0;
  private gen = new Map<number, number>();
  // The notification steps of one Space run in order, so a slow create of an earlier hand-off
  // can never land after, or clean up, a newer one (same id). Removed when idle.
  private tails = new Map<number, Promise<void>>();
  // The text the live generation of a Space put up. A step that was given up can still finish
  // later, after newer steps: what it did is then put right from this (reconcile).
  private wanted = new Map<number, { gen: number; text: string }>();
  private host: NoticeHost;
  private stepMs: number;
  constructor(host: NoticeHost, stepMs = STEP_MS) { this.host = host; this.stepMs = stepMs; }

  private bump(spaceId: number) {
    const g = ++this.seq;
    this.gen.set(spaceId, g);
    return g;
  }
  private quiet<T>(p: () => Promise<T>): Promise<T | null> {
    try { return p().catch(() => null); } catch { return Promise.resolve(null); }
  }
  /** Run a step after the earlier ones of this Space; a hanging step is given up after stepMs.
   *  The step is told (late()) once it was given up and later steps may run. */
  private enqueue(spaceId: number, step: (late: () => boolean) => Promise<unknown>): void {
    const run = async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      let late = false;
      try {
        await Promise.race([this.quiet(() => step(() => late)), new Promise((r) => { timer = setTimeout(() => { late = true; r(null); }, this.stepMs); })]);
      } finally { clearTimeout(timer); }
    };
    const next = (this.tails.get(spaceId) ?? Promise.resolve()).then(run);
    this.tails.set(spaceId, next);
    void next.then(() => { if (this.tails.get(spaceId) === next) this.tails.delete(spaceId); });
  }

  /** A browser call that changes the notification of a Space, made for generation g. One that
   *  finishes after its step was given up, when g is no longer live, may have undone newer
   *  steps (replaced their text, or cleared their notification): put up what the live
   *  generation wants, or nothing. */
  private async change(spaceId: number, g: number | undefined, late: () => boolean, call: () => Promise<unknown>) {
    await this.quiet(call);
    if (late() && this.gen.get(spaceId) !== g) this.enqueue(spaceId, (l) => this.reconcile(spaceId, l));
  }

  private async reconcile(spaceId: number, late: () => boolean) {
    const id = noticeId(spaceId);
    const g = this.gen.get(spaceId);
    const w = this.wanted.get(spaceId);
    await this.change(spaceId, g, late, () => (w && w.gen === g ? this.host.show(id, w.text) : this.host.clear(id)));
  }

  /** After every control change of a Space. Returns once the work is started; never throws. */
  onControl(c: ControlChange): void {
    try {
      // Events that leave the Space waiting (the agent disconnecting right after the hand-off)
      // change nothing: a notification in progress stays. Only a new hand-off or waiting
      // ending does something.
      if (c.waiting && c.type !== 'AGENT_HANDOFF') return;
      const g = this.bump(c.spaceId);
      if (!c.waiting) { this.enqueue(c.spaceId, (late) => this.change(c.spaceId, g, late, () => this.host.clear(noticeId(c.spaceId)))); return; }
      this.enqueue(c.spaceId, (late) => this.show(c, g, late));
    } catch { /* best effort */ }
  }

  /** The Space ended (closed, window gone, forgotten). */
  gone(spaceId: number): void {
    const g = this.bump(spaceId);
    this.enqueue(spaceId, (late) => this.change(spaceId, g, late, () => this.host.clear(noticeId(spaceId))));
    this.gen.delete(spaceId);
    this.wanted.delete(spaceId);
  }

  private async show(c: ControlChange, g: number, late: () => boolean) {
    const id = noticeId(c.spaceId);
    const current = () => this.gen.get(c.spaceId) === g;
    if (!(await this.quiet(() => this.host.enabled())) || !current()) return;
    if (c.windowId !== null && (await this.quiet(() => this.host.watching(c.windowId!)))) return;
    if (!current()) return;
    const text = noticeText(c.reason);
    this.wanted.set(c.spaceId, { gen: g, text });
    await this.change(c.spaceId, g, late, () => this.host.show(id, text));
    // Control came back while it was being created: take it down. A newer hand-off has its
    // own step queued behind this one, so it shows after this clean-up, never before it. Once
    // this step was given up, newer steps may have run: change() reconciles instead.
    if (!current() && !late()) await this.change(c.spaceId, g, late, () => this.host.clear(id));
  }

  /** After a worker restart: take down leftovers whose Space is gone or no longer waiting. */
  async sweep(): Promise<void> {
    const ids = await this.quiet(() => this.host.list());
    for (const id of ids ?? []) {
      const n = spaceOfNotice(id);
      if (n === null) continue;
      if (!this.host.space(n)?.waiting) await this.quiet(() => this.host.clear(id));
    }
  }

  /** The person clicked a notification. */
  async clicked(id: unknown): Promise<void> {
    const spaceId = spaceOfNotice(id);
    if (spaceId === null) return;
    // Taken down by the person: a later reconcile does not put it up again.
    this.wanted.delete(spaceId);
    await this.quiet(() => this.host.clear(noticeId(spaceId)));
    // Read the Space again after the await: the agent may have resumed meanwhile.
    const s = this.host.space(spaceId);
    if (s && s.waiting && s.windowId !== null) await this.quiet(() => this.host.focusWindow(s.windowId!));
  }
}

/** The real browser behind NoticeHost. chrome.notifications is absent without the permission. */
export function chromeHost(space: NoticeHost['space'], extensionFocuses: () => Promise<boolean> = async () => false): NoticeHost {
  return {
    space,
    async enabled() {
      const on = (await chrome.storage.local.get(NOTIFY_KEY))[NOTIFY_KEY] === true;
      return on && !!chrome.notifications && (await chrome.permissions.contains({ permissions: ['notifications'] }));
    },
    async watching(windowId) {
      // Where the extension focuses the Space's window itself (before an agent click), a focused
      // window does not mean the person is there.
      if (await extensionFocuses()) return false;
      const w = await chrome.windows.get(windowId);
      return !!w.focused && w.state !== 'minimized';
    },
    show: (id, message) => chrome.notifications.create(id, { type: 'basic', iconUrl: 'icons/icon128.png', title: NOTICE_TITLE, message, contextMessage: CONTEXT, priority: 1 }),
    list: async () => Object.keys((await chrome.notifications?.getAll()) ?? {}),
    clear: (id) => chrome.notifications.clear(id),
    focusWindow: (windowId) => chrome.windows.update(windowId, { focused: true }),
  };
}

/** Listeners that need the permission are attached once it exists; the person can grant or
 *  revoke it at any time. Revoking turns the setting off. */
export function attachNoticeListeners(notices: HandoffNotices): void {
  const onClick = (id: string) => void notices.clicked(id);
  const bind = () => {
    const ev = chrome.notifications?.onClicked;
    if (ev && !ev.hasListener(onClick)) ev.addListener(onClick);
  };
  bind();
  chrome.permissions?.onAdded?.addListener((p) => { if (p.permissions?.includes('notifications')) bind(); });
  chrome.permissions?.onRemoved?.addListener((p) => {
    if (!p.permissions?.includes('notifications')) return;
    void chrome.storage.local.set({ [NOTIFY_KEY]: false }).catch(() => {});
  });
}

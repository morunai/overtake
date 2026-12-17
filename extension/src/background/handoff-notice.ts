// A desktop notification when an agent hands a Space to the person (space_handoff), for a
// login, 2FA or a CAPTCHA that is easy to miss with several profiles and agents.
//
// The "notifications" permission is optional (optional_permissions), so an auto-update can
// never make Chrome disable the extension over a new permission. The feature is off until the
// person turns it on in the overview, which asks for the permission from a click. Without the
// permission nothing here does anything.
//
// Every browser call is best effort: the hand-off never waits for it and never fails because
// of it, and no call waits for another, so one that never finishes holds up nothing.
//
// Each hand-off has its own notification id, overtake-handoff:<spaceId>:<random hex>: it carries
// the Space id and nothing else, and is never used again, also after a service worker restart.
// A hand-off creates only its own id, and a create that finishes after its hand-off ended
// takes itself down, so a late or slow call can never replace or clear a newer hand-off's
// notification. A resume, a close or a newer hand-off takes down the Space's earlier ones (the
// one the worker remembers, and those the browser lists for the Space, from before a restart
// too), never the current one. The service worker can restart between showing and clicking, so
// a click is checked against the live Space (see clicked).

export const NOTIFY_KEY = 'handoffNotify';
export const NOTICE_TITLE = 'An agent handed you a Space';
export const MAX_REASON = 140;
const ID_PREFIX = 'overtake-handoff:';
const FALLBACK = 'The agent needs your action';

const NOTICE_ID = /^overtake-handoff:(\d{1,9}):[0-9a-f]{32}$/;

/** A new id for a hand-off of the Space: 128 random bits, so it is never used twice. */
export function newNoticeId(spaceId: number): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return `${ID_PREFIX}${spaceId}:${Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('')}`;
}
/** The Space of one of these ids, or null for any other string. */
export function spaceOfNotice(id: unknown): number | null {
  const m = typeof id === 'string' ? NOTICE_ID.exec(id) : null;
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

/** Shown instead of a word whose secret part cannot be told apart. */
const HIDDEN = '[link]';

/** Every user:password@ of a word goes, wherever it is and whatever follows it (a host of any
 *  form, or nothing). In each part of the word between slashes, a colon before its last @ marks
 *  credentials: all from the start of the part (after opening punctuation) to that @ goes, so a
 *  password with punctuation or an @ in it goes whole. An address (a@b.com, mailto:a@b.com) has
 *  no other colon and stays; anything else with a colon before an @ goes, as it may be secret.
 *  Null when a ? or # comes before that @: a password with one in it (u:p?w@host) and a query
 *  with an address in it (host:8443?mail=a@b.com&token=x) look the same, and cutting at either
 *  place could show the other's secret. */
function dropUserinfo(w: string): string | null {
  if (!w.includes('@')) return w;
  let unclear = false;
  const out = w.split('/').map((part) => {
    const at = part.lastIndexOf('@');
    if (at < 0) return part;
    let a = 0;
    while (a < at && OPEN.has(part[a])) a++;
    const user = part.slice(a, at);
    if (!(/^mailto:/i.test(user) ? user.slice(7) : user).includes(':')) return part;
    if (/[?#]/.test(user)) unclear = true;
    return part.slice(0, a) + part.slice(at + 1);
  }).join('/');
  return unclear ? null : out;
}

/** One word of the text: a URL loses its user:password@, query string and fragment (tokens, codes
 *  and ids travel there). redactUrl in mcp/redact.ts only masks known-sensitive parameters and
 *  keeps the rest, which is not enough for text the person reads in a system notification. */
function cleanWord(word: string): string {
  const w = dropUserinfo(word);
  if (w === null) return HIDDEN;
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

export class HandoffNotices {
  // The id of each Space's current hand-off while the Space waits for the person: set by the
  // hand-off, removed when waiting ends or the Space goes, so it never holds more than the
  // Spaces that wait.
  private live = new Map<number, string>();
  private host: NoticeHost;
  constructor(host: NoticeHost) { this.host = host; }

  private quiet<T>(p: () => Promise<T>): Promise<T | null> {
    try { return p().catch(() => null); } catch { return Promise.resolve(null); }
  }

  /** After every control change of a Space. Returns once the work is started; never throws. */
  onControl(c: ControlChange): void {
    try {
      // Events that leave the Space waiting (the agent disconnecting right after the hand-off)
      // change nothing: a notification in progress stays. Only a new hand-off or waiting
      // ending does something.
      if (c.waiting && c.type !== 'AGENT_HANDOFF') return;
      const earlier = this.live.get(c.spaceId);
      if (!c.waiting) {
        this.live.delete(c.spaceId);
        void this.takeDown(c.spaceId, earlier);
        return;
      }
      const id = newNoticeId(c.spaceId);
      this.live.set(c.spaceId, id);
      void this.takeDown(c.spaceId, earlier);
      void this.show(c, id);
    } catch { /* best effort */ }
  }

  /** The Space ended (closed, window gone, forgotten). */
  gone(spaceId: number): void {
    const earlier = this.live.get(spaceId);
    this.live.delete(spaceId);
    void this.takeDown(spaceId, earlier);
  }

  /** Take down every notice of a Space but its current one: the last one this worker made, and
   *  those the browser lists (from before a restart, or a create that landed late). None of
   *  the calls waits for another, so one that never finishes holds up nothing. */
  private async takeDown(spaceId: number, earlier: string | undefined) {
    if (earlier) void this.quiet(() => this.host.clear(earlier));
    const ids = await this.quiet(() => this.host.list());
    for (const id of ids ?? []) {
      if (id !== earlier && spaceOfNotice(id) === spaceId && id !== this.live.get(spaceId)) void this.quiet(() => this.host.clear(id));
    }
  }

  private async show(c: ControlChange, id: string) {
    const current = () => this.live.get(c.spaceId) === id;
    if (!(await this.quiet(() => this.host.enabled())) || !current()) return;
    if (c.windowId !== null && (await this.quiet(() => this.host.watching(c.windowId!)))) return;
    if (!current()) return;
    await this.quiet(() => this.host.show(id, noticeText(c.reason)));
    // Its hand-off ended (resumed, closed, or a newer one) while it was being created, however
    // late that create finished: it takes itself down. Its id is its own, so a newer hand-off
    // is never touched.
    if (!current()) await this.quiet(() => this.host.clear(id));
  }

  /** After a worker restart, and at any time: take down the notices whose Space is gone or no
   *  longer waits, and, for a Space handed off in this worker, all but that hand-off's own. A
   *  notice from before the restart stays while its Space still waits: it is of the hand-off
   *  the Space waits on (see clicked). */
  async sweep(): Promise<void> {
    const ids = await this.quiet(() => this.host.list());
    for (const id of ids ?? []) {
      const n = spaceOfNotice(id);
      if (n === null) continue;
      const cur = this.live.get(n);
      const keep = cur !== undefined ? id === cur : !!this.host.space(n)?.waiting;
      if (!keep) void this.quiet(() => this.host.clear(id));
    }
  }

  /** The person clicked a notification: it goes, and the Space's window is focused if the
   *  notice is of the hand-off the Space waits on now. That is the id this worker gave the
   *  current hand-off. Without one (the worker restarted since the notice was shown) it is
   *  a Space that still waits for the person: waiting only begins with a hand-off, and every
   *  hand-off in this worker records its id, so no newer hand-off happened. */
  async clicked(id: unknown): Promise<void> {
    const spaceId = spaceOfNotice(id);
    if (spaceId === null) return;
    void this.quiet(() => this.host.clear(id as string));
    const s = this.host.space(spaceId);
    const cur = this.live.get(spaceId);
    if (s && s.waiting && s.windowId !== null && (cur === undefined || cur === id)) await this.quiet(() => this.host.focusWindow(s.windowId!));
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

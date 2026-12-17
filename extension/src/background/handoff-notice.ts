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
export const MAX_NAME = 60;
const ID_PREFIX = 'overtake-handoff:';
const FALLBACK = 'The agent needs your action';

export const noticeId = (spaceId: number) => `${ID_PREFIX}${spaceId}`;
export function spaceOfNotice(id: unknown): number | null {
  const m = typeof id === 'string' ? /^overtake-handoff:(\d{1,9})$/.exec(id) : null;
  return m ? Number(m[1]) : null;
}

const INVISIBLE = /[\u0000-\u001f\u007f-\u009f\u00ad\u061c\u180e\u200b-\u200f\u2028-\u202e\u2060-\u2064\u2066-\u2069\ufeff]+/g;
// Where a URL starts inside a word: a scheme, www., or host.tld followed by a path, query or fragment.
const URL_START = /(?:[a-z][a-z0-9+.-]*:\/\/|www\.|(?:[a-z0-9-]+\.)+[a-z]{2,}(?::\d+)?(?=[/?#]))/i;

/** One word of the text: a URL loses its user:password@, query string and fragment (tokens, codes
 *  and ids travel there). redactUrl in mcp/redact.ts only masks known-sensitive parameters and
 *  keeps the rest, which is not enough for text the person reads in a system notification. */
function cleanWord(w: string): string {
  const m = URL_START.exec(w);
  if (!m) return w;
  let head = w.slice(0, m.index);
  let url = w.slice(m.index);
  const scheme = /^[a-z][a-z0-9+.-]*:\/\//i.exec(url)?.[0] ?? '';
  const rest = url.slice(scheme.length);
  // With a scheme, userinfo is what precedes the last @ of the authority. Scheme-less, only
  // user:password@ counts (it sits before the host that was found), so an address stays.
  const auth = /^[^/?#]*@/.exec(rest)?.[0];
  url = scheme + (scheme && auth ? rest.slice(auth.length) : rest);
  if (!scheme) head = head.replace(/[^\s@:/]+:[^\s@/]*@$/, '');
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

/** The Space's name for the notification. An agent can set it, so it is cleaned like the reason. */
export function noticeContext(name: unknown): string {
  const n = cleanText(name, MAX_NAME);
  return n ? `Reason given by the agent \u00b7 Space: ${n}` : 'Reason given by the agent';
}

export interface NoticeHost {
  /** The person turned it on and the permission is still granted. */
  enabled(): Promise<boolean>;
  /** The Space's window is focused and not minimized. */
  watching(windowId: number): Promise<boolean>;
  show(id: string, message: string, context: string): Promise<unknown>;
  /** The ids of the notifications that are up. */
  list(): Promise<string[]>;
  clear(id: string): Promise<unknown>;
  focusWindow(windowId: number): Promise<unknown>;
  /** The live Space, or null. waiting: control is with the person because of a hand-off. */
  space(spaceId: number): { windowId: number | null; waiting: boolean } | null;
}

export interface ControlChange { spaceId: number; windowId: number | null; type: string; waiting: boolean; reason?: string; name?: string }

export class HandoffNotices {
  // Bumped on every change of a Space, so a notification still being prepared when the person
  // gives control back (or the Space goes) is dropped instead of shown late.
  private gen = new Map<number, number>();
  private host: NoticeHost;
  constructor(host: NoticeHost) { this.host = host; }

  private bump(spaceId: number) {
    const g = (this.gen.get(spaceId) ?? 0) + 1;
    this.gen.set(spaceId, g);
    return g;
  }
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
      const g = this.bump(c.spaceId);
      if (!c.waiting) { void this.quiet(() => this.host.clear(noticeId(c.spaceId))); return; }
      void this.show(c, g);
    } catch { /* best effort */ }
  }

  /** The Space ended (closed, window gone, forgotten). */
  gone(spaceId: number): void {
    this.bump(spaceId);
    void this.quiet(() => this.host.clear(noticeId(spaceId)));
    this.gen.delete(spaceId);
  }

  private async show(c: ControlChange, g: number) {
    const id = noticeId(c.spaceId);
    const current = () => this.gen.get(c.spaceId) === g;
    if (!(await this.quiet(() => this.host.enabled())) || !current()) return;
    if (c.windowId !== null && (await this.quiet(() => this.host.watching(c.windowId!)))) return;
    if (!current()) return;
    await this.quiet(() => this.host.show(id, noticeText(c.reason), noticeContext(c.name)));
    // Control came back while the notification was being created: take it down again.
    if (!current()) await this.quiet(() => this.host.clear(id));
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
    const s = this.host.space(spaceId);
    await this.quiet(() => this.host.clear(noticeId(spaceId)));
    if (s && s.waiting && s.windowId !== null) await this.quiet(() => this.host.focusWindow(s.windowId!));
  }
}

/** The real browser behind NoticeHost. chrome.notifications is absent without the permission. */
export function chromeHost(space: NoticeHost['space']): NoticeHost {
  return {
    space,
    async enabled() {
      const on = (await chrome.storage.local.get(NOTIFY_KEY))[NOTIFY_KEY] === true;
      return on && !!chrome.notifications && (await chrome.permissions.contains({ permissions: ['notifications'] }));
    },
    async watching(windowId) {
      const w = await chrome.windows.get(windowId);
      return !!w.focused && w.state !== 'minimized';
    },
    show: (id, message, contextMessage) => chrome.notifications.create(id, { type: 'basic', iconUrl: 'icons/icon128.png', title: NOTICE_TITLE, message, contextMessage, priority: 1 }),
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

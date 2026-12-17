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
export const NOTICE_TITLE = 'Overtake needs you';
export const MAX_REASON = 140;
const ID_PREFIX = 'overtake-handoff:';
const FALLBACK = 'The agent needs your action';

export const noticeId = (spaceId: number) => `${ID_PREFIX}${spaceId}`;
export function spaceOfNotice(id: unknown): number | null {
  const m = typeof id === 'string' ? /^overtake-handoff:(\d{1,9})$/.exec(id) : null;
  return m ? Number(m[1]) : null;
}

/** The hand-off reason as plain, short text: no control characters, one line. */
export function noticeText(reason: unknown): string {
  const t = (typeof reason === 'string' ? reason : '').replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028-\u202e\u2066-\u2069\ufeff]+/g, ' ').replace(/\s+/g, ' ').trim();
  if (!t) return FALLBACK;
  return t.length > MAX_REASON ? `${t.slice(0, MAX_REASON - 1).trimEnd()}\u2026` : t;
}

export interface NoticeHost {
  /** The person turned it on and the permission is still granted. */
  enabled(): Promise<boolean>;
  /** The Space's window is focused and not minimized. */
  watching(windowId: number): Promise<boolean>;
  show(id: string, message: string): Promise<unknown>;
  clear(id: string): Promise<unknown>;
  focusWindow(windowId: number): Promise<unknown>;
  /** The live Space, or null. waiting: control is with the person because of a hand-off. */
  space(spaceId: number): { windowId: number | null; waiting: boolean } | null;
}

export interface ControlChange { spaceId: number; windowId: number | null; type: string; waiting: boolean; reason?: string }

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
      const g = this.bump(c.spaceId);
      if (!c.waiting) { void this.quiet(() => this.host.clear(noticeId(c.spaceId))); return; }
      if (c.type === 'AGENT_HANDOFF') void this.show(c, g);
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
    await this.quiet(() => this.host.show(id, noticeText(c.reason)));
    // Control came back while the notification was being created: take it down again.
    if (!current()) await this.quiet(() => this.host.clear(id));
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
    show: (id, message) => chrome.notifications.create(id, { type: 'basic', iconUrl: 'icons/icon128.png', title: NOTICE_TITLE, message, priority: 1 }),
    clear: (id) => chrome.notifications.clear(id),
    focusWindow: (windowId) => chrome.windows.update(windowId, { focused: true }),
  };
}

/** Listeners that need the permission are attached once it exists; the person can grant or
 *  revoke it at any time. Revoking turns the setting off. */
export function attachNoticeListeners(notices: HandoffNotices): void {
  let bound = false;
  const bind = () => {
    if (bound || !chrome.notifications?.onClicked) return;
    bound = true;
    chrome.notifications.onClicked.addListener((id) => void notices.clicked(id));
  };
  bind();
  chrome.permissions?.onAdded?.addListener((p) => { if (p.permissions?.includes('notifications')) bind(); });
  chrome.permissions?.onRemoved?.addListener((p) => {
    if (!p.permissions?.includes('notifications')) return;
    bound = false;
    void chrome.storage.local.set({ [NOTIFY_KEY]: false }).catch(() => {});
  });
}

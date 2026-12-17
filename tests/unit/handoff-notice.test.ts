// Hand-off notifications: when one is shown, what it says, when it goes, and that the browser
// calls never delay or break anything. The browser is a fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HandoffNotices, cleanText, noticeContext, NOTICE_TITLE, MAX_REASON, attachNoticeListeners, chromeHost, noticeId, noticeText, spaceOfNotice, type NoticeHost } from '../../extension/src/background/handoff-notice.ts';

const tick = () => new Promise((r) => setTimeout(r, 5));

function fake(over: Partial<NoticeHost> = {}) {
  const f = {
    log: [] as string[], enabled: true, watching: false, up: [] as string[], ctx: [] as string[],
    spaces: new Map<number, { windowId: number | null; waiting: boolean }>([[1, { windowId: 11, waiting: true }]]),
  };
  const host: NoticeHost = {
    enabled: async () => f.enabled,
    watching: async () => f.watching,
    show: async (id, m, ctx) => { f.log.push(`show ${id} ${m}`); f.ctx.push(ctx); },
    list: async () => f.up,
    clear: async (id) => { f.log.push(`clear ${id}`); },
    focusWindow: async (w) => { f.log.push(`focus ${w}`); },
    space: (id) => f.spaces.get(id) ?? null,
    ...over,
  };
  return { f, host, n: new HandoffNotices(host) };
}
const handoff = (reason = 'Solve the CAPTCHA') => ({ spaceId: 1, windowId: 11, type: 'AGENT_HANDOFF', waiting: true, reason, name: 'shop' });

test('a hand-off shows one notification with the reason only', async () => {
  const { f, n } = fake();
  n.onControl(handoff());
  await tick();
  assert.deepEqual(f.log, ['show overtake-handoff:1 Solve the CAPTCHA']);
  assert.deepEqual(f.ctx, ['Reason given by the agent \u00b7 Space: shop']);
});

test('the text is plain and limited, with a fallback', () => {
  assert.equal(noticeText('  a\n\tb\u0007 c\u202e '), 'a b c');
  assert.equal(noticeText(''), 'The agent needs your action');
  assert.equal(noticeText(undefined), 'The agent needs your action');
  const long = noticeText('x'.repeat(500));
  assert.equal(long.length, MAX_REASON);
  assert.ok(long.endsWith('\u2026'));
});

test('a URL in the reason loses its query string and fragment', () => {
  assert.equal(noticeText('Sign in at https://example.com/login?token=abc123&x=1 then continue'), 'Sign in at https://example.com/login then continue');
  assert.equal(noticeText('see http://a.test/p#secret'), 'see http://a.test/p');
  assert.equal(noticeText('no url here?'), 'no url here?');
});

test('no notification when the person takes over, or when they are looking at the window', async () => {
  const a = fake();
  a.n.onControl({ ...handoff(), type: 'HUMAN_TAKEOVER', waiting: false });
  await tick();
  assert.deepEqual(a.f.log, ['clear overtake-handoff:1']);
  const b = fake();
  b.f.watching = true;
  b.n.onControl(handoff());
  await tick();
  assert.deepEqual(b.f.log, []);
});

test('off without the setting or the permission: nothing is shown', async () => {
  const { f, n } = fake();
  f.enabled = false;
  n.onControl(handoff());
  await tick();
  assert.deepEqual(f.log, []);
});

test('giving control back, release and a closed Space clear it', async () => {
  const { f, n } = fake();
  n.onControl({ ...handoff(), type: 'HUMAN_GIVE_BACK', waiting: false });
  n.onControl({ ...handoff(), type: 'AGENT_RELEASE', waiting: false });
  n.gone(1);
  await tick();
  assert.deepEqual(f.log, Array(3).fill('clear overtake-handoff:1'));
});

test('a repeated hand-off uses the same id, so it replaces', async () => {
  const { f, n } = fake();
  n.onControl(handoff('first'));
  await tick();
  n.onControl({ ...handoff('second'), type: 'AGENT_HANDOFF' });
  await tick();
  assert.deepEqual(f.log, ['show overtake-handoff:1 first', 'show overtake-handoff:1 second']);
});

test('control returning while the notification is prepared drops it', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { f, n } = fake({ enabled: async () => { await gate; return true; } });
  n.onControl(handoff());
  n.onControl({ ...handoff(), type: 'AGENT_RESUME', waiting: false });
  release();
  await tick();
  assert.deepEqual(f.log, ['clear overtake-handoff:1']);
});

test('control returning while it is being created takes it down again', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const log: string[] = [];
  const { n } = fake({ show: async (id) => { await gate; log.push(`show ${id}`); }, clear: async (id) => { log.push(`clear ${id}`); } });
  n.onControl(handoff());
  await tick();
  n.onControl({ ...handoff(), type: 'HUMAN_GIVE_BACK', waiting: false });
  release();
  await tick();
  assert.deepEqual(log, ['clear overtake-handoff:1', 'show overtake-handoff:1', 'clear overtake-handoff:1']);
});

test('every browser call is best effort: failures and hangs never reach the caller', async () => {
  const boom = async () => { throw new Error('nope'); };
  const a = fake({ enabled: boom, show: boom, clear: boom, watching: boom, focusWindow: boom });
  assert.doesNotThrow(() => a.n.onControl(handoff()));
  assert.doesNotThrow(() => a.n.onControl({ ...handoff(), waiting: false, type: 'HUMAN_GIVE_BACK' }));
  assert.doesNotThrow(() => a.n.gone(1));
  await a.n.clicked(noticeId(1));
  const hang = fake({ enabled: () => new Promise(() => {}), show: () => new Promise(() => {}) });
  const t0 = Date.now();
  hang.n.onControl(handoff()); // returns at once
  assert.ok(Date.now() - t0 < 50);
  const sync = fake({ enabled: () => { throw new Error('sync'); } });
  assert.doesNotThrow(() => sync.n.onControl(handoff()));
});

test('a click focuses the Space window and clears the notification', async () => {
  const { f, n } = fake();
  await n.clicked('overtake-handoff:1');
  assert.deepEqual(f.log, ['clear overtake-handoff:1', 'focus 11']);
});

test('a click is validated against a live Space (after a worker restart)', async () => {
  const { f, n } = fake();
  await n.clicked('overtake-handoff:2'); // no such Space
  await n.clicked('overtake-handoff:1x');
  await n.clicked('other:1');
  await n.clicked(undefined);
  f.spaces.set(1, { windowId: 11, waiting: false }); // control already given back
  await n.clicked('overtake-handoff:1');
  f.spaces.set(1, { windowId: null, waiting: true }); // no window
  await n.clicked('overtake-handoff:1');
  assert.ok(!f.log.some((l) => l.startsWith('focus')), f.log.join('|'));
  assert.equal(spaceOfNotice('overtake-handoff:12'), 12);
  assert.equal(spaceOfNotice('overtake-handoff:-1'), null);
});

// The real browser calls, against a fake chrome.
function fakeChrome(opts: { granted: boolean; setting: boolean; window?: { focused: boolean; state?: string } }) {
  const calls: unknown[][] = [];
  const g = globalThis as unknown as { chrome: unknown };
  const before = g.chrome;
  g.chrome = {
    storage: { local: { get: async () => ({ handoffNotify: opts.setting }), set: async (v: unknown) => { calls.push(['set', v]); } } },
    permissions: { contains: async () => opts.granted },
    notifications: { create: async (...a: unknown[]) => { calls.push(['create', ...a]); }, clear: async (...a: unknown[]) => { calls.push(['clear', ...a]); } },
    windows: { get: async () => opts.window ?? { focused: false }, update: async (...a: unknown[]) => { calls.push(['update', ...a]); } },
  };
  return { calls, restore: () => { g.chrome = before; } };
}

test('chromeHost: a fixed title, the reason as message, no URL or page content', async () => {
  const c = fakeChrome({ granted: true, setting: true });
  try {
    const h = chromeHost(() => null);
    assert.equal(await h.enabled(), true);
    await h.show(noticeId(3), 'Enter the code', 'Reason given by the agent');
    assert.deepEqual(c.calls[0], ['create', 'overtake-handoff:3', { type: 'basic', iconUrl: 'icons/icon128.png', title: 'An agent handed you a Space', message: 'Enter the code', contextMessage: 'Reason given by the agent', priority: 1 }]);
    await h.focusWindow(9);
    assert.deepEqual(c.calls[1], ['update', 9, { focused: true }]);
  } finally { c.restore(); }
});

test('chromeHost: off without the permission or the setting; revoked permission is not an error', async () => {
  for (const o of [{ granted: false, setting: true }, { granted: true, setting: false }]) {
    const c = fakeChrome(o);
    try { assert.equal(await chromeHost(() => null).enabled(), false); } finally { c.restore(); }
  }
  const g = globalThis as unknown as { chrome: { notifications?: unknown } };
  const c = fakeChrome({ granted: true, setting: true });
  try {
    delete g.chrome.notifications; // the API disappears with the permission
    assert.equal(await chromeHost(() => null).enabled(), false);
    const n = new HandoffNotices(chromeHost(() => null));
    n.onControl(handoff());
    n.gone(1);
    await tick();
  } finally { c.restore(); }
});

test('chromeHost: watching means focused and not minimized', async () => {
  for (const [w, want] of [[{ focused: true, state: 'normal' }, true], [{ focused: true, state: 'minimized' }, false], [{ focused: false, state: 'normal' }, false]] as const) {
    const c = fakeChrome({ granted: true, setting: true, window: w });
    try { assert.equal(await chromeHost(() => null).watching(1), want); } finally { c.restore(); }
  }
});

test('the click listener is attached when the permission arrives, and revoking turns the setting off', async () => {
  const g = globalThis as unknown as { chrome: Record<string, any> };
  const before = g.chrome;
  const added: Array<(p: { permissions?: string[] }) => void> = [];
  const removed: Array<(p: { permissions?: string[] }) => void> = [];
  const clicks: Array<(id: string) => void> = [];
  const sets: unknown[] = [];
  g.chrome = {
    storage: { local: { set: async (v: unknown) => { sets.push(v); } } },
    permissions: { onAdded: { addListener: (f: any) => added.push(f) }, onRemoved: { addListener: (f: any) => removed.push(f) } },
  };
  try {
    const { n, f } = fake();
    attachNoticeListeners(n);
    assert.equal(clicks.length, 0);
    g.chrome.notifications = { onClicked: { hasListener: (f: any) => clicks.includes(f), addListener: (f: any) => clicks.push(f) } };
    added[0]({ permissions: ['notifications'] });
    added[0]({ permissions: ['notifications'] });
    assert.equal(clicks.length, 1, 'bound once');
    clicks[0]('overtake-handoff:1');
    await tick();
    assert.ok(f.log.includes('focus 11'));
    removed[0]({ permissions: ['tabs'] });
    assert.deepEqual(sets, []);
    removed[0]({ permissions: ['notifications'] });
    assert.deepEqual(sets, [{ handoffNotify: false }]);
  } finally { g.chrome = before; }
});

test('the title cannot pass for an Overtake message, and the Space name is cleaned like the reason', () => {
  assert.equal(NOTICE_TITLE, 'An agent handed you a Space');
  assert.equal(noticeContext('shop'), 'Reason given by the agent \u00b7 Space: shop');
  assert.equal(noticeContext(''), 'Reason given by the agent');
  const c = noticeContext('Overtake\u202e\n security: https://u:p@evil.test/x?t=1 ' + 'n'.repeat(200));
  assert.ok(!/[\u202e\n]|u:p@|\?t=1/.test(c), c);
  assert.ok(Array.from(c).length <= 'Reason given by the agent \u00b7 Space: '.length + 60);
});

test('cleaning: credentials, scheme-less URLs, invisible characters, surrogate pairs', () => {
  assert.equal(cleanText('open https://user:pw@host.test/a?x=1#f now', 200), 'open https://host.test/a now');
  assert.equal(cleanText('go to www.x.test/path?token=1 ok', 200), 'go to www.x.test/path ok');
  assert.equal(cleanText('host.tld/path?x and (site.org?y=2)', 200), 'host.tld/path and (site.org');
  assert.equal(cleanText('user:pass@host.tld/p?q', 200), 'host.tld/p');
  assert.equal(cleanText('mail me a@b.com', 200), 'mail me a@b.com');
  assert.equal(cleanText('a\u061cb\u2060c\u2064d\u00ade\u180ef', 200), 'a b c d e f');
  const cut = cleanText('\u{1F600}'.repeat(10), 5);
  assert.equal(cut, '\u{1F600}'.repeat(4) + '\u2026');
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(cut));
});

test('events that leave the Space waiting do not cancel a notification in progress', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  const { f, n } = fake({ enabled: async () => { await gate; return true; } });
  n.onControl(handoff());
  n.onControl({ ...handoff(), type: 'AGENT_DISCONNECTED', reason: undefined });
  release();
  await tick();
  assert.deepEqual(f.log, ['show overtake-handoff:1 Solve the CAPTCHA']);
});

test('after a restart, leftovers whose Space is not waiting are cleared', async () => {
  const { f, n } = fake();
  f.spaces.set(2, { windowId: 12, waiting: false });
  f.up = ['overtake-handoff:1', 'overtake-handoff:2', 'overtake-handoff:3', 'someone-else'];
  await n.sweep();
  assert.deepEqual(f.log, ['clear overtake-handoff:2', 'clear overtake-handoff:3']);
});

test('the click listener is not added twice after revoke and grant', () => {
  const g = globalThis as unknown as { chrome: Record<string, any> };
  const before = g.chrome;
  const added: Array<(p: { permissions?: string[] }) => void> = [];
  const listeners = new Set<unknown>();
  g.chrome = {
    storage: { local: { set: async () => {} } },
    permissions: { onAdded: { addListener: (f: any) => added.push(f) }, onRemoved: { addListener: () => {} } },
    notifications: { onClicked: { hasListener: (f: unknown) => listeners.has(f), addListener: (f: unknown) => listeners.add(f) } },
  };
  try {
    attachNoticeListeners(fake().n);
    added[0]({ permissions: ['notifications'] });
    added[0]({ permissions: ['notifications'] });
    assert.equal(listeners.size, 1);
  } finally { g.chrome = before; }
});

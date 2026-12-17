// Hand-off notifications: when one is shown, what it says, when it goes, and that the browser
// calls never delay or break anything. The browser is a fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HandoffNotices, cleanText, NOTICE_TITLE, MAX_REASON, attachNoticeListeners, chromeHost, noticeId, noticeText, spaceOfNotice, type NoticeHost } from '../../extension/src/background/handoff-notice.ts';

const tick = () => new Promise((r) => setTimeout(r, 5));

function fake(over: Partial<NoticeHost> = {}) {
  const f = {
    log: [] as string[], enabled: true, watching: false, up: [] as string[],
    spaces: new Map<number, { windowId: number | null; waiting: boolean }>([[1, { windowId: 11, waiting: true }]]),
  };
  const host: NoticeHost = {
    enabled: async () => f.enabled,
    watching: async () => f.watching,
    show: async (id, m) => { f.log.push(`show ${id} ${m}`); },
    list: async () => f.up,
    clear: async (id) => { f.log.push(`clear ${id}`); },
    focusWindow: async (w) => { f.log.push(`focus ${w}`); },
    space: (id) => f.spaces.get(id) ?? null,
    ...over,
  };
  return { f, host, n: new HandoffNotices(host) };
}
const handoff = (reason = 'Solve the CAPTCHA') => ({ spaceId: 1, windowId: 11, type: 'AGENT_HANDOFF', waiting: true, reason });

test('a hand-off shows one notification with the reason only', async () => {
  const { f, n } = fake();
  n.onControl(handoff());
  await tick();
  assert.deepEqual(f.log, ['show overtake-handoff:1 Solve the CAPTCHA']);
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
  assert.deepEqual(log, ['show overtake-handoff:1', 'clear overtake-handoff:1', 'clear overtake-handoff:1']);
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
    await h.show(noticeId(3), 'Enter the code');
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

test('the title cannot pass for an Overtake message; the Space name is not in the notification', () => {
  assert.equal(NOTICE_TITLE, 'An agent handed you a Space');
});

test('cleaning: credentials, scheme-less URLs, invisible characters, surrogate pairs', () => {
  assert.equal(cleanText('open https://user:pw@host.test/a?x=1#f now', 200), 'open https://host.test/a now');
  assert.equal(cleanText('go to www.x.test/path?token=1 ok', 200), 'go to www.x.test/path ok');
  assert.equal(cleanText('host.tld/path?x and (site.org?y=2)', 200), 'host.tld/path and (site.org)');
  assert.equal(cleanText('user:pass@host.tld/p?q', 200), 'host.tld/p');
  assert.equal(cleanText('mail me a@b.com or mailto:a@b.com', 200), 'mail me a@b.com or mailto:a@b.com');
  assert.equal(cleanText('user:secret@host.test', 200), 'host.test');
  assert.equal(cleanText('127.0.0.1:8080/callback?code=EXAMPLE', 200), '127.0.0.1:8080/callback');
  assert.equal(cleanText('http://10.0.0.5?x=1 and 192.168.1.5/p#frag', 200), 'http://10.0.0.5 and 192.168.1.5/p');
  assert.equal(cleanText('localhost:3000/a?b=1 localhost?y', 200), 'localhost:3000/a localhost');
  assert.equal(cleanText('a\u061cb\u2060c\u2064d\u00ade\u180ef', 200), 'a b c d e f');
  const cut = cleanText('\u{1F600}'.repeat(10), 5);
  assert.equal(cut, '\u{1F600}'.repeat(4) + '\u2026');
  assert.ok(!/[\ud800-\udbff](?![\udc00-\udfff])/.test(cut));
});

test('cleaning: punctuation around a URL does not keep its credentials, and stays', () => {
  assert.equal(cleanText('Sign in (user:secret@host.test)', 200), 'Sign in (host.test)');
  assert.equal(cleanText('at [user:secret@host.test], "user:secret@host.test". user:secret@host.test; then', 200), 'at [host.test], "host.test". host.test; then');
  assert.equal(cleanText('user:secret@host.test: user:secret@host.test! \u201cuser:secret@host.test\u201d', 200), 'host.test: host.test! \u201chost.test\u201d');
  assert.equal(cleanText("('user:secret@10.0.0.5:8080'), (localhost?code=1).", 200), "('10.0.0.5:8080'), (localhost).");
  assert.equal(cleanText('(https://u:p@h.test/a?t=1). [www.x.test/p#f]!', 200), '(https://h.test/a). [www.x.test/p]!');
  // Ordinary text and addresses are left alone.
  for (const s of ['Hello, world! (see "notes"): done.', 'Write to (a@b.com), or [mailto:a@b.com].', 'e.g. this; i.e. that: file.txt, ok!', '(...) [] "" \'\' ,.;:!']) assert.equal(cleanText(s, 200), s);
});

test('cleaning: user:password@ goes wherever it is in a word, whatever follows it', () => {
  const cases: [string, string][] = [
    ['Sign in <user:secret@host.test>', 'Sign in <host.test>'],
    ['(user:secret@host.test)\u2026', '(host.test)\u2026'],
    ['user:p@ss:w0rd!@host.test/x', 'host.test/x'], // a password with punctuation and an @
    ['user:pa(s)s,;@host.test', 'host.test'],
    ['u:a@h1.test,v:b@h2.test', 'h2.test'], // two in one word: when unsure, removed
    ['https://u:p@a.test/x and x/v:q@b.test/y', 'https://a.test/x and x/b.test/y'],
    ['user:pw@[::1]:8080/x', '[::1]:8080/x'], // a host form the URL matcher does not know
    ['user:pw@intranet', 'intranet'],
    ['user:pw@', ''],
    ['mailto:user:pw@host.test', 'host.test'],
    ['<https://h.test/a?t=1>', '<https://h.test/a>'],
    ['https://h.test/a?t=1\u2026 (https://h.test/b#f)...', 'https://h.test/a\u2026 (https://h.test/b)...'],
  ];
  for (const [input, want] of cases) assert.equal(cleanText(input, 200), want, input);
  // Addresses, times and colons without an @ stay.
  for (const s of ['mailto:a@b.com', 'a@b.com', '<a@b.com>', 'see <mailto:a@b.com>.', 'at 12:30, ratio 3:2', 'Note: a:b c:d']) assert.equal(cleanText(s, 200), s);
});

test('cleaning: long words that look like host names take linear time', () => {
  const t0 = Date.now();
  for (const s of ['1.'.repeat(50_000), 'a-'.repeat(50_000) + '.', 'a.b'.repeat(30_000), 'ab.'.repeat(40_000) + '!', 'a:'.repeat(50_000) + '@', 'a/'.repeat(50_000) + 'u:p@', '@'.repeat(100_000)]) cleanText(s, 200);
  assert.ok(Date.now() - t0 < 2000, `${Date.now() - t0} ms`);
});

test('cleaning: long runs of punctuation take linear time', () => {
  const t0 = Date.now();
  for (const s of ['('.repeat(100_000) + 'user:secret@host.test' + ')'.repeat(100_000), ','.repeat(100_000) + 'a', 'a' + '.'.repeat(100_000) + 'a', '!:'.repeat(50_000)]) cleanText(s, 200);
  assert.ok(Date.now() - t0 < 1000, `${Date.now() - t0} ms`);
  assert.equal(cleanText('('.repeat(20) + 'user:secret@host.test' + ')'.repeat(20), 200), '('.repeat(20) + 'host.test' + ')'.repeat(20));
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

// A fake with the state of the notifications that are up.
function board(over: Partial<NoticeHost> = {}) {
  const up = new Map<string, string>();
  const f = { up, spaces: new Map([[1, { windowId: 11, waiting: true }]]), log: [] as string[] };
  const host: NoticeHost = {
    enabled: async () => true, watching: async () => false,
    show: async (id, m) => { up.set(id, m); }, clear: async (id) => { up.delete(id); },
    list: async () => [...up.keys()], focusWindow: async (w) => { f.log.push(`focus ${w}`); },
    space: (id) => f.spaces.get(id) ?? null, ...over,
  };
  return { f, host };
}

test('a slow create of an earlier hand-off cannot erase or overwrite a newer one', async () => {
  let release!: () => void;
  const gate = new Promise<void>((r) => (release = r));
  let calls = 0;
  const { f, host } = board();
  const show = host.show;
  host.show = async (id, m) => { if (calls++ === 0) await gate; return show(id, m); };
  const n = new HandoffNotices(host);
  n.onControl(handoff('A'));
  await tick();
  n.onControl({ ...handoff(), type: 'AGENT_RESUME', waiting: false });
  n.onControl(handoff('B'));
  release();
  await tick(); await tick();
  assert.deepEqual([...f.up.entries()], [['overtake-handoff:1', 'B']]);
});

test('a hanging browser call does not block the next step, and the queue empties', async () => {
  const { f, host } = board();
  let first = true;
  host.enabled = () => { if (first) { first = false; return new Promise(() => {}); } return Promise.resolve(true); };
  const n = new HandoffNotices(host, 20);
  n.onControl(handoff('A'));
  n.onControl({ ...handoff(), type: 'AGENT_RESUME', waiting: false });
  n.onControl(handoff('B'));
  await new Promise((r) => setTimeout(r, 120));
  assert.deepEqual([...f.up.values()], ['B']);
  assert.equal((n as unknown as { tails: Map<number, unknown> }).tails.size, 0);
});

test('where the extension focuses windows itself, a focused window is not the person', async () => {
  for (const [extFocuses, want] of [[true, false], [false, true]] as const) {
    const c = fakeChrome({ granted: true, setting: true, window: { focused: true, state: 'normal' } });
    try { assert.equal(await chromeHost(() => null, async () => extFocuses).watching(1), want); } finally { c.restore(); }
  }
});

test('a click reads the live Space again after its await', async () => {
  const { f, host } = board();
  host.clear = async (id) => { f.up.delete(id); f.spaces.set(1, { windowId: 11, waiting: false }); }; // the agent resumes meanwhile
  await new HandoffNotices(host).clicked('overtake-handoff:1');
  assert.deepEqual(f.log, []);
});

// Calls given up after 20 ms that still finish later, when the browser gets to them.
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

test('a create that finishes after its step was given up leaves the newer hand-off up, with its text', async () => {
  const { f, host } = board();
  const show = host.show;
  host.show = async (id, m) => { if (m === 'A') await wait(80); return show(id, m); };
  const n = new HandoffNotices(host, 20);
  n.onControl(handoff('A'));
  await wait(5); // A's create has started
  n.onControl({ ...handoff(), type: 'AGENT_RESUME', waiting: false });
  n.onControl(handoff('B'));
  await wait(45);
  assert.deepEqual([...f.up.entries()], [['overtake-handoff:1', 'B']], 'B is up before A lands');
  await wait(150);
  assert.deepEqual([...f.up.entries()], [['overtake-handoff:1', 'B']]);
  assert.equal((n as unknown as { tails: Map<number, unknown> }).tails.size, 0);
});

test('a late create when nothing is wanted any more leaves nothing up', async () => {
  for (const last of [{ ...handoff(), type: 'AGENT_RESUME', waiting: false }, null]) {
    const { f, host } = board();
    const show = host.show;
    host.show = async (id, m) => { await wait(80); return show(id, m); };
    const n = new HandoffNotices(host, 20);
    n.onControl(handoff('A'));
    await wait(5);
    if (last) n.onControl(last); else n.gone(1);
    await wait(200);
    assert.deepEqual([...f.up.entries()], [], last ? 'resumed' : 'gone');
  }
});

test('a clear that finishes after its step was given up does not take down the newer hand-off', async () => {
  const { f, host } = board();
  const clear = host.clear;
  let slow = true;
  host.clear = async (id) => { if (slow) { slow = false; await wait(80); } return clear(id); };
  const n = new HandoffNotices(host, 20);
  n.onControl(handoff('A'));
  await wait(5);
  n.onControl({ ...handoff(), type: 'AGENT_RESUME', waiting: false });
  n.onControl(handoff('B'));
  await wait(200);
  assert.deepEqual([...f.up.entries()], [['overtake-handoff:1', 'B']]);
});

test('a create that never finishes does not block a newer hand-off', async () => {
  const { f, host } = board();
  const show = host.show;
  host.show = (id, m) => (m === 'A' ? new Promise(() => {}) : show(id, m));
  const n = new HandoffNotices(host, 20);
  n.onControl(handoff('A'));
  await wait(5);
  n.onControl({ ...handoff(), type: 'AGENT_RESUME', waiting: false });
  n.onControl(handoff('B'));
  await wait(120);
  assert.deepEqual([...f.up.entries()], [['overtake-handoff:1', 'B']]);
  assert.equal((n as unknown as { tails: Map<number, unknown> }).tails.size, 0);
});

// Hand-off notifications: when one is shown, what it says, when it goes, and that the browser
// calls never delay or break anything. The browser is a fake.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { HandoffNotices, cleanText, NOTICE_TITLE, MAX_REASON, attachNoticeListeners, chromeHost, newNoticeId, noticeText, spaceOfNotice, type NoticeHost } from '../../extension/src/background/handoff-notice.ts';

const tick = () => new Promise((r) => setTimeout(r, 5));
/** Lets every pending promise chain run (no timers involved). */
const settle = async () => { for (let i = 0; i < 30; i++) await new Promise((r) => setImmediate(r)); };
function deferred<T = void>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}
const ID = /^overtake-handoff:(\d+):[0-9a-f]{32}$/;

/** A fake browser with the notifications that are up (id -> message) and a log of the calls,
 *  with ids written as `<spaceId>#<n>`, n counting the ids of that Space in order of creation. */
function fake(over: Partial<NoticeHost> = {}) {
  const up = new Map<string, string>();
  const names = new Map<string, string>();
  const name = (id: string) => {
    if (!names.has(id)) names.set(id, `${spaceOfNotice(id) ?? id}#${[...names.keys()].filter((k) => spaceOfNotice(k) === spaceOfNotice(id)).length + 1}`);
    return names.get(id)!;
  };
  const f = {
    up, log: [] as string[], enabled: true, watching: false, name,
    spaces: new Map<number, { windowId: number | null; waiting: boolean }>([[1, { windowId: 11, waiting: true }]]),
    /** [space, message] of what is up. */
    shown: () => [...up.entries()].map(([id, m]) => [spaceOfNotice(id), m]),
  };
  const host: NoticeHost = {
    enabled: async () => f.enabled,
    watching: async () => f.watching,
    show: async (id, m) => { f.log.push(`show ${name(id)} ${m}`); up.set(id, m); },
    list: async () => [...up.keys()],
    clear: async (id) => { f.log.push(`clear ${name(id)}`); up.delete(id); },
    focusWindow: async (w) => { f.log.push(`focus ${w}`); },
    space: (id) => f.spaces.get(id) ?? null,
    ...over,
  };
  return { f, host, n: new HandoffNotices(host) };
}
const handoff = (reason = 'Solve the CAPTCHA', spaceId = 1) => ({ spaceId, windowId: 10 + spaceId, type: 'AGENT_HANDOFF', waiting: true, reason });
const resume = (spaceId = 1, type = 'AGENT_RESUME') => ({ spaceId, windowId: 10 + spaceId, type, waiting: false });
const liveSize = (n: HandoffNotices) => (n as unknown as { live: Map<number, string> }).live.size;

test('a hand-off shows one notification with the reason only, under an id of its own', async () => {
  const { f, n } = fake();
  n.onControl(handoff());
  await settle();
  assert.deepEqual(f.log, ['show 1#1 Solve the CAPTCHA']);
  assert.match([...f.up.keys()][0], ID);
});

test('ids: one per hand-off, never reused, parsed strictly', () => {
  const ids = new Set(Array.from({ length: 1000 }, () => newNoticeId(7)));
  assert.equal(ids.size, 1000);
  for (const id of ids) { assert.match(id, ID); assert.equal(spaceOfNotice(id), 7); }
  const one = [...ids][0];
  for (const bad of ['overtake-handoff:7', 'overtake-handoff:-1:' + 'a'.repeat(32), 'overtake-handoff:7:' + 'A'.repeat(32), 'overtake-handoff:7:' + 'a'.repeat(31), one + '0', one + ':x', ' ' + one, 'other:7', undefined, 7, null]) {
    assert.equal(spaceOfNotice(bad), null, String(bad));
  }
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
  a.n.onControl(resume(1, 'HUMAN_TAKEOVER'));
  await settle();
  assert.deepEqual(a.f.log, []);
  const b = fake();
  b.f.watching = true;
  b.n.onControl(handoff());
  await settle();
  assert.deepEqual(b.f.log, []);
});

test('off without the setting or the permission: nothing is shown', async () => {
  const { f, n } = fake();
  f.enabled = false;
  n.onControl(handoff());
  await settle();
  assert.deepEqual(f.log, []);
});

test('giving control back, release, resume and a closed Space take it down', async () => {
  for (const end of ['HUMAN_GIVE_BACK', 'AGENT_RELEASE', 'AGENT_RESUME', 'gone']) {
    const { f, n } = fake();
    n.onControl(handoff());
    await settle();
    if (end === 'gone') n.gone(1); else n.onControl(resume(1, end));
    await settle();
    assert.deepEqual(f.log, ['show 1#1 Solve the CAPTCHA', 'clear 1#1'], end);
    assert.equal(liveSize(n), 0, end);
  }
});

test('a newer hand-off takes down the earlier one; other Spaces are left alone', async () => {
  const { f, n } = fake();
  f.spaces.set(2, { windowId: 12, waiting: true });
  n.onControl(handoff('other', 2));
  n.onControl(handoff('first'));
  await settle();
  n.onControl(handoff('second'));
  await settle();
  assert.deepEqual(f.shown(), [[2, 'other'], [1, 'second']]);
  n.onControl(resume());
  n.onControl(handoff('third'));
  await settle();
  assert.deepEqual(f.shown(), [[2, 'other'], [1, 'third']]);
});

test('control returning while the notification is prepared drops it', async () => {
  const gate = deferred<boolean>();
  const { f, n } = fake({ enabled: () => gate.promise });
  n.onControl(handoff());
  n.onControl(resume());
  gate.resolve(true);
  await settle();
  assert.ok(!f.log.some((l) => l.startsWith('show')), f.log.join('|'));
  assert.deepEqual(f.shown(), []);
});

test('control returning while it is being created takes it down again', async () => {
  const gate = deferred();
  const { f, host, n } = fake();
  const show = host.show;
  host.show = async (id, m) => { await gate.promise; return show(id, m); };
  n.onControl(handoff());
  await settle();
  n.onControl(resume());
  gate.resolve();
  await settle();
  assert.deepEqual(f.shown(), []);
});

test('a late create of hand-off A does not touch hand-off B, whichever finishes first', async (t) => {
  // A's create is slow, longer than any time bound (the clock is moved on); the agent resumes
  // and hands off again (B), and B's enabled check is slow too. A finishes before B is shown,
  // or after, and every clear made after A finished lands only after B is shown.
  t.mock.timers.enable({ apis: ['setTimeout'] });
  for (const aFirst of [true, false]) {
    const createA = deferred();
    const enabledB = deferred<boolean>();
    const clearsLand = deferred();
    let calls = 0;
    let slowClears = false;
    const { f, host, n } = fake();
    const { show, clear } = host;
    host.enabled = () => (calls++ === 0 ? Promise.resolve(true) : enabledB.promise);
    host.show = async (id, m) => { if (m === 'A') await createA.promise; return show(id, m); };
    host.clear = async (id) => { if (slowClears) await clearsLand.promise; return clear(id); };
    const later = async () => { await settle(); t.mock.timers.tick(60_000); await settle(); };
    n.onControl(handoff('A'));
    await settle();
    n.onControl(resume());
    n.onControl(handoff('B'));
    await later();
    await later();
    if (aFirst) {
      slowClears = true;
      createA.resolve();
      await later();
      enabledB.resolve(true);
    } else {
      enabledB.resolve(true);
      await later();
      slowClears = true;
      createA.resolve();
    }
    await later();
    clearsLand.resolve();
    await later();
    assert.deepEqual(f.shown(), [[1, 'B']], aFirst ? 'A first' : 'B first');
  }
});

test('a clear of hand-off A that lands late does not take down hand-off B', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const clearA = deferred();
  const { f, host, n } = fake();
  const clear = host.clear;
  let first = true;
  host.clear = async (id) => { if (first) { first = false; await clearA.promise; } return clear(id); };
  n.onControl(handoff('A'));
  await settle();
  n.onControl(resume());
  n.onControl(handoff('B'));
  await settle();
  t.mock.timers.tick(60_000); // longer than any time bound
  await settle();
  clearA.resolve();
  await settle();
  assert.deepEqual(f.shown(), [[1, 'B']]);
});

test('a click on an earlier notice clears only it and does not focus for the newer hand-off', async () => {
  const { f, host, n } = fake();
  host.clear = () => new Promise(() => {}); // A's notice stays up: its clear never finishes
  n.onControl(handoff('A'));
  await settle();
  const a = [...f.up.keys()][0];
  n.onControl(resume());
  n.onControl(handoff('B'));
  await settle();
  const b = [...f.up.keys()].find((k) => k !== a)!;
  const cleared: string[] = [];
  host.clear = async (id) => { cleared.push(id); f.up.delete(id); };
  await n.clicked(a);
  assert.deepEqual(cleared, [a]);
  assert.ok(!f.log.includes('focus 11'));
  await n.clicked(b);
  assert.deepEqual(cleared, [a, b]);
  assert.deepEqual(f.log.filter((l) => l.startsWith('focus')), ['focus 11']);
});

test('a call that never finishes blocks nothing, and nothing is kept for Spaces that stopped waiting', async () => {
  const { f, host, n } = fake();
  const show = host.show;
  let calls = 0;
  host.enabled = () => (calls++ === 0 ? new Promise(() => {}) : Promise.resolve(true));
  let stalled = false;
  host.show = (id, m) => { if (m !== 'B') return show(id, m); stalled = true; return new Promise(() => {}); };
  host.list = () => new Promise(() => {});
  n.onControl(handoff('A')); // its enabled check never answers
  n.onControl(handoff('B')); // its create never answers
  await settle();
  assert.ok(stalled, "B's create has started");
  n.onControl(handoff('C'));
  await settle();
  assert.deepEqual(f.shown(), [[1, 'C']]);
  n.onControl(resume());
  await settle();
  assert.deepEqual(f.shown(), []);
  f.spaces.set(2, { windowId: 12, waiting: true });
  n.onControl(handoff('D', 2));
  n.gone(2);
  await settle();
  assert.equal(liveSize(n), 0);
});

test('every browser call is best effort: failures and hangs never reach the caller', async () => {
  const boom = async () => { throw new Error('nope'); };
  const a = fake({ enabled: boom, show: boom, clear: boom, watching: boom, focusWindow: boom, list: boom });
  assert.doesNotThrow(() => a.n.onControl(handoff()));
  assert.doesNotThrow(() => a.n.onControl(resume(1, 'HUMAN_GIVE_BACK')));
  assert.doesNotThrow(() => a.n.gone(1));
  await a.n.clicked(newNoticeId(1));
  await a.n.sweep();
  const hang = fake({ enabled: () => new Promise(() => {}), show: () => new Promise(() => {}) });
  const t0 = Date.now();
  hang.n.onControl(handoff()); // returns at once
  assert.ok(Date.now() - t0 < 50);
  const sync = fake({ enabled: () => { throw new Error('sync'); }, list: () => { throw new Error('sync'); } });
  assert.doesNotThrow(() => sync.n.onControl(handoff()));
  assert.doesNotThrow(() => sync.n.gone(1));
  await settle();
});

test('a click focuses the Space window and clears the notification', async () => {
  const { f, n } = fake();
  n.onControl(handoff());
  await settle();
  await n.clicked([...f.up.keys()][0]);
  assert.deepEqual(f.log, ['show 1#1 Solve the CAPTCHA', 'clear 1#1', 'focus 11']);
});

test('a click is validated against a live Space', async () => {
  const { f, n } = fake();
  await n.clicked(newNoticeId(2)); // no such Space
  await n.clicked('overtake-handoff:1');
  await n.clicked(newNoticeId(1) + 'x');
  await n.clicked('other:1');
  await n.clicked(undefined);
  f.spaces.set(1, { windowId: 11, waiting: false }); // control already given back
  await n.clicked(newNoticeId(1));
  f.spaces.set(1, { windowId: null, waiting: true }); // no window
  await n.clicked(newNoticeId(1));
  assert.ok(!f.log.some((l) => l.startsWith('focus')), f.log.join('|'));
});

test('a click reads the live Space after clearing the notice', async () => {
  const { f, host, n } = fake();
  host.clear = async (id) => { f.up.delete(id); f.spaces.set(1, { windowId: 11, waiting: false }); }; // the agent resumes meanwhile
  await n.clicked(newNoticeId(1));
  assert.deepEqual(f.log, []);
});

test('events that leave the Space waiting do not cancel a notification in progress', async () => {
  const gate = deferred<boolean>();
  const { f, n } = fake({ enabled: () => gate.promise });
  n.onControl(handoff());
  n.onControl({ ...handoff(), type: 'AGENT_DISCONNECTED', reason: undefined });
  gate.resolve(true);
  await settle();
  assert.deepEqual(f.log, ['show 1#1 Solve the CAPTCHA']);
});

// After a service worker restart: notices from before it are up, and nothing is in memory.
function restarted() {
  const r = fake();
  r.f.spaces.set(2, { windowId: 12, waiting: false });
  const ids = { 1: newNoticeId(1), 2: newNoticeId(2), 3: newNoticeId(3) };
  for (const [s, id] of Object.entries(ids)) r.f.up.set(id, `before ${s}`);
  r.f.up.set('overtake-handoff:1', 'old form');
  r.f.up.set('someone-else', 'x');
  return { ...r, ids };
}

test('after a restart, sweep takes down notices of Spaces gone or no longer waiting', async () => {
  const { f, n, ids } = restarted();
  await n.sweep();
  await settle();
  assert.deepEqual([...f.up.keys()], [ids[1], 'overtake-handoff:1', 'someone-else']);
});

test('after a restart, sweep keeps the notice of a hand-off made while it runs and takes down the one it replaced', async () => {
  const listed = deferred<string[]>();
  const { f, host, n, ids } = restarted();
  const list = host.list;
  host.list = () => listed.promise;
  const sweeping = n.sweep();
  f.spaces.set(2, { windowId: 12, waiting: false }); // the host has not seen the new hand-off yet
  n.onControl(handoff('new', 2));
  n.onControl(handoff('new', 1));
  await settle();
  listed.resolve(await list());
  await sweeping;
  await settle();
  assert.deepEqual(f.shown().filter(([s]) => s !== null).sort(), [[1, 'new'], [2, 'new']]);
  assert.ok(!f.up.has(ids[1]) && !f.up.has(ids[2]) && !f.up.has(ids[3]));
});

test('after a restart, a resume or a newer hand-off takes down the notice from before it', async () => {
  for (const next of ['resume', 'handoff']) {
    const { f, n } = restarted();
    if (next === 'resume') n.onControl(resume()); else n.onControl(handoff('newer'));
    await settle();
    assert.deepEqual(f.shown().filter(([s]) => s === 1), next === 'resume' ? [] : [[1, 'newer']], next);
  }
});

test('after a restart, a click focuses for a Space still waiting, unless a newer hand-off happened since', async () => {
  const a = restarted();
  await a.n.clicked(a.ids[1]);
  assert.deepEqual(a.f.log.filter((l) => l.startsWith('focus')), ['focus 11']);
  const b = restarted();
  b.n.onControl(handoff('newer'));
  await settle();
  b.f.up.set(b.ids[1], 'before 1'); // its take-down did not reach the browser
  await b.n.clicked(b.ids[1]);
  assert.ok(!b.f.log.some((l) => l.startsWith('focus')), b.f.log.join('|'));
  await b.n.clicked(b.ids[2]); // a Space that no longer waits
  assert.ok(!b.f.log.some((l) => l.startsWith('focus')), b.f.log.join('|'));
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
    const id = newNoticeId(3);
    await h.show(id, 'Enter the code');
    assert.deepEqual(c.calls[0], ['create', id, { type: 'basic', iconUrl: 'icons/icon128.png', title: 'An agent handed you a Space', message: 'Enter the code', contextMessage: 'Reason given by the agent', priority: 1 }]);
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
    clicks[0](newNoticeId(1));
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

test('cleaning: an @ inside a query cannot bring the rest of the query back', () => {
  // A port gives the colon, an address in the query the @; a password may hold a ? or # too.
  for (const w of ['https://login.test:8443?email=alice@example.org&token=SECRET', 'login.test:8443?email=a@b.org&token=SECRET', '(https://login.test:8443#e=a@b.org&token=SECRET)', 'SECRET:SEC?RET@host.test', 'https://u:SEC#RET@host.test/a']) {
    assert.equal(cleanText(`Open ${w} now`, 200), 'Open [link] now', w);
  }
  assert.equal(cleanText('https://login.test:8443/cb?email=a@b.org&token=SECRET', 200), 'https://login.test:8443/cb');
  assert.equal(cleanText('https://login.test:8443/cb?t=1:2&email=a@b.org&token=SECRET', 200), '[link]');
  assert.equal(cleanText('https://u:p@login.test:8443/cb?token=SECRET', 200), 'https://login.test:8443/cb');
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

test('where the extension focuses windows itself, a focused window is not the person', async () => {
  for (const [extFocuses, want] of [[true, false], [false, true]] as const) {
    const c = fakeChrome({ granted: true, setting: true, window: { focused: true, state: 'normal' } });
    try { assert.equal(await chromeHost(() => null, async () => extFocuses).watching(1), want); } finally { c.restore(); }
  }
});

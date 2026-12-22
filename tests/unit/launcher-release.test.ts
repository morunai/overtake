// The launcher with the real thing: this checkout built as a release (and once more under a
// higher version, with or without a newer protocol) in a throwaway home, the real broker and MCP
// server, and a test that plays the extension over native messaging. The switch is made as the
// updater makes it. tests/e2e/launcher.test.ts adds a real browser.
import { test, before, after, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { ToolListChangedNotificationSchema } from '@modelcontextprotocol/sdk/types.js';
import { NativeReader, encodeNative } from '../../bridge/native-io.ts';
import { activate, versionsInUse, writeVersion } from '../../bridge/layout.ts';
import { checkRelease, makeManifest } from '../../bridge/release.ts';
import { loadState, saveState } from '../../bridge/updater.ts';
import { PROTOCOL_VERSION } from '../../shared/protocol.ts';
import { OVERTAKE_VERSION as V } from '../../shared/version.ts';
// @ts-expect-error plain .mjs helper without type declarations
import { releaseFiles } from '../../scripts/release-files.mjs';

const NEW = '99.0.0';
const NEWER_PROTOCOL = PROTOCOL_VERSION + 1;
const base = mkdtempSync(join(tmpdir(), 'ot-lr-'));
after(() => rmSync(base, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }));

let built: Map<string, Buffer>;
before(async () => {
  built = (await releaseFiles(join(import.meta.dirname, '..', '..'))).files;
  checkRelease(built, V);
});

/** The same release under the version NEW, speaking only `protocol`. */
function newRelease(protocol: number) {
  const files = new Map(built);
  const edit = (path: string, from: string, to: string) => {
    const text = files.get(path)!.toString('utf8');
    assert.ok(text.includes(from), `${path} has ${from}`);
    files.set(path, Buffer.from(text.replace(from, to)));
  };
  for (const f of ['broker.mjs', 'mcp/server-main.mjs', 'mcp/server.mjs']) edit(f, `OVERTAKE_VERSION = "${V}"`, `OVERTAKE_VERSION = "${NEW}"`);
  for (const f of ['broker.mjs', 'mcp/server-main.mjs']) edit(f, `PROTOCOL_VERSION = ${PROTOCOL_VERSION};`, `PROTOCOL_VERSION = ${protocol};`);
  edit('broker.mjs', `MIN_PROTOCOL_VERSION = ${PROTOCOL_VERSION};`, `MIN_PROTOCOL_VERSION = ${protocol};`);
  edit('extension/manifest.json', `"version": "${V}"`, `"version": "${NEW}"`);
  files.delete('manifest.json');
  files.set('manifest.json', Buffer.from(JSON.stringify(makeManifest(NEW, { min: protocol, max: protocol }, files))));
  checkRelease(files, NEW);
  return files;
}

interface Space { spaceId: number; owner: string | null; control: string; userReason?: string; tabs: { tabId: number }[] }

/** The broker of the active version, with this test as its extension. */
class Browser {
  readonly seen: string[] = [];
  spaces: Space[] = [];
  /** What spaces.list says is kept for the agent; undefined as from an older extension. */
  reclaimable: number[] | undefined;
  #broker: ChildProcess | null = null;
  readonly home: string;
  constructor(t: TestContext, home: string) {
    this.home = home;
    t.after(() => { this.#broker?.kill('SIGKILL'); });
  }
  async start() {
    const broker = spawn(process.execPath, [join(this.home, 'current', 'broker.mjs')], { stdio: ['pipe', 'pipe', 'inherit'], env: { ...process.env, OVERTAKE_HOME: this.home } });
    this.#broker = broker;
    const reader = new NativeReader((x) => {
      const m = x as Record<string, any>;
      if (m.t === 'agent') this.seen.push(`${m.connected ? 'connected' : 'gone'} ${m.agentKey}`);
      if (m.t !== 'req') return;
      this.seen.push(`${m.op} ${m.agentKey}`);
      const ok = (result: unknown) => broker.stdin!.write(encodeNative({ t: 'res', id: m.id, ok: true, result }));
      if (m.op === 'spaces.list') ok({ spaces: this.spaces, you: m.agentKey, reclaimable: this.reclaimable });
      else broker.stdin!.write(encodeNative({ t: 'res', id: m.id, ok: false, error: { code: 'UNSUPPORTED', message: 'not in this test' } }));
    });
    broker.stdout!.on('data', (c: Buffer) => reader.push(c));
    await until(() => existsSync(join(this.home, 'run', 'broker.sock')), 'the broker\'s socket');
  }
  ready(version: string) {
    this.#broker!.stdin!.write(encodeNative({ t: 'ready', extensionVersion: version, protocol: PROTOCOL_VERSION, layout: 'release' }));
  }
  event(event: unknown) {
    this.#broker!.stdin!.write(encodeNative({ t: 'evt', agentKey: null, event }));
  }
  /** Chrome closes the native host's input when the extension reloads. */
  async stop() {
    const gone = new Promise((r) => this.#broker!.once('exit', r));
    this.#broker!.stdin!.end();
    await gone;
  }
}

async function until(f: () => unknown, what: string, ms = 15_000) {
  for (const end = Date.now() + ms; !f(); await new Promise((r) => setTimeout(r, 25))) if (Date.now() > end) assert.fail(`no ${what} within ${ms} ms`);
}

async function session(t: TestContext) {
  const home = mkdtempSync(join(base, 'h-'));
  writeVersion(home, V, built);
  activate(home, V);
  writeFileSync(join(home, 'settings.json'), JSON.stringify({ autoUpdate: false, gnomeFocusGuard: false }));
  const browser = new Browser(t, home);
  await browser.start();
  browser.ready(V);
  await until(() => loadState(home).confirmed === V, 'confirmation of the first install');
  const client = new Client({ name: 'launcher-test', version: '1' });
  let changed = 0;
  client.setNotificationHandler(ToolListChangedNotificationSchema, () => { changed++; });
  // As clients are registered: the path under current/, which is the launcher.
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(home, 'current', 'mcp', 'server.mjs')], env: { ...process.env as Record<string, string>, OVERTAKE_HOME: home }, stderr: 'inherit' }));
  t.after(() => client.close());
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { isError?: boolean; content: { text: string }[] };
    return { error: !!r.isError, text: r.content[0].text, note: r.content[1]?.text };
  };
  const me = async () => JSON.parse((await call('spaces_list')).text).you as string;
  /** Everything of an update up to the new broker's start; confirm() is the extension's part. */
  const update = async (protocol: number) => {
    writeVersion(home, NEW, newRelease(protocol));
    saveState(home, { ...loadState(home), switch: { from: V, to: NEW, at: Date.now(), phase: 'switched' } });
    activate(home, NEW);
    await browser.stop();
    await browser.start();
  };
  return { home, browser, client, call, me, update, confirm: () => browser.ready(NEW), changed: () => changed };
}

test('an update with a new protocol: a call made during it waits, and runs on the new server as a new agent', async (t) => {
  const s = await session(t);
  const tools = (await s.client.listTools()).tools.length;
  const old = await s.me();
  assert.deepEqual([...versionsInUse(s.home)], [V]);
  await s.update(NEWER_PROTOCOL);
  s.browser.seen.length = 0;
  const held = s.me();
  await new Promise((r) => setTimeout(r, 500));
  assert.deepEqual(s.browser.seen, [], 'nothing was sent on during the trial');
  s.confirm();
  const now = await held;
  assert.notEqual(now, old, 'a new agent: no ownership secret was handed over');
  assert.equal(s.changed(), 1);
  assert.equal((await s.client.listTools()).tools.length, tools);
  assert.deepEqual([...versionsInUse(s.home)], [NEW], 'the old server has ended');
  assert.deepEqual(s.browser.seen, [`connected ${now}`, `spaces.list ${now}`], 'the refused server never got through, and the call ran once');
});

test('without a protocol change the old server has gone before the new one connects', async (t) => {
  const s = await session(t);
  const old = await s.me();
  await s.update(PROTOCOL_VERSION);
  s.browser.seen.length = 0;
  s.confirm();
  const now = await s.me();
  const { seen } = s.browser;
  assert.ok(seen.includes(`gone ${old}`), seen.join('\n'));
  assert.ok(seen.indexOf(`gone ${old}`) < seen.indexOf(`connected ${now}`), seen.join('\n'));
  assert.equal(seen.filter((x) => x === `spaces.list ${now}`).length, 1);
});

test('a held Space keeps the session where it is, whoever controls it, until the Space is closed', async (t) => {
  const s = await session(t);
  const me = await s.me();
  await s.update(PROTOCOL_VERSION);
  s.confirm();
  // The last: the agent is back after a lost connection and has to claim it; the person took nothing.
  for (const [control, userReason] of [['AGENT_PAUSED'], ['USER_CONTROL', 'takeover'], ['USER_CONTROL', 'handoff'], ['USER_CONTROL', 'agent-disconnected']]) {
    s.browser.spaces = [{ spaceId: 1, owner: me, control, userReason, tabs: [] }];
    const r = await s.call('spaces_list');
    assert.equal(JSON.parse(r.text).you, me, control);
    // No advice to end the hold or to reconnect while the person has control.
    if (userReason === 'agent-disconnected') assert.match(r.note ?? '', /this agent holds a Space \(spaces_close or space_release ends that\)/);
    else assert.equal(r.note, undefined, `${control} ${userReason}`);
  }
  s.browser.spaces = [{ spaceId: 1, owner: me, control: 'AGENT_CONTROL', tabs: [] }];
  assert.equal(await s.me(), me);
  s.browser.spaces = [{ spaceId: 1, owner: 'someone_else', control: 'AGENT_CONTROL', tabs: [] }];
  assert.notEqual(await s.me(), me, 'another agent\'s Space is no reason');
});

test('a call that the client gave up on but the server still works on keeps the session', async (t) => {
  const s = await session(t);
  const me = await s.me();
  s.browser.spaces = [{ spaceId: 1, owner: 'someone_else', control: 'AGENT_CONTROL', tabs: [] }];
  await s.update(PROTOCOL_VERSION);
  s.confirm();
  await until(() => loadState(s.home).confirmed === NEW, 'confirmation');
  // Made while the old version was still the confirmed one, so it runs on the old server.
  saveState(s.home, { ...loadState(s.home), confirmed: V });
  const giveUp = new AbortController();
  const waiting = s.client.callTool({ name: 'space_wait_for_control', arguments: { spaceId: 1, timeoutMs: 3000 } }, undefined, { signal: giveUp.signal });
  s.browser.seen.length = 0;
  await until(() => s.browser.seen.includes(`spaces.list ${me}`), 'the waiting call');
  giveUp.abort();
  await assert.rejects(waiting);
  saveState(s.home, { ...loadState(s.home), confirmed: NEW });
  const r = await s.call('spaces_list');
  assert.equal(JSON.parse(r.text).you, me);
  assert.match(r.note ?? '', /a call or script is still running/);
  await new Promise((r) => setTimeout(r, 3500));
  assert.notEqual(await s.me(), me);
});

test('a Space held when the connection was lost counts as held: it is kept for this process alone', async (t) => {
  const s = await session(t);
  const me = await s.me();
  s.browser.spaces = [{ spaceId: 1, owner: me, control: 'AGENT_CONTROL', tabs: [] }];
  await s.me();
  // An install by hand and a reload of the extension: Spaces come back released.
  s.browser.spaces = [{ spaceId: 1, owner: null, control: 'USER_CONTROL', tabs: [] }];
  await s.update(PROTOCOL_VERSION);
  s.confirm();
  const r = await s.call('spaces_list');
  assert.equal(JSON.parse(r.text).you, me);
  assert.match(r.note ?? '', /a Space this agent held before the browser connection was lost is still kept for it \(space_claim it/);
  s.browser.event({ type: 'space-closed', spaceId: 1 });
  s.browser.spaces = [];
  assert.notEqual(await s.me(), me);
});

test('a Space that ended while the session was not connected does not keep it: the extension says what is still kept', async (t) => {
  const s = await session(t);
  const me = await s.me();
  s.browser.spaces = [{ spaceId: 1, owner: me, control: 'AGENT_CONTROL', tabs: [] }];
  await s.me();
  // Chrome quits; the Space is saved, not open.
  s.browser.spaces = [];
  s.browser.reclaimable = [1];
  await s.update(PROTOCOL_VERSION);
  s.confirm();
  assert.equal(await s.me(), me, 'saved, and kept for this session');
  // The person forgot it, or restored and closed it. No event told this session.
  s.browser.reclaimable = [];
  assert.notEqual(await s.me(), me);
});

test('a report that is not exported: the refused server stays, the error says how to reconnect, and the export frees it', async (t) => {
  const s = await session(t);
  const me = await s.me();
  s.browser.spaces = [{ spaceId: 1, owner: me, control: 'AGENT_CONTROL', tabs: [{ tabId: 5 }] }];
  assert.equal((await s.call('browser_report', { action: 'start', tabId: 5, title: 'a bug' })).error, false);
  s.browser.spaces = [];
  await s.update(NEWER_PROTOCOL);
  s.confirm();
  const refused = await s.call('spaces_list');
  assert.equal(refused.error, true);
  assert.match(refused.text, new RegExp(`Protocol ${PROTOCOL_VERSION} unsupported; broker ${NEW}.*/mcp, then reconnect overtake`));
  assert.match(refused.note ?? '', /a report is not exported yet \(browser_report export\)/);
  assert.equal((await s.call('browser_report', { action: 'export', tabId: 5 })).error, false, 'the work is not lost');
  assert.notEqual(await s.me(), me);
});

test('the browser is closed: whether a Space is held is unclear, so nothing is replaced', async (t) => {
  const s = await session(t);
  await s.me();
  await s.update(PROTOCOL_VERSION);
  s.confirm();
  await until(() => loadState(s.home).confirmed === NEW, 'confirmation');
  await s.browser.stop();
  const r = await s.call('spaces_list');
  assert.match(r.text, /broker is not running/);
  assert.match(r.note ?? '', /did not say whether this agent holds a Space/);
  assert.deepEqual([...versionsInUse(s.home)], [V]);
});

test('a server started directly, without the launcher, works as before', async (t) => {
  const s = await session(t);
  const client = new Client({ name: 'direct', version: '1' });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [join(s.home, 'current', 'mcp', 'server-main.mjs')], env: { ...process.env as Record<string, string>, OVERTAKE_HOME: s.home } }));
  t.after(() => client.close());
  await client.callTool({ name: 'spaces_list', arguments: {} });
  await s.update(PROTOCOL_VERSION);
  s.confirm();
  await until(() => loadState(s.home).confirmed === NEW, 'confirmation');
  const r = (await client.callTool({ name: 'spaces_list', arguments: {} })) as { content: { text: string }[] };
  assert.match(r.content[1].text, new RegExp(`Overtake was updated to ${NEW}; .*/mcp, then reconnect overtake`));
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, utimesSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const ROOT = join(import.meta.dirname, '..', '..');

// A syntax slip in a tool description (an unescaped quote) stops the whole MCP server
// from starting, and unit tests that import its modules would not notice.
test('the MCP server loads and exits cleanly when its client goes away', () => {
  const home = mkdtempSync(join(tmpdir(), 'overtake-load-'));
  try {
    const r = spawnSync(process.execPath, [join(ROOT, 'mcp', 'server.ts')], {
      env: { ...process.env, OVERTAKE_HOME: home }, input: '', encoding: 'utf8', timeout: 15_000,
    });
    assert.doesNotMatch(r.stderr, /SyntaxError|ERR_INVALID_TYPESCRIPT_SYNTAX/);
    assert.equal(r.status, 0, r.stderr);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a server that starts deletes recordings older than 7 days', async () => {
  const home = mkdtempSync(join(tmpdir(), 'overtake-load-'));
  const client = new Client({ name: 'cleanup-test', version: '0' });
  const [old, recent] = ['20260101-000000-old0', '20260101-000000-new0'].map((id) => join(home, 'recordings', id));
  try {
    for (const [dir, days] of [[old, 8], [recent, 6]] as const) {
      mkdirSync(dir, { recursive: true });
      const at = Date.now() / 1000 - days * 86_400;
      utimesSync(dir, at, at);
    }
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(ROOT, 'mcp', 'server.ts')], env: { ...process.env, OVERTAKE_HOME: home } as Record<string, string>,
    }));
    for (let i = 0; i < 50 && existsSync(old); i++) await new Promise((r) => setTimeout(r, 100));
    assert.deepEqual([existsSync(old), existsSync(recent)], [false, true]);
  } finally {
    await client.close();
    rmSync(home, { recursive: true, force: true });
  }
});

// Claude Code cuts server instructions at about 4,096 characters, and rules past the cut never
// reach the agent.
test('the instructions a client receives are short enough to arrive whole, control rules first', async () => {
  const home = mkdtempSync(join(tmpdir(), 'overtake-load-'));
  const client = new Client({ name: 'instructions-test', version: '0' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(ROOT, 'mcp', 'server.ts')], env: { ...process.env, OVERTAKE_HOME: home } as Record<string, string>,
    }));
    const text = client.getInstructions() ?? '';
    assert.ok(text.length < 4000, `${text.length} characters`);
    const rules = text.split('\n').filter((l) => l.startsWith('- '));
    assert.match(rules[0], /USER_IN_CONTROL error is a hard stop.*Do not retry or route around it/);
    assert.match(rules[1], /space_handoff.*end your turn.*space_resume/);
    for (const rule of [
      // Safe to retry only for these four tools, and not when the action ran.
      /TIMEOUT from browser_click, browser_type, browser_press or browser_drag means none.*unless the message says "The action ran"/,
      /INPUT_INTERRUPTED means.*check the page before you act again/,
      /INPUT_BLOCKED.*retry only if the message says to/,
      /CERT_ERROR.*cannot be bypassed: hand off/,
      /SPACE_CLOSED or TAB_CLOSED.*Do not retry on it/,
      /DIALOG_OPEN\) until browser_dialog answers it; then check the page before you repeat anything/,
      /space_wait_for_control/,
      /browser_report start and browser_record start before the first step/,
      /Never add captions or banners to the page itself/,
      /close it with spaces_close when finished/,
    ]) assert.match(text, rule);
  } finally {
    await client.close();
    rmSync(home, { recursive: true, force: true });
  }
});

// Clients send every tool definition to the model, many of them with each session.
test('the tool list stays small and carries no generated padding', async () => {
  const home = mkdtempSync(join(tmpdir(), 'overtake-load-'));
  const client = new Client({ name: 'tools-test', version: '0' });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [join(ROOT, 'mcp', 'server.ts')], env: { ...process.env, OVERTAKE_HOME: home } as Record<string, string>,
    }));
    const { tools } = await client.listTools();
    const json = JSON.stringify(tools);
    assert.equal(tools.length, 41);
    assert.ok(json.length < 34_000, `${json.length} characters: shorten a description before raising this`);
    assert.doesNotMatch(json, /\$schema|9007199254740991/);
    const tool = (n: string) => tools.find((t) => t.name === n)!;
    assert.deepEqual(tool('space_wait_for_control').inputSchema.properties!.timeoutMs, { default: 60_000, type: 'integer', minimum: 0, maximum: 600_000 });
    assert.deepEqual(tool('spaces_close').inputSchema.properties!.spaceId, { type: 'integer' });
    for (const t of tools) {
      assert.ok(t.description, t.name);
      assert.deepEqual(Object.keys(t).sort(), ['description', 'inputSchema', 'name'], t.name);
    }
    // Rules about the user that a shorter text must keep.
    for (const [name, rule] of [
      ['spaces_switch', /only when asked/], ['space_claim', /only when the user asks/], ['space_handoff', /End your turn/],
      ['browser_record', /without asking the user/], ['browser_report', /only if you note one by requestId.*never type request details yourself/],
    ] as const) assert.match(tool(name).description!, rule);
    // The full schema still checks the arguments of a call.
    const bad = await client.callTool({ name: 'browser_click', arguments: { tabId: 1.5, target: 'a' } });
    assert.equal(bad.isError, true);
    assert.match(JSON.stringify(bad.content), /tabId/);
  } finally {
    await client.close();
    rmSync(home, { recursive: true, force: true });
  }
});

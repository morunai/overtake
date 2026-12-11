import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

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

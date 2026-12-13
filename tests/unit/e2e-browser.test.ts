// Exercise harness selection errors without starting a browser or opening sockets.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const root = join(import.meta.dirname, '..', '..');

test('e2e browser defaults to Chrome and names a missing selected browser before creating a profile', () => {
  const temp = mkdtempSync(join(tmpdir(), 'overtake-e2e-selection-'));
  try {
    for (const browser of ['', 'chrome', 'brave', 'edge', 'chromium']) {
      const name = browser || 'chrome';
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', "import { Harness } from './tests/e2e/harness.ts'; await new Harness().start();"], {
        cwd: root, encoding: 'utf8', timeout: 15_000,
        env: { ...process.env, TMPDIR: temp, E2E_BROWSER: browser, [`${name.toUpperCase()}_PATH`]: join(temp, 'not-installed') },
      });
      assert.equal(result.status, 1, `${result.stderr}\n${result.error ?? ''}`);
      assert.ok(result.stderr.includes(`E2E_BROWSER=${name}) was not found`), result.stderr);
      assert.ok(result.stderr.includes(`set ${name.toUpperCase()}_PATH`), result.stderr);
      assert.deepEqual(readdirSync(temp), [], 'no profile or state is created for a missing browser');
    }
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('e2e browser rejects unknown names with the supported choices', () => {
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', "await import('./tests/e2e/harness.ts');"], {
    cwd: root, encoding: 'utf8', timeout: 15_000, env: { ...process.env, E2E_BROWSER: 'unknown' },
  });
  assert.equal(result.status, 1, `${result.stderr}\n${result.error ?? ''}`);
  assert.match(result.stderr, /Unknown browser.*chrome, brave, edge, chromium/);
});

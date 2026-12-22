// The release workflow's smoke test (scripts/smoke-release.mjs) passes a good release and fails
// one whose extension worker cannot start, so such a release is never published.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readTarGz, writeTarGz } from '../../bridge/tar.ts';
import { tarballName } from '../../bridge/release.ts';
import { OVERTAKE_VERSION } from '../../shared/version.ts';

const ROOT = join(import.meta.dirname, '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'ot-smoke-test-'));
after(() => rmSync(dir, { recursive: true, force: true }));
const skip = (process.env.E2E_BROWSER ?? 'chrome') !== 'chrome' && 'the smoke test uses Google Chrome, as the release workflow does';
const smoke = (tarball: string) => spawnSync(process.execPath, [join(ROOT, 'scripts', 'smoke-release.mjs'), tarball, ...(process.env.E2E_HEADFUL === '1' ? ['--headful'] : [])], { encoding: 'utf8', timeout: 120_000 });

test('a release whose extension starts passes the smoke test; one whose worker or MCP server cannot start fails it', { skip }, () => {
  const build = spawnSync(process.execPath, [join(ROOT, 'scripts', 'build-release.mjs'), '--out', dir], { encoding: 'utf8', timeout: 120_000 });
  assert.equal(build.status, 0, build.stderr);
  const good = join(dir, tarballName(OVERTAKE_VERSION));
  const ok = smoke(good);
  assert.equal(ok.status, 0, `${ok.stdout}\n${ok.stderr}`);
  assert.match(ok.stdout, /worker started and reported ready/);

  const files = readTarGz(readFileSync(good));
  files.set('extension/background.js', Buffer.from(`throw new Error('broken release');\n${files.get('extension/background.js')}`));
  const broken = join(dir, 'broken.tar.gz');
  writeFileSync(broken, writeTarGz(files));
  const bad = smoke(broken);
  assert.equal(bad.status, 1, bad.stdout);
  assert.match(bad.stderr, /FAILED  the extension('s service worker is not running| did not report ready)/);

  const mute = readTarGz(readFileSync(good));
  mute.set('mcp/server-main.mjs', Buffer.from("throw new Error('broken server');\n"));
  writeFileSync(broken, writeTarGz(mute));
  const noServer = smoke(broken);
  assert.equal(noServer.status, 1, noServer.stdout);
  assert.match(noServer.stderr, /FAILED  mcp\/server\.mjs did not start the MCP server/);
});

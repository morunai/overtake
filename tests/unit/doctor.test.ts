// Doctor only reads these fixtures. A missing access token stops it before socket probing.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { platform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { nativeHostsDir } from '../../scripts/platform.mjs';

const root = join(import.meta.dirname, '..', '..');
const base = mkdtempSync(join(tmpdir(), 'overtake-doctor-'));
after(() => rmSync(base, { recursive: true, force: true }));

function fixture() {
  const home = mkdtempSync(join(base, 'home-'));
  const executable = join(home, 'browser');
  writeFileSync(executable, '#!/bin/sh\nprintf "Google Chrome 125.0.0.0\\n"\n');
  chmodSync(executable, 0o700);
  const env = {
    ...process.env, HOME: home, OVERTAKE_HOME: join(home, 'state'), XDG_CONFIG_HOME: '', CHROME_CONFIG_HOME: '',
    CHROME_PATH: join(home, 'missing-chrome'), BRAVE_PATH: join(home, 'missing-brave'),
    EDGE_PATH: join(home, 'missing-edge'), CHROMIUM_PATH: join(home, 'missing-chromium'),
  };
  const register = (browser: string, content = JSON.stringify({ path: executable })) => {
    const dir = nativeHostsDir(platform(), home, {}, browser);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'dev.overtake.broker.json'), content);
  };
  const run = () => {
    const result = spawnSync(process.execPath, [join(root, 'scripts', 'doctor.ts')], { env, encoding: 'utf8', timeout: 15_000 });
    assert.equal(result.status, 1, `${result.stderr}\n${result.error ?? ''}`);
    assert.match(result.stdout, /FAIL  access token/);
    return result.stdout;
  };
  return { executable, env, register, run };
}

test('doctor reports missing executable and registration for each browser', () => {
  const { run } = fixture();
  const output = run();
  for (const name of ['Google Chrome', 'Brave', 'Microsoft Edge', 'Chromium']) {
    assert.ok(output.includes(`note  ${name} executable: not found`));
  }
  for (const name of ['Chrome', 'Brave', 'Microsoft Edge', 'Chromium']) {
    assert.ok(output.includes(`note  broker registered with ${name}: not installed`));
  }
  assert.match(output, /FAIL  Google Chrome/);
  assert.match(output, /FAIL  broker registered with Chrome/);
});

test('doctor accepts Brave registration and executable without requiring Chrome', () => {
  const { executable, env, register, run } = fixture();
  env.BRAVE_PATH = executable;
  register('brave');
  const output = run();
  assert.ok(output.includes(`ok    Brave executable: ${executable}`));
  assert.match(output, /ok    broker registered with Brave/);
  assert.doesNotMatch(output, /FAIL  (Google Chrome|broker registered)/);
});

test('doctor reports every installed browser and preserves the Chrome version check', () => {
  const { executable, env, register, run } = fixture();
  env.CHROME_PATH = env.BRAVE_PATH = env.EDGE_PATH = env.CHROMIUM_PATH = executable;
  for (const name of ['chrome', 'brave', 'edge', 'chromium']) register(name);
  const output = run();
  for (const name of ['Google Chrome', 'Brave', 'Microsoft Edge', 'Chromium']) {
    assert.ok(output.includes(`ok    ${name} executable: ${executable}`));
  }
  for (const name of ['Chrome', 'Brave', 'Microsoft Edge', 'Chromium']) {
    assert.ok(output.includes(`ok    broker registered with ${name}`));
  }
  assert.match(output, /ok    Google Chrome: 125\.0\.0\.0 \(CHROME_PATH:/);
});

test('doctor still rejects malformed manifests, missing launchers and old Chrome', () => {
  const { executable, env, register, run } = fixture();
  writeFileSync(executable, '#!/bin/sh\nprintf "Google Chrome 124.0.0.0\\n"\n');
  env.CHROME_PATH = executable;
  register('chrome', '{bad json');
  register('brave', JSON.stringify({ path: join(base, 'missing-launcher') }));
  register('edge', JSON.stringify({ path: 42 }));
  const output = run();
  assert.match(output, /FAIL  Google Chrome 124\.0\.0\.0/);
  assert.match(output, /FAIL  broker registered with Chrome/);
  assert.match(output, /FAIL  broker registered with Brave\n.*registered broker .*missing/);
  assert.match(output, /FAIL  broker registered with Microsoft Edge/);
  assert.match(output, /install:host -- --browser brave/);
});

// Isolated mode (scripts/isolated-chrome.mjs) refuses what it cannot do safely, before it
// creates or touches a profile. No browser is started: every case exits before that.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { claimIsolatedProfile, isolatedProfileRefusal, parseOptions } from '../../scripts/platform.mjs';

const root = join(import.meta.dirname, '..', '..');
const base = mkdtempSync(join(tmpdir(), 'overtake-isolated-'));
after(() => rmSync(base, { recursive: true, force: true }));

const launch = (...args: string[]) => spawnSync(process.execPath, [join(root, 'scripts', 'isolated-chrome.mjs'), ...args], {
  encoding: 'utf8', timeout: 15_000,
  env: { ...process.env, OVERTAKE_ISOLATED_ROOT: base, CHROME_PATH: join(base, 'no-chrome'), BRAVE_PATH: join(base, 'no-brave'), EDGE_PATH: join(base, 'no-edge'), CHROMIUM_PATH: join(base, 'no-chromium') },
});

test('a named profile belongs to the browser that made it', () => {
  // A profile from before the browser was recorded is Chrome's.
  mkdirSync(join(base, 'research', 'profile'), { recursive: true });
  for (const browser of ['edge', 'chromium']) { // Brave is refused earlier on macOS
    const r = launch('research', '--browser', browser);
    assert.equal(r.status, 1, r.stderr);
    assert.match(r.stderr, /"research" belongs to Google Chrome\. Start it with --browser chrome, or pick another name/);
  }
  const r = launch('research', '--browser=chromium');
  assert.match(r.stderr, /belongs to Google Chrome/, 'the = form is read too');
  writeFileSync(join(base, 'research', 'browser'), 'edge\n');
  assert.match(launch('research').stderr, /"research" belongs to Microsoft Edge\. Start it with --browser edge/);
  // The right browser gets past the check (and stops here only because it is not installed).
  assert.match(launch('research', '--browser', 'edge').stderr, /Microsoft Edge was not found/);
});

test('a new profile records its browser only once that browser exists', () => {
  assert.match(launch('fresh', '--browser', 'edge').stderr, /Microsoft Edge was not found/);
  assert.equal(existsSync(join(base, 'fresh')), false, 'nothing was created');
});

test('unknown options and forms are refused instead of falling back to Chrome', () => {
  for (const args of [['x', '--browsr', 'brave'], ['x', 'y'], ['x', '--headless=1']]) {
    const r = launch(...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /Unknown option|usage/);
  }
});

test('a URL that would be read as a browser switch is refused', () => {
  for (const args of [['url-check', '--url=--user-data-dir=/elsewhere'], ['url-check', '--url', '-incognito'], ['url-check', '--browser=edge', '--url=--profile-directory=Other']]) {
    const r = launch(...args);
    assert.equal(r.status, 2, args.join(' '));
    assert.match(r.stderr, /--url must be a URL, not a switch/);
  }
  assert.equal(existsSync(join(base, 'url-check')), false);
});

test('Brave on macOS is refused for isolated profiles, which keep real sign-ins', () => {
  assert.match(isolatedProfileRefusal('brave', 'darwin'), /Keychain/);
  for (const [browser, os] of [['brave', 'linux'], ['chrome', 'darwin'], ['edge', 'darwin'], ['chromium', 'linux']]) {
    assert.equal(isolatedProfileRefusal(browser, os), '');
  }
  if (process.platform === 'darwin') {
    const r = launch('mac-brave', '--browser', 'brave');
    assert.equal(r.status, 1);
    assert.match(r.stderr, /does not support Brave on macOS/);
    assert.equal(existsSync(join(base, 'mac-brave')), false);
  }
});

test('option parsing: both forms, flags, one positional, nothing unknown', () => {
  const spec = { values: ['--browser', '--url'], flags: ['--headless'], positionals: 1 };
  assert.deepEqual(parseOptions(['n', '--browser=brave', '--headless', '--url', 'https://a/?b=c'], spec), {
    options: { '--browser': 'brave', '--url': 'https://a/?b=c' }, flags: new Set(['--headless']), positionals: ['n'],
  });
  assert.throws(() => parseOptions(['--browser'], spec), /--browser requires a value/);
  assert.throws(() => parseOptions(['--browser', '--headless'], spec), /--browser requires a value/);
  assert.throws(() => parseOptions(['--browser='], spec), /--browser requires a value/);
  assert.throws(() => parseOptions(['n', 'm'], spec), /Unknown option "m"/);
  assert.equal(readFileSync(join(root, 'scripts', 'install.mjs'), 'utf8').includes('parseOptions('), true);
});

test('claiming a profile: the first browser wins, also when launchers start at once', async () => {
  const dir = join(base, 'claim');
  mkdirSync(dir);
  assert.equal(claimIsolatedProfile(dir, 'edge'), 'edge');
  assert.equal(claimIsolatedProfile(dir, 'chromium'), 'edge');
  assert.equal(readFileSync(join(dir, 'browser'), 'utf8'), 'edge\n');
  const legacy = join(base, 'legacy');
  mkdirSync(join(legacy, 'profile'), { recursive: true });
  assert.equal(claimIsolatedProfile(legacy, 'edge'), 'chrome', 'a profile from before the record is Chrome\'s');
  // Twelve processes claim one fresh profile for alternating browsers at the same moment.
  for (let round = 0; round < 5; round++) {
    const race = join(base, `race-${round}`);
    mkdirSync(race);
    const code = `import { claimIsolatedProfile } from ${JSON.stringify(join(root, 'scripts', 'platform.mjs'))};
      const go = Number(process.argv[1]); while (Date.now() < go) {}
      process.stdout.write(claimIsolatedProfile(process.argv[2], process.argv[3]));`;
    const go = String(Date.now() + 400);
    const owners = await Promise.all(Array.from({ length: 12 }, (_, i) => new Promise<string>((resolve, reject) => {
      const p = spawn(process.execPath, ['--input-type=module', '-e', code, go, race, i % 2 ? 'edge' : 'chromium']);
      let out = '';
      p.stdout.on('data', (d) => { out += d; });
      p.on('error', reject);
      // 'close', not 'exit': 'exit' can fire before the piped stdout has been read, giving ''.
      p.on('close', (c) => c === 0 ? resolve(out) : reject(new Error(`exit ${c}`)));
    })));
    const winner = readFileSync(join(race, 'browser'), 'utf8').trim();
    assert.ok(['edge', 'chromium'].includes(winner));
    assert.deepEqual(new Set(owners), new Set([winner]), `round ${round}: every launcher saw the same owner`);
  }
});

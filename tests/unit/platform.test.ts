// Per-platform Chrome locations used by the installer, doctor and test harness.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BROWSERS, browserInfo, browserPath, browserRegistrations, chromePath, nativeHostsDir, nodeSupported, registrationWarning, sharesHostsWith, stableNodePath, userDataDirLaunch } from '../../scripts/platform.mjs';

test('native host dir: macOS default profile', () => {
  assert.equal(nativeHostsDir('darwin', '/Users/a', {}), '/Users/a/Library/Application Support/Google/Chrome/NativeMessagingHosts');
});

test('native host dir: Linux default profile follows Chrome\'s config-home lookup', () => {
  assert.equal(nativeHostsDir('linux', '/home/a', {}), '/home/a/.config/google-chrome/NativeMessagingHosts');
  assert.equal(nativeHostsDir('linux', '/home/a', { XDG_CONFIG_HOME: '/x' }), '/x/google-chrome/NativeMessagingHosts');
  assert.equal(nativeHostsDir('linux', '/home/a', { XDG_CONFIG_HOME: '/x', CHROME_CONFIG_HOME: '/c' }), '/c/google-chrome/NativeMessagingHosts');
});

test('native host dir: other platforms are refused', () => {
  assert.throws(() => nativeHostsDir('win32', 'C:\\Users\\a', {}), /macOS and Linux/);
});

test('chrome path: CHROME_PATH wins, else a standard location per platform', () => {
  const saved = process.env.CHROME_PATH;
  try {
    process.env.CHROME_PATH = '/custom/chrome';
    assert.equal(chromePath('linux'), '/custom/chrome');
    delete process.env.CHROME_PATH;
    assert.match(chromePath('darwin')!, /^\/Applications\/Google Chrome\.app\//);
    assert.match(chromePath('linux')!, /^\/(usr\/bin\/google-chrome|opt\/google\/chrome\/chrome)/);
    assert.equal(chromePath('win32'), null);
  } finally {
    if (saved === undefined) delete process.env.CHROME_PATH;
    else process.env.CHROME_PATH = saved;
  }
});

test('browser table covers stable Chrome, Brave, Edge and Chromium on macOS and Linux', () => {
  assert.deepEqual(Object.keys(BROWSERS), ['chrome', 'brave', 'edge', 'chromium']);
  const expected = {
    chrome: ['Google Chrome', 'Google/Chrome', 'google-chrome', 'Google Chrome.app/Contents/MacOS/Google Chrome'],
    // Brave on macOS reads Google Chrome's folder (brave-core overrides the native host dir).
    brave: ['Brave', 'Google/Chrome', 'BraveSoftware/Brave-Browser', 'Brave Browser.app/Contents/MacOS/Brave Browser'],
    edge: ['Microsoft Edge', 'Microsoft Edge', 'microsoft-edge', 'Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
    chromium: ['Chromium', 'Chromium', 'chromium', 'Chromium.app/Contents/MacOS/Chromium'],
  };
  for (const [name, [display, mac, linux, app]] of Object.entries(expected)) {
    assert.equal(browserInfo(name).displayName, display);
    assert.equal(nativeHostsDir('darwin', '/Users/a', {}, name), `/Users/a/Library/Application Support/${mac}/NativeMessagingHosts`);
    assert.equal(nativeHostsDir('linux', '/home/a', {}, name), `/home/a/.config/${linux}/NativeMessagingHosts`);
    assert.equal(nativeHostsDir('linux', '/home/a', { XDG_CONFIG_HOME: '/x' }, name), `/x/${linux}/NativeMessagingHosts`);
    assert.equal(browserPath(name, 'darwin', {}, () => false), `/Applications/${app}`);
    for (const os of ['darwin', 'linux']) {
      const paths = browserInfo(name).paths[os];
      assert.ok(paths.length > 0);
      assert.equal(browserPath(name, os, {}, (p) => p === paths.at(-1)), paths.at(-1));
      assert.equal(browserPath(name, os, {}, () => false), paths[0]);
    }
    assert.equal(browserPath(name, 'win32', {}), null);
  }
});

test('Brave on Linux starts from its binary, not the wrapper that keeps Brave as a child', () => {
  assert.equal(browserPath('brave', 'linux', {}, () => true), '/opt/brave.com/brave/brave');
  assert.equal(browserPath('brave', 'linux', {}, (p) => p.startsWith('/usr/bin/')), '/usr/bin/brave-browser');
});

test('browser executable overrides are independent and unknown names fail clearly', () => {
  const env = { CHROME_PATH: '/custom/chrome', BRAVE_PATH: '/custom/brave', EDGE_PATH: '/custom/edge', CHROMIUM_PATH: '/custom/chromium' };
  for (const name of Object.keys(BROWSERS)) {
    assert.equal(browserPath(name, 'linux', env), `/custom/${name}`);
  }
  assert.notEqual(browserPath('brave', 'linux', { CHROME_PATH: '/custom/chrome' }, () => false), '/custom/chrome');
  for (const name of ['unknown', 'toString', '__proto__']) {
    assert.throws(() => browserPath(name), /Unknown browser.*chrome, brave, edge, chromium/);
    assert.throws(() => nativeHostsDir('linux', '/home/a', {}, name), /Unknown browser/);
  }
  assert.equal(nativeHostsDir('linux', '/home/a', { CHROME_CONFIG_HOME: '/c' }, 'chromium'), '/c/chromium/NativeMessagingHosts');
});

test('user-data-dir launch: Chrome-like browsers read the profile\'s own host folder', () => {
  for (const name of ['chrome', 'chromium', 'edge']) {
    for (const os of ['darwin', 'linux']) {
      assert.deepEqual(userDataDirLaunch(name, '/p', os), { hostDir: '/p/NativeMessagingHosts', env: {}, args: [] });
    }
  }
});

test('user-data-dir launch: Brave is pointed at a host folder inside the profile', () => {
  // Brave ignores --user-data-dir for native hosts, so its per-user folder moves instead.
  assert.deepEqual(userDataDirLaunch('brave', '/p', 'linux'), {
    hostDir: '/p/NativeHostsHome/BraveSoftware/Brave-Browser/NativeMessagingHosts',
    env: { XDG_CONFIG_HOME: '/p/NativeHostsHome' }, args: [],
  });
  assert.deepEqual(userDataDirLaunch('brave', '/p', 'darwin'), {
    hostDir: '/p/NativeHostsHome/Library/Application Support/Google/Chrome/NativeMessagingHosts',
    env: { CFFIXED_USER_HOME: '/p/NativeHostsHome' }, args: ['--use-mock-keychain'],
  });
  // The folder Brave reads under that environment is the one the installer writes.
  const { hostDir, env } = userDataDirLaunch('brave', '/p', 'linux');
  assert.equal(nativeHostsDir('linux', '/home/a', env, 'brave'), hostDir);
  assert.throws(() => userDataDirLaunch('brave', '/p', 'win32'), /macOS and Linux/);
  assert.throws(() => userDataDirLaunch('unknown', '/p', 'linux'), /Unknown browser/);
});

test('registrations: a manifest Brave and Chrome share on macOS is named for the installed browsers and warned about once', () => {
  const shared = '/Users/a/Library/Application Support/Google/Chrome/NativeMessagingHosts/dev.overtake.broker.json';
  const chromeExe = browserInfo('chrome').paths.darwin[0];
  const braveExe = browserInfo('brave').paths.darwin[0];
  const regs = (files: string[]) => browserRegistrations('darwin', '/Users/a', {}, (p) => files.includes(p));
  assert.deepEqual(regs([shared, chromeExe]).map((r) => r.key), ['chrome']);
  assert.deepEqual(regs([shared, braveExe]).map((r) => r.key), ['brave']);
  assert.deepEqual(regs([shared]).map((r) => r.key), ['chrome']);
  const both = regs([shared, chromeExe, braveExe]);
  assert.deepEqual(both.map((r) => r.key), ['chrome', 'brave']);
  assert.equal(registrationWarning(both), '', 'one manifest is one registration');
  const edge = '/Users/a/Library/Application Support/Microsoft Edge/NativeMessagingHosts/dev.overtake.broker.json';
  const three = regs([shared, edge, chromeExe, braveExe]);
  assert.match(registrationWarning(three), /registered with Google Chrome and Brave, Microsoft Edge\. Only the first/);
  assert.equal(registrationWarning(three).match(/--uninstall/g)?.length, 2);
  assert.deepEqual(sharesHostsWith('brave', 'darwin', '/Users/a', {}), ['Google Chrome']);
  assert.deepEqual(sharesHostsWith('chrome', 'darwin', '/Users/a', {}), ['Brave']);
  assert.deepEqual(sharesHostsWith('edge', 'darwin', '/Users/a', {}), []);
  // On Linux each browser has its own folder.
  for (const name of Object.keys(BROWSERS)) assert.deepEqual(sharesHostsWith(name, 'linux', '/home/a', {}), []);
  const linux = (files: string[]) => browserRegistrations('linux', '/home/a', {}, (p) => files.includes(p)).map((r) => r.key);
  assert.deepEqual(linux([join('/home/a/.config/google-chrome/NativeMessagingHosts', 'dev.overtake.broker.json'),
    join('/home/a/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts', 'dev.overtake.broker.json')]), ['chrome', 'brave']);
});

test('stable node path keeps non-Homebrew paths as they are', () => {
  assert.equal(stableNodePath('/home/a/.nvm/versions/node/v24.0.0/bin/node'), '/home/a/.nvm/versions/node/v24.0.0/bin/node');
});

test('node path: a Homebrew Cellar node uses the bin symlink of its own prefix only when it resolves to it', () => {
  const links: Record<string, string> = {
    '/opt/homebrew/bin/node': '/opt/homebrew/Cellar/node/24.1.0/bin/node',
    '/home/linuxbrew/.linuxbrew/bin/node': '/home/linuxbrew/.linuxbrew/Cellar/node/24.1.0/bin/node',
  };
  const real = (p: string) => links[p] ?? p;
  assert.equal(stableNodePath('/opt/homebrew/Cellar/node/24.1.0/bin/node', real), '/opt/homebrew/bin/node');
  assert.equal(stableNodePath('/home/linuxbrew/.linuxbrew/Cellar/node/24.1.0/bin/node', real), '/home/linuxbrew/.linuxbrew/bin/node');
  // A keg-only or older Cellar node whose prefix symlink points elsewhere keeps its own path.
  assert.equal(stableNodePath('/opt/homebrew/Cellar/node@22/22.9.0/bin/node', real), '/opt/homebrew/Cellar/node@22/22.9.0/bin/node');
  // No symlink at all.
  const missing = (p: string) => { if (p.endsWith('/usr/local/bin/node')) throw new Error('ENOENT'); return p; };
  assert.equal(stableNodePath('/usr/local/Cellar/node/24.1.0/bin/node', missing), '/usr/local/Cellar/node/24.1.0/bin/node');
});

test('the Node versions the installer takes are the ones package.json asks for', () => {
  const { engines } = JSON.parse(readFileSync(join(import.meta.dirname, '..', '..', 'package.json'), 'utf8'));
  assert.equal(engines.node, '^24.15.0 || >=26', 'when this changes, change nodeSupported() and NODE_NEEDED too');
  for (const v of ['24.15.0', '24.16.1', '26.0.0', '27.1.0']) assert.equal(nodeSupported(v), true, v);
  for (const v of ['20.19.0', '22.22.0', '22.22.2', '24.14.9', '25.9.0']) assert.equal(nodeSupported(v), false, v);
});

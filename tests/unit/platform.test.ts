// Per-platform Chrome locations used by the installer, doctor and test harness.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { BROWSERS, browserInfo, browserPath, chromePath, nativeHostsDir, stableNodePath } from '../../scripts/platform.mjs';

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
    brave: ['Brave', 'BraveSoftware/Brave-Browser', 'BraveSoftware/Brave-Browser', 'Brave Browser.app/Contents/MacOS/Brave Browser'],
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

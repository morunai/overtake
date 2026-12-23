// Standard Chromium browser locations on each supported platform (macOS and Linux).
// Used by the installer, doctor, isolated mode and the e2e harness.

import { existsSync, linkSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir, platform } from 'node:os';
import { join, resolve } from 'node:path';

export const SUPPORTED_PLATFORMS = ['darwin', 'linux'];

// Stable channels and native packages only. Custom installs can use <BROWSER>_PATH
// for executables and install.mjs --host-dir for native messaging registration.
// Host locations: https://developer.chrome.com/docs/extensions/develop/concepts/native-messaging
// https://learn.microsoft.com/en-us/microsoft-edge/extensions/developer-guide/native-messaging
// https://chromium.googlesource.com/chromium/src/+/main/docs/user_data_dir.md
export const BROWSERS = {
  chrome: {
    displayName: 'Google Chrome',
    paths: {
      darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
      linux: ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/opt/google/chrome/chrome'],
    },
    nativeHosts: {
      darwin: 'Library/Application Support/Google/Chrome/NativeMessagingHosts',
      linux: 'google-chrome/NativeMessagingHosts',
    },
    configHomeEnv: 'CHROME_CONFIG_HOME',
  },
  brave: {
    displayName: 'Brave',
    paths: {
      darwin: ['/Applications/Brave Browser.app/Contents/MacOS/Brave Browser'],
      // The binary first: the /usr/bin wrapper runs Brave as a child instead of exec'ing it, so
      // a signal to the process we started would end the wrapper and leave Brave running.
      linux: ['/opt/brave.com/brave/brave', '/usr/bin/brave-browser', '/usr/bin/brave-browser-stable'],
    },
    // Brave reads per-user native hosts from one fixed folder: brave-core overrides
    // DIR_USER_NATIVE_MESSAGING at startup (app/brave_main_delegate.cc, "the default Chrome
    // locations"), so --user-data-dir does not move it. On Linux the folder is under Brave's
    // default user-data dir and follows XDG_CONFIG_HOME (not CHROME_CONFIG_HOME). On macOS it
    // is Google Chrome's folder, so one registration serves both browsers there
    // (brave/brave-browser#5074, #5272).
    nativeHosts: {
      darwin: 'Library/Application Support/Google/Chrome/NativeMessagingHosts',
      linux: 'BraveSoftware/Brave-Browser/NativeMessagingHosts',
    },
    ignoresUserDataDirHosts: true,
  },
  edge: {
    displayName: 'Microsoft Edge',
    paths: {
      darwin: ['/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge'],
      linux: ['/usr/bin/microsoft-edge-stable', '/usr/bin/microsoft-edge', '/opt/microsoft/msedge/msedge'],
    },
    nativeHosts: {
      darwin: 'Library/Application Support/Microsoft Edge/NativeMessagingHosts',
      linux: 'microsoft-edge/NativeMessagingHosts',
    },
  },
  chromium: {
    displayName: 'Chromium',
    paths: {
      darwin: ['/Applications/Chromium.app/Contents/MacOS/Chromium'],
      // Common distro package locations. Snap installs usually block native messaging.
      linux: ['/usr/bin/chromium', '/usr/bin/chromium-browser', '/usr/lib/chromium/chromium', '/usr/lib/chromium-browser/chromium-browser'],
    },
    nativeHosts: {
      darwin: 'Library/Application Support/Chromium/NativeMessagingHosts',
      linux: 'chromium/NativeMessagingHosts',
    },
    configHomeEnv: 'CHROME_CONFIG_HOME',
  },
};

export function browserInfo(browser = 'chrome') {
  if (!Object.hasOwn(BROWSERS, browser)) {
    throw new Error(`Unknown browser ${JSON.stringify(browser)}. Choose ${Object.keys(BROWSERS).join(', ')}; use --host-dir for another Chromium browser.`);
  }
  return BROWSERS[browser];
}

/** First existing standard executable, or the first candidate for diagnostics.
 *  Each browser has an independent <BROWSER>_PATH override. */
export function browserPath(browser = 'chrome', os = platform(), env = process.env, exists = existsSync) {
  const info = browserInfo(browser);
  const override = env[`${browser.toUpperCase()}_PATH`];
  if (override) return override;
  const candidates = info.paths[os] || [];
  return candidates.find((p) => exists(p)) || candidates[0] || null;
}

/** The Chrome executable: CHROME_PATH if set, else the first standard location that exists
 *  (or the first candidate, so error messages can name it). Null on unsupported platforms. */
export function chromePath(os = platform()) {
  return browserPath('chrome', os);
}

/** Chrome's installed version ("143.0.7499.40"), or '' if it cannot be read. */
export function chromeVersion(os = platform()) {
  try {
    // macOS: read the bundle's Info.plist rather than starting Chrome.
    if (os === 'darwin' && !process.env.CHROME_PATH) {
      return execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', '/Applications/Google Chrome.app/Contents/Info.plist'], { encoding: 'utf8' }).trim();
    }
    // Linux: `chrome --version` prints "Google Chrome 143.0.7499.40" and exits without opening a window.
    const exe = chromePath(os);
    if (!exe || !existsSync(exe)) return '';
    const out = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.match(/(\d+\.\d+\.\d+\.\d+)/)?.[1] ?? '';
  } catch {
    return '';
  }
}

/** Version with Chromium's major component, including Brave's four-part build version. */
export function browserVersion(browser = 'chrome', os = platform()) {
  if (browser === 'chrome') return chromeVersion(os);
  try {
    const exe = browserPath(browser, os);
    if (!exe || !existsSync(exe)) return '';
    // Read app metadata on macOS, as for Chrome, without starting the browser.
    const bundle = os === 'darwin' && exe.match(/^(.*\.app)\/Contents\/MacOS\/[^/]+$/)?.[1];
    if (bundle) {
      const version = execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', join(bundle, 'Contents', 'Info.plist')], { encoding: 'utf8' }).trim();
      return /^\d+\.\d+\.\d+\.\d+$/.test(version) ? version : '';
    }
    const out = execFileSync(exe, ['--version'], { encoding: 'utf8', timeout: 10_000, stdio: ['ignore', 'pipe', 'ignore'] });
    return out.match(/(\d+\.\d+\.\d+\.\d+)/)?.[1] ?? '';
  } catch {
    return '';
  }
}

/** Existing per-user registrations, including ones whose launchers need repair. One manifest
 *  can serve several browsers (Brave reads Chrome's folder on macOS): it is then listed for
 *  each of those browsers that is installed, or for the first one when none is. */
export function browserRegistrations(os = platform(), home = homedir(), env = process.env, exists = existsSync) {
  if (!SUPPORTED_PLATFORMS.includes(os)) return [];
  const all = Object.entries(BROWSERS).flatMap(([key, info]) => {
    const manifestPath = join(nativeHostsDir(os, home, env, key), 'dev.overtake.broker.json');
    return exists(manifestPath) ? [{ key, name: info.displayName, manifestPath }] : [];
  });
  return all.filter((r) => {
    const sharing = all.filter((o) => o.manifestPath === r.manifestPath);
    if (sharing.length < 2) return true;
    const installed = sharing.filter((o) => {
      const exe = browserPath(o.key, os, env, exists);
      return !!exe && exists(exe);
    });
    return installed.length ? installed.includes(r) : sharing[0] === r;
  });
}

/** Warn when more than one manifest is registered. Browsers that read the same manifest
 *  count once: removing it unregisters all of them. */
export function registrationWarning(registrations) {
  const groups = [];
  for (const r of registrations) {
    const group = groups.find((g) => resolve(g[0].manifestPath) === resolve(r.manifestPath));
    if (group) group.push(r);
    else groups.push([r]);
  }
  if (groups.length < 2) return '';
  return `warn  Overtake is registered with ${groups.map((g) => g.map((r) => r.name).join(' and ')).join(', ')}. Only the first browser started serves agents. Unregister the others with:\n` +
    groups.map(([r]) => `      ${r.uninstall || `node scripts/install.mjs --uninstall --browser ${r.key}`}`).join('\n');
}

/** Per-user NativeMessagingHosts for the selected browser's default user-data dir.
 *  Linux uses XDG_CONFIG_HOME, then ~/.config; Chrome and Chromium also check CHROME_CONFIG_HOME first. */
export function nativeHostsDir(os = platform(), home = homedir(), env = process.env, browser = 'chrome') {
  const info = browserInfo(browser);
  if (os === 'darwin') return join(home, info.nativeHosts.darwin);
  if (os === 'linux') {
    const config = (info.configHomeEnv && env[info.configHomeEnv]) || env.XDG_CONFIG_HOME || join(home, '.config');
    return join(config, info.nativeHosts.linux);
  }
  throw new Error(`Overtake supports macOS and Linux; this is ${os}.`);
}

/** Names of the other browsers that read the same per-user host folder as this one, so one
 *  manifest registers (and removing it unregisters) all of them. */
export function sharesHostsWith(browser, os = platform(), home = homedir(), env = process.env) {
  const dir = nativeHostsDir(os, home, env, browser);
  return Object.entries(BROWSERS).filter(([key]) => key !== browser && nativeHostsDir(os, home, env, key) === dir).map(([, info]) => info.displayName);
}

/** Parse --name value, --name=value and bare flags strictly: an option the script does not
 *  know is an error, so a typo cannot fall back to a default (and uninstall Chrome's host). */
export function parseOptions(argv, { values = [], flags = [], positionals = 0 } = {}) {
  const options = {};
  const set = new Set();
  const rest = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const name = eq > 0 ? arg.slice(0, eq) : arg;
    if (values.includes(name)) {
      const value = eq > 0 ? arg.slice(eq + 1) : argv[++i];
      if (!value || eq < 0 && value.startsWith('--')) throw new Error(`${name} requires a value.`);
      options[name] = value;
    } else if (flags.includes(arg)) set.add(arg);
    else if (!arg.startsWith('-') && rest.length < positionals) rest.push(arg);
    else throw new Error(`Unknown option ${JSON.stringify(arg)}. Known: ${[...values, ...flags].join(', ')}.`);
  }
  return { options, flags: set, positionals: rest };
}

/** Why a long-lived isolated profile (isolated-chrome.mjs) cannot use this browser here, or ''.
 *  On macOS Brave can only be pointed at a private native host by moving the home folder it
 *  sees, which leaves it without the login Keychain; the mock keychain that works around that
 *  would keep the profile's cookies and saved passwords outside the Keychain. Fine for the
 *  throwaway test profiles, not for one meant for real sign-ins. */
export function isolatedProfileRefusal(browser, os = platform()) {
  if (browser === 'brave' && os === 'darwin') {
    return 'Isolated mode does not support Brave on macOS: Brave reads native hosts from one fixed folder, and pointing it elsewhere would leave the profile without the Keychain protecting its cookies and saved passwords. Use Chrome for an isolated profile on macOS.';
  }
  return '';
}

/** Claim the isolated profile folder dir for browser, or learn which browser has it. The
 *  claim is atomic (a complete file linked into place, which fails if one exists), so two
 *  launchers starting at once cannot both win. A profile from before the claim was recorded
 *  is Chrome's. Returns the browser that owns the profile. */
export function claimIsolatedProfile(dir, browser) {
  const marker = join(dir, 'browser');
  const claim = existsSync(join(dir, 'profile')) && !existsSync(marker) ? 'chrome' : browser;
  const tmp = join(dir, `.browser-${process.pid}-${Date.now()}`);
  writeFileSync(tmp, `${claim}\n`, { mode: 0o600 });
  try {
    linkSync(tmp, marker);
    return claim;
  } catch (e) {
    if (e.code !== 'EEXIST') throw e;
    return readFileSync(marker, 'utf8').trim();
  } finally {
    rmSync(tmp, { force: true });
  }
}

/** How to start a browser with --user-data-dir=DIR so it finds a native host registered for
 *  that launch only: the host directory to install into, plus environment and switches.
 *  Chrome reads DIR/NativeMessagingHosts; Chromium and Edge are assumed to do the same. Brave
 *  does not (see BROWSERS), so it is started with its per-user folder moved inside DIR:
 *  XDG_CONFIG_HOME on Linux, and on macOS CFFIXED_USER_HOME, which overrides the home directory
 *  Apple's frameworks report, with a mock keychain because that home has no login keychain.
 *  Other per-user files (for example Downloads on macOS) move with it. The mock keychain keeps
 *  cookies and passwords out of the Keychain, so the macOS variant is for disposable test
 *  profiles only (see isolatedProfileRefusal). */
export function userDataDirLaunch(browser, userDataDir, os = platform()) {
  const info = browserInfo(browser);
  if (!info.ignoresUserDataDirHosts) return { hostDir: join(userDataDir, 'NativeMessagingHosts'), env: {}, args: [] };
  const home = join(userDataDir, 'NativeHostsHome');
  if (os === 'linux') return { hostDir: nativeHostsDir(os, home, { XDG_CONFIG_HOME: home }, browser), env: { XDG_CONFIG_HOME: home }, args: [] };
  if (os === 'darwin') return { hostDir: nativeHostsDir(os, home, {}, browser), env: { CFFIXED_USER_HOME: home }, args: ['--use-mock-keychain'] };
  throw new Error(`Overtake supports macOS and Linux; this is ${os}.`);
}

/** What package.json's `engines` asks for, in words. */
export const NODE_NEEDED = 'Node.js 24 (24.15 or later) or Node.js 26 or later';

/** Whether this Node is one package.json's `engines` allows (a unit test keeps them equal).
 *  npm only warns about that. Overtake itself runs on some older ones, but the libraries that
 *  check the signature of a release do not support them, so it could never update itself. */
export function nodeSupported(version = process.versions.node) {
  const [major, minor] = version.split('.').map(Number);
  return major >= 26 || (major === 24 && minor >= 15);
}

/** A stable path to the running node binary. Homebrew's Cellar path changes on `brew upgrade`,
 *  so prefer the symlink in the same Homebrew prefix (/opt/homebrew, /usr/local or
 *  /home/linuxbrew/.linuxbrew), and only when it points at this very node. Elsewhere
 *  (nvm, Volta, distro packages) keep execPath. */
export function stableNodePath(execPath = process.execPath, real = realpathSync) {
  const cellar = execPath.indexOf('/Cellar/');
  if (cellar < 0) return execPath;
  const link = `${execPath.slice(0, cellar)}/bin/node`;
  try {
    return real(link) === real(execPath) ? link : execPath;
  } catch {
    return execPath;
  }
}

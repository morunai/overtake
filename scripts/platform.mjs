// Standard Chromium browser locations on each supported platform (macOS and Linux).
// Used by the installer, doctor, isolated mode and the e2e harness.

import { existsSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';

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
      linux: ['/usr/bin/brave-browser', '/usr/bin/brave-browser-stable', '/opt/brave.com/brave/brave'],
    },
    // Standard Brave user-data locations with the Chromium NativeMessagingHosts suffix.
    // Unverified here with a live browser; full CI exercises macOS and Linux.
    nativeHosts: {
      darwin: 'Library/Application Support/BraveSoftware/Brave-Browser/NativeMessagingHosts',
      linux: 'BraveSoftware/Brave-Browser/NativeMessagingHosts',
    },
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

/** Existing per-user registrations, including ones whose launchers need repair. */
export function browserRegistrations(os = platform(), home = homedir(), env = process.env, exists = existsSync) {
  if (!SUPPORTED_PLATFORMS.includes(os)) return [];
  return Object.entries(BROWSERS).flatMap(([key, info]) => {
    const manifestPath = join(nativeHostsDir(os, home, env, key), 'dev.overtake.broker.json');
    return exists(manifestPath) ? [{ key, name: info.displayName, manifestPath }] : [];
  });
}

export function registrationWarning(registrations) {
  if (registrations.length < 2) return '';
  return `warn  Overtake is registered with ${registrations.map((r) => r.name).join(', ')}. Only the first browser started serves agents. Unregister the others with:\n` +
    registrations.map((r) => `      ${r.uninstall || `node scripts/install.mjs --uninstall --browser ${r.key}`}`).join('\n');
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

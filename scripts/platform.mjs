// Where Google Chrome stable lives on each supported platform (macOS and Linux).
// Used by the installer, doctor, isolated mode and the e2e harness.

import { existsSync, realpathSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { homedir, platform } from 'node:os';
import { join } from 'node:path';

export const SUPPORTED_PLATFORMS = ['darwin', 'linux'];

const MAC_APP = '/Applications/Google Chrome.app';
const CHROME_CANDIDATES = {
  darwin: [join(MAC_APP, 'Contents', 'MacOS', 'Google Chrome')],
  linux: ['/usr/bin/google-chrome-stable', '/usr/bin/google-chrome', '/opt/google/chrome/chrome'],
};

/** The Chrome executable: CHROME_PATH if set, else the first standard location that exists
 *  (or the first candidate, so error messages can name it). Null on unsupported platforms. */
export function chromePath(os = platform()) {
  if (process.env.CHROME_PATH) return process.env.CHROME_PATH;
  const candidates = CHROME_CANDIDATES[os] || [];
  return candidates.find((p) => existsSync(p)) || candidates[0] || null;
}

/** Chrome's installed version ("143.0.7499.40"), or '' if it cannot be read. */
export function chromeVersion(os = platform()) {
  try {
    // macOS: read the bundle's Info.plist rather than starting Chrome.
    if (os === 'darwin' && !process.env.CHROME_PATH) {
      return execFileSync('plutil', ['-extract', 'CFBundleShortVersionString', 'raw', join(MAC_APP, 'Contents', 'Info.plist')], { encoding: 'utf8' }).trim();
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

/** The per-user NativeMessagingHosts directory of Chrome's default user-data dir.
 *  Linux follows Chrome's own lookup: CHROME_CONFIG_HOME, then XDG_CONFIG_HOME, then ~/.config. */
export function nativeHostsDir(os = platform(), home = homedir(), env = process.env) {
  if (os === 'darwin') return join(home, 'Library', 'Application Support', 'Google', 'Chrome', 'NativeMessagingHosts');
  if (os === 'linux') {
    const config = env.CHROME_CONFIG_HOME || env.XDG_CONFIG_HOME || join(home, '.config');
    return join(config, 'google-chrome', 'NativeMessagingHosts');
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

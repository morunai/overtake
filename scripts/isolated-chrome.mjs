#!/usr/bin/env node
// Optional isolated mode: a separate Chromium browser process with its own profile
// (cookies, storage, logins fully separate from your everyday Chrome), running
// the same Overtake extension and its own broker/socket.
//
//   node scripts/isolated-chrome.mjs <name> [--browser chrome|brave|edge|chromium] [--headless] [--url URL]
//
// Tab groups / windows in your main Chrome are organisation only; they share the
// profile's cookies. Use this mode
// when an agent needs a clean identity.
//
// Security: Chrome is controlled through --remote-debugging-pipe, which only this
// launcher holds (no TCP port). The launcher stays alive as the pipe holder and
// exits when Chrome exits (Chrome also exits if the launcher is killed).

import { spawn, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { BROWSERS, browserInfo, browserPath, claimIsolatedProfile, isolatedProfileRefusal, parseOptions, userDataDirLaunch } from './platform.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const usage = 'usage: node scripts/isolated-chrome.mjs <name> [--browser chrome|brave|edge|chromium] [--headless] [--url URL]   (name: letters, digits, - or _)';
let parsed;
try {
  parsed = parseOptions(process.argv.slice(2), { values: ['--browser', '--url'], flags: ['--headless'], positionals: 1 });
} catch (e) {
  console.error(`${e.message}\n${usage}`);
  process.exit(2);
}
const name = parsed.positionals[0];
if (!name || !/^[\w-]{1,40}$/.test(name)) {
  console.error(usage);
  process.exit(2);
}
const headless = parsed.flags.has('--headless');
const browser = parsed.options['--browser'] || 'chrome';
const info = browserInfo(browser);
const refusal = isolatedProfileRefusal(browser);
if (refusal) {
  console.error(refusal);
  process.exit(1);
}
const url = parsed.options['--url'] || 'about:blank';
// The URL goes to the browser as an argument: one that starts with "-" would be read as a
// switch (another --user-data-dir, say) and open a profile other than the one claimed here.
if (url.startsWith('-')) {
  console.error(`--url must be a URL, not a switch: ${JSON.stringify(url)}`);
  process.exit(2);
}
const base = process.env.OVERTAKE_ISOLATED_ROOT || join(homedir(), '.overtake', 'isolated');
const dir = join(base, name);
const home = join(dir, 'state');
const profile = join(dir, 'profile');
// One profile belongs to one browser: different Chromium browsers and versions need not read
// each other's profiles. A profile someone already has is checked first; a new one is claimed
// atomically once the browser is known to exist, before anything is installed or started.
const refuseOwner = (owner) => {
  console.error(`The isolated profile "${name}" belongs to ${BROWSERS[owner]?.displayName ?? owner}. Start it with --browser ${owner}, or pick another name for ${info.displayName}.`);
  process.exit(1);
};
const marker = join(dir, 'browser');
const recorded = existsSync(marker) ? readFileSync(marker, 'utf8').trim() : existsSync(profile) ? 'chrome' : null;
if (recorded && recorded !== browser) refuseOwner(recorded);
const CHROME = browserPath(browser);
if (!CHROME || !existsSync(CHROME)) {
  console.error(`${info.displayName} was not found; set ${browser.toUpperCase()}_PATH.`);
  process.exit(1);
}
mkdirSync(dir, { recursive: true, mode: 0o700 });
const owner = claimIsolatedProfile(dir, browser);
if (owner !== browser) refuseOwner(owner);
mkdirSync(profile, { recursive: true, mode: 0o700 });

execFileSync(process.execPath, [join(root, 'scripts', 'install.mjs'), '--browser', browser, '--user-data-dir', profile, '--home', home], { stdio: 'ignore' });

const chromeArgs = [
  `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--enable-unsafe-extension-debugging',
  '--no-first-run', '--no-default-browser-check', '--disable-search-engine-choice-screen', url,
];
if (headless) chromeArgs.unshift('--headless=new');
// Brave ignores --user-data-dir for native hosts; start it so it reads this profile's host
// (see userDataDirLaunch). Nothing changes for Chrome.
const launch = userDataDirLaunch(browser, profile);
chromeArgs.push(...launch.args);
const chrome = spawn(CHROME, chromeArgs, { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'], env: { ...process.env, ...launch.env } });
const toChrome = chrome.stdio[3];
const fromChrome = chrome.stdio[4];

let buf = '';
const loaded = new Promise((resolve, reject) => {
  fromChrome.on('data', (d) => {
    buf += d;
    const parts = buf.split('\0');
    buf = parts.pop();
    for (const p of parts) {
      const m = JSON.parse(p);
      if (m.id === 1) (m.error ? reject(new Error(m.error.message)) : resolve(m.result.id));
    }
  });
});
toChrome.write(JSON.stringify({ id: 1, method: 'Extensions.loadUnpacked', params: { path: join(root, 'dist', 'extension') } }) + '\0');

try {
  const id = await loaded;
  const sock = join(home, 'run', 'broker.sock');
  for (let i = 0; i < 100 && !existsSync(sock); i++) await new Promise((r) => setTimeout(r, 100));
  console.log(JSON.stringify({
    ready: existsSync(sock), name, extensionId: id, pid: chrome.pid, overtakeHome: home, profile,
    mcp: `claude mcp add overtake-${name} -e OVERTAKE_HOME='${home}' -- '${process.execPath}' '${join(root, 'mcp', 'server.ts')}'`,
  }));
} catch (e) {
  console.error('failed to load the extension:', e.message);
  chrome.kill();
  process.exit(1);
}

chrome.on('exit', (code) => process.exit(code ?? 0));
for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => chrome.kill());

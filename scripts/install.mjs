#!/usr/bin/env node
// Installs Overtake for a Chromium browser: the native messaging host (the broker), the
// extension folder and the MCP server, and writes the project's .mcp.json for Claude Code.
//
// Two layouts:
//  * release (the default): this checkout is built as a release into ~/.overtake/versions/<v>,
//    ~/.overtake/current points at it, Chrome loads ~/.overtake/extension, and .mcp.json runs
//    ~/.overtake/current/mcp/server.mjs. The broker then keeps itself up to date from GitHub
//    releases (docs/auto-update.md; {"autoUpdate": false} in ~/.overtake/settings.json turns it off).
//  * development (--dev, and always with --user-data-dir): the broker is bundled to
//    ~/.overtake/bin/broker.mjs, the extension is built into dist/extension and .mcp.json runs
//    mcp/server.ts from this checkout. No auto-update. For contributors, tests and isolated mode.
//
//   node scripts/install.mjs                      # your Chrome (default profile dir, macOS or Linux)
//   node scripts/install.mjs --dev                # development layout: run everything from this checkout
//   node scripts/install.mjs --browser brave      # chrome (default), brave, edge or chromium
//   node scripts/install.mjs --host-dir DIR       # any Chromium NativeMessagingHosts dir
//   node scripts/install.mjs --user-data-dir DIR  # a browser started with --user-data-dir=DIR (tests, isolated
//                                                  # mode); always the development layout
//   node scripts/install.mjs --home DIR           # alternative OVERTAKE_HOME (tests)
//   --test-profile-without-keychain                # with --user-data-dir, where the launch needs a mock
//                                                  # keychain (Brave on macOS): a throwaway test profile
//   node scripts/install.mjs --skip-build         # leave dist/extension untouched (tests)
//   node scripts/install.mjs --uninstall

import { mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync, lstatSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { shellQuote } from './shell-quote.mjs';
import { NODE_NEEDED, browserInfo, browserRegistrations, registrationWarning, nativeHostsDir, nodeSupported, parseOptions, sharesHostsWith, stableNodePath, userDataDirLaunch } from './platform.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// Strict: an unknown option or form must not fall back to Chrome (and uninstall its host).
const parsed = parseOptions(process.argv.slice(2), { values: ['--browser', '--host-dir', '--user-data-dir', '--home'], flags: ['--uninstall', '--skip-build', '--test-profile-without-keychain', '--dev'] });
const opt = (n) => parsed.options[n];
const args = [...parsed.flags];
const HOST = 'dev.overtake.broker';
const extId = readFileSync(join(root, 'keys', 'extension-id.txt'), 'utf8').trim();
const home = opt('--home') || process.env.OVERTAKE_HOME || join(homedir(), '.overtake');
const userDataDir = opt('--user-data-dir');
const browser = opt('--browser') || 'chrome';
browserInfo(browser); // Reject typos before writing or removing anything.
const hostDir = opt('--host-dir');
if (hostDir && userDataDir) throw new Error('Use either --host-dir or --user-data-dir, not both.');
// Brave ignores --user-data-dir for native hosts; userDataDirLaunch says where it looks
// instead and how that browser must be started.
const launch = userDataDir ? userDataDirLaunch(browser, userDataDir) : null;
// That launch keeps the profile's cookies and saved passwords out of the Keychain: only for a
// throwaway test profile, said so explicitly.
if (launch?.args.includes('--use-mock-keychain') && !args.includes('--uninstall') && !args.includes('--test-profile-without-keychain')) {
  throw new Error(`${browserInfo(browser).displayName} on this system can use a private native host for --user-data-dir only with a mock keychain, which keeps that profile's cookies and saved passwords out of the Keychain. For a throwaway test profile, add --test-profile-without-keychain.`);
}
const hostDirs = [hostDir || launch?.hostDir || nativeHostsDir(undefined, undefined, undefined, browser)];
// A --user-data-dir browser loads this checkout's dist/extension (tests, isolated mode).
const dev = args.includes('--dev') || !!userDataDir;
// On macOS Brave reads Google Chrome's folder: one manifest serves both browsers.
const sharedWith = hostDir || userDataDir ? [] : sharesHostsWith(browser);

if (args.includes('--uninstall')) {
  for (const d of hostDirs) rmSync(join(d, `${HOST}.json`), { force: true });
  console.log('Removed native host manifest(s). ~/.overtake was left in place.');
  if (sharedWith.length) console.log(`${browserInfo(browser).displayName} and ${sharedWith.join(', ')} read the same manifest here, so this unregistered all of them.`);
  process.exit(0);
}

// The installed broker keeps running on the Node that runs this script. On an unsupported one it
// works but never updates itself, so stop before anything is written: an existing install keeps
// the Node it has. The development layout does not update itself, so there it is only a warning.
if (!nodeSupported()) {
  const found = `this is Node.js ${process.versions.node} (${process.execPath})`;
  if (dev) console.warn(`Warning: Overtake needs ${NODE_NEEDED}; ${found}.`);
  else {
    console.error(`Overtake needs ${NODE_NEEDED}; ${found}.
Older versions cannot check that updates are genuine, and then Overtake never updates itself.
Nothing was installed or changed. Install a newer Node.js, check it with \`node -v\`, then run
\`npm install\` and \`npm run install:host\` again.`);
    process.exit(1);
  }
}

// 1. State dir + token (owner-only)
for (const d of [home, join(home, 'run'), join(home, 'logs'), join(home, 'bin')]) {
  mkdirSync(d, { recursive: true, mode: 0o700 });
  chmodSync(d, 0o700);
}
const tokenPath = join(home, 'token');
if (!existsSync(tokenPath)) writeFileSync(tokenPath, randomBytes(32).toString('hex') + '\n', { mode: 0o600 });
chmodSync(tokenPath, 0o600);

// 2. Broker: bundled into one self-contained file under the state dir. Chrome's
//    child processes cannot read TCC-protected folders such as ~/Desktop, so the
//    native host must not depend on the repository location. Chrome also starts
//    native hosts with a minimal environment, so pin the absolute node binary.
// Prefer a stable symlink over Homebrew's versioned Cellar path (survives `brew upgrade`).
const node = stableNodePath();
const legacyBroker = join(home, 'bin', 'broker.mjs');
let brokerBundle = legacyBroker;
let migrating = false;
let releaseVersion = null;
if (dev) {
  // The same bundle options as a release's (scripts/release-files.mjs): the sigstore libraries
  // are CommonJS and need a real require() for Node's built-in modules.
  await build({
    absWorkingDir: root, entryPoints: [join(root, 'bridge', 'broker.ts')], bundle: true, platform: 'node', format: 'esm', target: 'node24',
    outfile: brokerBundle, logLevel: 'warning', legalComments: 'none',
    banner: { js: `// Overtake broker (generated by scripts/install.mjs)\nimport { createRequire as __overtakeRequire } from 'node:module';\nconst require = __overtakeRequire(import.meta.url);` },
  });
  chmodSync(brokerBundle, 0o600);
} else {
  // The release layout: this checkout, built as a release, becomes versions/<version>.
  const { releaseFiles } = await import('./release-files.mjs');
  const { writeVersion, activate, currentVersion, pruneVersions, layout, withUpdateLock, assertManagedLayout } = await import('../bridge/layout.ts');
  const { supersedeForInstall, unconfirmForInstall } = await import('../bridge/updater.ts');
  // Before anything is built or written: never take over folders Overtake did not make.
  try {
    assertManagedLayout(home);
  } catch (e) {
    console.error(e.message);
    process.exit(1);
  }
  const { version, files } = await releaseFiles(root);
  // Under the update lock, so a running broker's updater does not switch at the same moment
  // (it re-reads `current` under the lock and drops its pending update when it moved).
  const before = await withUpdateLock(home, () => {
    const was = currentVersion(home);
    unconfirmForInstall(home, version);
    writeVersion(home, version, files);
    activate(home, version);
    // A switch the updater left in progress is over: its watchdog must not undo this install.
    supersedeForInstall(home, version);
    pruneVersions(home, [version, ...(was ? [was] : [])]);
    return was;
  });
  migrating = !before;
  releaseVersion = version;
  brokerBundle = join(layout(home).current, 'broker.mjs');
  // The development layout's broker is not used any more.
  rmSync(legacyBroker, { force: true });
}
const launcher = join(home, 'bin', 'overtake-broker');
const stderrLog = shellQuote(join(home, 'logs', 'broker.stderr.log'));
// Release layout: before each start, bin/recover.mjs undoes an update switch that was never
// confirmed and whose watchdog is gone (bridge/recover.mjs). Later it is refreshed only from a confirmed version.
let recover = '';
if (!dev) {
  const recoverScript = join(home, 'bin', 'recover.mjs');
  writeFileSync(recoverScript, readFileSync(join(root, 'bridge', 'recover.mjs')), { mode: 0o600 });
  chmodSync(recoverScript, 0o600);
  recover = `${shellQuote(node)} ${shellQuote(recoverScript)} 2>>${stderrLog}\n`;
}
writeFileSync(
  launcher,
  `#!/bin/sh\n# Generated by Overtake scripts/install.mjs\n${opt('--home') ? `export OVERTAKE_HOME=${shellQuote(home)}\n` : ''}${recover}exec ${shellQuote(node)} ${shellQuote(brokerBundle)} "$@" 2>>${stderrLog}\n`,
  { mode: 0o700 },
);
chmodSync(launcher, 0o700);

// 3. Native messaging host manifest: only our extension id may launch it.
const manifest = { name: HOST, description: 'Overtake broker (agent bridge)', path: launcher, type: 'stdio', allowed_origins: [`chrome-extension://${extId}/`] };
for (const d of hostDirs) {
  mkdirSync(d, { recursive: true });
  writeFileSync(join(d, `${HOST}.json`), JSON.stringify(manifest, null, 2) + '\n');
}

// Registrations that start another broker home (isolated mode, tests) do not compete with this
// one: each has its own socket. Only those that start this launcher are counted.
const startsThisBroker = (manifestPath) => {
  try {
    return resolve(JSON.parse(readFileSync(manifestPath, 'utf8')).path) === resolve(launcher);
  } catch {
    return false;
  }
};
const registrations = browserRegistrations().filter((r) => startsThisBroker(r.manifestPath));
for (const d of hostDirs) {
  const manifestPath = join(d, `${HOST}.json`);
  if (!registrations.some((r) => resolve(r.manifestPath) === resolve(manifestPath))) {
    registrations.push({ key: browser, name: hostDir ? 'custom host directory' : browserInfo(browser).displayName, manifestPath,
      uninstall: `node scripts/install.mjs --uninstall ${hostDir ? '--host-dir ' + shellQuote(hostDir) : `${browser === 'chrome' ? '' : `--browser ${browser} `}--user-data-dir ${shellQuote(userDataDir)}`}` });
  }
}
const warning = registrationWarning(registrations);
if (warning) console.log(warning);

// 4. Build the extension (development layout; a release already holds it). Tests skip this:
//    Chrome may be running the unpacked build from this checkout, and a rebuild would swap
//    it underneath.
if (dev && !args.includes('--skip-build')) execFileSync(node, [join(root, 'scripts', 'build.mjs')], { stdio: 'inherit' });
const extensionDir = dev ? join(root, 'dist', 'extension') : join(home, 'extension');
const mcpServer = dev ? join(root, 'mcp', 'server.ts') : join(home, 'current', 'mcp', 'server.mjs');

// 5. Claude Code project MCP config.
if (!userDataDir) {
  const mcpPath = join(root, '.mcp.json');
  const cfg = existsSync(mcpPath) ? JSON.parse(readFileSync(mcpPath, 'utf8')) : { mcpServers: {} };
  cfg.mcpServers ||= {};
  cfg.mcpServers['overtake'] = { command: node, args: [mcpServer], ...(!dev && opt('--home') ? { env: { OVERTAKE_HOME: home } } : {}) };
  writeFileSync(mcpPath, JSON.stringify(cfg, null, 2) + '\n');
}

const launchNote = launch && (Object.keys(launch.env).length || launch.args.length)
  ? `\n  start with   : ${[...Object.entries(launch.env).map(([k, v]) => `${k}=${shellQuote(v)}`), '<browser>', `--user-data-dir=${shellQuote(userDataDir)}`, ...launch.args].join(' ')}` +
    `\n                 (${browserInfo(browser).displayName} ignores --user-data-dir for native hosts)`
  : '';
const sharedNote = sharedWith.length && browser !== 'chrome'
  ? `\n                 (${browserInfo(browser).displayName} and ${sharedWith.join(', ')} read the same folder here, so this registers all of them)`
  : '';
const pickHint = process.platform === 'darwin' ? 'Cmd+Shift+G' : 'Ctrl+L';
const migrationNote = migrating ? `
One-time step for this layout (Overtake ${releaseVersion}): Chrome must load the extension from
${extensionDir} from now on. In chrome://extensions, click "Load unpacked" and select that folder
(in the folder picker, press ${pickHint} and paste the path). If Overtake was loaded from
${join(root, 'dist', 'extension')} before, check that its card now shows the new path; it keeps
the same extension id. After this, updates install by themselves (see docs/auto-update.md).
` : '';
console.log(`
Overtake ${dev ? 'installed (development layout).' : `${releaseVersion} installed.`}
  extension id : ${extId}
  extension dir: ${extensionDir}
  native host  : ${hostDirs.map((d) => join(d, HOST + '.json')).join(', ')}${sharedNote}${launchNote}
  state dir    : ${home}${dev ? '' : `\n  auto-update  : ${autoUpdateOn() ? 'on' : 'off'} (settings.json: {"autoUpdate": false} turns it off)`}
${migrationNote}
Next:
  1. chrome://extensions → Developer mode → "Load unpacked" → select the extension dir above${dev ? '' : ' (once)'}.
  2. In Claude Code (run from ${root}) approve the "overtake" MCP server from .mcp.json,
     or register it globally:  claude mcp add --scope user overtake -- ${shellQuote(node)} ${shellQuote(mcpServer)}${dev ? '' : `
     Running agent sessions move to this version by themselves once the extension runs it; those
     started with 0.3.1 or earlier need a reconnect (in Claude Code: /mcp, then reconnect overtake).`}
`);

function autoUpdateOn() {
  try {
    const s = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));
    return !!s && typeof s === 'object' && s.autoUpdate !== false;
  } catch (e) {
    // As the updater reads it: a file that is there but cannot be read counts as off.
    return e.code === 'ENOENT' && !lstatSync(join(home, 'settings.json'), { throwIfNoEntry: false });
  }
}

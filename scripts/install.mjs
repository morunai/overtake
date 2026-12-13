#!/usr/bin/env node
// Installs the Overtake native messaging host (the broker) for a Chromium browser and
// writes the project's .mcp.json for Claude Code.
//
//   node scripts/install.mjs                      # your Chrome (default profile dir, macOS or Linux)
//   node scripts/install.mjs --browser brave      # chrome (default), brave, edge or chromium
//   node scripts/install.mjs --host-dir DIR       # any Chromium NativeMessagingHosts dir
//   node scripts/install.mjs --user-data-dir DIR  # a browser started with --user-data-dir=DIR (tests, isolated mode)
//   node scripts/install.mjs --home DIR           # alternative OVERTAKE_HOME (tests)
//   --test-profile-without-keychain                # with --user-data-dir, where the launch needs a mock
//                                                  # keychain (Brave on macOS): a throwaway test profile
//   node scripts/install.mjs --skip-build         # leave dist/extension untouched (tests)
//   node scripts/install.mjs --uninstall

import { mkdirSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { build } from 'esbuild';
import { shellQuote } from './shell-quote.mjs';
import { browserInfo, browserRegistrations, registrationWarning, nativeHostsDir, parseOptions, sharesHostsWith, stableNodePath, userDataDirLaunch } from './platform.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
// Strict: an unknown option or form must not fall back to Chrome (and uninstall its host).
const parsed = parseOptions(process.argv.slice(2), { values: ['--browser', '--host-dir', '--user-data-dir', '--home'], flags: ['--uninstall', '--skip-build', '--test-profile-without-keychain'] });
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
// On macOS Brave reads Google Chrome's folder: one manifest serves both browsers.
const sharedWith = hostDir || userDataDir ? [] : sharesHostsWith(browser);

if (args.includes('--uninstall')) {
  for (const d of hostDirs) rmSync(join(d, `${HOST}.json`), { force: true });
  console.log('Removed native host manifest(s). ~/.overtake was left in place.');
  if (sharedWith.length) console.log(`${browserInfo(browser).displayName} and ${sharedWith.join(', ')} read the same manifest here, so this unregistered all of them.`);
  process.exit(0);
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
const brokerBundle = join(home, 'bin', 'broker.mjs');
await build({
  entryPoints: [join(root, 'bridge', 'broker.ts')], bundle: true, platform: 'node', format: 'esm', target: 'node22',
  outfile: brokerBundle, logLevel: 'warning', banner: { js: '// Overtake broker (generated by scripts/install.mjs)' },
});
chmodSync(brokerBundle, 0o600);
const launcher = join(home, 'bin', 'overtake-broker');
writeFileSync(
  launcher,
  `#!/bin/sh\n# Generated by Overtake scripts/install.mjs\n${opt('--home') ? `export OVERTAKE_HOME=${shellQuote(home)}\n` : ''}exec ${shellQuote(node)} ${shellQuote(brokerBundle)} "$@" 2>>${shellQuote(join(home, 'logs', 'broker.stderr.log'))}\n`,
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

// 4. Build the extension. Tests skip this: Chrome may be running the unpacked
//    build from this checkout, and a rebuild would swap it underneath.
if (!args.includes('--skip-build')) execFileSync(node, [join(root, 'scripts', 'build.mjs')], { stdio: 'inherit' });

// 5. Claude Code project MCP config.
if (!userDataDir) {
  const mcpPath = join(root, '.mcp.json');
  const cfg = existsSync(mcpPath) ? JSON.parse(readFileSync(mcpPath, 'utf8')) : { mcpServers: {} };
  cfg.mcpServers ||= {};
  cfg.mcpServers['overtake'] = { command: node, args: [join(root, 'mcp', 'server.ts')] };
  writeFileSync(mcpPath, JSON.stringify(cfg, null, 2) + '\n');
}

const launchNote = launch && (Object.keys(launch.env).length || launch.args.length)
  ? `\n  start with   : ${[...Object.entries(launch.env).map(([k, v]) => `${k}=${shellQuote(v)}`), '<browser>', `--user-data-dir=${shellQuote(userDataDir)}`, ...launch.args].join(' ')}` +
    `\n                 (${browserInfo(browser).displayName} ignores --user-data-dir for native hosts)`
  : '';
const sharedNote = sharedWith.length && browser !== 'chrome'
  ? `\n                 (${browserInfo(browser).displayName} and ${sharedWith.join(', ')} read the same folder here, so this registers all of them)`
  : '';
console.log(`
Overtake installed.
  extension id : ${extId}
  extension dir: ${join(root, 'dist', 'extension')}
  native host  : ${hostDirs.map((d) => join(d, HOST + '.json')).join(', ')}${sharedNote}${launchNote}
  state dir    : ${home}

Next:
  1. chrome://extensions → Developer mode → "Load unpacked" → select the extension dir above.
  2. In Claude Code (run from ${root}) approve the "overtake" MCP server from .mcp.json,
     or register it globally:  claude mcp add --scope user overtake -- ${shellQuote(node)} ${shellQuote(join(root, 'mcp', 'server.ts'))}
`);

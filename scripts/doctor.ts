#!/usr/bin/env node
// Checks an Overtake install and says what is missing. Written for people and for agents
// following INSTALL.md: every failed check prints the next step. Exits 0 only when the
// extension answers through the broker.
//
//   npm run doctor                 # check once
//   npm run doctor -- --wait 600   # keep checking the extension for up to 600 s
//
// It reads no browser data: the only request it sends is a hello to the extension.

import { existsSync, readFileSync, statSync } from 'node:fs';
import { platform } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths } from '../bridge/paths.ts';
import { BrokerClient } from '../mcp/broker-client.ts';
import { chromePath, chromeVersion as readChromeVersion, nativeHostsDir, stableNodePath } from './platform.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const waitArg = args.indexOf('--wait');
const waitSeconds = waitArg >= 0 ? Number(args[waitArg + 1] || 300) : 0;
const HOST = 'dev.overtake.broker';
const p = paths();
let failed = false;

function ok(label: string, detail = '') {
  console.log(`ok    ${label}${detail ? `: ${detail}` : ''}`);
}
function note(label: string, detail: string) {
  console.log(`note  ${label}: ${detail}`);
}
function fail(label: string, next: string) {
  failed = true;
  console.log(`FAIL  ${label}\n      next: ${next}`);
}

// 1. Platform, Node and Chrome.
const os = platform();
if (os === 'darwin') ok('macOS');
else if (os === 'linux') {
  ok('Linux');
  // Chrome needs a display. In a Wayland session (XDG_SESSION_TYPE=wayland, or no X display at
  // all) Chrome runs on Wayland even when Xwayland also provides DISPLAY; otherwise it uses X11.
  // Tested: X11 (a desktop session or Xvfb) and GNOME's mutter on Wayland.
  const { DISPLAY, WAYLAND_DISPLAY, XDG_SESSION_TYPE } = process.env;
  if (WAYLAND_DISPLAY && (XDG_SESSION_TYPE === 'wayland' || !DISPLAY)) {
    ok('display', `Wayland ${WAYLAND_DISPLAY}${DISPLAY ? ` (Xwayland ${DISPLAY} also available)` : ''}`);
  } else if (DISPLAY) ok('display', `X11 ${DISPLAY}`);
  else note('display', 'no display in this shell. Chrome must run in an X11 or Wayland session, or under Xvfb (for example `xvfb-run -a`).');
} else fail(os, 'Overtake supports macOS and Linux (an X11 or Wayland session, or Xvfb).');

const nodeMajor = Number(process.versions.node.split('.')[0]);
if (nodeMajor >= 24) ok('Node.js', process.versions.node);
else fail(`Node.js ${process.versions.node}`, 'Overtake needs Node.js 24 or later. Ask the user before installing or upgrading it.');

const chromeVersion = readChromeVersion();
if (!chromeVersion) fail('Google Chrome', `Google Chrome was not found at ${chromePath() ?? 'its standard location'} (CHROME_PATH overrides it). Ask the user to install Google Chrome stable.`);
else if (Number(chromeVersion.split('.')[0]) < 125) fail(`Google Chrome ${chromeVersion}`, 'Overtake needs Chrome 125 or later. Ask the user to update Chrome.');
else ok('Google Chrome', process.env.CHROME_PATH ? `${chromeVersion} (CHROME_PATH: ${process.env.CHROME_PATH})` : chromeVersion);

// 2. What `npm run install:host` sets up.
const needInstall = 'Run `npm install` and `npm run install:host` in the Overtake folder.';
if (!existsSync(join(root, 'node_modules', '@modelcontextprotocol'))) fail('dependencies', needInstall);
else ok('dependencies');

if (!existsSync(p.token)) fail('access token', needInstall);
else if (statSync(p.token).mode & 0o077) fail('access token', `${p.token} is readable by other users. Run \`npm run install:host\` again.`);
else ok('access token', `${p.token} (owner only)`);

let manifestPath = '';
try {
  manifestPath = join(nativeHostsDir(), `${HOST}.json`);
} catch {}
let launcher = '';
try {
  launcher = JSON.parse(readFileSync(manifestPath, 'utf8')).path;
} catch {}
if (!launcher) fail('broker registered with Chrome', needInstall);
else if (!existsSync(launcher)) fail('broker registered with Chrome', `The registered broker ${launcher} is missing. Run \`npm run install:host\` again.`);
else ok('broker registered with Chrome');

const extensionDir = join(root, 'dist', 'extension');
if (!existsSync(join(extensionDir, 'manifest.json'))) fail('extension built', needInstall);
else ok('extension built', extensionDir);

// 3. The extension, through the broker. Chrome starts the broker when the extension loads.
const loadExtension =
  `The user loads the extension once: open chrome://extensions in Chrome, turn on Developer mode, ` +
  `click Load unpacked and select ${extensionDir}. If it is already loaded, click its reload button. ` +
  'Chrome must be running.';

async function probe(): Promise<{ ok: true; version: string } | { ok: false; reason: string }> {
  if (!existsSync(p.socket)) return { ok: false, reason: 'The broker is not running, so the extension is not loaded or Chrome is closed.' };
  const client = new BrokerClient({ agentName: 'overtake-doctor', requestTimeoutMs: 5000 });
  try {
    const hello = await client.request<{ extensionVersion?: string }>('hello');
    return { ok: true, version: hello.extensionVersion ?? '?' };
  } catch (e) {
    return { ok: false, reason: (e as Error).message };
  } finally {
    client.close();
  }
}

if (failed) {
  console.log('\nFix the steps above first, then run `npm run doctor` again.');
  process.exit(1);
}

const deadline = Date.now() + waitSeconds * 1000;
let result = await probe();
if (!result.ok && waitSeconds > 0) {
  console.log(`wait  extension: ${result.reason}\n      ${loadExtension}\n      Checking again for up to ${waitSeconds} s...`);
  while (!result.ok && Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 2000));
    result = await probe();
  }
}
if (result.ok) ok('extension connected', `version ${result.version}`);
else fail(`extension: ${result.reason}`, loadExtension);

if (failed) process.exit(1);
// The same stable node path the installer pins (Homebrew's Cellar path changes on upgrade).
const node = stableNodePath();
console.log(`
All set. Register the MCP server with your agent if you have not yet:
  claude mcp add --scope user overtake -- '${node}' '${join(root, 'mcp', 'server.ts')}'
Then restart the agent (or run /mcp in Claude Code) so it loads the overtake tools.`);
process.exit(0);

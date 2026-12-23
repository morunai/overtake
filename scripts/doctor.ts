#!/usr/bin/env node
// Checks an Overtake install and says what is missing. Written for people and for agents
// following INSTALL.md: every failed check prints the next step. Exits 0 only when the
// extension answers through the broker.
//
//   npm run doctor                 # check once
//   npm run doctor -- --wait 600   # keep checking the extension for up to 600 s
//   npm run doctor -- --host-dir DIR # check a custom native host registration
//
// It reads no browser data: the only request it sends is a hello to the extension.

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { platform } from 'node:os';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { paths } from '../bridge/paths.ts';
import { currentVersion, installedLayout } from '../bridge/layout.ts';
import { autoUpdateEnabledInSettings, loadState, nodeSupportsUpdater } from '../bridge/updater.ts';
import { BrokerClient } from '../mcp/broker-client.ts';
import { BROWSERS, NODE_NEEDED, nodeSupported, browserPath, browserVersion, browserRegistrations, parseOptions, registrationWarning, stableNodePath } from './platform.mjs';
import type { BrowserIdentity } from '../shared/protocol.ts';
// @ts-expect-error plain .mjs helper without type declarations
import { shellQuote } from './shell-quote.mjs';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
export type ProbeResult = { ok: true; version: string; browser: BrowserIdentity | null; brokerVersion?: string | null } | { ok: false; reason: string; browser?: BrowserIdentity | null };

async function probeBroker(): Promise<ProbeResult> {
  const p = paths();
  if (!existsSync(p.socket)) return { ok: false, reason: 'The broker is not running, so the extension is not loaded or the browser is closed.' };
  const client = new BrokerClient({ agentName: 'overtake-doctor', requestTimeoutMs: 5000 });
  try {
    const hello = await client.request<{ extensionVersion?: string }>('hello');
    return { ok: true, version: hello.extensionVersion ?? '?', browser: client.browser, brokerVersion: client.brokerVersion };
  } catch (e) {
    return { ok: false, reason: (e as Error).message, browser: client.browser };
  } finally {
    client.close();
  }
}

export async function runDoctor({ args = process.argv.slice(2), probe = probeBroker }:
  { args?: string[]; probe?: () => Promise<ProbeResult> } = {}): Promise<number> {
  // The installer's parser: --host-dir=DIR must check DIR, never the default registration.
  // A bare --wait (no seconds) means 300.
  let parsed: ReturnType<typeof parseOptions>;
  try {
    const argv = args.map((a, i) => a === '--wait' && (!args[i + 1] || args[i + 1].startsWith('--')) ? '--wait=300' : a);
    parsed = parseOptions(argv, { values: ['--host-dir', '--wait'] });
  } catch (e) {
    console.error((e as Error).message);
    return 1;
  }
  const hostDir = parsed.options['--host-dir'];
  const waitSeconds = parsed.options['--wait'] === undefined ? 0 : Number(parsed.options['--wait']);
  if (!Number.isFinite(waitSeconds) || waitSeconds < 0) {
    console.error('--wait takes a number of seconds.');
    return 1;
  }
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

  if (nodeSupported()) ok('Node.js', process.versions.node);
  else fail(`Node.js ${process.versions.node}`, `Overtake needs ${NODE_NEEDED}. Ask the user before installing or upgrading it, then run \`npm install\` and \`npm run install:host\` again so the broker uses it.`);

  const registrations = browserRegistrations();
  if (hostDir) {
    const manifestPath = join(hostDir, `${HOST}.json`);
    if (existsSync(manifestPath) && !registrations.some((r) => resolve(r.manifestPath) === resolve(manifestPath))) {
      registrations.push({ key: 'custom', name: 'custom host directory', manifestPath,
        uninstall: `node scripts/install.mjs --uninstall --host-dir ${shellQuote(hostDir)}` });
    }
  }
  const browsers = Object.entries(BROWSERS).map(([name, info]) => {
    const executable = browserPath(name);
    const found = !!executable && existsSync(executable);
    if (found) ok(`${info.displayName} executable`, executable!);
    else note(`${info.displayName} executable`, `not found at ${executable ?? 'a supported location'} (${name.toUpperCase()}_PATH overrides it)`);
    return { name, info, executable, found };
  });
  const checked = new Set<string>();
  function checkVersion(name: string, required: boolean) {
    const browser = browsers.find((b) => b.name === name);
    if (!browser) return;
    if (required) checked.add(name);
    const version = browserVersion(name);
    const label = browser.info.displayName;
    if (!required) {
      if (browser.found) note(label, `${version || 'version unreadable'}; not registered with Overtake.`);
      return;
    }
    if (hostDir && !browser.found) {
      note(label, 'executable not found; using the custom host directory. The browser needs Chromium 125 or later.');
    } else if (!version) {
      if (name === 'chrome') fail('Google Chrome', `Google Chrome was not found at ${browser.executable ?? 'its standard location'} (CHROME_PATH overrides it). Ask the user to install Google Chrome stable.`);
      else fail(label, `Cannot read the Chromium version at ${browser.executable ?? 'its standard location'}. Check ${name.toUpperCase()}_PATH and use a browser with Chromium 125 or later.`);
    } else if (Number(version.split('.')[0]) < 125) {
      fail(`${label} ${version}`, name === 'chrome' ? 'Overtake needs Chrome 125 or later. Ask the user to update Chrome.' : `Overtake needs Chromium 125 or later. Ask the user to update ${label}.`);
    } else ok(label, process.env[`${name.toUpperCase()}_PATH`] ? `${version} (${name.toUpperCase()}_PATH: ${process.env[`${name.toUpperCase()}_PATH`]})` : version);
  }
  for (const browser of browsers) {
    checkVersion(browser.name, registrations.some((r) => r.key === browser.name) || (!registrations.length && !hostDir && browser.name === 'chrome'));
  }
  const warning = registrationWarning(registrations);
  if (warning) console.log(warning);

  // 2. What `npm run install:host` sets up.
  const needInstall = 'Run `npm install` and `npm run install:host` in the Overtake folder.';
  if (!existsSync(join(root, 'node_modules', '@modelcontextprotocol'))) fail('dependencies', needInstall);
  else ok('dependencies');

  if (!existsSync(p.token)) fail('access token', needInstall);
  else if (statSync(p.token).mode & 0o077) fail('access token', `${p.token} is readable by other users. Run \`npm run install:host\` again.`);
  else ok('access token', `${p.token} (owner only)`);

  function checkRegistration(registration: (typeof registrations)[number]) {
    const { key, name, manifestPath } = registration;
    const label = `broker registered with ${key === 'chrome' ? 'Chrome' : name}`;
    let launcher = '';
    try { launcher = JSON.parse(readFileSync(manifestPath, 'utf8')).path; } catch {}
    const reinstall = key === 'chrome' ? needInstall : `Run \`npm run install:host -- ${key === 'custom' ? '--host-dir ' + shellQuote(hostDir) : '--browser ' + key}\` again.`;
    if (typeof launcher !== 'string' || !launcher) fail(label, reinstall);
    else if (!existsSync(launcher)) fail(label, `The registered broker ${launcher} is missing. ${reinstall}`);
    else ok(label);
  }
  for (const { name, info } of browsers) {
    const registration = registrations.find((r) => r.key === name);
    if (registration) checkRegistration(registration);
    else note(`broker registered with ${name === 'chrome' ? 'Chrome' : info.displayName}`, `not installed; run \`npm run install:host -- --browser ${name}\``);
  }
  for (const registration of registrations.filter((r) => r.key === 'custom')) checkRegistration(registration);
  if (hostDir && !existsSync(join(hostDir, `${HOST}.json`))) {
    fail('broker registered in custom host directory', `Run \`npm run install:host -- --host-dir ${shellQuote(hostDir)}\` again.`);
  } else if (!registrations.length) fail('broker registered with Chrome', needInstall);

  // The release layout (docs/auto-update.md) or the development layout (install.mjs --dev).
  // Decided by what the launcher starts: a `current` link can remain after a switch to --dev.
  const release = installedLayout(p.home) === 'release' ? currentVersion(p.home) : null;
  const extensionDir = release ? join(p.home, 'extension') : join(root, 'dist', 'extension');
  if (release) {
    if (!existsSync(join(extensionDir, 'manifest.json'))) fail('installed release', `${extensionDir} is missing. ${needInstall}`);
    else ok('installed release', `${release} (${join(p.home, 'current')})`);
    // Updates: off for an old Node, and what the last attempt said.
    if (!nodeSupportsUpdater()) note('updates', `off: Node ${process.versions.node} cannot verify releases. Use ${NODE_NEEDED}, then run \`npm run install:host\` again so the broker uses it.`);
    else if (!autoUpdateEnabledInSettings(p.home)) note('updates', `off: ${join(p.home, 'settings.json')} says so, or cannot be read. Turn them on, or check by hand, in the details of the Spaces overview.`);
    const u = loadState(p.home);
    if (u.status === 'failed' || u.status === 'rolled-back') note('updates', `${u.message ?? u.status}. If verification keeps failing, update by hand (git pull, npm install, npm run install:host); see docs/auto-update.md, "Trust root".`);
  } else if (!existsSync(join(extensionDir, 'manifest.json'))) fail('extension built', needInstall);
  else ok('extension built', extensionDir);

  // 3. The extension, through the broker. The browser starts it when the extension loads.
  const loadExtension =
    `The user loads the extension once: open chrome://extensions in your Chromium browser, turn on Developer mode, ` +
    `click Load unpacked and select ${extensionDir}. If it is already loaded, click its reload button. ` +
    'The browser must be running.';

  if (failed) {
    console.log('\nFix the steps above first, then run `npm run doctor` again.');
    return 1;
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
  if (result.ok) {
    ok('extension connected', `version ${result.version}`);
    // After an update, or with the extension still loaded from another folder, the parts differ.
    if (release && (result.version !== release || (result.brokerVersion && result.brokerVersion !== release))) {
      note('versions', `installed ${release}, extension ${result.version}, broker ${result.brokerVersion ?? 'before 0.2.0'}. ` +
        `The browser must load ${extensionDir}; reload Overtake in its extensions page.`);
    }
  } else fail(`extension: ${result.reason}`, loadExtension);
  if (result.ok || result.browser) {
    ok('served by', result.browser ? `${result.browser.name} (${result.browser.key})` : 'unknown (restart the browser to update the broker)');
    if (result.browser && !checked.has(result.browser.key)) checkVersion(result.browser.key, true);
  }

  if (failed) return 1;
  // The same stable node path the installer pins (Homebrew's Cellar path changes on upgrade).
  const node = stableNodePath();
  console.log(`
All set. Register the MCP server with your agent if you have not yet:
  claude mcp add --scope user overtake -- '${node}' '${release ? join(p.home, 'current', 'mcp', 'server.mjs') : join(root, 'mcp', 'server.ts')}'
Then restart the agent (or run /mcp in Claude Code) so it loads the overtake tools.`);
  return 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exitCode = await runDoctor();
}

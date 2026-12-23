# Installing Overtake (for agents)

This file is written for an AI coding agent that a person asked to set up Overtake. Follow the
steps in order. Run the commands yourself, and stop to ask the person where a step says so.
People installing by hand can follow the same steps.

## Rules

- Do not install, upgrade or remove other software (Node.js, Chrome, Homebrew, ffmpeg) without
  asking the person first.
- Do not use `sudo`. Nothing here needs it.
- Do not read, copy or change anything in the person's browser profile. The installer only writes
  the files listed in step 3.
- Loading the extension is a step only the person can do (Chrome does not let programs do it).
  Explain it, then wait for them.

## 1. Check the requirements

Overtake runs on macOS or Linux with Google Chrome 125 or later (the stable channel from Google)
or current Brave stable, and Node.js 24 (24.15 or later) or 26 (the installer stops on an older
one). On Linux, the browser must run in an X11 or Wayland desktop session, or under Xvfb. Wayland is tested with GNOME's compositor (mutter) only;
the `*.manual.ts` scripts and real
desktop sign-in flows are untested on Linux.

For Brave, use the version checks in [Installing for Brave](#installing-for-brave) instead of
the Chrome version checks below. The platform, Node.js and display checks still apply.

macOS:

```bash
sw_vers -productVersion
node -v
plutil -extract CFBundleShortVersionString raw "/Applications/Google Chrome.app/Contents/Info.plist"
```

Linux:

```bash
uname -sm
node -v
google-chrome-stable --version
echo "DISPLAY=$DISPLAY WAYLAND_DISPLAY=$WAYLAND_DISPLAY"
```

If something is missing or too old, tell the person what is needed and ask before installing it.
`npm run doctor` (step 5) checks all of this too.

## 2. Get the code

Ask the person where to put it if they have a preference. Otherwise use `~/overtake`.

```bash
git clone https://github.com/morunai/overtake.git ~/overtake
cd ~/overtake
```

If the folder already holds an Overtake clone, update it instead with `git pull`.

## 3. Install

```bash
npm install
npm run install:host
```

`install:host` builds this checkout as a release and installs it under `~/.overtake`:

- `~/.overtake/`: the access token (owner only), `versions/<version>/` (the bundled broker, MCP
  server and extension), `current` (a link to the active version), `extension/` (the folder Chrome
  loads), the socket directory and logs. Overtake updates itself from GitHub releases from then
  on, after checking that each release was built by this repository's release workflow; see
  [docs/auto-update.md](docs/auto-update.md). `{"autoUpdate": false}` in
  `~/.overtake/settings.json` turns that off.
- `dev.overtake.broker.json` in Chrome's `NativeMessagingHosts` folder, which lets only the
  Overtake extension start the broker:
  - macOS: `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`
  - Linux: `~/.config/google-chrome/NativeMessagingHosts/` (under `$CHROME_CONFIG_HOME` or
    `$XDG_CONFIG_HOME` instead of `~/.config` when those are set). Chrome must see the same
    values: if your terminal sets them but your desktop session does not, Chrome looks in
    `~/.config` and cannot start the broker.
- `.mcp.json` in the Overtake folder.

Contributors who work on Overtake itself use `npm run install:host -- --dev` instead: the
extension is built into `dist/extension`, the MCP server runs from this folder, and nothing
updates by itself.

### Installing for Brave

Use current Brave stable. To check its version on macOS, run:

```bash
plutil -extract CFBundleShortVersionString raw "/Applications/Brave Browser.app/Contents/Info.plist"
```

On Linux, run `brave-browser --version`. Ask before installing Brave if it is missing.
Use Brave's native package; Chromium browsers installed as Linux snaps usually block native messaging.

In step 3, select Brave instead of the default Chrome registration:

```bash
npm install
npm run install:host -- --browser brave
```

The state, broker, fixed extension id and `.mcp.json` stay the same. The native host manifest goes
where Brave reads it:

- macOS: `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`. Brave's source sets
  Google Chrome's folder on macOS, not its own, so this is the same file as the Chrome
  registration: one install registers both browsers, and uninstalling for either removes both
  (the installer says so).
- Linux: `~/.config/BraveSoftware/Brave-Browser/NativeMessagingHosts/` (under `$XDG_CONFIG_HOME`
  instead of `~/.config` when set; the browser must use the same value).

Brave reads this per-user folder even when started with `--user-data-dir`. Isolated mode and the
e2e tests therefore start Brave with that folder moved inside their profile; see
`userDataDirLaunch` in `scripts/platform.mjs`. On Linux this sets `XDG_CONFIG_HOME`. On macOS it
needs `CFFIXED_USER_HOME` and `--use-mock-keychain`, which keeps cookies and saved passwords out
of the Keychain. That is fine for the throwaway e2e profiles but not for a profile with real
sign-ins, so isolated mode refuses Brave on macOS; use Chrome for an isolated profile there.

In step 5, tell the person to open `brave://extensions` in Brave, then follow the same Developer
mode and **Load unpacked** steps. Keep Brave running while doctor waits for the extension.
Use `npm run install:host -- --browser brave` for updates, and
`node scripts/install.mjs --browser brave --uninstall` to remove the Brave registration.

One browser serves agents at a time. The first registered browser started owns the shared
broker. `spaces_list` and doctor show which browser serves agents. If more than one browser
has the host registered, install and doctor warn you to unregister the others with
`node scripts/install.mjs --uninstall --browser <name>`. Doctor checks versions for registered
browsers and the browser serving agents. An installed but unregistered browser is informational.

Edge and Chromium should work with `--browser edge` and `--browser chromium`. For another Chromium
browser, use `--host-dir "/path/to/NativeMessagingHosts"`. This is the host directory itself,
not a profile directory. Validate that registration with
`npm run doctor -- --host-dir "/path/to/NativeMessagingHosts"`; doctor does not require a known
browser executable in this mode. `--host-dir` overrides `--browser`; it cannot be combined with
`--user-data-dir`. `--home` still selects Overtake's state directory. See
[Other Chromium browsers](README.md#other-chromium-browsers) for CI coverage and limitations.

## 4. Register the MCP server with your agent

The MCP server is the installed one, `~/.overtake/current/mcp/server.mjs`, so it follows updates,
also within a running session ([docs/auto-update.md](docs/auto-update.md#mcp-server)).
The last lines of `npm run install:host` print the exact command with the node path filled in.

Claude Code:

```bash
claude mcp add --scope user overtake -- "$(command -v node)" "$HOME/.overtake/current/mcp/server.mjs"
```

Codex:

```bash
codex mcp add overtake -- "$(command -v node)" "$HOME/.overtake/current/mcp/server.mjs"
```

Other MCP clients (Cursor, Windsurf, and others) take a stdio server entry like this:

```json
{ "mcpServers": { "overtake": { "command": "/absolute/path/to/node", "args": ["/Users/NAME/.overtake/current/mcp/server.mjs"] } } }
```

## 5. The person loads the extension

On macOS, put the extension path on the clipboard and show the folder:

```bash
printf %s "$HOME/.overtake/extension" | pbcopy
open -R "$HOME/.overtake/extension"
```

Then tell the person, in these words or close to them:

> In Chrome, open `chrome://extensions`, turn on **Developer mode** (top right), click
> **Load unpacked**, press Cmd+Shift+G, paste the path that is on your clipboard, press Enter
> and click **Select**. Overtake appears in the list and its icon in the toolbar.

On Linux, print the path instead (clipboard tools differ between desktops) and tell the person:

> In Chrome, open `chrome://extensions`, turn on **Developer mode** (top right), click
> **Load unpacked**, press Ctrl+L, type or paste this path, press Enter and click **Open**:
> `/home/NAME/.overtake/extension`. Overtake appears in the list and its icon in the toolbar.

The folder stays the same across updates, so this is needed once.

While they do it, wait for the extension to connect:

```bash
npm run doctor -- --wait 600
```

It prints `extension connected` and exits 0 when the extension answers. Every failed check
prints the next step.

## 6. Load the tools

An agent loads MCP servers when it starts, so the overtake tools are not available in the
session that installed them. Tell the person to restart the agent, or in Claude Code to run
`/mcp`, then try a first task.

## 7. First task

Suggest one, for example:

> Open a Space, go to news.ycombinator.com and list the top five stories.

The agent works in its own window (a Space). The person can take over at any time from the dock
on the agent's tab or with Option+Shift+E (Alt+Shift+E on Linux), and give control back the same way.

To try repro reports and recordings on a shop with real bugs, run `npm run demo-shop` in the
Overtake folder and ask the agent to reproduce SHOP-12.

## Updating

Updates install by themselves, once no agent controls a Space. A running agent session moves to
the new version by itself, on a tool call made while it holds no Space and has no script, recording
or unexported report open; if it cannot, a tool result says why. Sessions started with 0.3.1 or
earlier need one reconnect first (in Claude Code: `/mcp`, then reconnect `overtake`). To update by
hand (or with `autoUpdate` off):

```bash
cd ~/overtake
git pull
npm install
npm run install:host
```

Then the person clicks the reload button on Overtake in `chrome://extensions`. Agent sessions
follow once the new version runs there. (After an automatic update the extension reloads itself.)

### From 0.1.x

0.1.x ran the extension from `dist/extension` in the Overtake folder. The first
`npm run install:host` of 0.2.0 moves to the layout above and prints a one-time step: in
`chrome://extensions`, click **Load unpacked** and select `~/.overtake/extension` (step 5). Chrome
keeps the same extension id. Register the MCP server again with the new path (step 4).

## Uninstalling

```bash
cd ~/overtake
node scripts/install.mjs --uninstall
claude mcp remove overtake --scope user
```

The person removes the extension in `chrome://extensions`. `~/.overtake` is left in place; delete
it only if the person asks.

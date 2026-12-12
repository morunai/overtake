# Installing Overtake (for agents)

This file is written for an AI coding agent that a person asked to set up Overtake. Follow the
steps in order. Run the commands yourself, and stop to ask the person where a step says so.
People installing by hand can follow the same steps.

## Rules

- Do not install, upgrade or remove other software (Node.js, Chrome, Homebrew, ffmpeg) without
  asking the person first.
- Do not use `sudo`. Nothing here needs it.
- Do not read, copy or change anything in the person's Chrome profile. The installer only writes
  the files listed in step 3.
- Loading the extension is a step only the person can do (Chrome does not let programs do it).
  Explain it, then wait for them.

## 1. Check the requirements

Overtake runs on macOS or Linux with Google Chrome 125 or later (the stable channel from Google)
and Node.js 24 or later. On Linux, Chrome must run in an X11 or Wayland desktop session, or under
Xvfb. Wayland is tested with GNOME's compositor (mutter) only; the `*.manual.ts` scripts and real
desktop sign-in flows are untested on Linux.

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

`install:host` builds the extension into `dist/extension` and writes:

- `~/.overtake/`: the access token (owner only), the bundled broker, the socket directory and logs.
- `dev.overtake.broker.json` in Chrome's `NativeMessagingHosts` folder, which lets only the
  Overtake extension start the broker:
  - macOS: `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/`
  - Linux: `~/.config/google-chrome/NativeMessagingHosts/` (under `$CHROME_CONFIG_HOME` or
    `$XDG_CONFIG_HOME` instead of `~/.config` when those are set). Chrome must see the same
    values: if your terminal sets them but your desktop session does not, Chrome looks in
    `~/.config` and cannot start the broker.
- `.mcp.json` in the Overtake folder.

## 4. Register the MCP server with your agent

Use the absolute path of the Overtake folder. The last lines of `npm run install:host` print the
exact command with the node path filled in.

Claude Code:

```bash
claude mcp add --scope user overtake -- "$(command -v node)" "$HOME/overtake/mcp/server.ts"
```

Codex:

```bash
codex mcp add overtake -- "$(command -v node)" "$HOME/overtake/mcp/server.ts"
```

Other MCP clients (Cursor, Windsurf, and others) take a stdio server entry like this:

```json
{ "mcpServers": { "overtake": { "command": "/absolute/path/to/node", "args": ["/Users/NAME/overtake/mcp/server.ts"] } } }
```

## 5. The person loads the extension

On macOS, put the extension path on the clipboard and show the folder:

```bash
printf %s "$HOME/overtake/dist/extension" | pbcopy
open -R "$HOME/overtake/dist/extension"
```

Then tell the person, in these words or close to them:

> In Chrome, open `chrome://extensions`, turn on **Developer mode** (top right), click
> **Load unpacked**, press Cmd+Shift+G, paste the path that is on your clipboard, press Enter
> and click **Select**. Overtake appears in the list and its icon in the toolbar.

On Linux, print the path instead (clipboard tools differ between desktops) and tell the person:

> In Chrome, open `chrome://extensions`, turn on **Developer mode** (top right), click
> **Load unpacked**, press Ctrl+L, type or paste this path, press Enter and click **Open**:
> `/home/NAME/overtake/dist/extension`. Overtake appears in the list and its icon in the toolbar.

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

```bash
cd ~/overtake
git pull
npm install
npm run install:host
```

Then the person clicks the reload button on Overtake in `chrome://extensions`, and the agent is
restarted.

## Uninstalling

```bash
cd ~/overtake
node scripts/install.mjs --uninstall
claude mcp remove overtake --scope user
```

The person removes the extension in `chrome://extensions`. `~/.overtake` is left in place; delete
it only if the person asks.

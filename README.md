<p align="center">
  <img src="docs/brand/banner.png" alt="overtake. Your browser. Your sessions. Any agent." width="100%">
</p>

<p align="center">
  <b>Open-source agent workspaces for your existing Chrome.</b>
</p>

<p align="center">
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-0d1117"></a>
  <img alt="Node 24.15+" src="https://img.shields.io/badge/node-%3E%3D24.15-0d1117">
  <img alt="Chrome 125+" src="https://img.shields.io/badge/chrome-%3E%3D125-0d1117">
  <img alt="Manifest V3" src="https://img.shields.io/badge/extension-MV3-0d1117">
  <img alt="MCP" src="https://img.shields.io/badge/protocol-MCP-0d1117">
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> |
  <a href="#tools">Tools</a> |
  <a href="#how-it-works">How it works</a> |
  <a href="#performance">Performance</a> |
  <a href="#security">Security</a> |
  <a href="docs/architecture.md">Architecture</a>
</p>

**Quick start: give this to your agent** (Claude Code, Codex or any coding agent)

```text
Set up Overtake for me: https://github.com/morunai/overtake
Read INSTALL.md in that repo and follow it step by step.
```

The agent installs everything and asks you for one click: loading the extension in Chrome. Prefer
to do it yourself? See [Install by hand](#install-by-hand).

<p align="center">
  <img src="docs/screenshots/demo.gif" alt="Agents open Spaces from the overview; a person takes over Claude Code's Space and gives control back" width="860">
</p>

> [!NOTE]
> **Early preview.** Overtake runs on macOS and, as an experiment, Linux, with Chrome and Brave (see
> [Linux (experimental)](#linux-experimental)). Its tools and UI may still
> change between versions. Bug reports and feedback are welcome in
> [Issues](https://github.com/morunai/overtake/issues).

## What is Overtake?

Overtake lets an AI agent drive **the Chrome you already use**, with your logins and sessions,
without taking the browser away from you.

Each task runs in a **Space**: a dedicated Chrome window that the agent owns. You can watch it
work, take over at any moment, and hand control back when you are done. Your other windows and
tabs are never touched.

It works with Claude Code or any other MCP client, and needs no Chromium fork and no
remote debugging port.

## Features

- **Your real browser.** Agents work inside your own Chrome profile, so sites you are signed in
  to just work. An optional isolated profile is available when you want a clean identity.
- **Spaces.** One window per task, with an overview page of live previews for every Space.
  Tab URLs, names and tab provenance survive Chrome and service-worker restarts.
- **Explicit control.** Take over, pause, resume, stop and give back from a dock on the page,
  the toolbar icon or a hotkey. Human input is blocked while the agent drives, and agent
  commands are refused while you drive.
- **Hand-off.** The agent can ask you to step in for logins, CAPTCHAs and 2FA, then continue
  where it left off. An optional **Notify me** switch in the overview shows a desktop
  notification (the reason only) when an agent hands off; Chrome asks for the notifications
  permission when you turn it on, and it is off until then. Clicking the notification brings
  that Space's window to the front.
- **Full automation.** Accessibility snapshots with `@refs`, trusted input, screenshots,
  network, console, request interception, emulation, tracing, a JS debugger, file upload,
  downloads, popups and validated raw CDP.
- **Repro reports.** The agent reproduces a bug and writes it up for QC or another developer:
  steps a person can follow, the requests each step caused, a screenshot after each step, what
  each key API does with expected vs actual values, and a cURL to replay it.
- **Recordings.** The agent records the page while it reproduces the bug: a player page with the
  steps and requests beside the page, or MP4 and GIF when ffmpeg is installed.
- **Side panel.** Beside the agent's tab: the repro steps as they happen, what each API does, the
  tab's network and console, and controls that stay out of recordings.
- **Multiple agents.** Several agents can work at once, each in its own Space.
- **Visible activity.** An agent cursor, click ripples and a soft edge light show what the agent
  is doing. They are hidden from the agent's own screenshots.
- **Local and authenticated.** No network listener. The agent bridge uses a token-protected
  unix socket and Chrome native messaging.

<p align="center">
  <img src="docs/screenshots/overview.jpg" alt="Spaces overview with five Spaces: agent driving, needs you, paused and you have control" width="860">
  <br><sub>The Spaces overview: every task in its own window, with a live preview, its state and who is driving it.</sub>
</p>

| Agent at work | Needs you | You have control | Paused |
|---|---|---|---|
| ![Agent at work](docs/screenshots/agent.jpg) | ![Hand-off to sign in](docs/screenshots/handoff.jpg) | ![Human in control](docs/screenshots/human.jpg) | ![Paused](docs/screenshots/paused.jpg) |

## Quick start

Requirements: macOS, or Linux with an X11 or Wayland session or Xvfb ([experimental](#linux-experimental)),
Google Chrome 125 or later (stable channel), or current Brave stable,
Node.js 24 (24.15 or later) or 26.
Other Chromium browsers need Chromium 125 or later and `chrome.debugger`; see
[Other Chromium browsers](#other-chromium-browsers).

### Let your agent set it up

Paste this into Claude Code, Codex or any coding agent:

```text
Set up Overtake for me: https://github.com/morunai/overtake
Read INSTALL.md in that repo and follow it step by step.
```

The agent checks the requirements, installs Overtake and registers the MCP server. It asks before
installing anything else. One step is yours: Chrome only lets you load an extension by hand, so
the agent gives you the path, tells you where to click, and waits until the extension
connects. Restart the agent afterwards so it loads the tools.

### Install by hand

```bash
git clone https://github.com/morunai/overtake.git
cd overtake
npm install
npm run install:host
```

`install:host` installs this checkout as a release under `~/.overtake`, registers the local
broker with Chrome and writes `.mcp.json`. From then on Overtake updates itself from verified
GitHub releases, or, with updates turned off in the Spaces overview's details, only when you
say so ([docs/auto-update.md](docs/auto-update.md)); `npm run install:host -- --dev`
keeps everything in this folder instead, for work on Overtake itself.

1. Open `chrome://extensions`, turn on **Developer mode**, click **Load unpacked** and select
   `~/.overtake/extension` (in the folder picker, Cmd+Shift+G on macOS or Ctrl+L on Linux lets
   you paste the path).
2. Start Claude Code in this folder and approve the **overtake** MCP server. To use it from any
   folder:
   ```bash
   claude mcp add --scope user overtake -- node "$HOME/.overtake/current/mcp/server.mjs"
   ```
3. Click the Overtake toolbar icon to open the Spaces overview. The header shows whether the
   bridge is connected.

Then ask your agent something like:

> Open a Space, go to localhost:3000, log in with the test account and check the checkout total.

To see repro reports, recordings and the side panel on something with real bugs, run the demo
shop with `npm run demo-shop` ([demo/README.md](demo/README.md)). More prompts for everyday work
are in [docs/examples.md](docs/examples.md).

### What the installer changes

- `~/.overtake/`: the access token (mode 0600), the installed versions (`versions/`, `current`),
  the extension folder Chrome loads, the socket directory and logs. Everything is owner-only.
- `dev.overtake.broker.json` in Chrome's native messaging folder:
  `~/Library/Application Support/Google/Chrome/NativeMessagingHosts/` on macOS,
  `~/.config/google-chrome/NativeMessagingHosts/` on Linux.
- `.mcp.json` in this repository.

Run `npm run doctor` at any time to check the install; every failed check says what to do next.
Run `node scripts/install.mjs --uninstall` to remove the native host registration.

### Other Chromium browsers

CI covers **Chrome and Brave stable** on macOS and Linux. Brave runs headful on Linux x86_64
with Xvfb and openbox and on macOS arm64 in the nightly/full CI tier. Install for Brave with:

```bash
npm run install:host -- --browser brave
```

Load `~/.overtake/extension` in `brave://extensions` with Developer mode and **Load unpacked**.
On macOS Brave reads native hosts from Google Chrome's folder, so the Brave and Chrome
registrations there are one file; on Linux Brave has its own folder.
**Edge and Chromium should work**, but are not tested in CI: use `--browser edge` or
`--browser chromium` with the same install command, then load the extension in that browser.
Chrome remains the default (`--browser chrome`). Each registration uses the same fixed extension id
and local broker. One browser serves agents at a time: the first registered browser started owns
the broker. `spaces_list` and doctor show which browser serves agents. If several browsers have
the host registered, install and doctor warn you to unregister the others with
`node scripts/install.mjs --uninstall --browser <name>`.
`npm run doctor` checks the versions of registered browsers and the browser serving agents;
an installed but unregistered browser is informational.

For another Chromium browser, pass its per-user native messaging directory directly:

```bash
npm run install:host -- --host-dir "/path/to/NativeMessagingHosts"
npm run doctor -- --host-dir "/path/to/NativeMessagingHosts"
```

Use the same `--browser` or `--host-dir` option with `node scripts/install.mjs --uninstall`
to remove that registration. `--host-dir` takes precedence over `--browser` and cannot be combined
with `--user-data-dir`. The `--home` option still selects Overtake's state directory.
Chromium installed as a Linux snap usually blocks native messaging; use a native package instead.
Firefox and Safari cannot work because they lack `chrome.debugger`.

### Isolated profile (optional)

Spaces share your Chrome profile. For separate cookies and logins, start a dedicated Chrome
process with its own profile and the same extension:

```bash
node scripts/isolated-chrome.mjs research
```

It prints the `claude mcp add` command for that instance.
Pass `--browser brave`, `--browser edge` or `--browser chromium` to select another browser.
A named profile stays with the browser that created it; use another name for another browser.
Brave ignores `--user-data-dir` when it looks for native hosts, so on Linux the launcher starts it
with its per-user folders moved inside the isolated profile. On macOS that would also take the
profile's cookies and saved passwords out of the Keychain, so isolated mode refuses Brave there.

## Tools

| Area | Tools |
|---|---|
| Spaces and control | `spaces_list` `spaces_create` `spaces_close` `spaces_switch` `spaces_rename` `space_claim` `space_release` `space_handoff` `space_resume` `space_wait_for_control` `space_status` `space_mark_error` |
| Tabs and navigation | `browser_tabs` `browser_navigate` (also `reload: true`) `browser_wait` |
| Observation | `browser_snapshot` `browser_screenshot` `browser_evaluate` `browser_network` `browser_console` `browser_events` `browser_frames` |
| Input | `browser_click` `browser_hover` `browser_type` `browser_select` `browser_press` `browser_scroll` `browser_drag` `browser_dialog` |
| Files and popups | `browser_upload` `browser_downloads` (popups opened by a click join the agent's Space) |
| Scripts | `browser_run` (a whole flow from one script file; each call uses the same real input and checks) |
| Repro reports | `browser_report` (steps, captured requests, screenshots and notes, exported as Markdown) |
| Recordings | `browser_record` (the page as the agent drives it, exported as a player page, MP4 or GIF) |
| Advanced | `browser_intercept` `browser_emulate` `browser_trace` `browser_debug` `browser_cdp` `browser_capabilities` |

`browser_click`, `browser_type`, `browser_select`, `browser_press`, `browser_drag`,
`browser_navigate`, `browser_wait` and `browser_run` take `snapshot: true` to also return a
snapshot of the page after the action, so the agent does not need a separate `browser_snapshot`
call. An element keeps its `@ref` across snapshots until the page navigates. When a list reuses its
elements for other items (a virtual list that scrolled, rows that were sorted or deleted), a click,
type, select, drag or upload on an old `@ref` is refused before any input, also with `force`, and asks
for a new snapshot. The proof is the item's name and its neighbours' names, so rows whose buttons all
have the same name ("Delete") are not told apart. `browser_snapshot`
takes `root` (an element or an iframe, by `@ref` or selector) to show only that part of a big
page; `browser_frames` gives each frame's `<iframe>` as an `@ref` (`owner`) for that. Links to the page itself print short (a path, or just the `#fragment`), and a snapshot
after an action repeats the URL and title only when they changed.

`browser_scroll` says what it scrolled (`moved`): the page, or an element under the pointer with
its new position and its end (`y`, `maxY`). When no scroll was seen it says so: the element is at
its end, or it moved in a way the page does not report (inside an iframe, or an editor or map that
handles the wheel itself). When the page opens a JavaScript dialog as it scrolls, the result has
`dialog` in place of the position: the scroll was done, so do not repeat it.

`browser_wait` takes `textGone` to wait until text such as "Running..." is no longer shown.
When a popup opens over the page during a wait (a modal dialog, or a box that takes the pointer in the
middle of the view and over half of it, also in an iframe), the wait ends with `INTERRUPTED`, which names
the popup and its buttons. Nothing is clicked. Cookie bars, toasts, loading overlays without a button and
popups that were open before do not count, and a condition that is met wins. `onInterrupt: "ignore"` waits
on. This covers `wait()` in `browser_run` and `waitFor` of a navigation too. A wait that times out says what
is over the page, whether the page was still changing, its URL and how its text ends.
A click on a checkbox, switch, toggle button or disclosure reports the control's new `state`,
and a click on a disabled control returns `disabled: true`, since the page most likely ignored it.
When something covers the target (a sticky header, a cookie bar), a click, type or select scrolls it to
the middle of the view once and checks again; what is still covered, or still moving, is refused unless
a click or select has `force`. A link wrapped over several lines is clicked on a line that is on top.
In a repro report, identical reads (GET or HEAD) in one step, such as a page polling for news, show as one row with
a count.

To check that an action worked, the input tools take `waitForText` (for example `"Saved"`): it
waits for that text to appear because of the action, so a "Saved" left over from an earlier save
does not count. Line breaks and non-breaking spaces compare as plain spaces, as in
`browser_wait`. Their results also list the requests the page made (method, URL, status), and
include the page URL and title only when they changed, so apps that keep long state in the URL
do not repeat it after every click. Snapshots mark native drag sources `[draggable]` and give
them `@refs`.

A click that starts a download names it (`download`). With `saveTo` (an absolute file path, or a
folder, which takes the download's own name) `browser_click` and `click()` in a script wait for that
download, a minute unless `downloadTimeoutMs` says otherwise, and copy it there. The download is tied
to the click by what the clicked tab, its iframes or the new tab it opened reported; when several
fit, nothing is saved and the result gives their ids. The path is checked before the click. What
goes wrong after it is in `download.error` (in a script, a thrown error), which says that the click
ran. `browser_downloads` `save` also takes several at once (`saves`), each with its own result. The
file in the download folder is kept. With `removeOriginal` it is deleted after the copy, if it is
unchanged and a tab the agent drives was seen to start that download; otherwise `originalKept` says
why it stays.

Apps that put their UI in iframes (cloud consoles, embedded editors) work like any other page.
Selectors (CSS, `text=`, `xpath=`) search the top document first, then same-origin iframes, then
cross-site ones. `browser_wait` checks every frame, and snapshots follow nested iframes.
`browser_type` clears and reads the focused field wherever it is. It returns that field's value,
capped in length, or `null` when focus is not on a text field. When the page moves the focus while
the text goes in, the rest is not typed and the error says how much was; one-time code boxes are
followed from box to box (`acrossFields` says how many fields took the text), and `note` says what
could not be confirmed, or that the field does not show the text as it was typed. With `clear`,
`submit` does not press Enter while the page has put text back in the field beside the new one. A
target that typed text does not fill (a date, color, range, file, checkbox or `<select>`, for
example) is refused before the click, and the error says what to use instead.

Screenshots are in CSS pixels, the same units as click coordinates, also on HiDPI screens
(`hiDpi: true` gives device pixels). A viewport capture of a pinch-zoomed page is left as it is,
so the zoom is not reset, and its `scale` says how to convert. An image over 4.5 MB is saved, and
the agent gets a smaller copy of it with a note that says so. `browser_evaluate` awaits a returned Promise, so an async
IIFE returns its value.

A tool result over 8 MB is not returned, since it could end the agent's session: the agent gets
`RESULT_TOO_LARGE`, which tells it to check what the call already did and to ask for less.

A `browser_run` script can also call `screenshot(options)` and `emulate(options)`, with the options of
the tools. Without `path`, up to six images come back with the result of the run. Two pages at two
sizes, saved to files:

```js
for (const [width, height] of [[1440, 900], [390, 844]]) {
  await emulate({ width, height });
  for (const page of ['home', 'pricing']) {
    await navigate(`http://localhost:3000/${page}`);
    await screenshot({ path: `/tmp/shots/${page}-${width}.png`, overwrite: true });
  }
}
await emulate({ reset: true });
```

### Repro reports

Ask the agent to reproduce a bug and write it up, for example *"Reproduce BUG-118 on staging and
make a repro report for QC"*. It calls `browser_report` as it goes:

1. `start` with the title, environment, preconditions, expected and actual result.
2. `step` before each step, with what a person does in plain words. Overtake groups the requests
   the step caused under it (pages, API calls, anything that writes or fails; images, scripts and
   styles are only counted) and takes a screenshot when the step ends. Inside `browser_run`,
   scripts mark steps with `step(title, { how })` and add notes with `note(text, { target })`.
3. `note` on the key requests, by `requestId`: what the API does, and fields compared as
   expected vs actual. A `note` with a `target` points at an element of the page: the report gets
   a picture with a box around it, the rest dimmed and the note beside it.
4. `export` writes `report.md`, `report.json` and one PNG per step to
   `~/.overtake/reports/<time>-<title>/` (or a folder you choose). A picture with a box is a file
   of its own (`step-2-mark-1.png`); the original is kept next to it.

The report keeps facts and claims apart. Requests, statuses, timings and screenshots come from
Overtake's capture; the agent refers to requests by id and never types them. The step text, API
notes, expected values and the likely cause are labelled as the agent's, and the cause is shown
as a hypothesis for a developer to confirm. Each key request comes with its body and a cURL
command, with a placeholder for the developer's own session cookies. Requests made while you had
control are left out, unless the agent notes one by its id. Credentials are masked as
in `browser_network`, and long token-like values in compared fields are shortened. Page content
in screenshots is not masked, so use a test account when the report will be shared.

### Recordings

To show the bug instead of describing it, the agent records the page with `browser_record`:
`start` before the first step, `stop` after the last, then `export`.

- **A clean picture.** While recording, the Overtake dock, dot field and edge light are hidden
  (the input shield still works). Move your mouse over the page to show the dock for a moment,
  with a REC mark; the toolbar icon shows REC too. When the agent hands off to you, the dock
  shows as usual.
- **Not while you have the page.** After a hand-off or when you take over, no frames are kept
  until the agent gets control back; the recording then goes on. Stop, a release, another agent or
  a lost connection ends it for good, with what it had so far. Each recorded tab has its own REC
  mark, and a tab without one is not recorded.
- **Two modes.** `live: true` (the default) keeps the agent's real cursor in the recording, without
  its label, from the first frame on. `live: false` hides the cursor too and draws one, with click
  rings, from the recorded actions at export.
- **Scrolling you can follow.** While recording, an action on an element out of view scrolls there
  in a short motion instead of a jump. `smoothScroll: false` turns it off, for bugs that depend
  on timing. Without a recording nothing changes.
- **Phones too.** Under `browser_emulate` the recording is the device's screen, whole and at your
  screen's density, not the browser window around it.
- **Steps beside the page.** With a `browser_report` on the same tab, a column to the right shows
  the bug, the numbered steps with the current one marked, and that step's requests with their
  status and what each API does. Without a report, the column lists the agent's actions.
- **A box on what matters.** A `note` with a `target` (see [Repro reports](#repro-reports)) puts a
  box around that element and dims the rest of the page, for up to 4 seconds: it ends earlier when
  the step ends, the page scrolls or navigates, or the agent acts elsewhere. For an element in a
  frame it also ends when a frame navigates. The note itself is highlighted in the column. Nothing
  else is drawn over the page, and the frames are recorded without the box; it is added at export.
  In a `browser_run` script, `note(text, { target })` then waits 2.5 seconds (`holdMs` changes it)
  while the tab is recorded, so that the box stays long enough to read.
- **The page alone.** `sidebar: false` at export leaves out the column and the boxes, and
  `requests: false` only the requests, for a product demo.
- **Checked before you see it.** `stop` tells the agent how many boxes the recording has, and which
  steps or boxes were shown for less than a second.
- **Export.** `html` (the default) writes `recording.html`, a player with the steps beside the
  video, a scrubber with step marks, speeds, a "skip idle time" switch that shortens long waits,
  and a button that saves a WebM. It needs nothing installed. `mp4` and `gif` need
  [ffmpeg](https://ffmpeg.org); Overtake never installs it, and without it the agent gets
  `FFMPEG_MISSING` and asks you first. Video frames are rendered by the same player in a headless
  Chrome with a temporary profile.

Recordings are kept for 7 days in `~/.overtake/recordings/` (owner-only files; older ones are
deleted when the agent's server starts and with each new recording) and stop by themselves after
5 minutes (up to 15) or 400 MB. As with screenshots, page content in the frames is not masked.
What the agent types or presses into a password or code field is listed without its value.

### Side panel

Chrome's side panel shows what the agent is doing in the active tab of its window:

- **Repro.** The report as the agent builds it: each step with the requests it caused (status,
  time, what the API does), compared values for the key requests, and the likely cause. **Copy
  bug report** copies it as Markdown; **Save as evidence** asks the agent's server to export it.
- **Network** and **Console.** The tab's requests (filter by URL, Fetch/XHR, documents or errors;
  open one for its payload, headers and response body) and console messages and exceptions.
  Credentials are masked as in `browser_network`.
- **Controls.** Take over, pause, stop and give back, and while recording, the elapsed time and
  **Stop recording** (the recording is exported as `recording.html`). The panel is outside the
  page, so none of it appears in a recording.

The server ships instructions that tell the agent how to behave: one Space per goal, snapshot
before acting, treat `USER_IN_CONTROL` as a hard stop, and use `space_handoff` when a human is
needed.

### Human controls

| Control | Where |
|---|---|
| Take over, pause, resume, stop, give back | The dock on every Space tab |
| Move the dock | Drag the grip on its left edge; it stays where you put it |
| Tuck the dock away | Drag it against the left or right edge; it becomes a small tab there. Click the tab to bring it back |
| Open the side panel | The panel button on the dock, `Alt+Shift+R`, or **Open side panel** in a Space's menu on the overview |
| Open the Spaces overview | Toolbar icon, or `Alt+Shift+S` |
| Get a desktop notification when an agent hands off | **Notify me** switch in the overview header (off by default) |
| Take over or give back | `Alt+Shift+E` |
| New Space | `N` on the Spaces overview, or the **New Space** card |

## How it works

<p align="center">
  <img src="docs/brand/architecture.png" alt="MCP client, stdio, Overtake MCP server, unix socket with token auth, native messaging broker, Chrome native messaging with fixed origin, Chrome extension (MV3 service worker), chrome.debugger, your Chrome tabs grouped into Spaces" width="860">
</p>

The extension is the single authority. It owns the windows, the UI and the CDP connection, and it
checks Space ownership and control state before every agent command. Human input gating, the
overlay and the dock live in the page inside a closed Shadow DOM.

The UI is plain TypeScript and CSS with no framework runtime. See
[docs/architecture.md](docs/architecture.md) for the design and its trade-offs.

## Performance

We ran the same agent task against Overtake and against a popular CLI-driven AI browser, each
used the way its documentation recommends: one MCP call per action for Overtake, one batched
CLI call per observe and act round for the other browser.

| | Overtake | CLI-driven AI browser |
|---|---:|---:|
| Scripted task, 10 rounds (median) | **1.45 s** | 3.16 s |
| Page that pauses when unfocused | **1.36 s** | 3.20 s, needs a workaround |
| Real Claude agent, end to end | **41 to 56 s**, $0.37 per run | 75 to 82 s, $0.47 per run |
| Overhead per call | **0.5 ms** | about 120 ms |
| Click / navigating click / wait | **17 to 25 / 57 / 69 to 73 ms** | 21 to 26 / 90 / 103 ms |
| Snapshot / type / screenshot | 12 / 21 / 75 ms | **7 / 8 / 35 ms** |

Both completed every checkpoint. The task ran on a local copy of a quiz site, so absolute times
on real sites are higher. Only two real-agent runs were made per side. Method, raw
results and the harness are in [`bench/REPORT.md`](bench/REPORT.md).

## Security

- **No network listener.** The broker listens on a unix socket in an owner-only directory.
- **Token authentication.** Every connection must present a 256-bit token stored with mode 0600.
  It is compared in constant time and redacted from logs.
- **Origin restriction.** Chrome starts the broker only for the extension's fixed origin.
- **Per-session authorization.** Each agent can act only in the Spaces it owns.
- **One fixed system command.** On GNOME Wayland the broker runs `gsettings` to switch
  `focus-new-windows` for about a second while a Space window opens
  ([Linux](#linux-experimental)). Only the extension can ask for it, agents cannot, and nothing in
  the request reaches the command line.
- **Host file rules.** The file tools (upload, saving downloads, screenshot and trace paths,
  report export, script files) refuse home folders that start with `.` (`~/.ssh`, `~/.config`),
  `~/Library` (except iCloud Drive and `CloudStorage`), and the Overtake state folder
  (`~/.overtake`: nothing can be written there, and only `reports`, `recordings` and `captures`
  can be read). Writing is also refused into any file or folder whose name starts with `.` deeper
  under the home folder (a project's `.git/config`, `.envrc`, `.vscode/tasks.json`,
  `.mcp.json`): tools load and run those. Saving a download, a screenshot or a trace never
  replaces an existing file unless `overwrite` is true. Screenshots and traces without a path go to `~/.overtake/captures`, owner-only. The same
  rule applies to file paths in raw `DOM.setFileInputFiles` and `Input.dispatchDragEvent`
  commands, and a folder there may not hold the home or state folder (the page would get every
  file below it). Paths are compared after symlinks, and also by file identity, so another name
  for the same folder (such as `/System/Volumes/Data/Users/...` on macOS) is held to the same
  rule. `browser_navigate`, `browser_tabs` new, `spaces_create` and raw `Page.navigate` refuse
  `file:` URLs (and `view-source:` of them): a local file opened as a page can open any other
  file, so serve a local folder over http instead. They refuse `javascript:` URLs too; use
  `browser_evaluate`. To allow a project that lives under a
  dot-folder, or writes into one, set `OVERTAKE_ALLOW_PATHS` in the MCP server's environment (absolute folders
  separated by `:`, `;` on Windows). No tool parameter can lift the rule, and the state folder
  stays protected even then.
- **No local pages for agents.** Whatever opens it (page script, a link, history, the human), a
  Space tab that shows a local file (`file:`, and `filesystem:` or `blob:` of one) gives the
  agent nothing: its commands on that tab fail with `LOCAL_FILE`, no event from it is passed on,
  and nothing the agent set up on the tab's debugger session runs in it. While the agent
  drives, the navigation is stopped and the tab goes to `about:blank`. While the human has
  control they may open local files; the agent gets the tab back once it shows a web page again
  (`browser_navigate` can take it there).
- **CDP policy.** Profile-wide cookie access, cache clearing, background service data, web app
  and extension management, and browser shutdown are denied. Raw commands that name a site
  (cookies, storage, IndexedDB, Cache Storage, service workers, permissions, credentialed
  resource loads) may only name the site of the tab the agent controls. `Tracing.start` accepts
  only the page's own trace categories (what `browser_trace` records by default and the rest of
  DevTools' page timeline) and no option that records more: other processes or the system,
  memory dumps, or a raw Perfetto config. Older Chrome versions record the browser process too
  when a tab starts a trace, so a wider trace could hold other tabs' addresses.
- **Secrets masked in network results.** `browser_network`, `browser_events` and raw
  `browser_cdp` results mask auth headers, cookie values, and token, password and API-key
  fields in URLs and bodies before they reach the agent. In bodies it knows JSON (also cut, or
  inside other text), form data, XML, and `name=value` lines of plain text. This goes by the names
  of the fields: a secret under another name or in another format is not recognized.
- **Network and console go on while you have control.** `browser_network` and `browser_console`
  also hold what the page did in that time, so the agent can see how a sign-in ended. Those
  requests are masked like all others and marked `whileUserHadControl`.
- **`browser_evaluate` is not filtered.** It runs JavaScript with the page's own access, so it
  can read anything the page can (including non-HttpOnly cookies and local storage). Output
  filtering cannot make that safe; use the isolated profile for sites you do not trust.
- **Scripts stop when you take over.** `browser_run` ends a script the moment you take over, press
  Stop, or close the Space (Pause only holds it), and commands it had queued never run. It runs in
  a worker with only the browser API in scope; that scopes it, it is not a sandbox.
- **Your tabs stay yours.** Agents cannot touch tabs outside their Spaces, and tabs you open in
  a Space are kept when it closes.

Chrome shows its "is debugging this browser" bar while agent tabs are attached, and sites can
detect CDP. Overtake does not try to hide automation.

### Prompt injection

An agent that reads web pages can be manipulated by them. A page can contain hidden text written to
make the agent do something you did not ask for, and in a Space the agent acts with your real
logins. This applies to every browser agent, and Overtake cannot fully prevent it. To limit the risk:

- Use the [isolated profile](#isolated-profile-optional) for untrusted or unknown sites, so the agent
  has no access to your accounts.
- Keep tasks narrow, and watch Spaces that touch accounts with money, email or admin rights. You can
  take over or stop at any moment.
- Do not give the agent credentials in the prompt. Let it hand off to you for sign-in instead.
- Review what the agent did before you confirm anything important, such as a purchase or a message.

To report a vulnerability, see [SECURITY.md](SECURITY.md).

## Development

```bash
npm run install:host -- --dev   # run the broker, extension (dist/extension) and MCP server from this checkout
npm run build          # build the extension into dist/extension
npm run typecheck
npm test               # unit tests
npm run test:e2e       # end-to-end tests in real Chrome with a throwaway profile
```

The end-to-end suite launches your installed Chrome with a temporary profile, loads the extension,
starts the real broker and drives it through the real MCP server. Your own profile is never
used. Human actions are simulated as trusted mouse and keyboard events.

The suite serves its test pages on local ports. If one is taken, for example by your own dev
server, or you run two copies of the suite at once, move them with these variables:

| Variable | Default | Used for |
|---|---|---|
| `E2E_SITE_PORT` | 8765 | The test site on 127.0.0.1 (also `npm run test-site`); its cross-site frames load from localhost on the same port |
| `E2E_FILES_PORT` | 8766 | The test site copy that `tests/e2e/files.test.ts` starts for itself |
| `E2E_ALT_PORT` | 8767 | A second origin on 127.0.0.1 for `tests/e2e/iframes.test.ts` |
| `E2E_ALT2_PORT` | 8768 | A third origin on 127.0.0.1 for `tests/e2e/iframes.test.ts` |
| `E2E_CHROME_START_MS` | 30000 | How long to wait for the test Chrome to open its DevTools endpoint |

```sh
E2E_ALT_PORT=8777 E2E_ALT2_PORT=8778 node --test tests/e2e/iframes.test.ts
```

### Project layout

| Path | Contents |
|---|---|
| `extension/` | MV3 extension: service worker, overlay, dock, Spaces overview, popup |
| `bridge/` | Native messaging broker |
| `mcp/` | MCP server and automation engine |
| `shared/` | Protocol types shared by all parts |
| `scripts/` | Build, install, doctor and isolated profile scripts |
| `demo/` | Fernway, a demo shop with bugs to reproduce |
| `tests/` | Unit and end-to-end tests |
| `bench/` | Benchmark harness and results |

## Linux (experimental)

Overtake works on Linux in an X11 session, under Xvfb, and in a Wayland session with GNOME's
compositor (mutter). How a Space window behaves differs:

- **X11:** every agent click or tap brings the Space window to the front and gives it keyboard
  focus, even when you are in another application, and restores the window if it was minimized.
  Typing, key presses, scrolling and mouse moves do not.
- **Wayland (GNOME):** agent clicks do not bring the window forward, because the compositor refuses
  activation requests from apps. `spaces_switch` can be refused too; it then returns
  `switched: false`. Other Wayland compositors (KDE, wlroots based) are untested.

On GNOME, mutter gives every new window the focus under its default
`focus-new-windows 'smart'`, and Chrome cannot open one in the background there. So while it opens
a Space window, Overtake switches that setting to `'strict'` for about a second and then puts your
value back (the GNOME focus guard, on Wayland only). A new Space then opens without taking the
focus. If you already use `'strict'`, nothing is changed. During that second the value to restore
is kept in `~/.overtake/run/focus-guard.json`, so if Overtake stops mid-way it is put back the next
time Chrome starts Overtake. An application you start yourself in that second does not get the
focus either. To turn the guard off, put `{"gnomeFocusGuard": false}` in
`~/.overtake/settings.json`; new Spaces then open in front, unless you set
`gsettings set org.gnome.desktop.wm.preferences focus-new-windows 'strict'` yourself, which applies
to every application. We tested the guard with headless mutter, not a full GNOME Shell desktop;
there mutter did not mark the new Space as needing attention, so no "is ready" notification is
expected.

So on GNOME Wayland a Space can stay beside your work. On X11, use Linux where nobody shares the
screen with the agent (a separate machine, a VM, Xvfb), or expect the Space window to come forward.

The X11 behaviour comes from Chrome, not from Overtake. Since mid-2026, Chrome on Linux and ChromeOS activates
the window when a mouse press or touch reaches its page
([`ContentsWebView::DidGetUserInteraction`](https://source.chromium.org/chromium/chromium/src/+/main:chrome/browser/ui/views/frame/contents_web_view.cc),
added by [a split view security fix](https://chromium.googlesource.com/chromium/src/+/ed05567436ea5cb1afaf32ee255fae6a58360709)).
It does this for input sent through the DevTools protocol too, so Playwright and Puppeteer in
headed mode are affected the same way. Chrome on macOS has no such code. On X11, Overtake
activates the window just before each press: otherwise the window manager reports the real mouse
pointer in the middle of the press and the click can be lost. On Wayland, Chrome makes the same
request and mutter refuses it; after two refusals Overtake stops asking.

We are reporting this to the Chromium project with a proposed fix. Chrome already exempts its own
built-in agent from this activation, and it marks every event sent through DevTools with
`kFromDebugger`, so the change is to skip those events as well:

```diff
 void ContentsWebView::DidGetUserInteraction(const blink::WebInputEvent& event) {
   ...
   if (actor::HaveActiveTaskForContents(web_contents())) {
     return;
   }
+
+  // Input injected through DevTools is not a user interaction with this window.
+  if (event.GetModifiers() & blink::WebInputEvent::kFromDebugger) {
+    return;
+  }
```

A Chromium build with this change should avoid the problem, but we have not built or tested one,
and we do not suggest it for daily use: a self-built browser does not update itself, so it must be
rebuilt for every security release; it does not share your Google Chrome profile and its saved
sign-ins. Chrome and Brave stable are the browsers covered by CI.

## Limitations

- The overlay and dock live inside the page, so they do not cover the omnibox, tab strip or
  DevTools. The toolbar icon and hotkeys always work as escape routes.
- `Profiler` and `HeapProfiler` are not available to extensions. Use `browser_trace` instead.
- Native HTML5 drags into or out of a cross-site iframe are cancelled with an error. Pointer-based
  drags there work.
- A cross-site iframe inside another cross-site iframe is not searched by selectors or followed
  by snapshots.
- Gestures sent with `browser_cdp` are kept short, so that none goes on after you take over: scrolls
  and pinches run at least as fast as needed to end in about 0.3 s, and a tap holds for 500 ms at most.
- Input permits are scoped to the destination document, including for cross-origin frames. If
  Chrome cannot identify or reach the document in time, the input step fails. Pointer input
  through iframes with 3D or perspective transforms is unsupported.
- While a Space window is covered and Chrome is not painting it, a frame nested inside a
  cross-site frame may have no size yet, so its elements count as hidden until the window paints
  (a screenshot makes it paint).
- Element screenshots inside a rotated or skewed iframe are cut to the iframe's bounding box, so
  they can include a little of the page around the iframe's corners.
- Commands to a tab run one at a time, so a frame that is busy running script delays the tab's
  next commands until it answers.
- Spaces restore released under human control. The original MCP server process can explicitly
  reclaim an eligible Space when it reconnects; a new process, even with the same agent name,
  needs a human assignment in the overview. A prior takeover, pause or stop also needs human
  assignment.
- A take-over or a pause holds for every agent, also after its own agent released the Space, was
  restarted or lost the connection. If that agent is gone, press Give back: the Space is then free
  for any agent to claim. Or assign an agent in the overview's details.
- A service worker restart or an extension reload also hands every Space back to you: the agent
  gets `NOT_OWNER` and must call `space_claim` again. Reports and recordings in progress end
  whenever the browser connection is lost, including on a service worker restart.
- After Chrome restarts, nothing reopens by itself. A Space comes back in a new window when its
  original MCP server process reconnects, or when you click **Restore** under Saved Spaces in
  the overview; **Forget** drops it. Saved Spaces are kept for 7 days. Chrome's own "Continue
  where you left off" may reopen the old windows as ordinary tabs of yours. Overtake never
  matches your tabs by URL or reuses ids from a previous run; after an extension reload while
  Chrome keeps running, it adopts a Space window only when the same window still holds the
  same tabs and pages.
- Only `http(s)` pages are restored; other pages, page history, form contents and inline
  `data:`/`blob:` pages come back as blank tabs. Saved URLs stay in extension storage on this
  machine, with token, password and key parameters in the query and fragment masked, so a page
  that needs them in its URL opens without them.
- Certificate errors cannot be bypassed from an extension. On an untrusted certificate (such as a
  local dev server) the agent gets `CERT_ERROR` and hands off; click **Advanced**, then **Proceed**
  once and Chrome remembers it for that site until it restarts. A trusted local certificate
  ([mkcert](https://github.com/FiloSottile/mkcert)) avoids the warning entirely.
- Chrome holds back all input to a tab while one of its own dialogs covers the page (an HTTP
  sign-in prompt, a warning that a submitted password appeared in a data breach). The agent then
  gets `INPUT_BLOCKED` instead of a click or a typed character that did nothing, and hands off so
  you close the dialog.
- While a page shows a JavaScript dialog (`alert`, `confirm`, `prompt`, "Leave site?"), it answers
  nothing else. The agent gets the dialog in the click's result, or `DIALOG_OPEN`, and answers it with
  `browser_dialog`. Input the dialog cut short is not finished afterwards. After Stop, or anything
  else that ends the debugger session, only you can answer a dialog that is still open. A dialog that was open
  before the agent's first command on the tab is not seen.
- Other extensions' in-page frames (for example password manager menus) are removed from agent
  Spaces, because Chrome refuses to debug tabs that contain them. Your other tabs are unaffected.
- macOS and Linux only; no Windows yet. The Linux targets are Debian 13 (arm64) and Ubuntu (x86_64)
  with Google Chrome stable on X11, Xvfb, or Wayland under GNOME's mutter. Brave stable is covered
  headful on Ubuntu x86_64 with Xvfb and openbox in full CI. Untested there: other Wayland
  compositors, Edge, Chromium, non-stable browser channels, the `*.manual.ts` scripts (some require
  macOS screen capture), and real desktop sign-in flows (keyring prompts, password manager
  integration). Window behaviour is tested with openbox on X11 and headless mutter on Wayland, not
  a full GNOME or KDE desktop. On Wayland, Space windows open where the compositor places them.
  How Space windows take focus on Linux is described in [Linux (experimental)](#linux-experimental).

## Contributing

Issues and pull requests are welcome. [CONTRIBUTING.md](CONTRIBUTING.md) says which tests to run
for a change (typecheck, unit tests, and the end-to-end files for the area you changed; CI runs
the full suite), the rules a change must keep, and how to write commits and pull requests.

## License

[MIT](LICENSE)

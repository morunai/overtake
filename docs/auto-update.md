# Auto-update

From 0.2.0, Overtake installs once and then keeps itself up to date from this repository's GitHub
releases. An update never installs while an agent controls a Space, never comes from an
unverified source, and can be turned off.

## Layout

`npm run install:host` builds the checkout as a release and installs it:

```
~/.overtake/
  versions/0.2.0/          broker.mjs, mcp/server.mjs (what agent clients start), mcp/server-main.mjs
                           (releases after 0.3.1, see "MCP server"), mcp/run-worker.mjs,
                           mcp/recording-player.html, bin/recover.mjs (releases after 0.3.0),
                           extension/, manifest.json
  versions/0.2.1/
  current -> versions/0.2.1     a relative symlink, switched atomically (a new link renamed over it)
  extension/               the folder Chrome loads unpacked: a stable path, contents replaced on
                           update; holds release.json, which tells the extension it runs from here
  bin/overtake-broker      native host launcher: runs bin/recover.mjs, then
                           exec node ~/.overtake/current/broker.mjs
  bin/recover.mjs          undoes a switch whose watchdog is gone (written by the installer, then
                           refreshed from each confirmed version, see "bin/recover.mjs" below)
  update.json              updater state: last check, failures, bad versions, a switch in
                           progress, the confirmed version; written with fsync
  settings.json            {"autoUpdate": false} turns updates off (on by default); the overview's
                           switch writes it
```

- Directories are 0700 and files 0600, like the rest of `~/.overtake`.
- Only what Overtake made is ever replaced or removed: `versions/` and each `versions/<v>` carry
  a `.overtake-managed` file, the extension folder carries `release.json`, and `current` must be
  a symlink. The installer refuses a home where any of them is something else (for example
  `--home` pointed at a checkout, whose `extension/` holds the sources), before it writes
  anything there.
- `.mcp.json` runs `node ~/.overtake/current/mcp/server.mjs` (with `OVERTAKE_HOME` when
  `--home` was given). The checkout is only needed to install the first time.
- The extension folder keeps its path across versions, and the manifest `key` keeps the
  extension id, so Chrome keeps the extension's settings, storage and permissions.
- After a confirmed update the previous version stays for rollback; older ones are removed.

`npm run install:host -- --dev` keeps the development layout: the broker bundled to
`~/.overtake/bin/broker.mjs`, the extension built into `dist/extension`, `.mcp.json` running
`mcp/server.ts` from the checkout. A broker that does not run from `versions/` never updates
itself. `--user-data-dir` (isolated mode, the e2e harness) always uses the development layout.

## Release artifacts

The release workflow, `.github/workflows/release.yml`, runs on a pushed tag `vX.Y.Z` that equals
the version in `package.json` (and `extension/manifest.json`, `shared/version.ts`; a unit test
keeps the three equal). It has four jobs, so that no npm code runs where anything can be signed
or published:

- **build** (`contents: read`): first checks that the tagged commit is an ancestor of `origin/main`
  (full checkout, fresh fetch of main, fails closed; an annotated tag is resolved to its commit),
  then `npm ci --ignore-scripts`, typecheck, unit tests,
  `node scripts/build-release.mjs --out dist/release` (writes `overtake-X.Y.Z.tar.gz`,
  reproducible on one machine: fixed order and mtime, paths relative to the checkout), and
  uploads the tarball as a workflow artifact.
- **attest** (`id-token: write`, `attestations: write`): attests the tarball with
  `actions/attest-build-provenance` (pinned by SHA; a SLSA build provenance statement signed
  keylessly through Sigstore: a Fulcio certificate for the workflow run, an entry in the Rekor
  transparency log, no signing key anywhere) and saves the Sigstore bundle as
  `overtake-X.Y.Z.tar.gz.sigstore.json`. No checkout, no Node, no npm.
- **verify** (`contents: read`): checks both with `node scripts/verify-release.mjs` exactly as the
  updater will (runtime dependencies only, from the lockfile, `--omit=dev --ignore-scripts`), then
  `node scripts/smoke-release.mjs` unpacks the tarball, starts its MCP server through the launcher
  (nothing rolls a release back when only that is broken), registers its `broker.mjs` as the native
  host of a throwaway profile, loads its extension in headless Chrome and waits until the
  extension's service worker has started and reported ready to that broker. A release whose
  extension or MCP server cannot start is never published.
- **publish** (`contents: write`): creates the release with both files (`gh release create`).
  No checkout, no npm.

`setup-node` runs with `package-manager-cache: false`: a release uses no dependency cache.

### Asset names

| Asset | Content |
|---|---|
| `overtake-X.Y.Z.tar.gz` | gzipped ustar archive, described below |
| `overtake-X.Y.Z.tar.gz.sigstore.json` | the Sigstore bundle (JSON, one object) of the build provenance attestation whose subject is the tarball |

A release without both assets is not offered to the updater. Prereleases and drafts are never
offered (the updater reads `releases/latest` and also checks `prerelease` and `draft`).

### Tarball

Paths are relative, with no top-level folder; only regular files and directories:

```
manifest.json
broker.mjs
mcp/server.mjs                   (the launcher; the server itself in releases up to 0.3.1)
mcp/server-main.mjs              (releases after 0.3.1: required when the manifest has `session`)
mcp/run-worker.mjs
mcp/recording-player.html
bin/recover.mjs                  (releases after 0.3.0; not required by the updater)
extension/manifest.json
extension/background.js ... (the built extension, with source maps)
```

### manifest.json

```json
{
 "name": "overtake",
 "version": "0.2.0",
 "protocol": { "min": 1, "max": 1 },
 "session": { "min": "0.0.0" },
 "files": {
  "broker.mjs": "<sha256 hex>",
  "extension/manifest.json": "<sha256 hex>",
  "mcp/server.mjs": "<sha256 hex>"
 }
}
```

- `version` must equal the release tag without the `v`.
- `protocol` is the range of wire protocols (`shared/protocol.ts`) the release's broker accepts.
- `session.min` (releases after 0.3.1): agent sessions that started with an older MCP server need a
  new session for this release, see [MCP server](#mcp-server). Not newer than `version`.
- `files` lists every other file in the tarball with its SHA-256. A listed file that is missing,
  a file that does not match its hash, and a file that is not listed all reject the release.
- `broker.mjs`, `mcp/server.mjs`, `mcp/run-worker.mjs` and `extension/manifest.json` are required,
  and `extension/manifest.json` must carry the same version. A manifest with `session` is one of a
  release with the launcher, which also requires `mcp/server-main.mjs`.

## Update flow (bridge/updater.ts)

The updater checks and switches only in the broker that owns the socket, only when it runs from
`versions/`, only on a Node that sigstore-js supports (22.22.2, 24.15.0, 26 or later; otherwise
updates are off, with a warning above the Spaces in the overview, and doctor says why; the
installer stops on a Node outside `engines` in `package.json`, before it changes anything), and only after the extension reports that
it was loaded from `~/.overtake/extension` (it finds `release.json` in its own folder). An
extension loaded from `dist/extension` would not pick an update up, so in that case nothing is
checked. Every installed broker, socket or not, confirms a switch to its own version.

1. **Check**, at most once a day: the updater looks 30 s after the broker starts and then every
   minute, and checks when the last check is a day old (or there was none). `GET https://api.github.com/repos/morunai/overtake/releases/latest` with
   `User-Agent: overtake-updater` and `Accept`, nothing else: no token, no cookies, nothing about
   the user. A release is offered if its tag is `vX.Y.Z`, it is newer than the running version
   and not older than the highest release this install has seen (so GitHub's "latest" moving
   back cannot roll installs back), not a prerelease or draft, not marked bad, carries both
   assets, and was published at least `RELEASE_COOLDOWN_MS` (6 hours) ago, so a bad release can
   be pulled before it reaches every install. A release still in its cool-down is looked at
   again when the cool-down ends.
2. **Download** both assets from `https://github.com/morunai/overtake/releases/download/vX.Y.Z/`
   into memory (nothing is written to disk before verification). Every request,
   including each redirect, must be `https` to one of `api.github.com`, `github.com`,
   `objects.githubusercontent.com` or `release-assets.githubusercontent.com`, with no port or
   credentials in the URL; at most 5 redirects; size limits of 512 KB (API), 256 KB (bundle) and
   8 MB (tarball; 0.2.0's is 0.6 MB), and 32 MB unpacked (0.2.0: 2.4 MB); a timeout on each
   request. The archive is inflated on Node's thread pool, not on the broker's event loop.
3. **Verify** in memory, before anything is written (`bridge/update-verify.ts`):
   - the bundle is a valid Sigstore bundle whose signature, certificate chain (to the Fulcio CA
     in the pinned trust root), embedded SCT, transparency log entry (inclusion promise and
     proof) and timestamp all verify, with `@sigstore/verify` (sigstore-js);
   - the certificate was issued to exactly `https://github.com/morunai/overtake/.github/workflows/release.yml@refs/tags/vX.Y.Z`
     (compared literally: `@sigstore/verify` matches a SAN as a pattern, so it gets an escaped,
     anchored one and the SAN is compared again as a string) by the issuer `https://token.actions.githubusercontent.com`, and its Fulcio extensions name
     the source repository `https://github.com/morunai/overtake`, the ref `refs/tags/vX.Y.Z`, the
     repository id `1467542766` and the owner id `69038704` (so a repository deleted and
     re-created under the same name does not match), and a GitHub-hosted runner;
   - the signed in-toto statement is SLSA provenance v1 and names `overtake-X.Y.Z.tar.gz` with the
     tarball's SHA-256;
   - the archive holds only plain files with safe relative paths, and its manifest matches the
     files and the tag's version.
   Any failure: the downloads are dropped, the reason is logged and shown in the overview
   ("Update failed verification: ..."), and the current version keeps running. A failure is not
   remembered as bad (it can be a network problem); the next check is a day later.
4. **Unpack**, under the update lock and only while this broker's version is still the active
   one: an install by hand meanwhile wins, and the active version's folder is never replaced.
   The files go to a temporary folder in `versions/`, renamed to `versions/X.Y.Z` when complete.
5. **Wait** until no Space is held by an agent (in control or paused, or with the human during a
   hand-off or take-over) and no command is in flight, re-checking every minute without a
   deadline. The broker counts its commands in flight; the extension answers the Space question
   from its own state.
6. **Switch**, under the update lock (`run/update.lock`, which the installer takes too): the
   updater re-reads `update.json` and `current` from disk. If the active install is no longer
   the running broker's version (someone installed by hand meanwhile), the pending update is
   dropped: there is never a switch from a version that is not active, to the same version, or
   below the active one. Then it asks the extension to **prepare**: the extension agrees only if
   no Space is held by an agent and it has just saved its Space checkpoint, and from then on it
   hands no Space to an agent until the switch ends (or 30 s pass). Nothing on disk changes
   unless it agrees. A refusal backs off: 5 minutes, then 30 minutes, then until the next daily
   check. In the same turn as the agreement the broker stops taking agent requests (they get
   "Overtake is installing an update and restarts in a few seconds"). The switch record is
   written to `update.json` with fsync (a failed write stops the switch), the rollback watchdog
   is started and must report that it runs and has read the record (else the switch stops).
   Only then is the extension folder replaced (a fresh copy renamed into place) and `current`
   moved, and the extension asked to reload (`chrome.runtime.reload()`). The extension checks
   again and declines if a Space is held or its checkpoint cannot be saved; the broker then puts
   its own version back at once and keeps the update pending. Every way out of a switch after
   the extension agreed lifts its reservation. The reload ends the old broker; the reloaded
   extension starts the new one through the native host. If the switch fails, the previous
   version is put back at once; if that fails too, the switch record stays so the watchdog
   restores it.
7. **Confirm or roll back**: the new broker marks the update applied when the extension of the
   same version connects. When it starts it writes `run/started-<version>`, and if the old
   broker still holds the socket right after a switch it waits up to 5 s for it. The watchdog is
   a detached process running the previous version's `broker.mjs --update-watchdog`; it counts
   60 s from the switch, or from the new broker's start if that is later (at most 180 s from the
   switch). A state file it cannot read means "keep waiting", never "confirmed". If nothing
   confirms, it switches the extension folder and `current` back and counts a failure; a
   version that fails twice is marked bad and never offered again, so one slow start does not
   lose a good release. A failed restore or state write is retried with a growing delay; if it
   still fails, the watchdog exits with an error and the launcher's `bin/recover.mjs` runs it
   again at the next broker start. That script also covers a watchdog that died (a crash, the
   machine asleep): before every start it rolls back a switch whose record is over 200 s old and
   still unconfirmed. The watchdog handles SIGTERM and SIGHUP itself: it exits, but only between
   event-loop turns, and a switch (both renames) runs within one turn, so neither that script's
   time limit nor a signal to its process group stops it between the two renames of a switch.
   A rollback stopped this way is redone at the next start. If a crash does fall between them (no `extension/`, only its copies
   `extension.tmp-*`), the recovery script and every broker start put back the copy that matches
   `current` (or else the newest), taking only a copy whose extension files all match that
   version's manifest, and pruning keeps those copies while `extension/` is missing. (A
   release that carries `bin/recover.mjs` refreshes the installed script once it is confirmed,
   see below; an install that began on 0.2.0 keeps 0.2.0's script, which does not put back
   `extension/`, until it has updated to such a release. See [Known limits](#known-limits).) The broker that meets an extension of the other version after a rollback
   asks it to reload, once no agent holds a Space; a rolled-back broker that is still connected
   notices at its next scheduled round. A declined reload is asked again; one without effect
   after two minutes, at most three times. A version that a live MCP server runs from is kept on
   disk until the server exits.
8. **After the reload** the worker adopts the open Space windows (released, as after any
   extension reload) and runs the overlay content script again in every frame of their tabs:
   Chrome cuts the old content scripts off and injects the new ones into new documents only, so
   without this the pages that stayed open would have no shield, no dock and no input
   acknowledgements until they navigate. This applies to a reload by hand as well. If the extension itself cannot start, Chrome loads the
   restored folder at its next start.

### bin/recover.mjs

`bin/recover.mjs` is the one file of `~/.overtake/bin/` that updates refresh; the launcher
(`bin/overtake-broker`) is not touched, because it holds this install's own paths (the node
binary, the home, the log). Releases carry the script as `bin/recover.mjs` (listed in
`manifest.json`, so 0.2.0 and 0.3.0 updaters, which accept any listed safe path and do not
require it, unpack such a release as before; it is not a required file, so a release without
it is still valid).

- When: in the broker that runs the active version, under the update lock, when its extension
  has connected and the version is confirmed: its switch record is `applied` (or there is none).
  A version still on trial (`switched`), one that was rolled back or superseded, a broker that is
  not the `current` version, and a development install (launcher not pointing at
  `current/broker.mjs`) never touch `bin/`.
- What: the script is read from the version folder (no symlink followed), checked against the
  version's manifest, and written to a temporary file in `bin/` (created exclusively, owner-only
  0600, fsynced), renamed over the old one, and the folder fsynced. Identical content is not
  rewritten. A link or a non-file at the destination, a `bin/` that is not a plain folder of the
  user, or any error before the rename is logged ("could not refresh bin/recover.mjs; the old one
  stays") and changes nothing; the old script keeps working. The source is limited to 256 KB and
  opened without blocking, every byte is written (short writes are completed), the temporary
  file is hashed against the manifest before the rename, and a corrupt or unreadable
  `update.json` counts as not confirmed. If only the final sync of `bin/` fails, the new script
  is already in place and the log says so. A crash leaves the old or the new file, plus at
  most a `recover.mjs.tmp-*`, which the next refresh that writes the script removes.
- Old script with a new version: works as before (it needs no new feature), but lacks later
  fixes until the new version is confirmed.
- New script with an old version: the script depends only on things that exist since 0.2.0 (the
  `switch` record in `update.json`, `versions/<v>/broker.mjs --update-watchdog`, the manifest's
  extension file list), so a rollback to an older version, or a new script left by a version that
  was later rolled back, still runs. Because only confirmed versions write it, a version that
  fails to start never leaves its script behind. A change to the script must keep these
  dependencies, which a unit test checks against a state written the old way.

The version in the overview's header opens the details at the updates. It also says when updates
are off, a release waits to be installed by hand, or the last update failed. The details show the version and one line about updates: up to date
and when it last checked, an update waiting for agents to finish, "updated to X (from Y). What's
new" with a link to the release, or why the last update failed or was rolled back.

## MCP server

Agent clients start the MCP server once and keep it for the whole session. What they start,
`current/mcp/server.mjs`, is a small launcher (`mcp/launcher.ts`); the server itself,
`mcp/server-main.mjs` of a version folder, runs behind it as a child process, and the launcher
passes the messages through. After an update the launcher moves the session to the new server, so
nobody has to reconnect or restart anything. The file kept its name so that every existing
registration gets the launcher with the update that brings it.

### When a session moves

Before each tool call (`tools/call`) the launcher reads `update.json` and `current`:

1. **An update is being installed** (the update lock is held by a live process, or a switch waits
   for its confirmation): the call is held, until 30 s after it arrived at most. It has not been
   sent anywhere, so it simply goes on afterwards. After 30 s it goes to the server in use. Calls
   that wait together wait at the same time, not one after the other.
2. **A newer version is active and confirmed**: if the agent has nothing going on, the session
   moves first, then the call runs. Confirmed means that `confirmed` in `update.json` names the
   version `current` points at. The broker writes it when the extension of the same version has
   connected to it while it was the active version: at the end of an update's trial, or after an
   install by hand. An install by hand under the number of the confirmed version takes the
   confirmation back first, since its files can be others. A version on trial, one that was rolled
   back or marked bad, and any version while the state file is missing or unreadable are never
   used. A session that starts during a trial runs the version before it.
3. Otherwise the call goes to the server in use.

"Nothing going on" is the server's own answer to a private request, `overtake/idle`. It says no
while

- a tool call or a `browser_run` script runs, also one the client has given up on;
- a recording runs, or a report has something that was not exported yet;
- the agent owns a Space, whoever controls it (paused, handed off, taken over). The extension is
  asked each time. While the person has control of it, the agent is not told of the update: advice to
  release, close or reconnect would be wrong then. It is told on a later call;
- the agent held a Space when the browser connection was lost, and the extension still keeps it, open
  or saved, for this process alone: a new server could not claim it. `spaces.list` answers with the
  ids of these Spaces (`reclaimable`), so one that the person forgot or closed meanwhile no longer
  counts. With an extension that does not send them, the Space counts until this process sees it
  closed or with an owner.

No answer, an error, or a server that does not know the request counts as no, and the session
stays where it is. Two cases are clear without asking the extension: a server that was never sent
a tool call, and one that the broker refuses for its protocol (it has no Space and gets none).

### How it moves

1. The new server is started and gets the client's own `initialize` again, asking for the MCP
   protocol version that was agreed with the client. It must answer with its own version and that
   protocol version. A server connects to the broker only for its first tool call, so it does not
   at this point.
2. The old server is asked again, then ended: its input closes, and a signal follows if that is not
   enough. The next step waits until the process is gone.
3. The client gets `notifications/tools/list_changed`, and the call goes to the new server. That
   server is a new agent to the broker and the extension, with its own key and secret.

A message is written to a server once. A call that was sent on is never repeated: if the server
ends in the middle of it, the launcher ends too, and the client sees what it saw without a
launcher.

The client keeps what it learned from the first server's `initialize`: the instructions and the
capabilities of the old version, until a reconnect.

What a move drops is what the old server had in memory: `@refs`, captured requests, console and
events, emulation and interception settings, all of tabs the agent no longer holds, and reports
that were already exported. Finished recordings are on disk and can still be exported.

### When it does not move

- **The new server does not start**, not as the expected version, or does not speak the MCP protocol
  version of the session: the old one was not touched and stays in use. The agent is told once, with
  how to reconnect, and that version is not tried again in this session.
- **The release asks for a new session.** The person approved the tools as they were. A release that
  gives agents sensitive new abilities sets `MIN_SESSION_VERSION` (`shared/version.ts`) to its own
  version; it goes into the manifest as `session.min` and stays there in later releases. A session
  that started with an older server stays on it and tells the agent once how to reconnect.
- **Something is going on**: the agent is told once what, and the session moves on a later call.

The broker decides which protocols it speaks. The launcher never talks to it and cannot change
that:

- The broker accepts its own protocol and the one before it (`protocolSupported` in
  `shared/protocol.ts`). The release's `manifest.json` carries `protocol.min`, which the installed
  broker honours: a release can drop the previous protocol (say, for a security fix) by raising it.
- A refused server fails at once with a message that names both ways out: restart the agent session,
  or only reconnect the MCP server (in Claude Code: `/mcp`, then reconnect `overtake`). Behind the
  launcher that is seen only while a report is still open: export it, and the next call moves.

### The launcher itself

- A running launcher cannot be updated. It is one file without dependencies, holds no secret, and
  loads nothing after its start, so its version folder may be removed. It passes its version to the
  server as `OVERTAKE_LAUNCHER`. A release that needs a newer launcher raises `MIN_SESSION_VERSION`.
- A version folder without its server is damaged. The launcher then ends with an error that says to
  install again; it does not start another version in its place, and it refuses to run behind another
  launcher.
- When the client goes away (its end of the pipe closes, SIGINT, SIGTERM, SIGHUP), the launcher ends
  its servers and then itself. If it is killed, the server ends because its input closes.
- Each server marks its version in `run/mcp-<pid>.version`, and pruning keeps every version a live
  server runs from: `browser_run` and recording export load files from that folder. Marks of exited
  processes are removed.
- A development install (`--dev`) starts `mcp/server.ts` directly. So can a client, with
  `mcp/server-main.mjs`. Such a server works as before the launcher: when it sees a newer broker it
  says so once in a tool result, and it changes only with a reconnect.

### Sessions from before the launcher

A session that runs when the first release with the launcher is installed has no launcher and needs
one last reconnect. 0.3.0 had already needed one: it speaks protocol 2 and accepts only 2, because
a 0.2.0 server has neither the `browser_run` sandbox nor the host path rules of 0.3.0.

### Clients and the tool list

The launcher tells the client that the tool list changed; whether the client reads it again is up to
the client. Claude Code documents that it does, in interactive and `-p` sessions. There are user
reports that Cursor does not. A client that keeps the old list still gets the new server: known
tools work with its behaviour and checks, and new tools show up after a reconnect.

## The person stays in control

- The details in the Spaces overview (the agents button) have a switch, **Install updates
  automatically**, and a **Check for updates** button. The switch writes `autoUpdate` in
  `~/.overtake/settings.json`; `{"autoUpdate": false}` can also be set there by hand.
- With updates off, no request is made until the user presses the button. A check then only asks
  GitHub for the latest release and shows its version, with a link to what is new; **Install**
  downloads that version, with the same verification, cool-down, wait for agents and rollback as an
  automatic update. An update that was already downloaded when the switch was turned off stays
  uninstalled until the user presses **Install** or turns updates on. Security fixes do not install
  by themselves while updates are off.
- A `settings.json` that is there but cannot be read (a slip in a hand edit) counts as off.
- With updates on, the button checks at once instead of at the next daily check.
- Only the overview page can ask for any of this. No agent tool or broker operation reaches it, and
  agents cannot drive the extension's own pages. (An agent that may write files or run
  commands on the computer can change `settings.json` like any other file.)
- Updating by hand is `git pull && npm install && npm run install:host`.
- `npm run doctor` names the installed release, and says so when the extension or broker runs
  another version. It tells the layouts apart by what the launcher starts, not by `current`
  (which remains after a switch to `--dev`).
- `node scripts/verify-release.mjs X.Y.Z <tarball> <bundle>` checks a release by hand, offline.

## Security notes

- No new listener and no new inbound path. The broker makes one HTTPS request a day to the
  GitHub API (with updates off, only when the user asks), plus two downloads when there is a release, all to GitHub hosts.
- The Sigstore trust root (`bridge/sigstore-trusted-root.json`, the public-good instance, taken
  from Sigstore's TUF repository) is pinned in the broker and changes only with a release. The
  broker never fetches trust material.
- Nothing is unpacked or run before verification. Verified files are written owner-only; an
  unpacked version is checked against its manifest again just before the switch.
- An attacker who controls the network cannot install code: the attestation ties the tarball to
  this repository's release workflow on a release tag. An attacker who can push a `v*` tag to
  this repository, or change `release.yml` on such a tag, can ship an update: the same trust as
  `git pull` today. Protect `v*` tags and the default branch, and keep `release.yml` pinned by SHA.
- The updater, the watchdog, a new broker and the installer take a short lock
  (`run/update.lock`, a folder holding its owner's pid and a random nonce). It is created whole
  (the owner file is written into a temporary folder that is then renamed into place), taken
  over only when its holder process is gone or it is older than 10 minutes, and both a takeover
  and a release rename it to `update.lock.stale-<holder nonce>` (dated at that rename and
  removed 10 minutes later), so a waiter that judged a holder stale fails its rename instead of
  taking the next holder's lock. A waiter gives up after about 40 s. Holders keep the lock for
  seconds; the 10-minute limit is there for a pid that was reused, and the one case it does not
  cover is a holder stopped for longer than that in the middle of its work. (0.2.0's own lock code takes over a lock older than 30 s; an update from 0.2.0 still
  meets it once, in its watchdog.) The lock exists so a confirmation and a rollback, or a manual install and a switch, cannot
  both happen. A manual install also marks a switch in progress as superseded, so its watchdog
  stands down instead of undoing the install. Each reads the state from disk under the lock; a broker never writes back an
  older copy (for example after a rollback by the watchdog, which it then reports to the
  extension).
- Scheduled updater work catches and logs its own errors: it cannot take the broker down.

## Trust root

`bridge/sigstore-trusted-root.json` is Sigstore's public-good trust root (Fulcio CAs, Rekor and
CT log keys, the timestamp authority), as `gh attestation trusted-root` prints it (first line),
which takes it from Sigstore's TUF repository and checks it there. It ships with each release.

When Sigstore rotates a key (a new Rekor log shard, a new CT log, a Fulcio intermediate),
releases signed under the new key verify only on installs whose trust root has it. So:

1. Before tagging a release, refresh the file: `gh attestation trusted-root | head -n 1`, pretty
   printed, and commit it if it changed. `npm test` checks a recorded real attestation against it.
2. A release that adds a new key is verified by older installs with their old root: it must
   still be signed under a key they know. If Sigstore has retired the old keys, installs that are
   more than one rotation behind cannot verify new releases: they keep running, the overview and
   `npm run doctor` show "Update failed verification", and doctor says to update by hand
   (`git pull && npm install && npm run install:host`).

## Known limits

- An update reloads the extension: Space windows are adopted and released, as after any
  extension reload. Updates wait for no agent to hold a Space, so this does not interrupt work.
- A tool call that reaches the broker in the instant it stops taking requests for a switch (the
  launcher looked just before the update lock was taken) is refused with "Overtake is installing an
  update"; it had no effect and can be made again.
- A session that starts during a trial uses the launcher of the version on trial (the client starts
  `current`), with the server of the version before it.
- The confirmation covers the broker and the extension. A server that starts but then fails is not
  noticed; the release smoke test and a reconnect after a fixed release are what is left.
- A client that uses an MCP revision without `initialize` is passed through, but its session does not
  move by itself.
- Follow-up: a notice in MCP tool results when verification keeps failing (doctor and the
  overview already show it).
- If Chrome starts while a crash has left `extension/` missing (before any broker or recovery
  script ran), Chrome cannot load the extension and so starts no broker. On an install made
  with 0.3.0 or later, running `node ~/.overtake/bin/recover.mjs` and reloading Overtake in
  `chrome://extensions` repairs it. `bin/recover.mjs` is written by the installer and, from the
  first release after 0.3.0, refreshed by each confirmed update (see "bin/recover.mjs" above), so
  an install that began on 0.2.0 and has not yet updated to such a release still has 0.2.0's
  script, which cannot put `extension/` back. For those installs the repair is
  `npm run install:host` from a checkout (`git pull && npm install && npm run install:host`),
  then reloading Overtake in `chrome://extensions`; that also installs the current
  `bin/recover.mjs`.

## Migration from 0.1.x

0.1.x ran the extension from `<checkout>/dist/extension` and the MCP server from
`<checkout>/mcp/server.ts`. One manual update moves an install to the new layout:

```bash
git pull && npm install && npm run install:host
```

`install.mjs` creates `versions/0.2.0`, `current` and `extension/`, points the launcher at
`current/broker.mjs`, removes the old `bin/broker.mjs`, rewrites `.mcp.json`, and prints the
one-time step: in `chrome://extensions`, **Load unpacked** and select `~/.overtake/extension`
(Chrome needs the new path once; the extension id stays the same). MCP servers registered with
`claude mcp add` need the new path, `~/.overtake/current/mcp/server.mjs`. From then on updates
are automatic.

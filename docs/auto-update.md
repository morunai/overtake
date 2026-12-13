# Auto-update

From 0.2.0, Overtake installs once and then keeps itself up to date from this repository's GitHub
releases. An update never installs while an agent controls a Space, never comes from an
unverified source, and can be turned off.

## Layout

`npm run install:host` builds the checkout as a release and installs it:

```
~/.overtake/
  versions/0.2.0/          broker.mjs, mcp/server.mjs, mcp/run-worker.mjs,
                           mcp/recording-player.html, extension/, manifest.json
  versions/0.2.1/
  current -> versions/0.2.1     a relative symlink, switched atomically (a new link renamed over it)
  extension/               the folder Chrome loads unpacked: a stable path, contents replaced on
                           update; holds release.json, which tells the extension it runs from here
  bin/overtake-broker      native host launcher: exec node ~/.overtake/current/broker.mjs
  update.json              updater state: last check, bad versions, a switch in progress
  settings.json            {"autoUpdate": false} turns updates off (on by default)
  staging/                 downloads during a check; removed after every check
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
keeps the three equal). It runs typecheck and unit tests, then:

1. `node scripts/build-release.mjs --out dist/release` writes `overtake-X.Y.Z.tar.gz`. The build
   is reproducible on one machine (fixed order and mtime, paths relative to the checkout).
2. `actions/attest-build-provenance` (pinned by SHA) attests that file: a SLSA build provenance
   statement, signed keylessly through Sigstore (Fulcio certificate for the workflow run, entry
   in the Rekor transparency log). No signing key exists anywhere.
3. The attestation's Sigstore bundle is saved as `overtake-X.Y.Z.tar.gz.sigstore.json`.
4. `node scripts/verify-release.mjs X.Y.Z <tarball> <bundle>` checks both exactly as the updater
   will, before anything is published.
5. `gh release create vX.Y.Z` publishes the release with both files as assets.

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
mcp/server.mjs
mcp/run-worker.mjs
mcp/recording-player.html
extension/manifest.json
extension/background.js ... (the built extension, with source maps)
```

### manifest.json

```json
{
 "name": "overtake",
 "version": "0.2.0",
 "protocol": { "min": 1, "max": 1 },
 "files": {
  "broker.mjs": "<sha256 hex>",
  "extension/manifest.json": "<sha256 hex>",
  "mcp/server.mjs": "<sha256 hex>"
 }
}
```

- `version` must equal the release tag without the `v`.
- `protocol` is the range of wire protocols (`shared/protocol.ts`) the release's broker accepts.
- `files` lists every other file in the tarball with its SHA-256. A listed file that is missing,
  a file that does not match its hash, and a file that is not listed all reject the release.
- `broker.mjs`, `mcp/server.mjs`, `mcp/run-worker.mjs` and `extension/manifest.json` are required,
  and `extension/manifest.json` must carry the same version.

## Update flow (bridge/updater.ts)

The updater runs in the broker that owns the socket, only when it runs from `versions/` and only
after the extension reports that it was loaded from `~/.overtake/extension` (it finds
`release.json` in its own folder). An extension loaded from `dist/extension` would not pick an
update up, so in that case nothing is checked.

1. **Check**, at most once a day: the updater looks 30 s after the broker starts and then every
   minute, and checks when the last check is a day old (or there was none). `GET https://api.github.com/repos/morunai/overtake/releases/latest` with
   `User-Agent: overtake-updater` and `Accept`, nothing else: no token, no cookies, nothing about
   the user. A release is offered if its tag is `vX.Y.Z`, it is newer than the running version,
   not a prerelease or draft, not marked bad, and it carries both assets.
2. **Download** both assets from `https://github.com/morunai/overtake/releases/download/vX.Y.Z/`
   into `~/.overtake/staging/` (data only, never unpacked or run from there). Every request,
   including each redirect, must be `https` to one of `api.github.com`, `github.com`,
   `objects.githubusercontent.com` or `release-assets.githubusercontent.com`, with no port or
   credentials in the URL; at most 5 redirects; size limits of 2 MB (API), 1 MB (bundle) and
   64 MB (tarball); a timeout on each request.
3. **Verify** in memory, before anything is written outside staging (`bridge/update-verify.ts`):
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
   Any failure: the downloads are deleted, the reason is logged and shown in the overview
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
   below the active one. It asks the extension about idle again (the lock may have taken a
   while), this time reserving it: until the switch ends (or 30 s pass) the overview cannot hand
   a Space to an agent. In the same turn the broker stops taking agent requests (they get "Overtake is
   installing an update and restarts in a few seconds"). The switch record is written to
   `update.json` (a failed write stops the switch), the rollback watchdog is started and must
   report that it runs and has read the record (else the switch stops). Only then is the
   extension folder replaced (a fresh copy renamed into place) and `current` moved, and the
   extension asked to reload (`chrome.runtime.reload()`). The extension reloads only if no Space
   is held by an agent and a fresh Space checkpoint was saved; otherwise it answers why, and the
   broker puts its own version back at once and keeps the update pending.
   The reload ends the old broker; the reloaded extension starts the new one through the native
   host. If the switch fails, the previous version is put back at once; if that fails too, the
   switch record stays so the watchdog restores it.
7. **Confirm or roll back**: the new broker marks the update applied when the extension of the
   same version connects. The watchdog is a detached process running the previous version's
   `broker.mjs --update-watchdog`; if nothing confirms within 60 s, it switches the extension
   folder and `current` back, marks the version bad (never offered again) and removes it. The
   next broker to meet an extension of the other version asks it to reload once more, so both
   end up on the restored version; a rolled-back broker that is still connected notices at its
   next scheduled round and asks for that reload itself. A version that a live MCP server runs
   from is kept on disk until the server exits.
8. **After the reload** the worker adopts the open Space windows (released, as after any
   extension reload) and runs the overlay content script again in every frame of their tabs:
   Chrome cuts the old content scripts off and injects the new ones into new documents only, so
   without this the pages that stayed open would have no shield, no dock and no input
   acknowledgements until they navigate. This applies to a reload by hand as well. If the extension itself cannot start, Chrome loads the
   restored folder at its next start.

The overview's details panel (Bridge) shows the version and one line about updates: up to date
and when it last checked, an update waiting for agents to finish, "updated to X (from Y). What's
new" with a link to the release, or why the last update failed or was rolled back.

## MCP server

A running MCP server keeps the code it started with: agent clients do not restart servers on
their own. So:

- The broker accepts its own protocol and the one before it (`protocolSupported` in
  `shared/protocol.ts`), so a server from the previous release keeps working after an update.
  A client with any other protocol is refused with a message that asks for an agent restart.
- The broker's welcome carries its version. When an MCP server sees a broker newer than itself,
  it adds one line to its next tool result: "Overtake was updated to X; restart this agent
  session to use the new tools." It never stops working on its own.
- `browser_run` and recording export load files from the server's own version folder, so a
  server running from an installed release marks its version in `run/mcp-<pid>.version`, and
  pruning keeps every version a live server runs from (marks of exited processes are removed).

## The person stays in control

- `{"autoUpdate": false}` in `~/.overtake/settings.json` turns updates off: no request is made.
  Updating by hand is `git pull && npm install && npm run install:host`.
- `npm run doctor` names the installed release, and says so when the extension or broker runs
  another version. It tells the layouts apart by what the launcher starts, not by `current`
  (which remains after a switch to `--dev`).
- `node scripts/verify-release.mjs X.Y.Z <tarball> <bundle>` checks a release by hand, offline.

## Security notes

- No new listener and no new inbound path. The broker makes one HTTPS request a day to the
  GitHub API, plus two downloads when there is a release, all to GitHub hosts.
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
  (`run/update.lock`) so a confirmation and a rollback, or a manual install and a switch, cannot
  both happen. A manual install also marks a switch in progress as superseded, so its watchdog
  stands down instead of undoing the install. Each reads the state from disk under the lock; a broker never writes back an
  older copy (for example after a rollback by the watchdog, which it then reports to the
  extension).
- Scheduled updater work catches and logs its own errors: it cannot take the broker down.

## Known limits

- When Sigstore rotates a key in its trust root (a new Rekor log shard, a new CT log or Fulcio
  intermediate), releases signed with the new key verify only on installs that already carry a
  trust root with it. Installs that are more than one rotation behind stop updating (they keep
  running and report "Update failed verification") until updated by hand. Each release should
  ship the current trust root: refresh it with `gh attestation trusted-root` (first line) before
  tagging.
- An update reloads the extension: Space windows are adopted and released, as after any
  extension reload. Updates wait for no agent to hold a Space, so this does not interrupt work.
- The 60 s window assumes Chrome reconnects to the native host promptly after a reload.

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

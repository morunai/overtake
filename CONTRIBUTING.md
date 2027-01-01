# Contributing

## Testing a change

Each change is proven by its own tests, run locally. The full end-to-end suite catches
regressions elsewhere, and CI runs it on every pull request.

1. Always: `npm run typecheck` and `npm test` (unit tests, under a minute).
2. Build, then run only the end-to-end files for the area you changed, plus any new ones:

   ```
   npm run build
   node --test tests/e2e/<file>.test.ts
   ```

   | You changed | Run |
   |---|---|
   | Input, the input gate, clicks, typing, drags, control (pause, take over, resume) | `acceptance.test.ts`, `navigate-input.test.ts`, `human-input-race.test.ts`, `rewritten-document.test.ts`, `type-focus.test.ts` for typing, `human-hold.test.ts` for control |
   | Selectors, waits, snapshots, iframes, shadow roots | `iframes.test.ts`, `results.test.ts` |
   | Raw CDP policy and site scope | `cdp-scope.test.ts`, `isolation.test.ts` |
   | Uploads, downloads, popups | `files.test.ts`, `download-save.test.ts` |
   | Side panel, reports, recordings | `panel.test.ts`, `report.test.ts`, `record.test.ts`, `record-start-restart.test.ts` |
   | Overview, dock, the on-page overlay | `overview.test.ts`, `dock-persistence.test.ts`, `agent-field.test.ts` |
   | Space restore after a restart | `restore-spaces.test.ts` |
   | Broker, protocol, native host | `tests/unit/broker.test.ts`, then any end-to-end file above |
   | Auto-update, install layout, release build | `tests/unit/updater.test.ts`, `update-verify.test.ts`, `update-reload.test.ts`, `tar.test.ts`, `install-release.test.ts`, `install.test.ts`, `broker-bundle.test.ts`, `build.test.ts`, `update-lock.test.ts`, `prepare.test.ts`, `release-workflow.test.ts`, then `restore-spaces.test.ts`, `release-smoke.test.ts` |
   | MCP launcher, what a session does after an update | `tests/unit/launcher.test.ts`, `launcher-release.test.ts`, then `launcher.test.ts` |
   | GNOME focus guard | `tests/unit/focus-guard.test.ts`; `focus-guard.test.ts` needs a GNOME Wayland session |

3. A new test must fail without your change: revert the fix once, run the test, and put it
   back.
4. Push. CI runs the full suite on every platform it covers (see `.github/workflows/ci.yml`).
   A pull request is merged only with CI green.

### How CI runs the end-to-end suite

- The three Linux x86_64 e2e passes of the pull request tier (headless, Xvfb + openbox, Wayland)
  are each split into 3 shards that run in parallel as separate jobs, named for example
  "E2E Linux x86_64: headless (1/3)". Every other pass (macOS, arm64, bare Xvfb, Brave) is one
  job that runs all files: the account runs about 20 jobs at once (about 5 on macOS), so a
  pull request runs 14 jobs and the full matrix 21 (22 with Brave on macOS).
  `scripts/e2e-shard.mjs` assigns the files by their duration in CI (the `WEIGHTS` table); a
  file not in the table goes to a shard picked by a hash of its name, so it still runs.
  `node scripts/e2e-shard.mjs 2 3` lists the files of shard 2. After adding a slow e2e file, add
  its time from a CI log to `WEIGHTS`; `tests/unit/e2e-shard.test.ts` checks that every file is
  in exactly one shard and that each sharded pass in `ci.yml` lists all its shards.
- Retry once, per file: in every e2e job, `scripts/e2e-ci.mjs` (`npm run test:e2e:ci`) runs each
  file on its own and a file that fails once more. If the retry passes, the job passes but the file
  is reported as flaky: a warning annotation and a "Flaky (passed on retry)" section in the
  job summary name the file and the tests that failed. If the retry fails too, the job fails.
  A retry counts only if the tests that failed run and pass again. Both attempts stay in the
  log. A flaky file gets an issue; it is not left to the retry. The unit tests are never
  retried.
- Brave on macOS runs only on the nightly schedule, manual runs and pull requests with the
  label `full-ci`, not on pushes to main or other pull requests. Brave on Linux runs with the
  rest of the full matrix.

Running the full suite locally (`npm run test:e2e`) takes a few minutes and is rarely needed.

### Things that get in the way

- The test site listens on 127.0.0.1:8765, and `iframes.test.ts` also uses 8767 and 8768.
  Something else on those ports makes the tests fail at once.
- A Linux VM that forwards its ports to the host (Lima does) can hold 8765 while its own tests
  run. Do not run tests in the VM and on the host at the same time.
- After a change to the broker or the protocol, run `npm run install:host -- --dev` before trying
  it in your own Chrome: Chrome starts the installed copy of the broker, not the one in the repo.
  `--dev` keeps the development layout (extension from `dist/extension`, MCP server from `mcp/`,
  no auto-update); without it the checkout is installed as a release (docs/auto-update.md).
- A release is published by pushing the tag `vX.Y.Z` that matches `package.json`;
  `.github/workflows/release.yml` builds, attests and uploads it. The tagged commit must be on
  `main`; the workflow fails before building otherwise.
- Window and focus behaviour on Linux depends on the window manager. CI covers openbox (X11)
  and headless mutter (Wayland); a real desktop can behave differently.

## Rules a change must keep

- The security model: no TCP listener, the unix socket and its directory owner-only (0600 and
  0700), token authentication, the CDP deny-list and site scope, the input gate, and the control
  state machine. If a test fails because of one of these, fix the cause, not the policy.
- Tests are not skipped, deleted or loosened to get green. A test that cannot run on a platform
  is skipped there with a reason.
- A release that gives agents sensitive abilities the person has not approved raises
  `MIN_SESSION_VERSION` in `shared/version.ts` to its own version, so running sessions do not get
  them without a new session (docs/auto-update.md, "MCP server").
- The MCP launcher (`mcp/launcher.ts`) stays small and free of dependencies, never repeats a message
  it sent on, and leaves the old server in place when anything is unclear. The MCP server does not
  connect to the broker before its first tool call.
- macOS behaviour does not change unless that is the point of the change.

## Commits and pull requests

- A short subject line, and a body that says what changed and why.
- No trailers.
- Plain text: no emoji.
- A pull request says how it was tested, and lists anything left untested.

// The broker's updater (docs/auto-update.md). Once a day it asks GitHub for the latest
// release of this repository; a newer one is downloaded, verified (bridge/update-verify.ts)
// and unpacked to ~/.overtake/versions/<version>. When no agent holds a Space and no command
// is in flight, it switches ~/.overtake/current and the extension folder to the new version
// and asks the extension to reload, which starts the new broker. A watchdog process, running
// the previous version's code, switches back if the new broker and extension have not come
// up within 60 s, and that version is never tried again.
//
// Network: GET https://api.github.com/repos/<repo>/releases/latest and the release's two
// assets from https://github.com/<repo>/releases/download/..., following redirects only to
// GitHub's release asset hosts. No token, no cookies, a fixed User-Agent, nothing about the
// user in any request.

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, chmodSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareVersions, parseVersion } from '../shared/version.ts';
import type { UpdateState } from '../shared/protocol.ts';
import { RELEASE_SOURCE, bundleName, tagOf, tarballName } from './release.ts';
import { verifyRelease } from './update-verify.ts';
import { activate, checkVersionFolder, currentVersion, layout, pruneVersions, versionsInUse, withUpdateLock, writeFileAtomic, writeVersion } from './layout.ts';

export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const ROLLBACK_AFTER_MS = 60_000;
const IDLE_RETRY_MS = 60_000;
const USER_AGENT = 'overtake-updater';
const MAX_JSON = 2 * 1024 * 1024;
const MAX_BUNDLE = 1024 * 1024;
const MAX_TARBALL = 64 * 1024 * 1024;
const MAX_REDIRECTS = 5;

/** Hosts a request may go to. github.com serves release downloads by redirecting to one of
 *  GitHub's asset hosts; nothing else is followed. */
export const ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'api.github.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com',
]);

/** {"autoUpdate": false} in ~/.overtake/settings.json turns updates off (on by default). */
export function autoUpdateEnabledInSettings(home: string): boolean {
  try {
    const s = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));
    return s?.autoUpdate !== false;
  } catch {
    return true;
  }
}

/** The updater's persistent state, ~/.overtake/update.json. */
export interface PersistedState {
  lastCheck: number | null;
  /** Versions that failed to start; never offered again. */
  bad: string[];
  /** Downloaded, verified and unpacked, waiting for idle. */
  pending: string | null;
  /** A switch in progress or just finished. */
  switch: { from: string; to: string; at: number; phase: 'switched' | 'applied' | 'rolled-back' | 'superseded'; reloaded?: boolean } | null;
  status: UpdateState['status'];
  message: string | null;
}

const EMPTY: PersistedState = { lastCheck: null, bad: [], pending: null, switch: null, status: 'idle', message: null };

export function loadState(home: string): PersistedState {
  try {
    const s = JSON.parse(readFileSync(layout(home).state, 'utf8'));
    return {
      lastCheck: typeof s.lastCheck === 'number' ? s.lastCheck : null,
      bad: Array.isArray(s.bad) ? s.bad.filter((v: unknown) => typeof v === 'string') : [],
      pending: typeof s.pending === 'string' && parseVersion(s.pending) ? s.pending : null,
      switch: s.switch && typeof s.switch === 'object' && parseVersion(s.switch.from) && parseVersion(s.switch.to) ? s.switch : null,
      status: typeof s.status === 'string' ? s.status : 'idle',
      message: typeof s.message === 'string' ? s.message : null,
    };
  } catch {
    return { ...EMPTY, bad: [] };
  }
}

export function saveState(home: string, s: PersistedState) {
  writeFileAtomic(layout(home).state, JSON.stringify(s, null, 1) + '\n');
}

export class FetchRefused extends Error {}

/** GET with the host allow-list applied to the first URL and to every redirect, a size cap and
 *  a timeout. Returns the body. */
export async function fetchChecked(fetchFn: typeof fetch, url: string, accept: string, maxBytes: number, timeoutMs = 120_000): Promise<Buffer> {
  let u = new URL(url);
  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    if (u.protocol !== 'https:' || !ALLOWED_HOSTS.has(u.hostname) || u.port || u.username || u.password) {
      throw new FetchRefused(`refusing to fetch from ${u.protocol}//${u.host}`);
    }
    const res = await fetchFn(u, { redirect: 'manual', headers: { 'User-Agent': USER_AGENT, Accept: accept }, signal: AbortSignal.timeout(timeoutMs) });
    if ([301, 302, 303, 307, 308].includes(res.status)) {
      const loc = res.headers.get('location');
      await res.body?.cancel().catch(() => {});
      if (!loc) throw new Error(`redirect without a location from ${u.hostname}`);
      u = new URL(loc, u);
      continue;
    }
    if (res.status !== 200) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`HTTP ${res.status} from ${u.hostname}`);
    }
    const declared = Number(res.headers.get('content-length'));
    if (declared > maxBytes) {
      await res.body?.cancel().catch(() => {});
      throw new Error(`${u.hostname} sent ${declared} bytes, more than ${maxBytes}`);
    }
    const chunks: Buffer[] = [];
    let n = 0;
    if (res.body) {
      for await (const chunk of res.body as AsyncIterable<Uint8Array>) {
        n += chunk.length;
        if (n > maxBytes) throw new Error(`${u.hostname} sent more than ${maxBytes} bytes`);
        chunks.push(Buffer.from(chunk));
      }
    }
    return Buffer.concat(chunks);
  }
  throw new Error('too many redirects');
}

export interface LatestRelease {
  version: string;
  tag: string;
}

/** Reads the releases/latest answer: a published, non-prerelease release tagged vX.Y.Z that
 *  carries the tarball and its attestation bundle. */
export function parseLatest(json: unknown): LatestRelease | null {
  const r = json as { tag_name?: unknown; draft?: unknown; prerelease?: unknown; assets?: { name?: unknown }[] } | null;
  if (!r || typeof r.tag_name !== 'string' || r.draft !== false || r.prerelease !== false) return null;
  const m = /^v(\d+\.\d+\.\d+)$/.exec(r.tag_name);
  if (!m || !parseVersion(m[1])) return null;
  const names = new Set((Array.isArray(r.assets) ? r.assets : []).map((a) => a?.name));
  if (!names.has(tarballName(m[1])) || !names.has(bundleName(m[1]))) return null;
  return { version: m[1], tag: r.tag_name };
}

export interface UpdaterOptions {
  home: string;
  /** Version of the running broker. */
  version: string;
  /** False when the broker does not run from an installed release (development layout). */
  installed: boolean;
  log: (...a: unknown[]) => void;
  /** No Space is held by an agent and no command is in flight. With `reserve`, an idle
   *  extension also refuses to hand a Space to an agent until the switch ends or 30 s pass. */
  isIdle: (reserve?: boolean) => Promise<boolean>;
  /** Called right before the switch: stop taking agent requests. False if one arrived. */
  beginSwitch: () => boolean;
  /** The switch failed before the reload: take agent requests again. */
  endSwitch: () => void;
  /** Ask the extension to reload (chrome.runtime.reload). */
  requestReload: (reason: string) => void;
  onState: (s: UpdateState) => void;
  fetch?: typeof fetch;
  now?: () => number;
  /** Starts the rollback watchdog (a detached process running this version's broker) and
   *  resolves once it runs and has read the switch record; rejects if it cannot start. */
  spawnWatchdog: () => Promise<void>;
  /** Tests: a trust root for generated attestations. */
  trustedRoot?: unknown;
  /** Tests: replaces layout.activate to make a switch fail. */
  activate?: typeof activate;
}

export class Updater {
  readonly #o: UpdaterOptions;
  #state: PersistedState;
  #busy = false;
  #status: UpdateState['status'] = 'idle';
  #message: string | null = null;
  #timers: ReturnType<typeof setInterval>[] = [];
  /** The extension was loaded from ~/.overtake/extension (it reported the release marker). */
  #extensionFromRelease = false;
  /** Version the connected extension reported, if any. */
  #extensionVersion: string | null = null;

  constructor(o: UpdaterOptions) {
    this.#o = o;
    this.#state = o.installed ? loadState(o.home) : { ...EMPTY, bad: [] };
    this.#status = this.#state.status === 'switching' || this.#state.status === 'downloading' || this.#state.status === 'checking' ? 'idle' : this.#state.status;
    this.#message = this.#state.message;
  }

  get #now() {
    return (this.#o.now ?? Date.now)();
  }

  mode(): UpdateState['mode'] {
    if (!this.#o.installed) return 'dev';
    return autoUpdateEnabledInSettings(this.#o.home) ? 'auto' : 'off';
  }

  state(): UpdateState {
    return {
      version: this.#o.version, mode: this.mode(), status: this.#status, lastCheck: this.#state.lastCheck,
      pending: this.#state.pending, previous: this.#state.switch?.phase === 'applied' && this.#state.switch.to === this.#o.version ? this.#state.switch.from : null,
      message: this.#message,
    };
  }

  #set(status: UpdateState['status'], message: string | null = null, opts: { strict?: boolean } = {}) {
    this.#status = status;
    this.#message = message;
    this.#state.status = status;
    this.#state.message = message;
    if (this.#o.installed) {
      try {
        saveState(this.#o.home, this.#state);
      } catch (e) {
        // A switch record that is not on disk has no rollback: the caller must not go on.
        if (opts.strict) throw e;
        this.#o.log('update: cannot save state', String(e));
      }
    }
    this.#o.onState(this.state());
  }

  /** Takes the state on disk as the truth: another process (the rollback watchdog, a newer
   *  broker) may have changed it, and this broker must not write an older copy back. */
  #refresh() {
    if (!this.#o.installed) return;
    const s = loadState(this.#o.home);
    const before = JSON.stringify(this.state());
    this.#state = s;
    this.#status = s.status === 'switching' || s.status === 'downloading' || s.status === 'checking' ? 'idle' : s.status;
    this.#message = s.message;
    if (JSON.stringify(this.state()) !== before) this.#o.onState(this.state());
  }

  /** One scheduled round: check when due, then apply when idle. Never rejects: an updater
   *  error must not take the broker (and its agents) down. */
  async tick() {
    try {
      await this.reconcile();
      await this.maybeCheck();
      await this.tryApply();
    } catch (e) {
      this.#o.log('update: scheduled run failed', String((e as Error)?.stack ?? e));
    }
  }

  /** Daily checks and the idle wait. Timers do not keep the broker alive. */
  start() {
    if (!this.#o.installed) return;
    const tick = () => void this.tick();
    const first = setTimeout(tick, 30_000);
    first.unref?.();
    const every = setInterval(tick, IDLE_RETRY_MS);
    every.unref?.();
    this.#timers.push(first, every);
  }

  stop() {
    for (const t of this.#timers) clearTimeout(t);
    this.#timers = [];
  }

  /** The extension (re)connected. Confirms a switch to this version, or, after a rollback to
   *  this version, has the extension reload once more so it runs the restored files. */
  async onExtensionReady(extensionVersion: string, fromRelease: boolean) {
    this.#extensionFromRelease = fromRelease;
    this.#extensionVersion = extensionVersion;
    if (!this.#o.installed) return;
    let reload = false;
    await withUpdateLock(this.#o.home, () => {
      const s = loadState(this.#o.home);
      const sw = s.switch;
      if (sw && sw.phase === 'switched' && sw.to === this.#o.version && extensionVersion === this.#o.version) {
        sw.phase = 'applied';
        s.status = 'updated';
        s.message = null;
        s.pending = null;
        saveState(this.#o.home, s);
        this.#o.log('update: now running', this.#o.version, 'after', sw.from);
        try {
          pruneVersions(this.#o.home, [sw.to, sw.from]);
        } catch (e) {
          this.#o.log('update: prune failed', String(e));
        }
      } else if (this.#needsRollbackReload(s)) {
        s.switch!.reloaded = true;
        saveState(this.#o.home, s);
        reload = true;
      }
      this.#state = s;
      this.#status = s.status;
      this.#message = s.message;
    });
    this.#o.onState(this.state());
    if (reload) {
      this.#o.log('update: reloading the extension after the rollback to', this.#state.switch?.from);
      this.#o.requestReload(`rolled back to ${this.#state.switch?.from}`);
    }
  }

  /** After a rollback, either this is the rolled-back broker (come up late, or still connected
   *  when the watchdog acted), or the extension still runs the rolled-back code: one more
   *  reload brings both back to the restored version. Once. */
  #needsRollbackReload(s: PersistedState): boolean {
    const sw = s.switch;
    if (!sw || sw.phase !== 'rolled-back' || sw.reloaded) return false;
    if (sw.to === this.#o.version) return true;
    return sw.from === this.#o.version && this.#extensionVersion !== null && this.#extensionVersion !== this.#o.version;
  }

  /** Takes in what other processes did (a rollback by the watchdog) while the extension stays
   *  connected: a rolled-back broker asks for the reload itself, without waiting for a reconnect. */
  async reconcile() {
    if (!this.#o.installed || this.#extensionVersion === null) return;
    let reload = false;
    await withUpdateLock(this.#o.home, () => {
      this.#refresh();
      if (this.#needsRollbackReload(this.#state)) {
        this.#state.switch!.reloaded = true;
        saveState(this.#o.home, this.#state);
        reload = true;
      }
    });
    if (reload) {
      this.#o.log('update: the watchdog rolled back to', this.#state.switch?.from, '; reloading the extension');
      this.#o.requestReload(`rolled back to ${this.#state.switch?.from}`);
    }
  }

  /** The extension did not reload (an agent took a Space, or its checkpoint could not be
   *  saved). Put this version back at once and keep the update pending. */
  async onReloadDeclined(reason: string) {
    if (!this.#o.installed) return;
    await withUpdateLock(this.#o.home, () => {
      this.#refresh();
      const sw = this.#state.switch;
      if (!sw || sw.phase !== 'switched' || sw.from !== this.#o.version) return;
      try {
        (this.#o.activate ?? activate)(this.#o.home, sw.from);
      } catch (e) {
        // Keep the record: the watchdog restores when its time is up.
        this.#o.log('update: restore after a declined reload failed', String(e));
        return;
      }
      this.#state.switch = null;
      this.#state.pending = sw.to;
      this.#o.log('update: the extension declined the reload (', reason, '); back on', sw.from);
      this.#set('waiting', `The update to ${sw.to} waits: ${reason}`);
    });
    this.#o.endSwitch();
  }

  async maybeCheck(force = false) {
    if (this.mode() !== 'auto' || this.#busy) return;
    this.#refresh();
    if (!force && this.#state.lastCheck !== null && this.#now - this.#state.lastCheck < CHECK_INTERVAL_MS) return;
    // An extension loaded from a development build would not pick the update up.
    if (!this.#extensionFromRelease) return;
    await this.check();
  }

  /** One check: ask GitHub, and download, verify and unpack a newer release. */
  async check(): Promise<void> {
    if (this.#busy) return;
    this.#busy = true;
    const f = this.#o.fetch ?? fetch;
    const { home } = this.#o;
    const staging = layout(home).staging;
    try {
      this.#set('checking');
      this.#state.lastCheck = this.#now;
      const raw = await fetchChecked(f, `https://api.github.com/repos/${RELEASE_SOURCE.repo}/releases/latest`, 'application/vnd.github+json', MAX_JSON, 30_000);
      let latest: LatestRelease | null = null;
      try {
        latest = parseLatest(JSON.parse(raw.toString('utf8')));
      } catch {
        latest = null;
      }
      if (!latest || compareVersions(latest.version, this.#o.version) <= 0 || this.#state.bad.includes(latest.version) || latest.version === this.#state.pending) {
        this.#set(this.#state.pending ? 'waiting' : 'idle');
        return;
      }
      this.#set('downloading');
      this.#o.log('update: downloading', latest.version);
      const base = `https://github.com/${RELEASE_SOURCE.repo}/releases/download/${tagOf(latest.version)}/`;
      const bundle = await fetchChecked(f, base + bundleName(latest.version), 'application/octet-stream', MAX_BUNDLE);
      const tarball = await fetchChecked(f, base + tarballName(latest.version), 'application/octet-stream', MAX_TARBALL);
      // Staging holds the downloads as data only; nothing in it is unpacked or run.
      mkdirSync(staging, { recursive: true, mode: 0o700 });
      chmodSync(staging, 0o700);
      writeFileSync(join(staging, bundleName(latest.version)), bundle, { mode: 0o600 });
      writeFileSync(join(staging, tarballName(latest.version)), tarball, { mode: 0o600 });
      let bundleJson: unknown;
      try {
        bundleJson = JSON.parse(bundle.toString('utf8'));
      } catch {
        bundleJson = null;
      }
      // Verify everything in memory first; only then write the files out.
      const { files } = verifyRelease(latest.version, tarball, bundleJson, { trustedRoot: this.#o.trustedRoot });
      const version = latest.version;
      // Into versions/ only under the lock, and only while this broker's version is the active
      // one: an install by hand meanwhile wins, and the active version's folder is never replaced.
      const committed = await withUpdateLock(home, () => {
        this.#refresh();
        const active = currentVersion(home);
        if (active !== this.#o.version || active === version || this.#state.bad.includes(version)) {
          this.#o.log('update: not unpacking', version, '; the active install is', active);
          return false;
        }
        writeVersion(home, version, files);
        this.#state.pending = version;
        return true;
      });
      if (!committed) {
        this.#set(this.#state.pending ? 'waiting' : 'idle');
        return;
      }
      this.#o.log('update:', version, 'verified and unpacked; waiting until no agent holds a Space');
      this.#set('waiting');
    } catch (e) {
      const err = e as Error & { code?: string };
      const verification = err.name === 'AttestationError';
      this.#o.log('update: check failed', err.code ?? '', err.message);
      this.#set(verification ? 'failed' : (this.#state.pending ? 'waiting' : 'idle'), verification ? `Update failed verification: ${err.message}` : `Last check failed: ${err.message}`);
    } finally {
      try {
        rmSync(staging, { recursive: true, force: true });
      } catch (e) {
        this.#o.log('update: cannot clear staging', String(e));
      } finally {
        this.#busy = false;
      }
    }
  }

  /** Switches to the pending version if nothing is going on. */
  async tryApply(): Promise<boolean> {
    if (this.mode() !== 'auto' || this.#busy || !this.#extensionFromRelease) return false;
    this.#refresh();
    const to = this.#state.pending;
    if (!to) return false;
    if (compareVersions(to, this.#o.version) <= 0 || this.#state.bad.includes(to)) {
      this.#state.pending = null;
      this.#set('idle');
      return false;
    }
    if (!(await this.#o.isIdle())) {
      if (this.#status !== 'waiting') this.#set('waiting');
      return false;
    }
    this.#busy = true;
    try {
      const switched = await withUpdateLock(this.#o.home, async () => {
        // Under the lock, from disk: a watchdog or an install may have acted meanwhile.
        this.#refresh();
        if (this.#state.pending !== to || this.#state.bad.includes(to)) return false;
        // The active install must still be this broker's version: after a manual install
        // (same, newer or older) the pending update is stale. This also rules out from === to
        // and a switch below the active version.
        const from = currentVersion(this.#o.home);
        if (from !== this.#o.version) {
          this.#o.log('update: the active install is', from, 'not', this.#o.version, '; dropping the pending', to);
          this.#state.pending = null;
          this.#set('idle');
          return false;
        }
        try {
          checkVersionFolder(this.#o.home, to);
        } catch (e) {
          this.#state.pending = null;
          this.#set('failed', `The downloaded ${to} is incomplete: ${(e as Error).message}`);
          return false;
        }
        // Waiting for the lock takes time, in which an agent may have claimed a Space: ask
        // again, and stop taking requests in the same turn as the answer.
        if (!(await this.#o.isIdle(true))) return false;
        if (!this.#o.beginSwitch()) {
          this.#o.endSwitch();
          return false;
        }
        // The rollback must exist before anything changes: the switch record on disk, then a
        // running watchdog that has read it.
        this.#state.switch = { from, to, at: this.#now, phase: 'switched' };
        this.#state.pending = null;
        try {
          this.#set('switching', null, { strict: true });
          await this.#o.spawnWatchdog();
        } catch (e) {
          this.#o.log('update: no rollback possible, not switching:', String(e));
          this.#state.switch = null;
          this.#state.pending = to;
          this.#set('failed', `Could not prepare the switch to ${to}: ${(e as Error).message}`);
          this.#o.endSwitch();
          return false;
        }
        const act = this.#o.activate ?? activate;
        try {
          act(this.#o.home, to);
        } catch (e) {
          this.#o.log('update: switch failed', String(e));
          try {
            act(this.#o.home, from);
            this.#state.switch = null;
            this.#set('failed', `Could not switch to ${to}: ${(e as Error).message}`);
          } catch (e2) {
            // Keep the switch record: the watchdog retries the restore when its time is up.
            this.#o.log('update: restoring', from, 'failed too; the watchdog will retry', String(e2));
            this.#set('failed', `Could not switch to ${to}, and ${from} is not restored yet: ${(e as Error).message}`);
          }
          this.#o.endSwitch();
          return false;
        }
        this.#o.log('update: switched', from, '->', to, '; reloading the extension');
        return true;
      });
      // Outside the lock: the reload ends this process.
      if (switched) this.#o.requestReload(`update to ${to}`);
      return switched;
    } finally {
      this.#busy = false;
    }
  }
}

/** The rollback watchdog: waits for the new version to confirm it came up; if it does not
 *  within `timeoutMs`, switches back, marks the version bad and removes it. Runs in its own
 *  process (the previous version's broker.mjs --update-watchdog), outlives the old broker. */
export async function runWatchdog(home: string, opts: { timeoutMs?: number; pollMs?: number; log?: (...a: unknown[]) => void; onReady?: () => void } = {}) {
  const timeoutMs = opts.timeoutMs ?? ROLLBACK_AFTER_MS;
  const pollMs = opts.pollMs ?? 1000;
  const log = opts.log ?? (() => {});
  const start = loadState(home).switch;
  if (!start || start.phase !== 'switched') return 'nothing';
  opts.onReady?.();
  const deadline = start.at + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, deadline - Date.now()))));
    const s = loadState(home).switch;
    if (!s || s.to !== start.to || s.phase !== 'switched') return 'confirmed';
  }
  return withUpdateLock(home, () => {
    const s = loadState(home);
    if (!s.switch || s.switch.to !== start.to || s.switch.phase !== 'switched') return 'confirmed';
    log('update: rolling back', s.switch.to, '->', s.switch.from);
    activate(home, s.switch.from);
    if (!s.bad.includes(s.switch.to)) s.bad.push(s.switch.to);
    s.switch.phase = 'rolled-back';
    s.status = 'rolled-back';
    s.message = `${s.switch.to} did not start within ${Math.round(timeoutMs / 1000)} s; back on ${s.switch.from}. It will not be tried again.`;
    s.pending = null;
    saveState(home, s);
    // A live MCP server started from the bad version (through current, during the window)
    // still loads files from it: leave it then; a later prune removes it once unused.
    if (!versionsInUse(home).has(s.switch.to)) rmSync(layout(home).versionDir(s.switch.to), { recursive: true, force: true });
    return 'rolled-back';
  });
}

/** Starts the watchdog as a detached process (its own process group: Chrome ends the native
 *  host's group when the extension reloads). Resolves when the watchdog says it is running
 *  and has read the switch record; rejects if the file is missing, the process cannot start,
 *  or it does not report within `timeoutMs`. */
export function spawnWatchdog(home: string, brokerFile: string | undefined, timeoutMs = 10_000): Promise<void> {
  return new Promise((resolve, reject) => {
    if (!brokerFile || !existsSync(brokerFile)) {
      reject(new Error(`the rollback watchdog ${brokerFile ?? '(unknown)'} is missing`));
      return;
    }
    const child = spawn(process.execPath, [brokerFile, '--update-watchdog'], {
      detached: true, stdio: ['ignore', 'pipe', 'ignore'], env: { ...process.env, OVERTAKE_HOME: home },
    });
    let out = '';
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdout?.removeAllListeners('data');
      child.stdout?.destroy();
      child.unref();
      if (err) {
        try {
          child.kill();
        } catch {
          /* gone */
        }
        reject(err);
      } else resolve();
    };
    const timer = setTimeout(() => finish(new Error('the rollback watchdog did not start in time')), timeoutMs);
    child.on('error', (e) => finish(new Error(`the rollback watchdog did not start: ${e.message}`)));
    child.on('exit', (code) => finish(new Error(`the rollback watchdog exited (${code}) before it was ready`)));
    child.stdout!.setEncoding('utf8');
    child.stdout!.on('data', (d: string) => {
      out += d;
      if (out.includes(WATCHDOG_READY)) finish();
    });
  });
}

/** What the watchdog prints on stdout once it watches a switch. */
export const WATCHDOG_READY = 'overtake-watchdog-ready';

/** A manual install (scripts/install.mjs, under the update lock) supersedes any switch in
 *  progress: its watchdog stands down instead of undoing the install, and a pending update
 *  that is not newer than the installed version is dropped. */
export function supersedeForInstall(home: string, installed: string) {
  const s = loadState(home);
  let changed = false;
  if (s.switch && s.switch.phase === 'switched') {
    s.switch.phase = 'superseded';
    changed = true;
  }
  if (s.pending && compareVersions(s.pending, installed) <= 0) {
    s.pending = null;
    changed = true;
  }
  if (!changed) return;
  s.status = 'idle';
  s.message = null;
  saveState(home, s);
}

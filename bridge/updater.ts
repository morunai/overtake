// The broker's updater (docs/auto-update.md). Once a day it asks GitHub for the latest
// release of this repository; a newer one is downloaded, verified (bridge/update-verify.ts)
// and unpacked to ~/.overtake/versions/<version>. When no agent holds a Space and no command
// is in flight, it switches ~/.overtake/current and the extension folder to the new version
// and asks the extension to reload, which starts the new broker. A watchdog process, running
// the previous version's code, switches back if the new broker and extension have not come
// up within 60 s of the switch (or of the new broker's start); a version that fails twice is
// never tried again. With autoUpdate off in settings.json nothing happens by itself: the user
// checks, and installs what the check found, in the overview (request()).
//
// Network: GET https://api.github.com/repos/<repo>/releases/latest and the release's two
// assets from https://github.com/<repo>/releases/download/..., following redirects only to
// GitHub's release asset hosts. No token, no cookies, a fixed User-Agent, nothing about the
// user in any request.

import { spawn } from 'node:child_process';
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { compareVersions, parseVersion } from '../shared/version.ts';
import type { UpdateRequest, UpdateState } from '../shared/protocol.ts';
import { RELEASE_SOURCE, bundleName, tagOf, tarballName } from './release.ts';
import { verifyRelease } from './update-verify.ts';
import { activate, checkVersionFolder, currentVersion, installedLayout, layout, pruneVersions, RecoverDurabilityError, refreshRecoverScript, versionsInUse, withUpdateLock, writeFileAtomic, writeVersion } from './layout.ts';

export const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;
export const ROLLBACK_AFTER_MS = 60_000;
/** A release is installed only once it has been public this long, so a bad one can be pulled
 *  before it reaches every install (docs/auto-update.md). */
export const RELEASE_COOLDOWN_MS = 6 * 60 * 60 * 1000;
/** A version that fails to come up this many times is marked bad for good. */
export const MAX_FAILURES = 2;
/** After the extension declines a switch: wait this long before asking again, per decline;
 *  after the last one, wait for the next daily check. */
export const DECLINE_BACKOFF_MS = [5 * 60_000, 30 * 60_000];
const IDLE_RETRY_MS = 60_000;
const USER_AGENT = 'overtake-updater';
// Limits well above a real release (0.2.0: a 0.6 MB tarball unpacking to 2.4 MB, a 12 KB
// bundle) and far below what would strain the broker.
const MAX_JSON = 512 * 1024;
const MAX_BUNDLE = 256 * 1024;
export const MAX_TARBALL = 8 * 1024 * 1024;
export const MAX_UNPACKED = 32 * 1024 * 1024;
const MAX_REDIRECTS = 5;

/** sigstore-js needs Node ^22.22.2, ^24.15.0 or >=26; on another Node the updater stays off. */
export function nodeSupportsUpdater(version = process.versions.node): boolean {
  const [maj, min, pat] = version.split('.').map(Number);
  if (maj >= 26) return true;
  if (maj === 24) return min > 15 || (min === 15 && pat >= 0);
  if (maj === 22) return min > 22 || (min === 22 && pat >= 2);
  return false;
}

/** Hosts a request may go to. github.com serves release downloads by redirecting to one of
 *  GitHub's asset hosts; nothing else is followed. */
export const ALLOWED_HOSTS: ReadonlySet<string> = new Set([
  'api.github.com', 'github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com',
]);

/** {"autoUpdate": false} in ~/.overtake/settings.json turns updates off (on by default). A file
 *  that is there but cannot be read counts as off: it may be the one that says so. */
export function autoUpdateEnabledInSettings(home: string): boolean {
  const path = join(home, 'settings.json');
  try {
    const s = JSON.parse(readFileSync(path, 'utf8'));
    return !!s && typeof s === 'object' && s.autoUpdate !== false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' && !lstatSync(path, { throwIfNoEntry: false });
  }
}

/** Turns the switch in settings.json, keeping what else the file holds. A file that is not a JSON
 *  object is left alone: it may be a hand edit with a slip in it. */
export function setAutoUpdateInSettings(home: string, on: boolean) {
  let path = join(home, 'settings.json');
  let settings: Record<string, unknown> = {};
  try {
    path = realpathSync(path); // a link (into a dotfiles folder, say) stays one
    settings = JSON.parse(readFileSync(path, 'utf8'));
  } catch (e) {
    // A link to nothing is not an absent file.
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT' || lstatSync(path, { throwIfNoEntry: false })) throw new Error(`${path} could not be read (${(e as Error).message}); fix it by hand first`);
  }
  if (!settings || typeof settings !== 'object' || Array.isArray(settings)) throw new Error(`${path} does not hold a JSON object; fix it by hand first`);
  writeFileAtomic(path, JSON.stringify({ ...settings, autoUpdate: on }, null, 1) + '\n', { durable: true });
}

/** The updater's persistent state, ~/.overtake/update.json. */
export interface PersistedState {
  lastCheck: number | null;
  /** Versions that failed to start MAX_FAILURES times; never offered again. */
  bad: string[];
  /** How often each version failed to come up. */
  failures: Record<string, number>;
  /** The highest release version this install has seen verified (or run): an older "latest"
   *  is never accepted, so GitHub's latest moving back cannot roll an install back. */
  highestSeen: string | null;
  /** Declined switches in a row, and when to ask the extension again. */
  declines: number;
  retryAt: number | null;
  /** Downloaded, verified and unpacked, waiting for idle. */
  pending: string | null;
  /** The version the user asked to install while updates are off: only that one is switched to. */
  approved?: string | null;
  /** A newer release a check found and did not download, and when it can be installed. */
  available?: { version: string; from: number } | null;
  /** A switch in progress or just finished. */
  switch: { from: string; to: string; at: number; phase: 'switched' | 'applied' | 'rolled-back' | 'superseded'; reloadAskedAt?: number; reloadAttempts?: number } | null;
  /** The version whose broker and extension came up together while it was the active one, and
   *  that is not on trial. The MCP launcher moves sessions to no other (mcp/launcher.ts). */
  confirmed?: string | null;
  status: UpdateState['status'];
  message: string | null;
}

const EMPTY: PersistedState = { lastCheck: null, bad: [], failures: {}, highestSeen: null, declines: 0, retryAt: null, pending: null, switch: null, status: 'idle', message: null };
const empty = (): PersistedState => ({ ...EMPTY, bad: [], failures: {} });

export function loadState(home: string): PersistedState {
  return loadStateStrict(home) ?? empty();
}

/** The state on disk; an absent file is the empty state, an unreadable or corrupt one is null
 *  (the watchdog then keeps waiting instead of taking it for a confirmation). */
export function loadStateStrict(home: string): PersistedState | null {
  let raw: string;
  try {
    raw = readFileSync(layout(home).state, 'utf8');
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ENOENT' ? empty() : null;
  }
  try {
    const s = JSON.parse(raw);
    if (!s || typeof s !== 'object') return null;
    const failures: Record<string, number> = {};
    for (const [v, n] of Object.entries(s.failures && typeof s.failures === 'object' ? s.failures : {})) if (parseVersion(v) && typeof n === 'number') failures[v] = n;
    return {
      lastCheck: typeof s.lastCheck === 'number' ? s.lastCheck : null,
      bad: Array.isArray(s.bad) ? s.bad.filter((v: unknown) => typeof v === 'string') : [],
      failures,
      highestSeen: typeof s.highestSeen === 'string' && parseVersion(s.highestSeen) ? s.highestSeen : null,
      declines: typeof s.declines === 'number' ? s.declines : 0,
      retryAt: typeof s.retryAt === 'number' ? s.retryAt : null,
      pending: typeof s.pending === 'string' && parseVersion(s.pending) ? s.pending : null,
      approved: parseVersion(s.approved) ? s.approved : null,
      available: parseVersion(s.available?.version) && typeof s.available.from === 'number' ? { version: s.available.version, from: s.available.from } : null,
      switch: s.switch && typeof s.switch === 'object' && parseVersion(s.switch.from) && parseVersion(s.switch.to) ? s.switch : null,
      confirmed: parseVersion(s.confirmed) ? s.confirmed : null,
      status: typeof s.status === 'string' ? s.status : 'idle',
      message: typeof s.message === 'string' ? s.message : null,
    };
  } catch {
    return null;
  }
}

/** Durable (fsync of the file and its folder): a switch record must survive a crash. */
export function saveState(home: string, s: PersistedState, fsync?: (fd: number) => void) {
  writeFileAtomic(layout(home).state, JSON.stringify(s, null, 1) + '\n', { durable: true, fsync });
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
  /** Epoch ms the release was published. */
  publishedAt: number;
}

/** Reads the releases/latest answer: a published, non-prerelease release tagged vX.Y.Z that
 *  carries the tarball and its attestation bundle. */
export function parseLatest(json: unknown): LatestRelease | null {
  const r = json as { tag_name?: unknown; draft?: unknown; prerelease?: unknown; published_at?: unknown; assets?: { name?: unknown }[] } | null;
  if (!r || typeof r.tag_name !== 'string' || r.draft !== false || r.prerelease !== false) return null;
  const publishedAt = typeof r.published_at === 'string' ? Date.parse(r.published_at) : NaN;
  if (!Number.isFinite(publishedAt)) return null;
  const m = /^v(\d+\.\d+\.\d+)$/.exec(r.tag_name);
  if (!m || !parseVersion(m[1])) return null;
  const names = new Set((Array.isArray(r.assets) ? r.assets : []).map((a) => a?.name));
  if (!names.has(tarballName(m[1])) || !names.has(bundleName(m[1]))) return null;
  return { version: m[1], tag: r.tag_name, publishedAt };
}

export interface UpdaterOptions {
  home: string;
  /** Version of the running broker. */
  version: string;
  /** False when the broker does not run from an installed release (development layout). */
  installed: boolean;
  log: (...a: unknown[]) => void;
  /** No Space is held by an agent and no command is in flight (a quick look, nothing held). */
  isIdle: () => Promise<boolean>;
  /** Asks the extension to get ready for a reload: it confirms no Space is held, saves its
   *  Space checkpoint and stops handing Spaces to agents until the switch ends (or 30 s).
   *  Nothing is switched unless it agrees. */
  prepare: () => Promise<{ ok: boolean; reason?: string }>;
  /** Called right before the switch: stop taking agent requests. False if one arrived. */
  beginSwitch: () => boolean;
  /** The switch failed before the reload: take agent requests again. */
  endSwitch: () => void;
  /** Ask the extension to reload (chrome.runtime.reload). */
  requestReload: (reason: string) => void;
  onState: (s: UpdateState) => void;
  /** This broker owns the socket, so it is the one that checks and switches. */
  active?: () => boolean;
  fetch?: typeof fetch;
  now?: () => number;
  /** Starts the rollback watchdog (a detached process running this version's broker) and
   *  resolves once it runs and has read the switch record; rejects if it cannot start. */
  spawnWatchdog: () => Promise<void>;
  /** Tests: a trust root for generated attestations. */
  trustedRoot?: unknown;
  /** Tests: replaces layout.activate to make a switch fail. */
  activate?: typeof activate;
  /** Tests: hooks into the bin/recover.mjs refresh (failing fsync, say). */
  recoverHooks?: Parameters<typeof refreshRecoverScript>[2];
  /** Tests: the Node version to judge (process.versions.node). */
  nodeVersion?: string;
}

export class Updater {
  readonly #o: UpdaterOptions;
  #state: PersistedState;
  #busy = false;
  /** The check that runs now. */
  #checking: Promise<void> | null = null;
  /** The user turned updates off, and settings.json does not say so yet (it waits for the lock). */
  #turningOff = false;
  /** Counts the turns of the switch: an install asked for before one is no longer wanted. */
  #turns = 0;
  #status: UpdateState['status'] = 'idle';
  #message: string | null = null;
  #timers: ReturnType<typeof setInterval>[] = [];
  /** The extension was loaded from ~/.overtake/extension (it reported the release marker). */
  #extensionFromRelease = false;
  /** Version the connected extension reported, if any. */
  #extensionVersion: string | null = null;

  constructor(o: UpdaterOptions) {
    this.#o = o;
    this.#state = o.installed ? loadState(o.home) : empty();
    this.#status = this.#state.status === 'switching' || this.#state.status === 'downloading' || this.#state.status === 'checking' ? 'idle' : this.#state.status;
    this.#message = this.#state.message;
  }

  get #now() {
    return (this.#o.now ?? Date.now)();
  }

  mode(): UpdateState['mode'] {
    if (!this.#o.installed) return 'dev';
    if (!nodeSupportsUpdater(this.#o.nodeVersion) || this.#turningOff) return 'off';
    return autoUpdateEnabledInSettings(this.#o.home) ? 'auto' : 'off';
  }

  /** Why updates are off, for the overview and doctor; null when they are on. */
  offReason(): string | null {
    if (!this.#o.installed) return 'development install';
    if (!nodeSupportsUpdater(this.#o.nodeVersion)) return `Node ${this.#o.nodeVersion ?? process.versions.node} cannot verify releases; use Node 24 (24.15 or later) or 26, then run npm run install:host again`;
    return autoUpdateEnabledInSettings(this.#o.home) ? null : 'autoUpdate is false in settings.json';
  }

  /** The user can check and install by hand here: updates work, whatever the switch says. */
  #controls(): boolean {
    return this.#o.installed && nodeSupportsUpdater(this.#o.nodeVersion) && this.#extensionFromRelease && (this.#o.active?.() ?? true);
  }

  /** Whether `version` may be switched to: updates are on, or the user asked for this one. */
  #allowed(version: string): boolean {
    const mode = this.mode();
    return mode === 'auto' || (mode === 'off' && !this.#turningOff && nodeSupportsUpdater(this.#o.nodeVersion) && this.#state.approved === version);
  }

  state(): UpdateState {
    const found = this.#state.available;
    const available = found && compareVersions(found.version, this.#o.version) > 0 && found.version !== this.#state.pending && !this.#state.bad.includes(found.version) ? found : null;
    return {
      version: this.#o.version, mode: this.mode(), status: this.#status, lastCheck: this.#state.lastCheck,
      pending: this.#state.pending, previous: this.#state.switch?.phase === 'applied' && this.#state.switch.to === this.#o.version ? this.#state.switch.from : null,
      message: this.#message, controls: this.#controls(),
      available: available?.version ?? null, availableFrom: available?.from ?? null,
      approved: !!this.#state.pending && this.#state.approved === this.#state.pending,
      ...(this.#o.installed && !nodeSupportsUpdater(this.#o.nodeVersion) ? { offReason: this.offReason()!, oldNode: this.#o.nodeVersion ?? process.versions.node } : {}),
    };
  }

  #set(status: UpdateState['status'], message: string | null = null, opts: { strict?: boolean } = {}) {
    this.#status = status;
    this.#message = message;
    this.#state.status = status;
    this.#state.message = message;
    if (this.#o.installed) {
      // Not this broker's copy: an install by hand may have taken the confirmation back while a
      // check was running.
      this.#state.confirmed = loadState(this.#o.home).confirmed;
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
    const transient = (v: string) => v === 'switching' || v === 'downloading' || v === 'checking';
    // What this broker is doing right now stays; on disk it is left over from one that is gone.
    if (!this.#busy || !transient(this.#status)) {
      this.#status = transient(s.status) ? 'idle' : s.status;
      this.#message = s.message;
    }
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

  /** What the user asked for in the overview. Rejects with the reason when it cannot be taken up;
   *  otherwise resolves at once, and the work goes on in the background (`done`, for tests). */
  async request(r: UpdateRequest): Promise<{ done: Promise<void> }> {
    if (!this.#controls()) throw new Error('This Overtake install does not update itself.');
    const background = (work: () => Promise<unknown>) => ({
      done: work().then(() => {}, (e) => this.#o.log('update: a request from the overview failed', String((e as Error)?.stack ?? e))),
    });
    if (r.action === 'auto') {
      // From here on, before the lock is free: what runs now stops at its next step.
      this.#turns++;
      this.#turningOff = !r.on;
      try {
        await withUpdateLock(this.#o.home, () => {
          // Turning the switch takes an approval back; first, so that it cannot outlive a crash.
          // A state file in doubt is left alone (an unreadable one approves nothing).
          if (this.#soundState()) {
            this.#refresh();
            this.#state.approved = null;
            saveState(this.#o.home, this.#state);
          }
          setAutoUpdateInSettings(this.#o.home, r.on);
        });
      } finally {
        this.#turningOff = false;
      }
      this.#o.log('update: the user turned updates', r.on ? 'on' : 'off');
      this.#o.onState(this.state());
      return background(async () => {
        // A check by hand that runs now does not download: what it finds is fetched after it.
        await this.#checking;
        if (r.on) await this.maybeCheck(!!this.#state.available);
        await this.tryApply();
      });
    }
    if (this.#busy) throw new Error('Overtake is already checking for or installing an update.');
    if (r.action === 'check') {
      return background(async () => {
        this.#refresh();
        await this.#check(this.mode() === 'auto' ? 'any' : null);
        await this.tryApply();
      });
    }
    if (this.mode() !== 'off') throw new Error('Updates are on: Overtake installs this one by itself.');
    this.#refresh();
    if (r.version !== this.#state.pending && r.version !== this.state().available) throw new Error('That version is no longer the one on offer. Check for updates again.');
    if (r.version === this.#state.pending) {
      await withUpdateLock(this.#o.home, () => {
        this.#refresh();
        if (this.#state.pending !== r.version) throw new Error('That version is no longer the one on offer. Check for updates again.');
        this.#state.approved = r.version;
        this.#state.declines = 0;
        this.#state.retryAt = null;
        this.#set('waiting', null, { strict: true });
      });
      return background(() => this.tryApply());
    }
    return background(async () => {
      await this.#check(r.version);
      await this.tryApply();
    });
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

  /** The extension (re)connected. Confirms a switch to this version, or, after a rollback,
   *  has the extension reload once more so it runs the restored files. */
  async onExtensionReady(extensionVersion: string, fromRelease: boolean) {
    this.#extensionFromRelease = fromRelease;
    this.#extensionVersion = extensionVersion;
    if (!this.#o.installed) return;
    await withUpdateLock(this.#o.home, () => {
      const s = loadState(this.#o.home);
      const sw = s.switch;
      if (sw && sw.phase === 'switched' && sw.to === this.#o.version && extensionVersion === this.#o.version) {
        sw.phase = 'applied';
        s.status = 'updated';
        s.message = null;
        s.pending = null;
        s.approved = null;
        s.available = null;
        s.declines = 0;
        s.retryAt = null;
        if (currentVersion(this.#o.home) === this.#o.version) s.confirmed = this.#o.version;
        saveState(this.#o.home, s);
        this.#o.log('update: now running', this.#o.version, 'after', sw.from);
        try {
          pruneVersions(this.#o.home, [sw.to, sw.from]);
        } catch (e) {
          this.#o.log('update: prune failed', String(e));
        }
      }
      this.#refreshRecover(extensionVersion);
      this.#recordConfirmed(s, extensionVersion);
      this.#state = s;
      this.#status = s.status;
      this.#message = s.message;
    });
    this.#o.onState(this.state());
    await this.reconcile();
  }

  /** Refreshes bin/recover.mjs from this version's verified files, only when this version is the
   *  active one, its extension is connected, and it is not on trial: no switch record, or the
   *  one that brought it here is confirmed ('applied'). A version that was rolled back, is still
   *  being switched to, or was superseded never touches bin/. A failure is logged and the old
   *  script keeps working. Under the update lock. Not for a development install, whose launcher
   *  does not run it. */
  #refreshRecover(extensionVersion: string) {
    const strict = this.#soundState();
    const sw = strict?.switch;
    const confirmed = strict !== null && (!sw || (sw.phase === 'applied' && sw.to === this.#o.version));
    if (!confirmed || extensionVersion !== this.#o.version) return;
    try {
      if (installedLayout(this.#o.home) !== 'release' || currentVersion(this.#o.home) !== this.#o.version) return;
      const r = refreshRecoverScript(this.#o.home, this.#o.version, this.#o.recoverHooks);
      if (r === 'updated') this.#o.log('update: refreshed bin/recover.mjs from', this.#o.version);
    } catch (e) {
      if (e instanceof RecoverDurabilityError) this.#o.log('update: bin/recover.mjs was replaced with', this.#o.version + "'s, but", String(e));
      else this.#o.log('update: could not refresh bin/recover.mjs; the old one stays', String(e));
    }
  }

  /** The state on disk, or null when it is unreadable, corrupt, or holds a malformed switch
   *  record (loadStateStrict drops that to null, which would read as "no switch"): none of these
   *  is a confirmation. */
  #soundState(): PersistedState | null {
    const strict = loadStateStrict(this.#o.home);
    try {
      const raw = JSON.parse(readFileSync(layout(this.#o.home).state, 'utf8'));
      return raw?.switch != null && !strict?.switch ? null : strict;
    } catch (e) {
      return (e as NodeJS.ErrnoException).code === 'ENOENT' ? strict : null;
    }
  }

  /** Records that this version came up as the active one, also after an install by hand, which has
   *  no switch record. Not on trial (the switch above confirms that) and not when the state on
   *  disk is in doubt. Under the update lock. */
  #recordConfirmed(s: PersistedState, extensionVersion: string) {
    const v = this.#o.version;
    if (s.confirmed === v || extensionVersion !== v || currentVersion(this.#o.home) !== v) return;
    const sound = this.#soundState();
    if (!sound || sound.switch?.phase === 'switched') return;
    s.confirmed = v;
    try {
      saveState(this.#o.home, s);
    } catch (e) {
      s.confirmed = null;
      this.#o.log('update: cannot record', v, 'as confirmed', String(e));
    }
  }

  /** After a rollback, either this is the rolled-back broker (come up late, or still connected
   *  when the watchdog acted), or the extension still runs the rolled-back code: a reload brings
   *  both back to the restored version. The mismatch itself says whether one is still needed;
   *  a request is repeated after two minutes without effect, at most three times. */
  #needsRollbackReload(s: PersistedState): boolean {
    const sw = s.switch;
    if (!sw || sw.phase !== 'rolled-back') return false;
    const mismatch = sw.to === this.#o.version || (sw.from === this.#o.version && this.#extensionVersion !== null && this.#extensionVersion !== this.#o.version);
    if (!mismatch || (sw.reloadAttempts ?? 0) >= 3) return false;
    return !sw.reloadAskedAt || this.#now - sw.reloadAskedAt > 120_000;
  }

  /** Takes in what other processes did (a rollback by the watchdog) while the extension stays
   *  connected: a rolled-back broker asks for the reload itself, without waiting for a reconnect,
   *  once no agent holds a Space. */
  async reconcile() {
    if (!this.#o.installed || this.#extensionVersion === null) return;
    this.#refresh();
    if (!this.#needsRollbackReload(this.#state) || !(await this.#o.isIdle())) return;
    let reload = false;
    await withUpdateLock(this.#o.home, () => {
      this.#refresh();
      if (!this.#needsRollbackReload(this.#state)) return;
      const sw = this.#state.switch!;
      sw.reloadAskedAt = this.#now;
      sw.reloadAttempts = (sw.reloadAttempts ?? 0) + 1;
      saveState(this.#o.home, this.#state);
      reload = true;
    });
    if (reload) {
      this.#o.log('update: reloading the extension after the rollback to', this.#state.switch?.from);
      this.#o.requestReload(`rolled back to ${this.#state.switch?.from}`);
    }
  }

  /** The extension did not reload (an agent took a Space, or its checkpoint could not be
   *  saved). Put this version back at once, keep the update pending and back off. After a
   *  rollback reload that was declined, allow another try. */
  async onReloadDeclined(reason: string) {
    if (!this.#o.installed) return;
    await withUpdateLock(this.#o.home, () => {
      this.#refresh();
      const sw = this.#state.switch;
      if (sw && sw.phase === 'rolled-back') {
        delete sw.reloadAskedAt;
        saveState(this.#o.home, this.#state);
        return;
      }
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
      this.#declined(`The update to ${sw.to} waits: ${reason}`);
    });
    this.#o.endSwitch();
  }

  /** One more decline: wait longer before the next try; after the last step, until the next
   *  daily check. */
  #declined(message: string) {
    const n = this.#state.declines = (this.#state.declines ?? 0) + 1;
    const wait = DECLINE_BACKOFF_MS[n - 1];
    const nextCheck = (this.#state.lastCheck ?? this.#now) + CHECK_INTERVAL_MS;
    // With updates off the last check can be long ago.
    this.#state.retryAt = this.#now + (wait ?? (nextCheck > this.#now ? nextCheck - this.#now : CHECK_INTERVAL_MS));
    this.#set('waiting', message);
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
  check(): Promise<void> {
    return this.#check('any');
  }

  /** `get`: which newer release to download: any, only this version (the one the user asked to
   *  install, with updates off), or none. One that is not downloaded is reported as available. */
  #check(get: 'any' | (string & {}) | null): Promise<void> {
    if (this.#busy) return Promise.resolve();
    this.#busy = true;
    const run = this.#runCheck(get).finally(() => { this.#checking = null; });
    this.#checking = run;
    return run;
  }

  /** Saves how a check went, on top of what is on disk now: the watchdog or an install by hand may
   *  have written meanwhile. */
  #checked(message: string | null = null, status?: UpdateState['status']) {
    const { lastCheck, available } = this.#state;
    this.#state = { ...loadState(this.#o.home), lastCheck, available };
    this.#set(status ?? (this.#state.pending ? 'waiting' : 'idle'), message);
  }

  async #runCheck(get: 'any' | (string & {}) | null): Promise<void> {
    const turns = this.#turns;
    /** Still wanted: updates are on, or the switch was not touched since the user asked. */
    const wanted = () => (get === 'any' ? this.mode() === 'auto' : turns === this.#turns);
    const f = this.#o.fetch ?? fetch;
    const { home } = this.#o;
    try {
      // First, so that it is on disk: a request from the overview meanwhile reads the state again.
      this.#state.lastCheck = this.#now;
      this.#set('checking');
      const raw = await fetchChecked(f, `https://api.github.com/repos/${RELEASE_SOURCE.repo}/releases/latest`, 'application/vnd.github+json', MAX_JSON, 30_000);
      let latest: LatestRelease | null = null;
      try {
        latest = parseLatest(JSON.parse(raw.toString('utf8')));
      } catch {
        latest = null;
      }
      // Never back: not to the running version or below, and not below a release this install
      // has already seen (GitHub's "latest" moving back must not roll installs back).
      const seen = this.#state.highestSeen;
      const older = !!latest && !!seen && compareVersions(latest.version, seen) < 0;
      if (!latest || older || compareVersions(latest.version, this.#o.version) <= 0 || this.#state.bad.includes(latest.version) || latest.version === this.#state.pending) {
        if (older) this.#o.log('update: ignoring', latest!.version, '; this install has seen', seen);
        this.#state.available = null;
        if (latest && !older && compareVersions(latest.version, this.#o.version) > 0 && this.#state.bad.includes(latest.version)) {
          this.#checked(`${latest.version} did not start on this computer before, so it is not offered again`);
          return;
        }
        this.#checked();
        return;
      }
      const age = this.#now - latest.publishedAt;
      this.#state.available = { version: latest.version, from: latest.publishedAt + RELEASE_COOLDOWN_MS };
      if (age >= RELEASE_COOLDOWN_MS && get !== 'any' && get !== latest.version) {
        this.#o.log('update:', latest.version, 'is available; updates are off');
        this.#checked();
        return;
      }
      if (age < RELEASE_COOLDOWN_MS) {
        // Too fresh: look again once the cool-down is over.
        if (get === 'any') this.#state.lastCheck = this.#now - CHECK_INTERVAL_MS + (RELEASE_COOLDOWN_MS - age);
        this.#o.log('update:', latest.version, 'was published', Math.round(age / 60_000), 'min ago; waiting for the cool-down');
        this.#checked();
        return;
      }
      if (!wanted()) return this.#checked();
      this.#set('downloading');
      this.#o.log('update: downloading', latest.version);
      const base = `https://github.com/${RELEASE_SOURCE.repo}/releases/download/${tagOf(latest.version)}/`;
      const bundle = await fetchChecked(f, base + bundleName(latest.version), 'application/octet-stream', MAX_BUNDLE);
      if (!wanted()) return this.#checked();
      const tarball = await fetchChecked(f, base + tarballName(latest.version), 'application/octet-stream', MAX_TARBALL);
      let bundleJson: unknown;
      try {
        bundleJson = JSON.parse(bundle.toString('utf8'));
      } catch {
        bundleJson = null;
      }
      // Verify everything in memory first (the archive is inflated off the event loop); only
      // then write the files out.
      const { files } = await verifyRelease(latest.version, tarball, bundleJson, { trustedRoot: this.#o.trustedRoot, maxUnpacked: MAX_UNPACKED });
      const version = latest.version;
      // Into versions/ only under the lock, and only while this broker's version is the active
      // one: an install by hand meanwhile wins, and the active version's folder is never replaced.
      const committed = await withUpdateLock(home, () => {
        this.#refresh();
        const active = currentVersion(home);
        if (!wanted()) return false;
        if (active !== this.#o.version || active === version || this.#state.bad.includes(version)) {
          this.#o.log('update: not unpacking', version, '; the active install is', active);
          return false;
        }
        writeVersion(home, version, files);
        this.#state.pending = version;
        this.#state.available = null;
        this.#state.approved = get === 'any' ? null : version;
        this.#state.highestSeen = version;
        this.#state.declines = 0;
        this.#state.retryAt = null;
        this.#set('waiting');
        return true;
      });
      if (!committed) return this.#checked();
      this.#o.log('update:', version, 'verified and unpacked; waiting until no agent holds a Space');
    } catch (e) {
      const err = e as Error & { code?: string };
      const verification = err.name === 'AttestationError';
      this.#o.log('update: check failed', err.code ?? '', err.message);
      if (verification) this.#checked(`Update failed verification: ${err.message}`, 'failed');
      else this.#checked(`Last check failed: ${err.message}`);
    } finally {
      this.#busy = false;
    }
  }

  /** Switches to the pending version if nothing is going on. */
  async tryApply(): Promise<boolean> {
    if (this.mode() === 'dev' || this.#busy || !this.#extensionFromRelease) return false;
    this.#refresh();
    const to = this.#state.pending;
    if (!to || !this.#allowed(to)) return false;
    if (compareVersions(to, this.#o.version) <= 0 || this.#state.bad.includes(to)) {
      this.#state.pending = this.#state.approved = null;
      this.#set('idle');
      return false;
    }
    if (this.#state.retryAt && this.#now < this.#state.retryAt) return false;
    this.#busy = true;
    // Set once the extension agreed to a reload: every way out that does not end in the reload
    // must lift its reservation again.
    let prepared = false;
    let switched = false;
    try {
      if (!(await this.#o.isIdle())) {
        this.#refresh();
        if (this.#state.pending && this.#status !== 'waiting') this.#set('waiting');
        return false;
      }
      switched = await withUpdateLock(this.#o.home, async () => {
        // Under the lock, from disk: a watchdog or an install may have acted meanwhile.
        this.#refresh();
        if (this.#state.pending !== to || this.#state.bad.includes(to) || !this.#allowed(to)) return false;
        // The active install must still be this broker's version: after a manual install
        // (same, newer or older) the pending update is stale. This also rules out from === to
        // and a switch below the active version.
        const from = currentVersion(this.#o.home);
        if (from !== this.#o.version) {
          this.#o.log('update: the active install is', from, 'not', this.#o.version, '; dropping the pending', to);
          this.#state.pending = this.#state.approved = null;
          this.#set('idle');
          return false;
        }
        try {
          checkVersionFolder(this.#o.home, to);
        } catch (e) {
          this.#state.pending = this.#state.approved = null;
          this.#set('failed', `The downloaded ${to} is incomplete: ${(e as Error).message}`);
          return false;
        }
        // Nothing changes on disk until the extension agrees: no Space held (asked again, the
        // lock may have taken a while), its checkpoint saved, Spaces reserved.
        const ready = await this.#o.prepare();
        if (!ready.ok) {
          this.#o.log('update: the extension is not ready to reload:', ready.reason ?? '');
          this.#declined(`The update to ${to} waits: ${ready.reason ?? 'the extension is busy'}`);
          return false;
        }
        prepared = true;
        // Turned off while the extension got ready.
        if (!this.#allowed(to)) return false;
        // Stop taking agent requests in the same turn as the answer.
        if (!this.#o.beginSwitch()) return false;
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
          return false;
        }
        // Turned off meanwhile. Without the record the watchdog stands down.
        if (!this.#allowed(to)) {
          this.#state.switch = null;
          this.#state.pending = to;
          this.#set('waiting');
          return false;
        }
        const act = this.#o.activate ?? activate;
        try {
          act(this.#o.home, to);
        } catch (e) {
          this.#o.log('update: switch failed', String(e));
          try {
            act(this.#o.home, from);
            this.#state.switch = this.#state.approved = null;
            this.#set('failed', `Could not switch to ${to}: ${(e as Error).message}`);
          } catch (e2) {
            // Keep the switch record: the watchdog retries the restore when its time is up.
            this.#o.log('update: restoring', from, 'failed too; the watchdog will retry', String(e2));
            this.#set('failed', `Could not switch to ${to}, and ${from} is not restored yet: ${(e as Error).message}`);
          }
          return false;
        }
        this.#o.log('update: switched', from, '->', to, '; reloading the extension');
        return true;
      });
      // Outside the lock: the reload ends this process.
      if (switched) this.#o.requestReload(`update to ${to}`);
      return switched;
    } finally {
      if (prepared && !switched) this.#o.endSwitch();
      this.#busy = false;
    }
  }
}

/** Written by a broker when it starts (run/started-<version>): the watchdog counts its time
 *  from the new broker's start, so a slow start is not taken for a failure. */
export function markStarted(home: string, version: string, now = Date.now()) {
  try {
    mkdirSync(layout(home).home + '/run', { recursive: true, mode: 0o700 });
    writeFileSync(join(home, 'run', `started-${version}`), String(now), { mode: 0o600 });
  } catch {
    /* best effort: the watchdog then counts from the switch */
  }
}

function startedAt(home: string, version: string): number | null {
  try {
    const n = Number(readFileSync(join(home, 'run', `started-${version}`), 'utf8'));
    return Number.isFinite(n) ? n : null;
  } catch {
    return null;
  }
}

/** The rollback watchdog: waits for the new version to confirm it came up, counting from the
 *  switch or from the new broker's start, whichever is later (at most three windows from the
 *  switch). If nothing confirms, it switches back, counts the failure (a version that fails
 *  MAX_FAILURES times is marked bad) and removes the version unless a live MCP server uses it.
 *  A state file it cannot read means "keep waiting", never "confirmed". A failed restore or
 *  state write is retried with a growing delay; if all tries fail it returns 'error' and the
 *  launcher's recovery check (bin/recover.mjs) runs it again at the next broker start. Runs
 *  in its own process (the previous version's broker.mjs --update-watchdog). */
export async function runWatchdog(home: string, opts: { timeoutMs?: number; pollMs?: number; retries?: number; retryMs?: number; log?: (...a: unknown[]) => void; onReady?: () => void; activate?: typeof activate; saveState?: typeof saveState } = {}) {
  const timeoutMs = opts.timeoutMs ?? ROLLBACK_AFTER_MS;
  const pollMs = opts.pollMs ?? 1000;
  const log = opts.log ?? (() => {});
  const act = opts.activate ?? activate;
  const save = opts.saveState ?? saveState;
  const initial = loadStateStrict(home);
  const start = initial?.switch;
  if (!start || start.phase !== 'switched') return 'nothing';
  opts.onReady?.();
  const deadline = () => {
    const started = startedAt(home, start.to);
    const from = started !== null && started >= start.at ? started : start.at;
    return Math.min(from + timeoutMs, start.at + 3 * timeoutMs);
  };
  while (Date.now() < deadline()) {
    await new Promise((r) => setTimeout(r, Math.min(pollMs, Math.max(0, deadline() - Date.now()))));
    const s = loadStateStrict(home);
    if (s === null) continue; // unreadable: keep waiting
    if (!s.switch || s.switch.to !== start.to || s.switch.phase !== 'switched') return 'confirmed';
  }
  const tries = opts.retries ?? 5;
  let delay = opts.retryMs ?? 1000;
  for (let attempt = 1; ; attempt++) {
    try {
      return await withUpdateLock(home, () => {
        const s = loadStateStrict(home);
        if (s && (!s.switch || s.switch.to !== start.to || s.switch.phase !== 'switched')) return 'confirmed';
        // Unreadable state: the record read at the start says what to undo.
        const st = s ?? { ...empty(), switch: { ...start } };
        const sw = st.switch!;
        log('update: rolling back', sw.to, '->', sw.from);
        act(home, sw.from);
        const failures = (st.failures[sw.to] ?? 0) + 1;
        st.failures[sw.to] = failures;
        const bad = failures >= MAX_FAILURES;
        if (bad && !st.bad.includes(sw.to)) st.bad.push(sw.to);
        sw.phase = 'rolled-back';
        st.status = 'rolled-back';
        st.message = `${sw.to} did not start within ${Math.round(timeoutMs / 1000)} s; back on ${sw.from}. ` +
          (bad ? 'It will not be tried again.' : autoUpdateEnabledInSettings(home) ? 'It will be tried once more at a later check.' : 'You can install it once more after a new check.');
        st.pending = null;
        st.approved = null;
        save(home, st);
        // A live MCP server started from the failed version (through current, during the
        // window) still loads files from it: leave it then; a later prune removes it.
        if (!versionsInUse(home).has(sw.to)) rmSync(layout(home).versionDir(sw.to), { recursive: true, force: true });
        return 'rolled-back';
      });
    } catch (e) {
      log('update: rollback attempt', attempt, 'failed:', String(e));
      if (attempt >= tries) return 'error';
      await new Promise((r) => setTimeout(r, delay));
      delay *= 2;
    }
  }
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

/** Before a manual install (scripts/install.mjs, under the update lock) writes `version`: other
 *  files may take the place of a version that was already confirmed. They are not confirmed until
 *  the broker and the extension have come up with them. */
export function unconfirmForInstall(home: string, version: string) {
  const s = loadState(home);
  if (s.confirmed === version) saveState(home, { ...s, confirmed: null });
}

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
    s.pending = s.approved = null;
    changed = true;
  }
  if (!changed) return;
  s.status = 'idle';
  s.message = null;
  saveState(home, s);
}

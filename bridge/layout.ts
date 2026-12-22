// The installed layout under ~/.overtake (docs/auto-update.md):
//
//   versions/<version>/   broker.mjs, mcp/server.mjs, extension/, manifest.json (one per release)
//   current -> versions/<version>   switched atomically (a new symlink renamed over the old one)
//   extension/            the folder Chrome loads unpacked: a stable path, contents replaced
//   bin/overtake-broker   the native host launcher; runs current/broker.mjs
//   update.json           the updater's state (last check, bad versions, a switch in progress)
//
// Used by scripts/install.mjs and by the broker's updater. Everything here is owner-only:
// directories 0700, files 0600.

import { constants as fsc, fchmodSync, unlinkSync, readSync, chmodSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync, copyFileSync, statSync, realpathSync, openSync, writeSync, fsyncSync, closeSync, fstatSync } from 'node:fs';
import { randomBytes } from 'node:crypto';
import { basename, dirname, join, relative, sep } from 'node:path';
import { parseVersion, compareVersions } from '../shared/version.ts';
import { safeRelativePath } from './tar.ts';
import { MANIFEST_NAME, sha256 } from './release.ts';
import type { ReleaseManifest } from './release.ts';

/** In the extension folder of an installed release: tells the extension it was loaded from
 *  ~/.overtake/extension (the updater replaces that folder) and not from a development build. */
export const RELEASE_MARKER = 'release.json';
/** In versions/ and in each versions/<v>: written by this code. Only folders that carry it (or
 *  release.json, for the extension folder) are ever replaced or removed, so --home pointed at
 *  a folder with other things in it (a checkout, say) cannot lose them. */
export const MANAGED_MARKER = '.overtake-managed';

export class UnmanagedPathError extends Error {}

function refuse(path: string): never {
  throw new UnmanagedPathError(`Refusing to replace ${path}: Overtake did not create it. Choose another --home, or move it away first.`);
}

function isDir(p: string): boolean {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/** Throws UnmanagedPathError if the home holds extension/, versions/ or current that Overtake
 *  did not make. Absent entries are fine. */
export function assertManagedLayout(home: string) {
  const L = layout(home);
  if (existsSync(L.extension) && !(isDir(L.extension) && existsSync(join(L.extension, RELEASE_MARKER)))) refuse(L.extension);
  if (existsSync(L.versions)) {
    if (!isDir(L.versions)) refuse(L.versions);
    if (!existsSync(join(L.versions, MANAGED_MARKER)) && readdirSync(L.versions).length) refuse(L.versions);
  }
  try {
    if (!lstatSync(L.current).isSymbolicLink()) refuse(L.current);
  } catch (e) {
    if (e instanceof UnmanagedPathError) throw e;
  }
}

export function layout(home: string) {
  return {
    home,
    versions: join(home, 'versions'),
    current: join(home, 'current'),
    extension: join(home, 'extension'),
    state: join(home, 'update.json'),
    lock: join(home, 'run', 'update.lock'),
    versionDir: (v: string) => join(home, 'versions', v),
  };
}

function ownerDir(d: string) {
  mkdirSync(d, { recursive: true, mode: 0o700 });
  chmodSync(d, 0o700);
}

const tmpName = (path: string) => `${path}.tmp-${randomBytes(6).toString('hex')}`;

/** Writes a file atomically (a temporary file renamed into place), owner-only. */
export function writeFileAtomic(path: string, data: string | Buffer, opts: { durable?: boolean; fsync?: (fd: number) => void } = {}) {
  const tmp = tmpName(path);
  if (!opts.durable) {
    writeFileSync(tmp, data, { mode: 0o600 });
    renameSync(tmp, path);
    return;
  }
  // Durable: the data reaches the disk before the rename, and the rename before returning, so
  // a crash or power loss cannot leave an empty or missing file behind.
  const sync = opts.fsync ?? fsyncSync;
  const fd = openSync(tmp, 'w', 0o600);
  try {
    writeSync(fd, typeof data === 'string' ? Buffer.from(data) : data);
    sync(fd);
  } finally {
    closeSync(fd);
  }
  renameSync(tmp, path);
  const dir = openSync(dirname(path), 'r');
  try {
    sync(dir);
  } finally {
    closeSync(dir);
  }
}

/** The version `current` points at, or null without a release layout. */
export function currentVersion(home: string): string | null {
  try {
    const target = readlinkSync(layout(home).current);
    const v = target.split(/[\\/]/).filter(Boolean).pop() ?? '';
    return parseVersion(v) ? v : null;
  } catch {
    return null;
  }
}

/** Installed versions, oldest first. */
export function installedVersions(home: string): string[] {
  try {
    return readdirSync(layout(home).versions).filter((v) => parseVersion(v) && existsSync(join(layout(home).versionDir(v), MANIFEST_NAME))).sort(compareVersions);
  } catch {
    return [];
  }
}

/** Writes a release's files to versions/<version>, replacing an earlier copy. The files are
 *  written to a temporary folder first and renamed into place, so a version folder is either
 *  complete or absent. */
export function writeVersion(home: string, version: string, files: Map<string, Buffer>) {
  if (!parseVersion(version)) throw new Error(`not a release version: ${version}`);
  const L = layout(home);
  assertManagedLayout(home);
  ownerDir(home);
  ownerDir(L.versions);
  writeFileSync(join(L.versions, MANAGED_MARKER), '', { mode: 0o600 });
  const dest = L.versionDir(version);
  if (existsSync(dest) && !existsSync(join(dest, MANAGED_MARKER))) refuse(dest);
  const tmp = tmpName(dest);
  ownerDir(tmp);
  try {
    writeFileSync(join(tmp, MANAGED_MARKER), '', { mode: 0o600 });
    for (const [path, data] of files) {
      if (!safeRelativePath(path)) throw new Error(`unsafe path: ${path}`);
      const out = join(tmp, path);
      // Belt and braces: the path checks above already keep files inside the folder.
      if (relative(tmp, out).startsWith('..')) throw new Error(`unsafe path: ${path}`);
      ownerDir(dirname(out));
      writeFileSync(out, data, { mode: 0o600 });
      chmodSync(out, 0o600);
    }
    if (existsSync(dest)) {
      const old = tmpName(dest);
      renameSync(dest, old);
      renameSync(tmp, dest);
      rmSync(old, { recursive: true, force: true });
    } else renameSync(tmp, dest);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    throw e;
  }
}

/** Checks an unpacked version folder against its manifest (completeness, not authenticity:
 *  the files were verified before they were written). */
export function checkVersionFolder(home: string, version: string): ReleaseManifest {
  const dir = layout(home).versionDir(version);
  const m = JSON.parse(readFileSync(join(dir, MANIFEST_NAME), 'utf8')) as ReleaseManifest;
  if (m.version !== version) throw new Error(`versions/${version} holds ${m.version}`);
  for (const [path, hash] of Object.entries(m.files)) {
    if (!safeRelativePath(path)) throw new Error(`unsafe path in versions/${version}: ${path}`);
    if (sha256(readFileSync(join(dir, path))) !== hash) throw new Error(`versions/${version}/${path} does not match its manifest`);
  }
  return m;
}

function copyTree(from: string, to: string) {
  ownerDir(to);
  for (const name of readdirSync(from)) {
    const src = join(from, name);
    const dst = join(to, name);
    const st = lstatSync(src);
    if (st.isDirectory()) copyTree(src, dst);
    else if (st.isFile()) {
      copyFileSync(src, dst);
      chmodSync(dst, 0o600);
    }
    // Anything else (a link) is not part of a release and is not copied.
  }
}

/** Makes `version` the active one: replaces the contents of the stable extension folder with
 *  the release's extension, then points `current` at the release. Each step is a rename, so
 *  a reader sees the old or the new state, never a mix within one folder. */
export function activate(home: string, version: string) {
  const L = layout(home);
  assertManagedLayout(home);
  const dir = L.versionDir(version);
  if (!existsSync(join(dir, MANIFEST_NAME))) throw new Error(`versions/${version} is not installed`);
  // 1. Extension folder: a fresh copy, swapped in by two renames.
  const next = tmpName(L.extension);
  copyTree(join(dir, 'extension'), next);
  writeFileSync(join(next, RELEASE_MARKER), JSON.stringify({ version }) + '\n', { mode: 0o600 });
  if (existsSync(L.extension)) {
    const old = tmpName(L.extension);
    renameSync(L.extension, old);
    renameSync(next, L.extension);
    rmSync(old, { recursive: true, force: true });
  } else renameSync(next, L.extension);
  chmodSync(L.extension, 0o700);
  // 2. current -> versions/<version>, relative so the link stays inside the home.
  const link = tmpName(L.current);
  symlinkSync(join('versions', version), link);
  renameSync(link, L.current);
}

const MCP_MARK = /^mcp-(\d+)\.version$/;

/** An MCP server running from an installed release records its version here while it runs
 *  (run/mcp-<pid>.version), so pruning keeps that version's folder: its browser_run worker and
 *  recording template load from there long after the server started. Returns a cleanup. */
export function markVersionInUse(home: string, file: string): () => void {
  const versions = (() => {
    try {
      return realpathSync(layout(home).versions) + sep;
    } catch {
      return null;
    }
  })();
  let real: string;
  try {
    real = realpathSync(file);
  } catch {
    return () => {};
  }
  if (!versions || !real.startsWith(versions)) return () => {};
  const version = real.slice(versions.length).split(sep)[0];
  if (!parseVersion(version)) return () => {};
  const mark = join(home, 'run', `mcp-${process.pid}.version`);
  try {
    ownerDir(join(home, 'run'));
    writeFileSync(mark, version + '\n', { mode: 0o600 });
  } catch {
    return () => {};
  }
  return () => rmSync(mark, { force: true });
}

/** Versions that live MCP servers run from. Marks of processes that are gone are removed. */
export function versionsInUse(home: string): Set<string> {
  const used = new Set<string>();
  const run = join(home, 'run');
  let names: string[] = [];
  try {
    names = readdirSync(run);
  } catch {
    return used;
  }
  for (const name of names) {
    const m = MCP_MARK.exec(name);
    if (!m) continue;
    let alive = false;
    try {
      process.kill(Number(m[1]), 0);
      alive = true;
    } catch (e) {
      alive = (e as NodeJS.ErrnoException).code === 'EPERM';
    }
    if (!alive) {
      rmSync(join(run, name), { force: true });
      continue;
    }
    try {
      const v = readFileSync(join(run, name), 'utf8').trim();
      if (parseVersion(v)) used.add(v);
    } catch {
      /* gone meanwhile */
    }
  }
  return used;
}

/** A crash between the two renames in activate() leaves no extension/ folder, only its old and
 *  new copies as extension.tmp-*. Puts back the copy that matches `current` (the old one: current
 *  moves after the folder), or else the newest complete copy. Complete means every extension
 *  file of that version's manifest is in it, unchanged: a copy whose removal was cut short keeps
 *  its markers and can be the newest. Call under the update lock. bin/recover.mjs does the same
 *  without imports. Returns the version restored, or null if nothing was missing or nothing fits. */
export function restoreExtensionFolder(home: string): string | null {
  const L = layout(home);
  if (existsSync(L.extension)) return null;
  const cur = currentVersion(home);
  const copies: { path: string; version: string; mtime: number }[] = [];
  for (const name of readdirSync(home)) {
    if (!/^extension\.tmp-[0-9a-f]{12}$/.test(name)) continue;
    const path = join(home, name);
    try {
      const v = JSON.parse(readFileSync(join(path, RELEASE_MARKER), 'utf8')).version;
      if (!parseVersion(v) || !extensionCopyComplete(home, path, v)) continue;
      copies.push({ path, version: v, mtime: statSync(path).mtimeMs });
    } catch {
      /* incomplete copy */
    }
  }
  copies.sort((a, b) => b.mtime - a.mtime);
  const pick = copies.find((c) => c.version === cur) ?? copies[0];
  if (!pick) return null;
  renameSync(pick.path, L.extension);
  return pick.version;
}

function extensionCopyComplete(home: string, path: string, version: string): boolean {
  try {
    const m = JSON.parse(readFileSync(join(layout(home).versionDir(version), MANIFEST_NAME), 'utf8')) as ReleaseManifest;
    let n = 0;
    for (const [file, hash] of Object.entries(m.files)) {
      if (!file.startsWith('extension/')) continue;
      if (!safeRelativePath(file) || sha256(readFileSync(join(path, file.slice('extension/'.length)))) !== hash) return false;
      n++;
    }
    return n > 0;
  } catch {
    return false;
  }
}

/** Removes versions other than those kept and those live MCP servers run from, and leftovers
 *  of interrupted writes. */
export function pruneVersions(home: string, keep: string[]) {
  const L = layout(home);
  let names: string[] = [];
  try {
    names = readdirSync(L.versions);
  } catch {
    return;
  }
  const cur = currentVersion(home);
  const used = versionsInUse(home);
  if (!existsSync(join(L.versions, MANAGED_MARKER))) return;
  for (const name of names) {
    if (keep.includes(name) || name === cur || used.has(name)) continue;
    // Only what this code wrote: version folders with the marker, and its own temporary folders.
    const ours = /\.tmp-[0-9a-f]{12}$/.test(name) || existsSync(join(L.versions, name, MANAGED_MARKER));
    if (!ours) continue;
    rmSync(join(L.versions, name), { recursive: true, force: true });
  }
  for (const name of readdirSync(home)) {
    if (!/^(extension|current|update\.json)\.tmp-[0-9a-f]+$/.test(name)) continue;
    // Without extension/, a leftover extension copy is what restoreExtensionFolder needs.
    if (name.startsWith('extension.') && !existsSync(L.extension)) continue;
    rmSync(join(home, name), { recursive: true, force: true });
  }
}

/** The recovery script a release carries, and where the launcher runs it from. */
export const RECOVER_IN_RELEASE = 'bin/recover.mjs';

/** Reads a regular file without following a link at the last component. */
const MAX_RECOVER_BYTES = 256 * 1024;

/** O_NONBLOCK so that a FIFO in the place of the file cannot block the broker at open(); the
 *  type and the size are checked on the descriptor before anything is allocated. */
function readRegularNoFollow(path: string): Buffer {
  const fd = openSync(path, fsc.O_RDONLY | (fsc.O_NOFOLLOW ?? 0) | (fsc.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error(`${path} is not a regular file`);
    if (st.size > MAX_RECOVER_BYTES) throw new Error(`${path} is larger than ${MAX_RECOVER_BYTES} bytes`);
    const out = Buffer.alloc(st.size);
    let n = 0;
    while (n < out.length) {
      const r = readSync(fd, out, n, out.length - n, n);
      if (r === 0) break;
      n += r;
    }
    return out.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

/** Refreshes ~/.overtake/bin/recover.mjs from the verified files of `version`, which the caller
 *  has established is the current, confirmed version (never one still on trial). Updates used
 *  not to replace it, so an install that began on an old release kept an old recovery script.
 *
 *  Only that one file: the launcher (bin/overtake-broker) holds this install's own paths (node,
 *  home, log) and stays as the installer wrote it. The script is taken from the version folder
 *  only if it matches the version's manifest. It is replaced atomically (a temporary file in
 *  bin/, created exclusively without following links, fsynced, owner-only, renamed over the
 *  old one, then the folder fsynced), and not at all when the content is identical. A link or
 *  anything but a regular file at the destination, or a bin/ that is not a plain folder we
 *  own, is left alone and reported by throwing. Returns 'absent' for a release without the file
 *  (older releases), 'same' or 'updated'. Call under the update lock. */
/** The new script is in place but the folder could not be synced: it may not survive a power
 *  loss. Not a failure to install. */
export class RecoverDurabilityError extends Error {}

export function refreshRecoverScript(home: string, version: string, hooks: { fsync?: (fd: number) => void; beforeRename?: () => void; write?: (fd: number, buf: Buffer, off: number, len: number) => number } = {}): 'absent' | 'same' | 'updated' {
  if (!parseVersion(version)) throw new Error(`not a release version: ${version}`);
  const dir = layout(home).versionDir(version);
  const manifest = JSON.parse(readFileSync(join(dir, MANIFEST_NAME), 'utf8')) as ReleaseManifest;
  if (manifest.version !== version) throw new Error(`versions/${version} holds ${manifest.version}`);
  const expected = manifest.files?.[RECOVER_IN_RELEASE];
  if (!expected) return 'absent';
  const data = readRegularNoFollow(join(dir, RECOVER_IN_RELEASE));
  if (sha256(data) !== expected) throw new Error(`versions/${version}/${RECOVER_IN_RELEASE} does not match its manifest`);

  const bin = join(home, 'bin');
  const mine = (st: { uid: number }) => typeof process.getuid !== 'function' || st.uid === process.getuid();
  const binStat = lstatSync(bin);
  if (!binStat.isDirectory() || !mine(binStat)) throw new Error(`${bin} is not a plain folder of this user`);
  const dest = join(bin, basename(RECOVER_IN_RELEASE));
  let existing: Buffer | null = null;
  try {
    const st = lstatSync(dest);
    if (!st.isFile() || !mine(st)) throw new Error(`${dest} is not a plain file of this user`);
    existing = readRegularNoFollow(dest);
    if (existing.equals(data)) {
      if (st.mode & 0o077) chmodSync(dest, 0o600);
      return 'same';
    }
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e;
  }
  // Leftovers of an earlier crash (under the update lock nothing else of ours writes here).
  for (const name of readdirSync(bin)) if (/^recover\.mjs\.tmp-[0-9a-f]{12}$/.test(name)) rmSync(join(bin, name), { force: true });
  const tmp = tmpName(dest);
  const sync = hooks.fsync ?? fsyncSync;
  const fd = openSync(tmp, fsc.O_WRONLY | fsc.O_CREAT | fsc.O_EXCL | (fsc.O_NOFOLLOW ?? 0), 0o600);
  try {
    try {
      // writeSync may write less than asked: loop until every byte is out.
      const write = hooks.write ?? ((f, b, o, l) => writeSync(f, b, o, l));
      for (let off = 0; off < data.length;) {
        const n = write(fd, data, off, data.length - off);
        if (!(n > 0)) throw new Error('short write to the temporary recovery script');
        off += n;
      }
      fchmodSync(fd, 0o600);
      sync(fd);
    } finally {
      closeSync(fd);
    }
    // What is about to replace the working script must be exactly the verified one.
    if (sha256(readRegularNoFollow(tmp)) !== expected) throw new Error('the temporary recovery script does not match the manifest');
    hooks.beforeRename?.();
    renameSync(tmp, dest);
  } catch (e) {
    try {
      unlinkSync(tmp);
    } catch {
      /* already gone */
    }
    throw e;
  }
  try {
    const d = openSync(bin, 'r');
    try {
      sync(d);
    } finally {
      closeSync(d);
    }
  } catch (e) {
    throw new RecoverDurabilityError(`installed, but the folder could not be synced: ${String(e)}`);
  }
  return 'updated';
}

/** Which layout the launcher starts: the release one (current/broker.mjs) or the development
 *  one (bin/broker.mjs). A `current` link can outlive a switch to --dev, so it decides nothing. */
export function installedLayout(home: string): 'release' | 'dev' | null {
  try {
    const launcher = readFileSync(join(home, 'bin', 'overtake-broker'), 'utf8');
    // The paths are shell-quoted in the launcher; their last parts are enough.
    if (launcher.includes('/current/broker.mjs')) return 'release';
    if (launcher.includes('/bin/broker.mjs')) return 'dev';
    return null;
  } catch {
    return null;
  }
}

/** Whether `file` (a running script) lives inside this home's versions folder: the broker
 *  updates itself only when it runs from an installed release. */
export function runsFromRelease(home: string, file: string | undefined): boolean {
  if (!file) return false;
  try {
    const versions = realpathSync(layout(home).versions) + sep;
    return realpathSync(file).startsWith(versions);
  } catch {
    return false;
  }
}

/** A holder never keeps the lock this long; past it, a live-looking pid can only be a reused one. */
const LOCK_MAX_AGE_MS = 10 * 60_000;

/** A short-lived lock between the updater, the rollback watchdog, a new broker and the
 *  installer: a directory holding an `owner` file (pid, a random nonce, the time).
 *
 *  - It is created whole: the owner file is written into `<lock>.tmp-<nonce>`, which is then
 *    renamed to `<lock>`, so there is never a lock without an owner.
 *  - It is taken over only when its holder process is gone (or after LOCK_MAX_AGE_MS), by
 *    renaming it to `<lock>.stale-<its nonce>`. A second waiter that judged the same holder
 *    stale fails that rename (the target exists and is not empty), so it cannot take a lock
 *    someone acquired meanwhile.
 *  - It is released by renaming it to `<lock>.stale-<own nonce>` as well, so a waiter that
 *    judged this holder stale before the release cannot take the next holder's lock either.
 *    The `.stale-*` folders are removed 10 minutes after they were retired (by the time the
 *    rename set), not 10 minutes after the lock was made.
 *  - A waiter gives up after about 40 s (`maxWaits` rounds of 50 ms), whether or not its
 *    takeovers fail.
 *
 *  Holders do a few file operations and at most wait for the extension's answer (a few seconds)
 *  and the watchdog's start (10 s). */
export async function withUpdateLock<T>(home: string, fn: () => T | Promise<T>, hooks: { beforeTakeover?: () => Promise<void>; maxWaits?: number } = {}): Promise<T> {
  const lock = layout(home).lock;
  ownerDir(dirname(lock));
  const nonce = randomBytes(8).toString('hex');
  const maxWaits = hooks.maxWaits ?? 800;
  for (let i = 0; ; i++) {
    if (tryCreateLock(lock, nonce)) break;
    // Looked at before its owner, in one stat: if the lock is replaced in between, the owner
    // read shows the new holder, and an age and inode never belong to a different lock.
    const seen = statLock(lock);
    const holder = readLockOwner(lock);
    // No readable owner and not empty: garbage. After LOCK_MAX_AGE_MS it is taken over too,
    // identified by its inode, which a new lock never shares.
    const id = holder ? holder.nonce : seen && Date.now() - seen.mtimeMs > LOCK_MAX_AGE_MS ? `ino-${seen.ino}` : null;
    if (id && (!holder || lockIsStale(holder))) {
      await hooks.beforeTakeover?.();
      if (retireLock(lock, id)) continue;
      // Someone else took it over, or it was released, or the rename cannot be done at all:
      // wait like any other round, so a takeover that keeps failing cannot spin forever.
    }
    if (i >= maxWaits) throw new Error('the update lock is held');
    await new Promise((r) => setTimeout(r, 50));
  }
  try {
    return await fn();
  } finally {
    // Release only our own lock, out of the way first (see above), then tidy up.
    if (readLockOwner(lock)?.nonce === nonce) retireLock(lock, nonce); // false: taken over meanwhile
    cleanStaleLocks(lock);
  }
}

/** Whether a live process holds the update lock right now (an update or an install is at work). */
export function updateLockHeld(home: string): boolean {
  const holder = readLockOwner(layout(home).lock);
  return holder !== null && !lockIsStale(holder);
}

/** Moves the lock out of the way as `<lock>.stale-<id>`. */
function retireLock(lock: string, id: string): boolean {
  try {
    renameSync(lock, `${lock}.stale-${id}`);
    return true;
  } catch {
    return false;
  }
}

function tryCreateLock(lock: string, nonce: string): boolean {
  // An empty lock folder older than 30 s was left by an older version between its mkdir and
  // its owner file: replaced in place by the rename below, which only one waiter can win.
  if (existsSync(lock) && !(isEmptyDir(lock) && lockAge(lock) > 30_000)) return false;
  const tmp = `${lock}.tmp-${nonce}`;
  rmSync(tmp, { recursive: true, force: true });
  mkdirSync(tmp, { mode: 0o700 });
  writeFileSync(join(tmp, 'owner'), `${process.pid} ${nonce} ${Date.now()}\n`, { mode: 0o600 });
  try {
    renameSync(tmp, lock);
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOTEMPTY' || code === 'EEXIST') return false;
    throw e;
  }
  // rename() replaces an empty folder in place: only the owner file says who won.
  return readLockOwner(lock)?.nonce === nonce;
}

function readLockOwner(lock: string): { pid: number; nonce: string; at: number } | null {
  try {
    const [pid, nonce, at] = readFileSync(join(lock, 'owner'), 'utf8').trim().split(' ');
    if (!/^[0-9a-f]{16}$/.test(nonce)) return null;
    return { pid: Number(pid), nonce, at: Number(at) };
  } catch {
    return null;
  }
}

function lockAge(lock: string): number {
  try {
    return Date.now() - statSync(lock).mtimeMs;
  } catch {
    return 0;
  }
}

function isEmptyDir(p: string): boolean {
  try {
    return readdirSync(p).length === 0;
  } catch {
    return false;
  }
}

function statLock(lock: string): { mtimeMs: number; ino: number } | null {
  try {
    return statSync(lock);
  } catch {
    return null;
  }
}

/** Stale when its holder process is gone, or it is older than any holder keeps it. */
function lockIsStale(holder: { pid: number; at: number }): boolean {
  if (Date.now() - holder.at > LOCK_MAX_AGE_MS) return true;
  try {
    process.kill(holder.pid, 0);
    return false;
  } catch (e) {
    return (e as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

/** Leftovers of taken-over locks, kept a while so a late waiter's rename still fails. Aged by
 *  their status-change time, which the rename that retired them sets (on Linux and macOS): a
 *  rename keeps the folder's modification time, so a lock made long ago would otherwise be
 *  removed at once, letting a late waiter's rename to the same name succeed. */
function cleanStaleLocks(lock: string) {
  const dir = dirname(lock);
  const name0 = lock.slice(dir.length + 1);
  try {
    for (const name of readdirSync(dir)) {
      if (!name.startsWith(`${name0}.stale-`) && !name.startsWith(`${name0}.tmp-`)) continue;
      const p = join(dir, name);
      if (Date.now() - statSync(p).ctimeMs > 10 * 60_000) rmSync(p, { recursive: true, force: true });
    }
  } catch {
    /* best effort */
  }
}

// Which host files an agent may read or write through the MCP tools (upload, downloads save,
// screenshot and trace paths, report export, script files). The agent runs with the user's
// rights, so the tools refuse the places where one written or read file changes what the user's
// account does: shell and tool config in home dot-folders, ~/Library, and Overtake's own state
// (token, socket, install). Writes are also refused into any "." file or folder deeper under the
// home folder (project settings that tools run). The opt-out is the user's MCP config, never a
// tool parameter.
import { closeSync, fchmodSync, lstatSync, mkdirSync, openSync, readlinkSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { overtakeHome } from '../bridge/paths.ts';
import { OvertakeError, ErrorCode } from '../shared/protocol.ts';
import { refusedPageUrl } from '../shared/local-url.ts';

export type PathMode = 'read' | 'write';
export interface PathGuardOptions {
  home?: string;
  overtakeHome?: string;
  /** Absolute roots exempt from the home rules. Default: OVERTAKE_ALLOW_PATHS. */
  allow?: string[];
}

const ALLOW_ENV = 'OVERTAKE_ALLOW_PATHS';
/** Folders under the Overtake home that hold output the agent may read back (not write). */
const READABLE_OUTPUT = new Set(['reports', 'recordings', 'captures']);
/** Folders under ~/Library that hold the user's cloud documents. */
const LIBRARY_DOCUMENTS = new Set(['mobile documents', 'cloudstorage']);

const fold = (s: string) => (process.platform === 'darwin' || process.platform === 'win32' ? s.toLowerCase() : s);

/** The real path of p, also when p does not exist yet: the nearest existing ancestor resolved,
 *  plus the remaining names. A dangling symlink is followed, so writing through it is seen. */
function realish(p: string, depth = 0): string {
  if (depth > 32) throw new OvertakeError(ErrorCode.BAD_REQUEST, `Too many symbolic links to resolve: ${p}`);
  // ".." after a symlink means the parent of the link's target, so it is taken physically
  // (the part before it resolved first), never by name. Agent paths have none (refused before
  // this); a symlink's target can.
  const parts = p.split(/[\\/]/);
  const up = parts.indexOf('..');
  if (up >= 0) return realish(dirname(realish(parts.slice(0, up).join(sep) || sep, depth + 1)) + sep + parts.slice(up + 1).join(sep), depth + 1);
  const abs = resolve(p);
  const rest: string[] = [];
  let cur = abs;
  for (;;) {
    try {
      return join(realpathSync.native(cur), ...rest);
    } catch (e) {
      // Missing or dangling is fine; anything else (too many links, no permission) cannot be vouched for.
      const code = (e as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') throw new OvertakeError(ErrorCode.BAD_REQUEST, `Cannot resolve ${p}: ${code ?? (e as Error).message}`);
    }
    let link: string | null = null;
    let exists = false;
    try {
      const st = lstatSync(cur);
      exists = true;
      if (st.isSymbolicLink()) link = readlinkSync(cur);
    } catch {
      // Not there at all.
    }
    // There, not a link, and still not resolvable (macOS /.vol/<device>/<inode> names a folder
    // by number): its real place, and so which rule applies, is unknown.
    if (exists && link === null) throw new OvertakeError(ErrorCode.BAD_REQUEST, `Cannot resolve ${p}: it exists but has no real path`);
    if (link !== null) return join(realish(isAbsolute(link) ? link : realish(dirname(cur), depth + 1) + sep + link, depth + 1), ...rest);
    const parent = dirname(cur);
    if (parent === cur) return abs;
    rest.unshift(cur.slice(parent.length).replace(/^[\\/]+/, ''));
    cur = parent;
  }
}

type FileId = { dev: bigint; ino: bigint };
function fileId(p: string): FileId | null {
  try {
    const s = statSync(p, { bigint: true, throwIfNoEntry: false });
    return s ? { dev: s.dev, ino: s.ino } : null;
  } catch {
    return null;
  }
}
function isFolder(p: string): boolean {
  try {
    return statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;
  } catch {
    return false;
  }
}
const sameFile = (a: FileId | null, b: FileId | null) => !!a && !!b && a.dev === b.dev && a.ino === b.ino;

/** Path segments of child under root (folded for case), or null when it is not inside. */
function under(root: string, child: string): string[] | null {
  const r = fold(root), c = fold(child);
  if (c === r) return [];
  const prefix = r.endsWith(sep) ? r : r + sep;
  return c.startsWith(prefix) ? c.slice(prefix.length).split(sep).filter(Boolean) : null;
}

/** Like under, but also when child reaches root under another name: one folder can have two
 *  real paths (macOS /System/Volumes/Data/Users/... is /Users/..., a Linux bind mount), so the
 *  ancestors of child are compared with root by file identity too. */
function within(root: string, child: string): string[] | null {
  const named = under(root, child);
  if (named) return named;
  const id = fileId(root);
  if (!id) return null;
  const rest: string[] = [];
  for (let cur = child; ;) {
    if (sameFile(fileId(cur), id)) return rest;
    const parent = dirname(cur);
    if (parent === cur) return null;
    rest.unshift(fold(cur.slice(parent.length).replace(/^[\\/]+/, '')));
    cur = parent;
  }
}

/** Folders whose entries name a file by number (device and inode, an open file descriptor, a
 *  process) rather than by place, so the folders above the file cannot be checked: macOS /.vol,
 *  /dev/fd (and /dev/stdin and the like, links into it), and Linux /proc. */
const BY_NUMBER = ['/.vol', '/dev/fd', '/proc'];

/** The macOS data volume, where /Users and the rest of the writable system also live. */
const DATA_VOLUME = '/System/Volumes/Data';

/** Whether the folder dir has root inside it (or is root). Reading a folder (a folder upload, a
 *  dropped folder) gives the page every file below it, hidden ones included. */
function holds(dir: string, root: string): boolean {
  if (under(dir, root)) return true;
  const id = fileId(dir);
  if (!id) return false;
  const paths = [root];
  if (process.platform === 'darwin' && !under(DATA_VOLUME, root)) paths.push(DATA_VOLUME + root);
  for (const p of paths) {
    for (let cur = p; ; cur = dirname(cur)) {
      if (sameFile(fileId(cur), id)) return true;
      if (dirname(cur) === cur) break;
    }
  }
  return false;
}

function allowRoots(opts: PathGuardOptions): string[] {
  const list = opts.allow ?? (process.env[ALLOW_ENV] ?? '').split(delimiter);
  return list.map((s) => s.trim()).filter((s) => s && isAbsolute(s)).map((s) => realish(s));
}

const refuse = (path: string, what: string, hint: string): never => {
  throw new OvertakeError(ErrorCode.BAD_REQUEST, `${path} is not allowed: ${what}. ${hint}`);
};

const OPT_OUT = `If you need it, the user can allow a folder in the MCP server config with ${ALLOW_ENV} (absolute folders separated by "${delimiter}"). A tool parameter cannot.`;

/** Throws BAD_REQUEST when the agent may not read or write this host path. */
export function checkHostPath(path: string, mode: PathMode, opts: PathGuardOptions = {}): void {
  if (!isAbsolute(path)) throw new OvertakeError(ErrorCode.BAD_REQUEST, `Path must be absolute: ${path}`);
  // "a/../b" means something else once a/ is a symlink; resolving it by name would check the wrong file.
  if (path.split(/[\\/]/).includes('..')) throw new OvertakeError(ErrorCode.BAD_REQUEST, `Path must not contain "..": ${path}`);
  const byNumber = (p: string) => BY_NUMBER.some((root) => under(root, p));
  if (byNumber(path)) refuse(path, 'it names a file by number, not by its place', 'Use the path of the file itself.');
  const real = realish(path);
  if (byNumber(real)) refuse(path, 'it leads to a file named by number, not by its place', 'Use the path of the file itself.');
  const state = realish(opts.overtakeHome ?? overtakeHome());
  const home = realish(opts.home ?? homedir());
  const allowed = () => allowRoots(opts).some((root) => within(root, real));

  // A folder handed to the page (raw file lists) gives it everything below, hidden files too.
  if (mode === 'read' && isFolder(real)) {
    if (holds(real, state)) refuse(path, 'this folder holds the Overtake state folder', 'Pick a folder inside it that holds only what the page needs.');
    if (holds(real, home) && !allowed()) refuse(path, 'this folder holds the home folder (with its dot-folders and ~/Library)', `Pick a folder inside it that holds only what the page needs. ${OPT_OUT}`);
  }

  // Overtake's own state: never writable; readable only where it holds output. The allow list
  // does not lift this (the token, the socket and the install files live here).
  const own = within(state, real);
  if (own) {
    if (mode === 'write') refuse(path, 'writing into the Overtake state folder', 'Reports, recordings and captures are written by Overtake itself.');
    if (!own.length || !READABLE_OUTPUT.has(own[0]!)) refuse(path, 'the Overtake state folder holds the token and install files', 'Only reports, recordings and captures can be read from it.');
    return;
  }

  const rel = within(home, real);
  if (!rel?.length) return;
  if (allowed()) return;
  const first = rel[0]!;
  if (first.startsWith('.')) refuse(path, `home folders that start with "." hold shell, SSH, cloud and tool settings (${first})`, OPT_OUT);
  if (first === fold('Library')) {
    if (!(rel[1] && LIBRARY_DOCUMENTS.has(rel[1].toLowerCase()))) refuse(path, '~/Library holds launch agents, keychains and app data', OPT_OUT);
  }
  // Deeper down, a file or folder that starts with "." is mostly settings that a tool loads and
  // runs (a project's .git/config hooks, .envrc, .vscode/tasks.json, .mcp.json): writing one
  // runs code as the user later. Reading them stays allowed.
  if (mode === 'write') {
    const dot = rel.find((s) => s.startsWith('.'));
    if (dot) refuse(path, `files and folders that start with "." hold settings that tools load and run, such as .git/config, .envrc, .vscode/tasks.json and .mcp.json (${dot})`, `Write it to a folder with no "." name in its path. ${OPT_OUT}`);
  }
}

/** Throws BAD_REQUEST when url would open a local file as a page, or is no page (javascript:). The
 *  extension refuses these too, and also stops a Space tab that gets to one another way. */
export function checkPageUrl(url: unknown): void {
  const refused = refusedPageUrl(url);
  if (refused) throw new OvertakeError(ErrorCode.BAD_REQUEST, refused);
}

const exists = (e: unknown, path: string): never => {
  if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new OvertakeError(ErrorCode.BAD_REQUEST, `${path} already exists; pass overwrite: true to replace it.`);
  throw e;
};

/** Throws BAD_REQUEST when the agent may not write path, when something is already there (a
 *  file, a folder, or a symlink, dangling or not) and overwrite is not set, or when the path
 *  cannot hold a file (it is a folder, or a folder on its way is a file). */
export function checkHostWrite(path: string, overwrite = false, opts: PathGuardOptions = {}): void {
  checkHostPath(path, 'write', opts);
  try {
    lstatSync(path);
  } catch (e) {
    const code = (e as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') return;
    if (code === 'ENOTDIR') throw new OvertakeError(ErrorCode.BAD_REQUEST, `${path} cannot be written: a folder on its way is a file.`);
    throw e;
  }
  if (!overwrite) exists({ code: 'EEXIST' }, path);
  if (isFolder(path)) throw new OvertakeError(ErrorCode.BAD_REQUEST, `${path} is a folder; give the path of a file.`);
}

/** Write bytes to a path the agent chose (screenshot, trace), owner-only, after the path rules.
 *  Never over an existing file unless overwrite is set: the check and the write are one step
 *  (O_EXCL), so a file that appears in between is not replaced either. A replaced file is made
 *  owner-only too (the mode given to open applies only to a new file). */
export function writeHostFile(path: string, data: string | Uint8Array, overwrite = false, opts: PathGuardOptions = {}): void {
  checkHostPath(path, 'write', opts);
  mkdirSync(dirname(path), { recursive: true });
  let fd: number;
  try {
    fd = openSync(path, overwrite ? 'w' : 'wx', 0o600);
  } catch (e) {
    return exists(e, path);
  }
  try {
    fchmodSync(fd, 0o600);
    writeFileSync(fd, data);
  } finally {
    closeSync(fd);
  }
}

/** For output that cannot be made again (a trace that has ended): written to path as
 *  writeHostFile does, or, when that fails after the checks before it (a file appeared there,
 *  the disk refused), to the captures folder, with a warning that says why. */
export function writeHostFileOrCapture(path: string, data: string | Uint8Array, overwrite: boolean, captureName: string, opts: PathGuardOptions = {}): { savedTo: string; warning?: string } {
  try {
    writeHostFile(path, data, overwrite, opts);
    return { savedTo: path };
  } catch (e) {
    const savedTo = writeCaptureFile(captureName, data, opts.overtakeHome);
    return { savedTo, warning: `${path} could not be written (${(e as Error).message}); saved to ${savedTo} instead.` };
  }
}

/** Write bytes for a capture (screenshot, trace) that has no user-given path: under the Overtake
 *  state folder, owner-only, and never over an existing file. Returns the path. */
export function writeCaptureFile(name: string, data: string | Uint8Array, home = overtakeHome()): string {
  const dir = join(home, 'captures');
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, name);
  writeFileSync(file, data, { mode: 0o600, flag: 'wx' });
  return file;
}

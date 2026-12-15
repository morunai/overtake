// Which host files an agent may read or write through the MCP tools (upload, downloads save,
// screenshot and trace paths, report export, script files). The agent runs with the user's
// rights, so the tools refuse the places where one written or read file changes what the user's
// account does: shell and tool config in home dot-folders, ~/Library, and Overtake's own state
// (token, socket, install). The opt-out is the user's MCP config, never a tool parameter.
import { lstatSync, mkdirSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, isAbsolute, join, resolve, sep } from 'node:path';
import { overtakeHome } from '../bridge/paths.ts';
import { OvertakeError, ErrorCode } from '../shared/protocol.ts';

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
  const abs = resolve(p);
  if (depth > 16) throw new OvertakeError(ErrorCode.BAD_REQUEST, `Too many symbolic links to resolve: ${p}`);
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
    try {
      if (lstatSync(cur).isSymbolicLink()) link = readlinkSync(cur);
    } catch {
      // Not there at all.
    }
    if (link !== null) return join(realish(resolve(realish(dirname(cur), depth + 1), link), depth + 1), ...rest);
    const up = dirname(cur);
    if (up === cur) return abs;
    rest.unshift(cur.slice(up.length).replace(/^[\\/]+/, ''));
    cur = up;
  }
}

/** Path segments of child under root (folded for case), or null when it is not inside. */
function under(root: string, child: string): string[] | null {
  const r = fold(root), c = fold(child);
  if (c === r) return [];
  const prefix = r.endsWith(sep) ? r : r + sep;
  return c.startsWith(prefix) ? c.slice(prefix.length).split(sep).filter(Boolean) : null;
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
  const real = realish(path);

  // Overtake's own state: never writable; readable only where it holds output. The allow list
  // does not lift this (the token, the socket and the install files live here).
  const own = under(realish(opts.overtakeHome ?? overtakeHome()), real);
  if (own) {
    if (mode === 'write') refuse(path, 'writing into the Overtake state folder', 'Reports, recordings and captures are written by Overtake itself.');
    if (!own.length || !READABLE_OUTPUT.has(own[0]!)) refuse(path, 'the Overtake state folder holds the token and install files', 'Only reports, recordings and captures can be read from it.');
    return;
  }

  const rel = under(realish(opts.home ?? homedir()), real);
  if (!rel?.length) return;
  if (allowRoots(opts).some((root) => under(root, real))) return;
  const first = rel[0]!;
  if (first.startsWith('.')) refuse(path, `home folders that start with "." hold shell, SSH, cloud and tool settings (${first})`, OPT_OUT);
  if (first === fold('Library')) {
    if (!(rel[1] && LIBRARY_DOCUMENTS.has(fold(rel[1])))) refuse(path, '~/Library holds launch agents, keychains and app data', OPT_OUT);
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

import { readlink } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { basename } from 'node:path';
import { BROWSERS } from '../scripts/platform.mjs';
import type { BrowserIdentity } from '../shared/protocol.ts';

const exec = promisify(execFile);

async function parentExecutable(os: string, ppid: number): Promise<string> {
  if (os === 'linux') return readlink(`/proc/${ppid}/exe`);
  if (os === 'darwin') return (await exec('ps', ['-o', 'comm=', '-p', String(ppid)], { encoding: 'utf8' })).stdout.trim();
  return '';
}

/** Identify the browser that launched the native host, independently of installed browsers. */
export async function identifyBrowser(
  os = process.platform,
  ppid = process.ppid,
  read: (os: string, ppid: number) => Promise<string> = parentExecutable,
): Promise<BrowserIdentity> {
  let executable = '';
  try { executable = (await read(os, ppid)).trim(); } catch { /* Parent may have exited. */ }
  for (const [key, info] of Object.entries(BROWSERS)) {
    const knownPaths = info.paths[os] ?? [];
    const match = knownPaths.some((path) => {
      if (path === executable) return true;
      // App bundles can be installed outside /Applications.
      const bundle = path.match(/\/([^/]+\.app)\//)?.[1];
      return !!bundle && executable.includes(`/${bundle}/`);
    });
    if (match) return { key, name: info.displayName };
  }
  return { key: 'unknown', name: basename(executable) || 'unknown' };
}

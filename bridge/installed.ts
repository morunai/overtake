// What the MCP launcher (mcp/launcher.ts) needs to know about the install, read from disk:
// which version is active, whether an update is being installed right now, and whether the
// active version may replace a running MCP server. Reads only; no dependencies.

import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { currentVersion, layout, updateLockHeld } from './layout.ts';
import { compareVersions, parseVersion } from '../shared/version.ts';

/** A switch record older than this has no watchdog left to finish it (bin/recover.mjs undoes it
 *  at the next broker start), so nobody should wait for it. */
const SWITCH_MAX_MS = 200_000;

export interface InstallState {
  /** The version `current` points at. */
  active: string | null;
  /** An update is being installed or waits for its confirmation. */
  installing: boolean;
  /** Set while the active version is on trial: the version it came from. */
  trialFrom: string | null;
  /** The active version, if its broker confirmed it (its own extension connected to it, or it
   *  passed the trial after an update); null on trial, after a rollback, or when in doubt.
   *  minSession: sessions that started with an older server than this must not move to it. */
  usable: { version: string; minSession: string } | null;
}

export function installState(home: string, now = Date.now()): InstallState {
  let s: Record<string, any> | null = null;
  try {
    s = JSON.parse(readFileSync(layout(home).state, 'utf8'));
  } catch {
    /* absent or unreadable: nothing is confirmed */
  }
  const active = currentVersion(home);
  const sw = s?.switch;
  const trial = sw?.phase === 'switched';
  return {
    active,
    installing: (trial && now - sw.at < SWITCH_MAX_MS) || updateLockHeld(home),
    trialFrom: trial && sw.to === active && parseVersion(sw.from) ? sw.from : null,
    usable: active && s?.confirmed === active && !trial && !rejected(s, active) ? release(home, active) : null,
  };
}

function rejected(s: Record<string, any>, version: string): boolean {
  return (Array.isArray(s.bad) && s.bad.includes(version)) || (s.switch?.phase === 'rolled-back' && s.switch.to === version);
}

const manifest = (home: string, version: string) => JSON.parse(readFileSync(join(layout(home).versionDir(version), 'manifest.json'), 'utf8'));

/** The MCP server of a version, or null when its folder has none. Releases before the launcher
 *  have it under the name the launcher has now; their manifest has no `session`. */
export function serverFile(home: string, version: string): string | null {
  const dir = join(layout(home).versionDir(version), 'mcp');
  const main = join(dir, 'server-main.mjs');
  if (existsSync(main)) return main;
  const old = join(dir, 'server.mjs');
  try {
    return manifest(home, version).session === undefined && existsSync(old) ? old : null;
  } catch {
    return null;
  }
}

function release(home: string, version: string): InstallState['usable'] {
  try {
    const m = manifest(home, version);
    const minSession = m.session?.min ?? '0.0.0';
    if (m.version !== version || !parseVersion(minSession) || compareVersions(minSession, version) > 0) return null;
    return { version, minSession };
  } catch {
    return null;
  }
}

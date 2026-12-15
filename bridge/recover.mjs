// Run by the native host launcher (bin/overtake-broker) before every broker start, from a copy
// in ~/.overtake/bin that updates do not replace. If an update switch was never confirmed and
// its rollback window is long over (the watchdog process died, the machine slept or rebooted),
// it runs the previous version's watchdog, which switches back at once. Plain JavaScript with
// no imports beyond Node's own, so a broken release cannot break it. Never fails the launch.
import { existsSync, readFileSync, readdirSync, renameSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

// Longer than the watchdog's longest window (three times 60 s), so the watchdog started here
// acts at once instead of waiting.
const OVERDUE_MS = 200_000;
const home = process.env.OVERTAKE_HOME || join(homedir(), '.overtake');
try {
  const sw = JSON.parse(readFileSync(join(home, 'update.json'), 'utf8'))?.switch;
  if (sw && sw.phase === 'switched' && typeof sw.at === 'number' && Date.now() - sw.at > OVERDUE_MS && /^\d{1,6}\.\d{1,6}\.\d{1,6}$/.test(sw.from)) {
    const watchdog = join(home, 'versions', sw.from, 'broker.mjs');
    if (existsSync(watchdog)) {
      spawnSync(process.execPath, [watchdog, '--update-watchdog'], { stdio: 'ignore', timeout: 30_000, env: { ...process.env, OVERTAKE_HOME: home } });
    }
  }
} catch {
  // No state, or unreadable: nothing to recover here.
}

// A crash between the two renames of a switch leaves no extension/ folder, only its copies
// (extension.tmp-*): put back the one that matches `current`, or the newest complete one, as
// bridge/layout.ts restoreExtensionFolder does. Looked at twice, half a second apart, so a
// switch in progress in another process (a gap of microseconds) is not mistaken for a crash.
try {
  const ext = join(home, 'extension');
  const missing = () => !existsSync(ext);
  if (missing()) {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 500);
    if (missing()) {
      let cur = null;
      try {
        cur = JSON.parse(readFileSync(join(home, 'current', 'manifest.json'), 'utf8')).version;
      } catch {
        /* no current */
      }
      const copies = [];
      for (const name of readdirSync(home)) {
        if (!/^extension\.tmp-[0-9a-f]{12}$/.test(name)) continue;
        const path = join(home, name);
        try {
          const v = JSON.parse(readFileSync(join(path, 'release.json'), 'utf8')).version;
          if (typeof v === 'string' && existsSync(join(path, 'manifest.json'))) copies.push({ path, v, mtime: statSync(path).mtimeMs });
        } catch {
          /* incomplete copy */
        }
      }
      // Newest first: an older copy of the same version can be the remains of an interrupted delete.
      copies.sort((a, b) => b.mtime - a.mtime);
      const pick = copies.find((c) => c.v === cur) ?? copies[0];
      if (pick && missing()) renameSync(pick.path, ext);
    }
  }
} catch {
  // Best effort; the broker tries again under the update lock when it starts.
}

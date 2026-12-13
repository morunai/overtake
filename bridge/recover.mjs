// Run by the native host launcher (bin/overtake-broker) before every broker start, from a copy
// in ~/.overtake/bin that updates do not replace. If an update switch was never confirmed and
// its rollback window is long over (the watchdog process died, the machine slept or rebooted),
// it runs the previous version's watchdog, which switches back at once. Plain JavaScript with
// no imports beyond Node's own, so a broken release cannot break it. Never fails the launch.
import { existsSync, readFileSync } from 'node:fs';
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

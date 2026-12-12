// GNOME focus guard: keeps new Space windows from taking the focus on GNOME (mutter).
//
// Under its default focus-new-windows 'smart', mutter gives every new window the focus,
// whatever Chrome asks (`focused: false`), and Wayland gives apps no way to ask otherwise.
// With 'strict', a new window opens without the focus. While the extension opens a Space
// window, the broker switches the setting to 'strict' for a short lease, then puts the
// user's value back. The value to restore is written to a file first, so a broker that dies
// mid-lease repairs it on its next start. Only the extension can ask for a lease (agents
// cannot), the command and its arguments are fixed, and a user who already chose 'strict'
// is left alone.

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';

/** Runs `gsettings` with these arguments and resolves its standard output. */
export type GSettings = (args: string[]) => Promise<string>;

const SCHEMA = 'org.gnome.desktop.wm.preferences';
const KEY = 'focus-new-windows';
const MAX_LEASE_MS = 3000;

export const runGSettings: GSettings = (args) => new Promise((resolve, reject) => {
  execFile('gsettings', args, { timeout: 2000 }, (err, stdout) => (err ? reject(err) : resolve(String(stdout))));
});

/** Whether this is a GNOME session on Wayland, where the guard applies. */
export function gnomeWayland(env: NodeJS.ProcessEnv = process.env, platform: string = process.platform): boolean {
  if (platform !== 'linux') return false;
  const desktops = (env.XDG_CURRENT_DESKTOP || '').split(':').map((d) => d.trim().toUpperCase());
  const wayland = env.XDG_SESSION_TYPE === 'wayland' || (!!env.WAYLAND_DISPLAY && !env.DISPLAY);
  return wayland && desktops.includes('GNOME');
}

/** The user can turn the guard off with {"gnomeFocusGuard": false} in ~/.overtake/settings.json. */
export function guardEnabledInSettings(home: string): boolean {
  try {
    const s = JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));
    return s?.gnomeFocusGuard !== false;
  } catch {
    return true;
  }
}

type Mode = 'smart' | 'strict';

function parseMode(out: string): Mode | null {
  const m = /^'(smart|strict)'$/.exec(out.trim());
  return m ? (m[1] as Mode) : null;
}

export class FocusGuard {
  readonly #gs: GSettings;
  readonly #stateFile: string;
  readonly #log: (...a: unknown[]) => void;
  #available = false;
  #saved: Mode | null = null; // the user's value while a lease holds 'strict'
  #until = 0;
  #timer: ReturnType<typeof setTimeout> | null = null;
  #restoreTries = 0;
  #queue: Promise<unknown> = Promise.resolve();

  constructor(opts: { stateFile: string; gsettings?: GSettings; log?: (...a: unknown[]) => void }) {
    this.#gs = opts.gsettings ?? runGSettings;
    this.#stateFile = opts.stateFile;
    this.#log = opts.log ?? (() => {});
  }

  get available() {
    return this.#available;
  }

  /** Repairs a lease a previous broker left behind, then checks that the setting is readable. */
  async init(applies: boolean): Promise<boolean> {
    await this.#serial(() => this.#recover());
    if (!applies) return (this.#available = false);
    this.#available = (await this.#read()) !== null;
    this.#log('GNOME focus guard', this.#available ? 'available' : 'unavailable (focus-new-windows not readable)');
    return this.#available;
  }

  /** Holds 'strict' for at least `ms` from now. Resolves true when new windows open without the
   *  focus. A request still queued at `expires` (the asker stopped waiting) changes nothing. */
  hold(ms: number, expires?: number): Promise<boolean> {
    const lease = Math.max(0, Math.min(MAX_LEASE_MS, Math.round(ms) || 0));
    return this.#serial(async () => {
      if (!this.#available) return false;
      if (typeof expires === 'number' && Date.now() > expires) return false;
      if (this.#saved) {
        // A lease, or a restore still pending: report it only if 'strict' really holds.
        if ((await this.#read()) !== 'strict') return false;
        this.#extend(Date.now() + lease);
        return true;
      }
      const current = await this.#read();
      if (current === null) return false;
      if (current === 'strict') return true; // the user's own choice: nothing to do or undo
      writeFileSync(this.#stateFile, JSON.stringify({ restore: current }) + '\n', { mode: 0o600 });
      if (!(await this.#write('strict'))) {
        // A failed or timed-out set may still have been applied. Drop the record only when a
        // read shows the value unchanged; otherwise restore it as for any lease.
        if ((await this.#read()) === current) {
          this.#forget();
          return false;
        }
        this.#saved = current;
        this.#extend(Date.now());
        return false;
      }
      this.#saved = current;
      // The lease runs from the switch, so a slow gsettings does not shorten it.
      this.#extend(Date.now() + lease);
      return true;
    });
  }

  /** Ends a lease now (broker shutdown). */
  release(): Promise<void> {
    return this.#serial(() => this.#restore());
  }

  #extend(until: number) {
    this.#until = Math.max(this.#until, until);
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = setTimeout(() => void this.release(), Math.max(0, this.#until - Date.now()));
  }

  async #restore() {
    if (this.#timer) clearTimeout(this.#timer);
    this.#timer = null;
    this.#until = 0;
    const saved = this.#saved;
    if (!saved) return;
    // Put the value back only if it is still ours: a change the user made meanwhile stays.
    const current = await this.#read();
    const done = current === 'strict' ? await this.#putBack(saved) : current !== null;
    if (!done) {
      // Keep the record: try again shortly, and a later broker start repairs it if this one
      // stops first.
      if (++this.#restoreTries <= 5) this.#timer = setTimeout(() => void this.release(), 2000);
      return;
    }
    this.#saved = null;
    this.#restoreTries = 0;
    this.#forget();
  }

  async #recover() {
    if (!existsSync(this.#stateFile)) return;
    let restore: Mode | null = null;
    try {
      restore = parseMode(`'${JSON.parse(readFileSync(this.#stateFile, 'utf8'))?.restore}'`);
    } catch {
      /* unreadable: just drop it */
    }
    if (restore && restore !== 'strict') {
      const current = await this.#read();
      if (current === null) return; // keep the record for a later start
      if (current === 'strict') {
        if (!(await this.#putBack(restore))) return;
        this.#log('GNOME focus guard: restored focus-new-windows', restore, 'after an interrupted lease');
      }
    }
    this.#forget();
  }

  #forget() {
    try {
      unlinkSync(this.#stateFile);
    } catch {
      /* already gone */
    }
  }

  async #read(): Promise<Mode | null> {
    try {
      return parseMode(await this.#gs(['get', SCHEMA, KEY]));
    } catch {
      return null;
    }
  }

  /** Puts the user's value back. A reset first, so a value the user never set stays unset
   *  (and follows the desktop default); a set only if the default differs from it. */
  async #putBack(mode: Mode): Promise<boolean> {
    try {
      await this.#gs(['reset', SCHEMA, KEY]);
      if ((await this.#read()) === mode) return true;
    } catch {
      /* fall back to a set */
    }
    return this.#write(mode);
  }

  /** Sets the value and reads it back: gsettings can exit 0 when dconf did not take it. */
  async #write(mode: Mode): Promise<boolean> {
    try {
      await this.#gs(['set', SCHEMA, KEY, mode]);
      if ((await this.#read()) === mode) return true;
      this.#log('GNOME focus guard: focus-new-windows did not change to', mode);
      return false;
    } catch (e) {
      this.#log('GNOME focus guard: gsettings set failed', String((e as Error)?.message || e).slice(0, 200));
      return false;
    }
  }

  #serial<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.#queue.then(fn, fn);
    this.#queue = run.catch(() => {});
    return run;
  }
}

// Theme choice for the Spaces overview: Auto follows the system, Light and Dark are fixed.
// The choice lives in chrome.storage.local (the source of truth); localStorage keeps a copy so
// theme-init.ts can apply it synchronously before first paint.
export type Choice = 'auto' | 'light' | 'dark';
export type Resolved = 'light' | 'dark';

export const STORAGE_KEY = 'overviewTheme';
export const CHOICES: readonly Choice[] = ['auto', 'light', 'dark'];

/** Anything that is not a known choice is Auto. */
export function parseChoice(v: unknown): Choice {
  return v === 'light' || v === 'dark' ? v : 'auto';
}

export function resolve(choice: Choice, systemDark: boolean): Resolved {
  return choice === 'auto' ? (systemDark ? 'dark' : 'light') : choice;
}

export function apply(root: HTMLElement, choice: Choice, systemDark: boolean) {
  root.dataset.choice = choice;
  root.dataset.theme = resolve(choice, systemDark);
}

export function readMirror(): Choice | null {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return v === null ? null : parseChoice(v);
  } catch {
    return null;
  }
}

export function writeMirror(choice: Choice) {
  try {
    localStorage.setItem(STORAGE_KEY, choice);
  } catch { /* storage may be unavailable; the stored choice still applies on the next async read */ }
}

/** Read the stored choice: Auto when none is stored, null when the read fails (keep what is shown). */
export async function loadChoice(): Promise<Choice | null> {
  try {
    const r = await chrome.storage.local.get(STORAGE_KEY);
    return parseChoice(r[STORAGE_KEY]);
  } catch {
    return null;
  }
}

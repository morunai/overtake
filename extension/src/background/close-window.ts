// Closing a Space's window without reporting success while it is still open, and without
// closing a tab of the person's. chrome.windows.remove() resolves before the window is gone,
// and the browser may keep it open to ask a question:
//   - "Leave site?" when a page has a beforeunload handler (every Chromium browser);
//   - "Close all tabs?" when the window has several tabs (Brave's default). Closing the last
//     tab under that prompt crashes Brave 159, so Overtake never opens that prompt: in Brave
//     a Space's tabs are closed one by one instead, which asks nothing.
// After a window close was requested and refused, Chrome finishes it as soon as the tab that
// blocked it goes, taking every other tab along. So once that happened, tabs are closed one by
// one only while the window holds none of the person's.

export interface CloseTab { id: number; /** The agent's, or one of Overtake's own pages. */ mine: boolean }

export interface CloseHost {
  /** The window's tabs, read live; null when the window is gone. */
  tabs(): Promise<CloseTab[] | null>;
  removeWindow(): Promise<unknown>;
  removeTab(tabId: number): Promise<unknown>;
  /** Whether the close may still go on (the agent was not stopped or taken over meanwhile). */
  mayContinue(): boolean;
  /** Whether to close a page that asks "Leave site?" without the person's answer. */
  mayForce(): boolean;
  sleep(ms: number): Promise<unknown>;
}

export interface CloseOutcome {
  gone: boolean;
  /** Tabs of the person's still in the window, and the agent's that did not close. */
  kept: number[];
  left: number[];
}

export const CLOSE_WAIT_MS = 1000;
const POLL_MS = 50;

const outcome = (tabs: CloseTab[] | null): CloseOutcome => ({
  gone: tabs === null,
  kept: (tabs ?? []).filter((t) => !t.mine).map((t) => t.id),
  left: (tabs ?? []).filter((t) => t.mine).map((t) => t.id),
});

/** Read until done() or the bound; the first read is immediate. */
async function settle(h: CloseHost, done: (tabs: CloseTab[]) => boolean): Promise<CloseTab[] | null> {
  let tabs = await h.tabs();
  for (let waited = 0; tabs && !done(tabs) && waited < CLOSE_WAIT_MS; waited += POLL_MS) {
    await h.sleep(POLL_MS);
    tabs = await h.tabs();
  }
  return tabs;
}

/** Ask the browser to close the window, and wait briefly until it is gone. stillOpen runs at
 *  once when it did not close right away. */
export async function closeWindow(h: CloseHost, stillOpen?: () => Promise<unknown>): Promise<CloseOutcome> {
  await h.removeWindow().catch(() => {});
  if (stillOpen && await h.tabs()) await stillOpen();
  return outcome(await settle(h, () => false));
}

/** Close the agent's tabs and Overtake's own pages one by one; the window goes with the last
 *  tab. The person's tabs stay, including one that arrives while this runs. */
export async function closeTabs(h: CloseHost, { windowRefused = false } = {}): Promise<CloseOutcome> {
  // A page with a beforeunload handler shows its question on the first request, and closes on
  // the next one.
  for (let pass = 0; pass < 2; pass++) {
    const asked = new Set<number>();
    for (;;) {
      const tabs = await h.tabs();
      const next = tabs?.find((t) => t.mine && !asked.has(t.id));
      if (!tabs || !next) break;
      if (!h.mayContinue() || (pass > 0 || windowRefused) && !h.mayForce()) return outcome(tabs);
      if (windowRefused && tabs.some((t) => !t.mine)) return outcome(tabs);
      asked.add(next.id);
      // Not awaited: it stays pending while the page asks "Leave site?".
      void h.removeTab(next.id).catch(() => {});
    }
    const tabs = await settle(h, (now) => !now.some((t) => t.mine));
    if (!tabs?.some((t) => t.mine)) return outcome(tabs);
  }
  return outcome(await h.tabs());
}

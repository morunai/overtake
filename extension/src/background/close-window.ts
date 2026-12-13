// Closing a Space's window without reporting success while it is still open, and without
// closing a tab of the person's.
//
// The window is never asked to close (chrome.windows.remove). That call resolves before the
// window is gone, and the browser may keep the window open to ask a question: "Leave site?"
// for a page with unsaved changes, or Brave's "Close all tabs?" for a window with several.
// While such a question is open, closing the window's tabs crashed Brave 159 (its own
// question) and Chrome 159 on Xvfb without a window manager ("Leave site?"). A refused window
// close also makes Chrome close the whole window, the person's tabs included, as soon as the
// tab that blocked it goes. So the tabs are closed one by one instead; the window goes with
// the last one, and nothing asks about the window.

export interface CloseTab { id: number; /** The agent's, or one of Overtake's own pages. */ mine: boolean }

export interface CloseHost {
  /** The window's tabs, read live; null when the window is gone. */
  tabs(): Promise<CloseTab[] | null>;
  /** Resolves once the tab is gone; stays pending while its page asks "Leave site?". */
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

/** Close the agent's tabs and Overtake's own pages one by one. The person's tabs stay,
 *  including one that arrives while this runs. */
export async function closeTabs(h: CloseHost): Promise<CloseOutcome> {
  // A page with a beforeunload handler shows its question on the first request, and closes on
  // the next one.
  for (let pass = 0; pass < 2; pass++) {
    const asked = new Set<number>();
    const removals: Promise<unknown>[] = [];
    for (;;) {
      const tabs = await h.tabs();
      const next = tabs?.find((t) => t.mine && !asked.has(t.id));
      if (!tabs || !next) break;
      if (!h.mayContinue() || pass > 0 && !h.mayForce()) return outcome(tabs);
      asked.add(next.id);
      removals.push(h.removeTab(next.id).catch(() => {}));
    }
    // Usually every removal resolves at once. A page that asks keeps one pending: wait a little.
    await Promise.race([Promise.all(removals), h.sleep(CLOSE_WAIT_MS)]);
    // The window can outlive its last tab by a moment.
    let tabs = await h.tabs();
    for (let waited = 0; tabs && !tabs.length && waited < CLOSE_WAIT_MS; waited += POLL_MS) {
      await h.sleep(POLL_MS);
      tabs = await h.tabs();
    }
    if (!tabs?.some((t) => t.mine)) return outcome(tabs);
  }
  return outcome(await h.tabs());
}

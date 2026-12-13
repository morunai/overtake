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
  /** Resolves once the tab is gone; stays pending while its page asks "Leave site?", and also
   *  after the person answers "Stay". */
  removeTab(tabId: number): Promise<unknown>;
  /** Whether a removal was already requested for this tab, by this close or an earlier one,
   *  while it stayed open. Another request closes its page without an answer. */
  wasAsked(tabId: number): boolean;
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

/** Tab removals asked of the browser that may still be pending. A page that asks "Leave
 *  site?" keeps its request pending, and still does after the person answers "Stay"; another
 *  request for it closes the page without an answer. Every path that removes a Space tab goes
 *  through one of these. A request the browser refuses is forgotten (no question is up). */
export class RemovalRequests {
  /** Requests per tab that may still be pending. A refusal ends only its own request. */
  #pending = new Map<number, number>();
  request(tabId: number, remove: (tabId: number) => Promise<unknown>): Promise<unknown> {
    this.#pending.set(tabId, (this.#pending.get(tabId) ?? 0) + 1);
    return remove(tabId).catch((e) => {
      const left = (this.#pending.get(tabId) ?? 1) - 1;
      if (left > 0) this.#pending.set(tabId, left);
      else this.#pending.delete(tabId);
      throw e;
    });
  }
  /** Whether a request for this tab may still be pending. */
  asked(tabId: number): boolean {
    return this.#pending.has(tabId);
  }
  /** The tab went, or loaded another document: any question of its page is over. */
  forget(tabId: number): void {
    this.#pending.delete(tabId);
  }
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
  // the next one, so a second request is sent only when forcing is allowed. That holds across
  // calls: a retry must not answer for the person.
  for (let pass = 0; pass < 2; pass++) {
    const tried = new Set<number>();
    const removals: Promise<unknown>[] = [];
    for (;;) {
      const tabs = await h.tabs();
      const next = tabs?.find((t) => t.mine && !tried.has(t.id));
      if (!tabs || !next) break;
      if (!h.mayContinue()) return outcome(tabs);
      tried.add(next.id);
      if (h.wasAsked(next.id) && !h.mayForce()) continue;
      removals.push(h.removeTab(next.id).catch(() => {}));
    }
    if (!removals.length) break;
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

// Waiting for the first navigation of a new tab to commit. chrome.tabs reports a tab that is
// still loading its first page with url '' or 'about:blank' (the empty initial document, which
// already counts as "loaded" to a readyState check) and the target in pendingUrl. Only a
// committed url counts here, never pendingUrl.

export interface TabLike { url?: string; pendingUrl?: string; status?: string }
export type GetTab = () => Promise<TabLike | undefined>;
export interface WaitOpts { timeoutMs?: number; stepMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number }
/** committed: the URL is on the tab. ended: the navigation finished without a commit (a 204, a
 *  download). timeout: still pending when the bound ran out. gone: the tab no longer exists. */
export type FirstCommit = 'committed' | 'ended' | 'timeout' | 'gone';

const blank = (u: string | undefined) => !u || u === 'about:blank';

export async function waitForFirstCommit(get: GetTab, target: string | undefined, o: WaitOpts = {}): Promise<FirstCommit> {
  if (blank(target)) return 'committed';
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const deadline = now() + (o.timeoutMs ?? 5000);
  let idle = 0;
  for (;;) {
    let t: TabLike | undefined;
    try { t = await get(); } catch { return 'gone'; }
    if (!t) return 'gone';
    if (!blank(t.url) && !t.pendingUrl) return 'committed';
    // Nothing pending and not loading, twice in a row: the navigation is over without a commit.
    // One read is not enough, as the navigation may not have started yet.
    idle = !t.pendingUrl && t.status === 'complete' ? idle + 1 : 0;
    if (idle >= 2) return 'ended';
    if (now() >= deadline) return 'timeout';
    await sleep(o.stepMs ?? 50);
  }
}

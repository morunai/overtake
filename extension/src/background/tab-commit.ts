// A tab's committed URL, read right after a navigation was started. chrome.tabs reports a page
// that is still loading with url '' or 'about:blank' and the target in pendingUrl, so a check
// made at that moment sees a tab that is on no site, and a "load" check passes on the empty
// initial document. Both wait briefly for the commit of a navigation that is known to be
// pending, and never act on pendingUrl itself: only a committed url counts.

export interface TabLike { url?: string; pendingUrl?: string }
export type GetTab = () => Promise<TabLike | undefined>;
export interface WaitOpts { timeoutMs?: number; stepMs?: number; sleep?: (ms: number) => Promise<void>; now?: () => number }

const blank = (u: string | undefined) => !u || u === 'about:blank';
const isWeb = (u: string | undefined) => !!u && /^https?:/i.test(u);

async function until(get: GetTab, done: (t: TabLike | undefined) => boolean, o: WaitOpts): Promise<TabLike | undefined> {
  const sleep = o.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  const now = o.now ?? Date.now;
  const deadline = now() + (o.timeoutMs ?? 5000);
  for (;;) {
    const t = await get().catch(() => undefined);
    if (done(t) || now() >= deadline) return t;
    await sleep(o.stepMs ?? 50);
  }
}

/** The URL the tab has committed, for a site-scope check. When the tab is not on a web page yet
 *  but a navigation is pending, wait (bounded) for it to commit. A pending URL is never
 *  returned; if nothing commits in time, the committed URL (possibly blank) is. */
export async function committedUrlForScope(get: GetTab, o: WaitOpts = {}): Promise<string | undefined> {
  const t = await until(get, (x) => !x || isWeb(x.url) || !x.pendingUrl, o);
  return t?.url;
}

/** After opening a tab at `target`: wait (bounded) until it has committed something other than
 *  the empty initial document, so a following load wait is not satisfied by that document. */
export async function waitForFirstCommit(get: GetTab, target: string | undefined, o: WaitOpts = {}): Promise<void> {
  if (blank(target)) return;
  await until(get, (x) => !x || (!blank(x.url) && !x.pendingUrl), o);
}

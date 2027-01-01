// What a wait looks at besides its own condition (Engine.#waitIn): a popup that opened over the
// page, and, when the time is up, what the page shows now.
import type { NetEntry } from './engine.ts';

export interface Popup { name: string; text: string; buttons: string[] }

/** What one look (POPUP_PROBE) is for.
 *  - watch: a popup that opened since the wait's first look, and blocks the page.
 *  - state: the popup over the page now, whenever it opened, and what the page shows.
 *  - face: this document is the content of an <iframe> that is itself the popup: what is in it. */
export interface LookFor {
  token: string;
  phase: 'watch' | 'state' | 'face';
  /** What the wait is for: a popup that holds it is no interruption. */
  sel?: string;
  kind?: string;
  text?: string;
  textGone?: string;
  /** In a frame the page cannot see into: the centre of the page's view, and the part of the frame
   *  that is in view, both in the frame's own coordinates. */
  at?: [number, number];
  view?: Box;
}
type Box = [number, number, number, number]; // left, top, right, bottom

export interface Look {
  /** It blocks the page, holds something to act on, and stayed for a moment. */
  popup?: Popup;
  /** One that has not stayed long enough yet: look again in this many ms. */
  again?: number;
  /** The centre of the view is in a frame this document cannot see into: ask that one. */
  frame?: { phase: LookFor['phase']; at: [number, number]; view: Box };
  /** state: ms since the page last changed (absent: not since the first look), and since that look. */
  changed?: number;
  watched?: number;
  url?: string;
  tail?: string;
}

/** How often a wait looks for a popup. Its condition is polled far more often than that. */
export const LOOK_MS = 250;

/** Page-side: one look at the document for a popup that blocks it.
 *
 *  What blocks: a native modal dialog; a dialog (by role or aria-modal) that takes the pointer at
 *  the centre of the view, or whose backdrop does; or any other box laid over the page that takes
 *  the pointer there and, with its backdrop, over at least half of the view. So a cookie bar, a
 *  toast, a tooltip or a chat window in a corner is none.
 *
 *  What opened during the wait: what the first look did not find. A document that was still loading
 *  then, or that replaced the page during the wait, starts afresh: whatever it shows until its load
 *  event (5 s at most) is how the page came, and only what opens later counts. In the same way a box
 *  that comes together with what it lies on (a new view of the app, a card with a link over it) is
 *  part of the page: a popup covers something that was there before it.
 *
 *  The notes between looks are in the page (window.__overtakeWait), held weakly. */
export const POPUP_PROBE = (function look(
  o: LookFor, frameDocs: () => Document[], frameShown: (e: Element) => boolean,
  modals: (token: string, phase: string, docs: unknown, shown: unknown, of: Element) => { name: string; buttons: string[] },
  find: (sel: string, kind: string, probe: boolean, docs: unknown, visibleOnly: boolean, list: number) => Element | { count: number; els?: Element[] },
): Look {
  type Notes = { token: string; start: number; changed: number; open: WeakRef<Element>[]; known: WeakSet<Node>; cand?: WeakRef<Element>; since: number; looked: number; frame?: WeakRef<Element>; mo: MutationObserver };
  const w = window as Window & { __overtakeWait?: Notes };
  const SETTLE = 500;
  const now = performance.now();
  const clean = (s?: string | null) => (s || '').replace(/\s+/g, ' ').trim();
  const cap = (s: string, n: number) => s.length > n ? s.slice(0, n - 1) + '…' : s;
  const isFrame = (e: Element) => e.localName === 'iframe' || e.localName === 'frame';
  const inside = (e: Element) => { try { return (e as HTMLIFrameElement).contentDocument; } catch { return null; } };
  const visible = (e: Element) => {
    if (!e.checkVisibility({ visibilityProperty: true, opacityProperty: true }) || !frameShown(e)) return false;
    const b = e.getBoundingClientRect();
    return b.width > 0 && b.height > 0;
  };
  // The element around n as drawn: out of slots, shadow roots and the iframes this document sees into.
  const up = (n: Element): Element | null => {
    const p = n.assignedSlot ?? n.parentNode;
    if (!p || p.nodeType === 1) return p as Element | null;
    if (p.nodeType === 11) return (p as ShadowRoot).host ?? null;
    return p === document ? null : ((p as Document).defaultView?.frameElement ?? null);
  };
  const within = (n: Element | null, e: Element) => { for (; n; n = up(n)) if (n === e) return true; return false; };
  // Every element of a tree, through open shadow roots; with frames, also through same-origin iframes.
  const each = (root: ParentNode, f: (e: Element) => void, frames = false) => {
    for (const e of root.querySelectorAll('*')) {
      f(e);
      if (e.shadowRoot) each(e.shadowRoot, f, frames);
      const d = frames && isFrame(e) ? inside(e) : null;
      if (d) each(d, f, frames);
    }
  };
  const all = (root: Element, f: (e: Element) => void) => {
    if (root.shadowRoot) each(root.shadowRoot, f, true);
    const d = isFrame(root) ? inside(root) : null;
    each(d ?? root, f, true);
  };

  // Something to act on, what it says, and how it is named: as an action's receipt names a modal.
  const CONTROL = 'button, a[href], input:not([type=hidden]), select, textarea, [role=button], [role=link]';
  const describe = (e: Element): { popup: Popup; controls: boolean } => {
    const d = isFrame(e) ? inside(e) : null;
    const face = (d?.body ?? e) as HTMLElement;
    const controls: Element[] = [];
    all(e, (c) => { if (controls.length < 50 && c.matches(CONTROL) && visible(c)) controls.push(c); });
    const m = modals('', 'check', frameDocs, frameShown, face);
    const text = clean(face.innerText);
    const names = m.buttons.length ? m.buttons : controls.map((c) => cap(clean(c.getAttribute('aria-label')) || clean((c as HTMLElement).innerText), 40)).filter(Boolean).slice(0, 5);
    const title = m.name || (face === e ? '' : clean(e.getAttribute('aria-label') || e.getAttribute('title')));
    return { popup: { name: title || cap(text, 80), text: title ? cap(text, 160) : '', buttons: names }, controls: controls.length > 0 };
  };
  const wanted = (e: Element) => {
    if (o.sel) {
      const r = find(o.sel, o.kind!, false, frameDocs, false, 50);
      const els = 'nodeType' in r ? [r as Element] : r.els ?? [];
      if (els.some((m) => within(m, e) || within(e, m))) return true;
    }
    if (!o.text && !o.textGone) return false;
    const has = (((isFrame(e) ? inside(e)?.body : e) as HTMLElement | null)?.innerText || '').replace(/\s+/g, ' ');
    return [o.text, o.textGone].some((t) => t && has.includes(t.replace(/\s+/g, ' ')));
  };

  if (o.phase === 'face') {
    const e = document.documentElement;
    const d = describe(document.body ?? e);
    return d.controls && !wanted(e) ? { popup: d.popup } : {};
  }

  const view: Box = o.view ?? [0, 0, innerWidth, innerHeight];
  const centre = o.at ?? [innerWidth / 2, innerHeight / 2];
  const into = (f: Element, [x, y]: number[]): [number, number] => {
    const b = f.getBoundingClientRect();
    const k = b.width / ((f as HTMLElement).offsetWidth || b.width || 1) || 1;
    return [(x - b.left) / k - f.clientLeft, (y - b.top) / k - f.clientTop];
  };
  // The element that takes the pointer at a point of the view, in shadow roots and the iframes this
  // document sees into, and the point where that element is. Overtake's own overlay does not count.
  const hit = (at: number[]): { e: Element | null; at: number[] } => {
    let root: Document | ShadowRoot = document;
    let e: Element | null = null;
    for (let i = 0; i < 40; i++) {
      const h: Element | undefined = root.elementsFromPoint(at[0], at[1]).find((x) => x.localName !== 'overtake-overlay' && x.getRootNode() === root);
      if (!h) break;
      e = h;
      if (h.shadowRoot) { root = h.shadowRoot; continue; }
      const d: Document | null = isFrame(h) ? inside(h) : null;
      if (!d) break;
      at = into(h, at);
      root = d;
    }
    return { e, at };
  };
  const top = (e: Element) => e.matches(':modal, :popover-open');
  const laid = (e: Element) => e !== e.ownerDocument.documentElement && e !== e.ownerDocument.body && (/^(fixed|absolute|sticky)$/.test(getComputedStyle(e).position) || top(e));
  const overlays = (e: Element | null) => { const out: Element[] = []; for (let n = e; n; n = up(n)) if (laid(n) && visible(n)) out.unshift(n); return out; };

  let st = w.__overtakeWait;
  // Until its load event a document only shows how it comes.
  let fresh = document.readyState !== 'complete' && now < 5000;
  if (o.phase === 'watch' && st?.token !== o.token) {
    st?.mo.disconnect();
    const notes: Notes = { token: o.token, start: now, changed: -1, open: [], known: new WeakSet(), since: 0, looked: now, mo: new MutationObserver((recs) => {
      // Nobody looked for a while: the wait is over.
      if (performance.now() - notes.looked > 10_000) return notes.mo.disconnect();
      if (recs.some((r) => r.type !== 'childList' || [...r.addedNodes, ...r.removedNodes].some((n) => (n as Element).localName !== 'overtake-overlay'))) notes.changed = performance.now();
    }) };
    st = w.__overtakeWait = notes;
    fresh = true;
  }
  if (st?.token !== o.token) st = undefined;

  const docs = frameDocs();
  const open = new Set<Element>();
  for (const r of st?.open ?? []) { const e = r.deref(); if (e && visible(e)) open.add(e); }
  const mid = hit(centre);
  const chain: Element[] = [];
  for (let n = mid.e; n; n = up(n)) chain.push(n);
  const over = overlays(mid.e);

  // The part of a document that is in view, and a box in it, in this document's coordinates.
  const out = (d: Document, b: Box): Box => {
    const f = d === document ? null : d.defaultView?.frameElement;
    if (!f) return b;
    const r = f.getBoundingClientRect();
    const k = r.width / ((f as HTMLElement).offsetWidth || r.width || 1) || 1;
    return out(f.ownerDocument, [r.left + (f.clientLeft + b[0]) * k, r.top + (f.clientTop + b[1]) * k, r.left + (f.clientLeft + b[2]) * k, r.top + (f.clientTop + b[3]) * k]);
  };
  const meet = (a: Box, b: Box): Box => [Math.max(a[0], b[0]), Math.max(a[1], b[1]), Math.min(a[2], b[2]), Math.min(a[3], b[3])];
  const some = (b: Box) => b[2] - b[0] > 1 && b[3] - b[1] > 1;
  const box = (e: Element): Box => { const b = e.getBoundingClientRect(); return out(e.ownerDocument, [b.left, b.top, b.right, b.bottom]); };
  const viewOf = (d: Document): Box => {
    const f = d === document ? null : d.defaultView?.frameElement;
    return f ? meet(box(f), viewOf(f.ownerDocument)) : view;
  };
  const grid = (d: Document) => {
    const v = viewOf(d);
    return [0.1, 0.5, 0.9].flatMap((i) => [0.1, 0.5, 0.9].map((j) => hit([v[0] + (v[2] - v[0]) * i, v[1] + (v[3] - v[1]) * j]).e));
  };
  // It takes the pointer over half of the view, alone or with one other new box (its backdrop).
  const wide = (e: Element) => {
    const points = grid(e.ownerDocument);
    const others = new Set(points.flatMap(overlays).filter((b) => b !== e && !open.has(b)));
    return [e, ...others].some((b) => points.filter((p) => within(p, e) || within(p, b)).length >= 5);
  };
  // It lies on content that was in the page before it.
  const covers = (e: Element) => {
    const mine = box(e);
    for (let a: Element | null = e; a && a.parentNode; a = up(a)) {
      for (const s of a.parentNode.children) {
        if (s === a || /^(overtake-overlay|script|style|template|link|noscript)$/.test(s.localName) || (o.phase === 'watch' && !st!.known.has(s))) continue;
        const cs = getComputedStyle(s);
        // A picture fixed behind the app is no content that a popup could cover.
        if (cs.position === 'fixed' && !clean(s.textContent) && !s.matches('iframe, input') && !s.querySelector('iframe, input')) continue;
        if (cs.display === 'none' || cs.visibility === 'hidden' || !(clean(s.textContent) || s.matches('img, video, canvas, iframe, input') || s.querySelector('img, video, canvas, iframe, input'))) continue;
        let b = box(s);
        if (!some(b)) {
          // A wrapper without a box of its own: what it holds.
          const r = s.ownerDocument.createRange();
          r.selectNodeContents(s);
          const c = r.getBoundingClientRect();
          b = out(s.ownerDocument, [c.left, c.top, c.right, c.bottom]);
        }
        const both = meet(meet(mine, b), view);
        // Not what lies over the new box itself: an app's header stays above each of its views.
        if (some(both) && !within(hit([(both[0] + both[2]) / 2, (both[1] + both[3]) / 2]).e, s)) return true;
      }
    }
    return false;
  };

  const dialogs: Element[] = [];
  const seen: Element[] = [];
  for (const d of docs) each(d, (e) => {
    seen.push(e);
    if (e.matches('[role=dialog], [role=alertdialog], dialog[open], [aria-modal=true]') && visible(e)) dialogs.push(e);
  });
  const isOpen = (e: Element) => o.phase === 'watch' && open.has(e);
  const blocks = (e: Element) => {
    if (e.ownerDocument === document && e.localName === 'dialog' && e.matches(':modal')) return true;
    if (chain.includes(e)) return true;
    return e.getAttribute('aria-modal') === 'true' && over.some((b) => b.ownerDocument === e.ownerDocument && !isOpen(b) && !within(e, b) && wide(b) && covers(b));
  };
  let popup: Element | undefined;
  if (!fresh) {
    popup = dialogs.findLast((e) => !isOpen(e) && blocks(e));
    // With no dialog role: the outermost new box. Of those that were there from the start (state),
    // only one fixed over the page: an app's own layout is often made of absolute boxes.
    popup ??= over.find((e) => {
      if (isOpen(e) || (open.has(e) && getComputedStyle(e).position !== 'fixed' && !top(e)) || !wide(e)) return false;
      if (covers(e)) return true;
      if (o.phase === 'watch') open.add(e); // it came with what it lies on: part of the page
      return false;
    });
  }
  const isRemote = !!mid.e && isFrame(mid.e) && !inside(mid.e);
  const ask = (phase: LookFor['phase']): Look['frame'] => {
    const f = mid.e!;
    st ??= w.__overtakeWait = { token: o.token, start: now, changed: -1, open: [], known: new WeakSet(), since: 0, looked: now, mo: new MutationObserver(() => {}) };
    st.frame = new WeakRef(f);
    const d = f.ownerDocument;
    const v = viewOf(d);
    // Back from this document's coordinates to those of the one the frame is in.
    const own = (p: number[]): [number, number] => { const fs: Element[] = []; for (let x = d; x !== document;) { const g = x.defaultView!.frameElement!; fs.unshift(g); x = g.ownerDocument; } return into(f, fs.reduce((q, g) => into(g, q), p)); };
    const a = own([v[0], v[1]]), b = own([v[2], v[3]]);
    return { phase, at: into(f, mid.at), view: meet([a[0], a[1], b[0], b[1]], [0, 0, f.clientWidth, f.clientHeight]) };
  };
  const inFrame = !!popup && isRemote && within(mid.e, popup);

  if (o.phase === 'state') {
    const r: Look = { url: location.href, tail: '', watched: st ? now - st.start : 0, ...(st && st.changed >= 0 ? { changed: now - st.changed } : {}) };
    // The page's own text; an app that is all in an iframe has none.
    for (const d of docs) {
      const f = d.defaultView?.frameElement;
      if (d !== document && f && !frameShown(f)) continue;
      const t = clean(d.body?.innerText);
      if (t) { r.tail = t.length > 300 ? '…' + t.slice(-300) : t; break; }
    }
    const d = popup && describe(popup);
    if (d && (d.controls || !inFrame)) r.popup = d.popup;
    else if (isRemote) r.frame = ask(popup ? 'face' : 'state');
    return r;
  }

  const notes = st!;
  notes.looked = now;
  if (fresh) for (const e of [...dialogs, ...over, ...grid(document).flatMap(overlays)]) open.add(e);
  notes.open = [...open].map((e) => new WeakRef(e));
  for (const e of seen) notes.known.add(e);
  for (const d of docs) if (d.body) notes.mo.observe(d.body, { subtree: true, childList: true, characterData: true, attributeFilter: ['value', 'aria-valuenow', 'src'] });
  if (!popup) {
    notes.cand = undefined;
    return isRemote ? { frame: ask('watch') } : {};
  }
  if (notes.cand?.deref() !== popup) { notes.cand = new WeakRef(popup); notes.since = now; }
  const left = SETTLE - (now - notes.since);
  if (left > 0) return { again: left };
  const d = describe(popup);
  if (wanted(popup)) return {};
  if (d.controls) return { popup: d.popup };
  return inFrame ? { frame: ask('face') } : {};
}).toString();

/** Page-side: the frame the last look asked about (Look.frame). */
export const ASKED_FRAME = 'window.__overtakeWait?.frame?.deref()';

/** A look as the page gave it: its script can change what the probe returns, so types and lengths
 *  are checked here again, and characters that change how text is shown are taken out. */
export function cleanLook(v: unknown): Look | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const r = v as Record<string, any>;
  const str = (x: unknown, n: number) => typeof x === 'string' ? x.slice(0, 4 * n).replace(/[\u0000-\u001f\u007f-\u009f\u00ad\u200b-\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g, ' ').slice(0, n) : '';
  const num = (x: unknown) => typeof x === 'number' && Number.isFinite(x) ? Math.max(0, x) : undefined;
  const nums = (x: unknown, n: number) => Array.isArray(x) && x.length === n && x.every((y) => typeof y === 'number' && Number.isFinite(y));
  const p = r.popup && typeof r.popup === 'object' ? r.popup : undefined;
  const f = r.frame && typeof r.frame === 'object' && ['watch', 'state', 'face'].includes(r.frame.phase) && nums(r.frame.at, 2) && nums(r.frame.view, 4) ? r.frame : undefined;
  const again = num(r.again);
  const changed = num(r.changed);
  return {
    ...(p ? { popup: { name: str(p.name, 80), text: str(p.text, 160), buttons: (Array.isArray(p.buttons) ? p.buttons : []).slice(0, 5).map((b: unknown) => str(b, 40)).filter(Boolean) } } : {}),
    ...(f ? { frame: { phase: f.phase, at: f.at, view: f.view } } : {}),
    ...(again !== undefined ? { again: Math.min(again, 1000) } : {}), ...(changed !== undefined ? { changed } : {}),
    watched: num(r.watched), url: typeof r.url === 'string' ? str(r.url, 2000) : undefined, tail: str(r.tail, 301),
  };
}

const buttonsOf = (p: Popup) => p.buttons.length ? ` Buttons: ${p.buttons.map((b) => JSON.stringify(b)).join(', ')}.` : '';

/** The INTERRUPTED message. opened: the wait was the waitFor of a navigation, which is done. */
export function interruptedText(p: Popup, opened: boolean): string {
  return `${p.name ? JSON.stringify(p.name) : 'A popup'} opened over the page.${buttonsOf(p)} Nothing was clicked: decide, or hand off when it asks to accept terms or pay. `
    + (opened ? 'The page is open: go on with browser_wait, do not navigate again.' : 'Then wait again (onInterrupt: "ignore" waits behind it).');
}

/** What a wait that timed out adds: what is over the page, whether it still changes, where it is,
 *  and the end of its text. What the page says comes last, quoted. look: undefined when the page
 *  did not answer. */
export function stateText(look: Look | undefined, net: NetEntry[], navigated: boolean, capUrl: (url: string) => string): string {
  const loading = net.length ? `${net.length} request${net.length > 1 ? 's' : ''} in flight` : '';
  if (!look) return `The page did not answer when asked for its state${loading ? ` (${loading})` : ''}.`;
  const { popup: p, changed } = look;
  const still = Math.round((changed ?? look.watched ?? 0) / 1000);
  const moving = navigated || (changed !== undefined && changed <= 2000);
  const activity = moving ? `The page was still changing${loading ? ` (${loading})` : ''}.`
    : `The page had not changed for ${still < 1 ? 'under 1' : still} s${loading ? `, with ${loading}` : ''}.`;
  return [
    p ? `Over the page: ${p.name ? JSON.stringify(p.name) : 'a popup'}.${buttonsOf(p)}${p.text ? ` It says: ${JSON.stringify(p.text)}.` : ''}` : '',
    activity,
    `URL: ${capUrl(look.url ?? '')}`,
    look.tail ? `Page text ends: ${JSON.stringify(look.tail)}` : 'The page shows no text.',
  ].filter(Boolean).join(' ');
}

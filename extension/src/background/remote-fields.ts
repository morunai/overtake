// What a remote handoff has to know about the fields of the page. Runs in every frame, in the
// extension's own world: the page and the agent's page scripts neither see nor change it.

import type { RemoteSpot } from '../../../shared/protocol.ts';

/** kind: which field has the caret. typing: remember it, and every
 *  field that gets input until typed (a code split into boxes moves on by itself). left: do fields still hold a secret or
 *  something typed from the phone. clear: empty those. spots: where the fields are. view: which part of the page shows,
 *  and a point of it where a wheel moves the page, not a box in it. Both for the top page only. */
export type FieldTask = 'kind' | 'typing' | 'typed' | 'left' | 'clear' | 'spots' | 'view';
export interface FieldAnswer { kind: FieldKind | null; left: boolean; spots?: RemoteSpot[]; view?: PageView }
export interface PageView { scale: number; x: number; y: number; free: { x: number; y: number } | null }
export type FieldKind = 'password' | 'code' | 'email' | 'text';

/** Self-contained: chrome.scripting sends its source to the frames. */
export function fieldTask(task: FieldTask): FieldAnswer {
  const world = globalThis as { overtakeTyped?: { fields: Set<HTMLElement>; on: boolean } };
  if (!world.overtakeTyped) {
    const t = (world.overtakeTyped = { fields: new Set<HTMLElement>(), on: false });
    addEventListener('input', (e) => { if (t.on && e.isTrusted && e.composedPath()[0] instanceof HTMLElement) t.fields.add(e.composedPath()[0] as HTMLElement); }, true);
  }
  const typed = world.overtakeTyped;
  // Closed shadow roots too: extensions may look into them, pages may not.
  const shadow = (el: HTMLElement): ShadowRoot | null => globalThis.chrome?.dom?.openOrClosedShadowRoot?.(el) ?? el.shadowRoot;
  const none = { kind: null, left: false };
  if (task === 'typed') {
    typed.on = false;
    return none;
  }
  const kindOf = (a: Element | null): FieldKind | null => {
    const input = a instanceof HTMLInputElement ? a : null;
    if (!(a instanceof HTMLElement) || !(input ? !/^(button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/.test(input.type) : a instanceof HTMLTextAreaElement || a.isContentEditable)) return null;
    const hint = `${input?.autocomplete ?? ''} ${input?.name ?? ''} ${a.id} ${a.getAttribute('aria-label') ?? ''} ${input?.placeholder ?? ''}`.toLowerCase();
    return input?.type === 'password' ? 'password'
      : /one-time-code|\botp\b|2fa|totp|passcode|verification|security code|\bcode\b/.test(hint) || input?.inputMode === 'numeric' && input.maxLength > 0 && input.maxLength <= 8 ? 'code'
        : input?.type === 'email' || /\b(email|username|user)\b/.test(hint) ? 'email' : 'text';
  };
  if ((task === 'spots' || task === 'view') && window !== window.top) return none;
  if (task === 'view') {
    const v = window.visualViewport!;
    const boxed = (el: Element | null): boolean => !!el && el !== document.documentElement && el !== document.body
      && (el instanceof HTMLIFrameElement || el.scrollHeight > el.clientHeight + 1 && /auto|scroll/.test(getComputedStyle(el).overflowY) || el.scrollWidth > el.clientWidth + 1 && /auto|scroll/.test(getComputedStyle(el).overflowX)
        || boxed(el.parentElement ?? ((el.getRootNode() as ShadowRoot).host ?? null)));
    let free: PageView['free'] = null;
    for (const [x, y] of [[0.5, 0.5], [0.02, 0.5], [0.98, 0.5], [0.5, 0.02], [0.5, 0.98], [0.02, 0.02], [0.98, 0.98]] as const) {
      if (free || boxed(document.elementFromPoint(v.offsetLeft + v.width * x, v.offsetTop + v.height * y))) continue;
      free = { x: v.width * x, y: v.height * y };
    }
    return { ...none, view: { scale: v.scale, x: v.pageLeft, y: v.pageTop, free } };
  }
  if (task === 'spots') {
    const spots: RemoteSpot[] = [];
    const v = window.visualViewport ?? { offsetLeft: 0, offsetTop: 0, scale: 1 };
    const find = (root: Document | ShadowRoot) => {
      for (const el of root.querySelectorAll<HTMLElement>('*')) {
        if (spots.length >= 80) return;
        if (!(el instanceof HTMLElement)) continue; // Chrome refuses to look into anything else
        const inner = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? null : shadow(el);
        if (inner) find(inner);
        const kind: RemoteSpot['kind'] | null = el instanceof HTMLIFrameElement ? 'frame' : kindOf(el instanceof HTMLLabelElement ? el.control : el);
        if (!kind || el.isContentEditable && el.parentElement?.isContentEditable) continue;
        const r = el.getBoundingClientRect();
        const s = { x: Math.round((r.x - v.offsetLeft) * v.scale), y: Math.round((r.y - v.offsetTop) * v.scale), w: Math.round(r.width * v.scale), h: Math.round(r.height * v.scale), kind };
        if (s.w > 4 && s.h > 4 && s.x < innerWidth * v.scale && s.y < innerHeight * v.scale && s.x + s.w > 0 && s.y + s.h > 0) spots.push(s);
      }
    };
    find(document);
    return { ...none, spots };
  }
  if (task === 'kind' || task === 'typing') {
    if (!document.hasFocus()) return none;
    let a = document.activeElement as HTMLElement | null;
    for (let inner = a && shadow(a)?.activeElement; inner; inner = shadow(a!)?.activeElement) a = inner as HTMLElement;
    const kind = kindOf(a);
    if (!a || !kind) return none;
    if (task === 'typing') {
      typed.fields.add(a);
      typed.on = true;
    }
    return { kind, left: false };
  }
  const secrets = new Set<HTMLElement>();
  const look = (root: Document | ShadowRoot) => {
    for (const el of root.querySelectorAll<HTMLElement>('*')) {
      if (el instanceof HTMLInputElement) {
        if (el.type === 'password') secrets.add(el);
      } else if (el instanceof HTMLElement) {
        const inner = shadow(el);
        if (inner) look(inner);
      }
    }
  };
  look(document);
  for (const el of typed.fields) if (el.isConnected) secrets.add(el);
  let left = false;
  for (const el of secrets) {
    const field = el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement ? el : null;
    if (!(field ? field.value : el.textContent)) continue;
    left = true;
    if (task !== 'clear') continue;
    if (field) {
      const proto = field instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
      Object.getOwnPropertyDescriptor(proto, 'value')!.set!.call(field, '');
    } else el.textContent = '';
    // Frameworks keep their own copy, and take the empty one from this.
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }
  return { kind: null, left };
}

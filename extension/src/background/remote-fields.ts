// What a remote handoff has to know about the fields of the page. Runs in every frame, in the
// extension's own world: the page and the agent's page scripts neither see nor change it.

/** kind: which field has the caret. typing: remember it, and every
 *  field that gets input until typed (a code split into boxes moves on by itself). left: do fields still hold a secret or
 *  something typed from the phone. clear: empty those. */
export type FieldTask = 'kind' | 'typing' | 'typed' | 'left' | 'clear';
export type FieldKind = 'password' | 'code' | 'email' | 'text';

/** Self-contained: chrome.scripting sends its source to the frames. */
export function fieldTask(task: FieldTask): { kind: FieldKind | null; left: boolean } {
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
  if (task === 'kind' || task === 'typing') {
    if (!document.hasFocus()) return none;
    let a = document.activeElement as HTMLElement | null;
    for (let inner = a && shadow(a)?.activeElement; inner; inner = shadow(a!)?.activeElement) a = inner as HTMLElement;
    const input = a instanceof HTMLInputElement ? a : null;
    if (!a || !(input ? !/^(button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/.test(input.type) : a instanceof HTMLTextAreaElement || a.isContentEditable)) return none;
    if (task === 'typing') {
      typed.fields.add(a);
      typed.on = true;
    }
    const hint = `${input?.autocomplete ?? ''} ${input?.name ?? ''} ${a.id} ${a.getAttribute('aria-label') ?? ''} ${input?.placeholder ?? ''}`.toLowerCase();
    const kind: FieldKind = input?.type === 'password' ? 'password'
      : /one-time-code|\botp\b|2fa|totp|passcode|verification|security code|\bcode\b/.test(hint) || input?.inputMode === 'numeric' && input.maxLength > 0 && input.maxLength <= 8 ? 'code'
        : input?.type === 'email' || /\b(email|username|user)\b/.test(hint) ? 'email' : 'text';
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

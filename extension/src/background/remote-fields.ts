// What a remote handoff has to know about the fields of the page. Runs in every frame, in the
// extension's own world: the page and the agent's page scripts neither see nor change it.

/** kind: which field has the caret. typed: remember it. left: do fields still hold a secret or
 *  something typed from the phone. clear: empty those. */
export type FieldTask = 'kind' | 'typed' | 'left' | 'clear';
export type FieldKind = 'password' | 'code' | 'email' | 'text';

/** Self-contained: chrome.scripting sends its source to the frames. */
export function fieldTask(task: FieldTask): { kind: FieldKind | null; left: boolean } {
  const world = globalThis as { overtakeTyped?: Set<HTMLElement> };
  const typed = (world.overtakeTyped ??= new Set());
  const none = { kind: null, left: false };
  if (task === 'kind' || task === 'typed') {
    if (!document.hasFocus()) return none;
    let a = document.activeElement as HTMLElement | null;
    while (a?.shadowRoot?.activeElement) a = a.shadowRoot.activeElement as HTMLElement;
    const input = a instanceof HTMLInputElement ? a : null;
    if (!a || !(input ? !/^(button|submit|reset|checkbox|radio|file|image|range|color|hidden)$/.test(input.type) : a instanceof HTMLTextAreaElement || a.isContentEditable)) return none;
    if (task === 'typed') typed.add(a);
    const hint = `${input?.autocomplete ?? ''} ${input?.name ?? ''} ${a.id} ${a.getAttribute('aria-label') ?? ''} ${input?.placeholder ?? ''}`.toLowerCase();
    const kind: FieldKind = input?.type === 'password' ? 'password'
      : /one-time-code|\botp\b|2fa|totp|passcode|verification|security code|\bcode\b/.test(hint) || input?.inputMode === 'numeric' && input.maxLength > 0 && input.maxLength <= 8 ? 'code'
        : input?.type === 'email' || /\b(email|username|user)\b/.test(hint) ? 'email' : 'text';
    return { kind, left: false };
  }
  const secrets = new Set<HTMLElement>(document.querySelectorAll<HTMLElement>('input[type=password]'));
  for (const el of typed) if (el.isConnected) secrets.add(el);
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

/** The states FOCUS_STATE_FN gives in which the target holds the focus, one way or another. */
export const HELD_FOCUS_STATES = ['self', 'inside', 'container', 'label'] as const;
export type HeldFocusState = (typeof HELD_FOCUS_STATES)[number];
export type FocusState = HeldFocusState | 'away' | 'gone';

/**
 * Page-side, called on a browser_type target (Runtime.callFunctionOn): where the focus is
 * relative to it. On the target itself ('self'), inside it (a field in a wrapper or shadow host,
 * 'inside'), on the editable host the target is part of ('container'), on the control of the
 * label the target is or sits in when the target is no text field itself ('label'), elsewhere
 * ('away'), or the target left the page ('gone'). field: the target is a text field or
 * editable, a label for one, or holds one a person could type into (in its subtree or open
 * shadow root); also judged for a target that left the page, from its markup.
 *
 * The engine checks it after the click, and the extension again right before the first key or
 * text of the input goes out (InputStep.focus), so a page that moves the focus in between gets
 * nothing typed into the wrong field.
 */
export const FOCUS_STATE_FN = `function () {
  const e = this.nodeType === 1 ? this : this.parentElement;
  if (!e) return { state: 'gone', field: true }; // a text node out of the page: nothing to judge
  // isContentEditable is false once an element is out of the page: read the attribute too.
  const editable = (x) => x.isContentEditable || /^(|true|plaintext-only)$/i.test(x.getAttribute('contenteditable') ?? '-');
  const text = (x) => !!x && (editable(x) || x.localName === 'textarea'
    || x.localName === 'input' && !/^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/.test(x.type));
  // A field someone could type into: not the hidden native input of a custom select, say.
  const typable = (x) => text(x) && !x.disabled && !x.readOnly && !(Number(x.getAttribute('tabindex')) < 0) && !x.closest('[aria-hidden="true"], [inert]');
  const holds = (root) => !!root && Array.prototype.some.call(root.querySelectorAll('input, textarea, [contenteditable]'), typable);
  const label = e.closest('label');
  const control = label && label.control;
  const field = text(e) || text(control) || holds(e) || holds(e.shadowRoot);
  if (!e.isConnected) return { state: 'gone', field };
  let state = 'away';
  if (e.matches(':focus') && !(e.shadowRoot && e.shadowRoot.activeElement)) state = 'self';
  else if (e.matches(':focus, :focus-within')) state = 'inside';
  else if (e.parentElement && e.parentElement.closest(':focus') && e.parentElement.closest(':focus').isContentEditable) state = 'container';
  // A text field inside a label for another field is a field of its own: the label's field
  // having the focus does not count for it.
  else if (control && !text(e) && control.matches(':focus')) state = 'label';
  return { state, field };
}`;

/**
 * Page-side, called on a browser_type target the focus is held by: the element that has the
 * focus, followed from the target's own document or shadow root into open shadow roots and
 * same-origin frames (an element, not a value). The engine records it (InputStep.focus), and
 * the extension's last check asks that it still has the focus (IS_FOCUSED_FN): a page that
 * moves the focus to another field in the same wrapper gets nothing typed there.
 */
export const FOCUSED_FROM_FN = `function () {
  const e = this.nodeType === 1 ? this : this.parentElement;
  if (!e) return null;
  let f = e.getRootNode().activeElement || e.ownerDocument.activeElement;
  for (;;) {
    let inner = null;
    try { inner = f && (f.shadowRoot && f.shadowRoot.activeElement || f.contentDocument && f.contentDocument.activeElement); } catch {}
    if (!inner) return f;
    f = inner;
  }
}`;

/**
 * Page-side, called on the element FOCUSED_FROM_FN gave: whether it still has the focus. It
 * must be the focused element of its document or shadow root, and so must each shadow host and
 * same-origin frame it is in, up to the top document this frame's script can reach. Walked up
 * from the element, so that a field inside a closed shadow root is judged too.
 */
export const IS_FOCUSED_FN = `function () {
  if (this.nodeType !== 1 || !this.isConnected || !this.matches(':focus, :focus-within')) return false;
  for (let e = this; ;) {
    const root = e.getRootNode();
    if (root.activeElement !== e) return false;
    if (root.host) { e = root.host; continue; }
    let frame = null;
    try { frame = root.defaultView && root.defaultView.frameElement; } catch {}
    if (!frame) return true;
    e = frame;
  }
}`;

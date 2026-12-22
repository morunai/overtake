// Where the keys and the text of browser_type may go, decided in the document that gets them.
//
// The engine and the worker check the focus before a step goes out, but the page can move it in
// the moment between that check and the event. Only the event itself is the last word: this guard
// runs in the shield's capture listeners on window, before any listener of the page, and turns a
// step away when the focus is no longer where the text belongs. It also keeps what each step led
// to, so the worker can tell text that landed from text that did not, and from what is not known.

import type { TypingEvidence, TypingStep } from '../background/overlay-link.ts';

/** Elements whose input goes to another document, past this one: frames, plugins (a PDF viewer,
 *  say), <object> documents. */
export const EMBEDDED = ['iframe', 'frame', 'embed', 'object', 'fencedframe', 'portal'];

/** What the rule below needs to know about an element. */
export interface FieldFacts {
  /** A text field or an editable element (disabled and read-only ones too). */
  text: boolean;
  /** A person could type into it now. */
  typable: boolean;
  /** localName and type: a field of the same kind has the same. */
  kind: string;
  password: boolean;
  /** Tells a replaced copy of a field from another field. */
  identity: string;
  /** Characters it holds, and the most it takes (0: no limit). */
  length: number;
  max: number;
  /** Drawn about as wide as it is high, as a box for one character is. */
  box: boolean;
}

/** What led up to a focus that is somewhere else than the last character went. */
export interface Move {
  /** Characters the page got in the field so far. */
  typed: number;
  /** The last key was Enter. */
  entered: boolean;
  /** The focus left the field while the page handled the last key or text. */
  handling: boolean;
  /** The field left the page. */
  gone: boolean;
}

/**
 * Whether text that began in one field may go on in another that the page focused. A page does
 * that on purpose when it reacts to the typing: a one-time code box that is full, a field that
 * hands over while it handles the character, the next line's field after Enter, a field the page
 * replaced by a copy of itself. A focus that moves for any other reason (a timer, a re-render, a
 * dialog) takes no text. Text that did not begin in a password field never goes on in one.
 */
export function mayFollow(from: FieldFacts, to: FieldFacts, move: Move): boolean {
  if (!to.typable || (to.password && !from.password) || !move.typed) return false;
  if (move.entered || move.handling) return true;
  if (move.gone) return to.identity === from.identity;
  if (from.max > 0) return from.length >= from.max;
  // Boxes for one character each that do not say so.
  return move.typed === 1 && from.box && to.box && from.length <= 1 && to.length <= 1 && to.kind === from.kind;
}

const NO_TEXT = /^(button|checkbox|color|file|hidden|image|radio|range|reset|submit)$/;
const isInput = (e: Element): e is HTMLInputElement => e.localName === 'input';
const isField = (e: Element): e is HTMLInputElement | HTMLTextAreaElement => isInput(e) || e.localName === 'textarea';
const editable = (e: Element) => (e as Partial<HTMLElement>).isContentEditable === true;
const isText = (e: Element) => editable(e) || (isField(e) && !NO_TEXT.test(e.type));

const BLANK = /[\s\u200b\ufeff]+/g;
/** The text of an editable element that a person could delete: not the parts an editor marks as
 *  not editable (a placeholder, say), nor white space and the characters editors fill gaps with. */
function editableText(e: Element): string {
  let out = '';
  for (const n of e.childNodes) {
    if (n.nodeType === Node.TEXT_NODE) out += (n as Text).data;
    else if (n instanceof HTMLElement ? n.isContentEditable : n instanceof Element) out += editableText(n as Element);
  }
  return out.replace(BLANK, '');
}
const contentOf = (e: Element) => (isField(e) ? e.value : editableText(e));
/** Nothing is left in it. A number or a date typed in part has no value but is not empty. */
const isEmpty = (e: Element) => contentOf(e) === '' && !(isInput(e) && e.validity.badInput);

function factsOf(e: Element): FieldFacts {
  const field = isField(e);
  const { width, height } = e.getBoundingClientRect();
  return {
    text: isText(e),
    typable: isText(e) && !(field && (e.disabled || e.readOnly)),
    kind: `${e.localName} ${field ? e.type : ''}`,
    password: isInput(e) && e.type === 'password',
    identity: [e.localName, field ? e.type : '', ...['id', 'name', 'aria-label', 'placeholder'].map((a) => e.getAttribute(a) ?? '')].join('\n'),
    length: field ? e.value.length : editableText(e).length,
    // As an attribute: the property ignores it for a number field.
    max: field ? Math.max(0, Number(e.getAttribute('maxlength')) || 0) : 0,
    box: width > 0 && width <= height * 2.5,
  };
}

/** Selects everything in a field, unless it is selected already. */
function selectAll(e: Element) {
  if (isField(e)) {
    let whole = false;
    try { whole = e.value !== '' && e.selectionStart === 0 && e.selectionEnd === e.value.length; } catch { /* no selection API for this type */ }
    if (!whole) e.select();
    return;
  }
  const root = e.getRootNode() as (Document | ShadowRoot) & { getSelection?: () => Selection | null };
  const s = root.getSelection?.() ?? getSelection();
  if (s && s.toString().replace(BLANK, '') !== editableText(e)) s.selectAllChildren(e);
}

/** What one dispatched step led to in this document. */
interface Seen {
  step: TypingStep;
  strayed: boolean;
  key?: Event;
  before?: Event;
  legacy?: Event;
  landed: boolean;
  /** The clearing key: the field, and what it held when the key came. */
  clearing?: { field: Element; was: string; empty: boolean };
}

export class TypingGuard {
  #focused: () => Element | null;
  #late: boolean;
  #burst: string | undefined;
  /** The element the text belongs in now, and whether the text is bound to it: not when it began
   *  outside a text field (a spreadsheet's grid, a canvas), where the page places the keys. */
  #receiver: Element | null = null;
  #bound = false;
  #facts: FieldFacts | undefined;
  #move: Omit<Move, 'gone'> = { typed: 0, entered: false, handling: false };
  #took = new WeakSet<Element>();
  #fields = 0;
  #busy = false;
  #unwatch: (() => void) | undefined;
  #seen: Seen | undefined;

  /** `focused`: the element of this document that has the focus, inside shadow roots too.
   *  `late`: the page's own listeners may run before this guard, and hide events from it. */
  constructor(focused: () => Element | null, late: boolean) {
    this.#focused = () => focused() ?? document.body ?? document.documentElement;
    this.#late = late;
  }

  /** Whether this document holds the field that the burst's text is bound to. */
  holds(burst: string): boolean {
    return this.#burst === burst && this.#bound;
  }

  #bind(e: Element | null) {
    this.#unwatch?.();
    this.#receiver = e;
    this.#facts = e ? factsOf(e) : undefined;
    this.#move = { typed: 0, entered: false, handling: false };
    if (!e) return;
    // On the element itself: a move inside one shadow root does not reach window.
    const left = () => { if (this.#busy) this.#move.handling = true; };
    e.addEventListener('focusout', left, true);
    this.#unwatch = () => e.removeEventListener('focusout', left, true);
  }

  /** Whether the step may go to what has the focus now; the text then belongs there. */
  #admits(step: TypingStep): boolean {
    const now = this.#focused();
    const from = this.#receiver;
    if (!now || !from) return false;
    if (now === from) {
      // The page may have put the focus back: what it did before is no reason to follow later.
      this.#facts = factsOf(from);
      this.#move.handling = false;
      return true;
    }
    const to = factsOf(now);
    if (!this.#bound) {
      if (to.password && !this.#facts!.password) return false;
    } else {
      if (step.kind === 'clear') return false;
      // The field as it is now, unless it left the page: then as it last was.
      const facts = from.isConnected ? factsOf(from) : this.#facts!;
      const submits = step.kind === 'submit' && this.#move.typed > 0 && isField(from) && !!from.form
        && (now instanceof HTMLButtonElement || isInput(now)) && now.form === from.form && (now.type === 'submit' || now.type === 'image');
      if (!submits && !mayFollow(facts, to, { ...this.#move, gone: !from.isConnected })) return false;
    }
    this.#bind(now);
    return true;
  }

  /** Before a step is dispatched. The first of a burst takes the focus as it is; the worker's
   *  own check of the focused element follows it. False: the focus is not where the text
   *  belongs, and the step must not go out. */
  arm(burst: string, step: TypingStep): boolean {
    this.#seen = undefined;
    if (step.bound === undefined || (!step.bound && this.#burst !== burst)) {
      this.#burst = burst;
      this.#took = new WeakSet();
      this.#fields = 0;
      this.#bind(this.#focused());
      this.#bound = step.bound === undefined && !!this.#facts?.text;
    } else if (this.#burst !== burst || !this.#admits(step)) return false;
    this.#seen = { step, strayed: false, landed: false };
    return true;
  }

  /** Another kind of step is made ready: its keys go where the focus is. */
  rest() {
    this.#seen = undefined;
  }

  /** A trusted key or text event of the step, before the page gets it. False: turn it away. */
  admit(e: Event): boolean {
    const seen = this.#seen;
    if (!seen) return true;
    if (e.type === 'textInput') seen.legacy = e;
    if (e.type !== 'keydown' && e.type !== 'beforeinput') return true;
    if (!this.#admits(seen.step)) {
      seen.strayed = true;
      return false;
    }
    if (!this.#busy) {
      // The page handles the event in this same task.
      this.#busy = true;
      setTimeout(() => { this.#busy = false; });
    }
    if (e.type === 'beforeinput') {
      seen.before = e;
      return true;
    }
    seen.key = e;
    const field = this.#receiver!;
    if (seen.step.kind === 'clear') {
      // A handler of the page may have dropped the selection the engine made. Made again here, in
      // the agent's own admitted key, so no input of a person can come between it and the delete.
      if (this.#bound) selectAll(field);
      seen.clearing = { field, was: contentOf(field), empty: isEmpty(field) };
    } else this.#count((e as KeyboardEvent).key === 'Enter');
    return true;
  }

  /** The page got a character (or a whole text) in the field. */
  #count(entered: boolean) {
    this.#move = { typed: this.#move.typed + 1, entered, handling: false };
    const field = this.#receiver!;
    if (this.#bound && !this.#took.has(field)) {
      this.#took.add(field);
      this.#fields++;
    }
  }

  /** A trusted input event: the text is in the field. */
  landed() {
    const seen = this.#seen;
    if (!seen) return;
    seen.landed = true;
    if (!seen.key) this.#count(false);
  }

  /** Whether the clearing key did its work. `was` was all selected when the key came. */
  cleared(): boolean {
    const c = this.#seen?.clearing;
    if (!c) return false;
    if (c.empty || (c.field.isConnected && isEmpty(c.field))) return true;
    // The page may put something back at once (a mask, a "0"), or handle the key itself.
    return this.#seen!.landed || (c.field.isConnected && contentOf(c.field) !== c.was);
  }

  /** What the last step led to, asked once it was dispatched and answered. */
  evidence(): TypingEvidence | undefined {
    const s = this.#seen;
    if (!s) return undefined;
    const taken = [s.key, s.before, s.legacy].some((e) => e?.defaultPrevented);
    const now = this.#focused();
    const outcome = s.strayed ? 'strayed' : s.landed ? 'landed' : taken ? 'handled' : s.before ? 'refused' : s.key ? 'keyed'
      : this.#late || (now && EMBEDDED.includes(now.localName)) ? 'unknown' : 'none';
    return { outcome, bound: this.#bound, away: this.#bound && now !== this.#receiver, fields: this.#fields, ...(s.step.kind === 'clear' ? { cleared: this.cleared() } : {}) };
  }
}

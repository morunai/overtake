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
  /** A person could type into it now. */
  typable: boolean;
  /** localName and type: a field of the same kind has the same. */
  kind: string;
  password: boolean;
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
  /** The clearing key did its work in the field. */
  cleared: boolean;
  /** The last key was Enter. */
  entered: boolean;
  /** The focus left the field while the page handled the last key or text. */
  handling: boolean;
  /** The field left the page. */
  gone: boolean;
  /** The page put this one in its place (see TypingGuard.#isCopy). */
  copy: boolean;
}

/**
 * Whether text that began in one field may go on in another that the page focused. A page does
 * that on purpose when it reacts to the typing: a one-time code box that is full, a field that
 * hands over while it handles the character, the next line's field after Enter, a field the page
 * replaced by a copy of itself. A focus that moves for any other reason (a timer, a re-render, a
 * dialog) takes no text. Text never goes on from a password field in another kind of field, where
 * it could be read, nor the other way.
 */
export function mayFollow(from: FieldFacts, to: FieldFacts, move: Move): boolean {
  if (!to.typable || to.password !== from.password) return false;
  if (move.copy) return move.typed > 0 || move.cleared;
  if (!move.typed) return false;
  if (move.entered || move.handling) return true;
  if (move.gone) return false;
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
    typable: isText(e) && !(field && (e.disabled || e.readOnly)),
    kind: `${e.localName} ${field ? e.type : ''}`,
    password: isInput(e) && e.type === 'password',
    length: field ? e.value.length : editableText(e).length,
    // As an attribute: the property ignores it for a number field.
    max: field ? Math.max(0, Number(e.getAttribute('maxlength')) || 0) : 0,
    box: width > 0 && width <= height * 2.5,
  };
}

const identityOf = (e: Element) => [e.localName, isField(e) ? e.type : '', ...['id', 'name', 'aria-label', 'placeholder'].map((a) => e.getAttribute(a) ?? '')].join('\n');

/** Where a field stands. */
const placeOf = (e: Element) => ({ parent: e.parentNode, before: e.previousElementSibling, after: e.nextElementSibling });

/** Whether `now` is `was` without one character: what a Backspace with nothing selected leaves. */
export function oneDeleted(was: string, now: string): boolean {
  let start = 0;
  while (start < now.length && was[start] === now[start]) start++;
  if (/[\ud800-\udbff]/.test(was[start - 1] ?? '')) start--; // not inside a surrogate pair
  const cut = was.length - now.length;
  if (cut <= 0) return false;
  // Of the places where the cut can be, the last: the same letter twice makes no difference.
  return was.slice(start + cut) === now.slice(start) && [...new Intl.Segmenter().segment(was.slice(start, start + cut))].length === 1;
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
  /** The clearing key: the field, what it held when the key came, and whether it was empty then or
   *  once the key was done, before the page's own input handlers ran. */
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
  #move: Omit<Move, 'gone' | 'copy'> = { typed: 0, cleared: false, entered: false, handling: false };
  /** Where the receiver stood when the last step was made ready, and the fields around it then. */
  #place: ReturnType<typeof placeOf> | undefined;
  #root: Node | undefined;
  #known = new WeakSet<Element>();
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
    this.#move = { typed: 0, cleared: false, entered: false, handling: false };
    this.#survey();
    if (!e) return;
    // On the element itself: a move inside one shadow root does not reach window.
    const left = () => { if (this.#busy) this.#move.handling = true; };
    e.addEventListener('focusout', left, true);
    this.#unwatch = () => e.removeEventListener('focusout', left, true);
  }

  /** Notes what is around the receiver, to tell a copy the page puts in its place later. */
  #survey() {
    const e = this.#receiver;
    if (!e?.isConnected) return;
    this.#place = placeOf(e);
    this.#root = e.getRootNode();
    this.#known = new WeakSet((this.#root as Document | ShadowRoot).querySelectorAll('input, textarea, [contenteditable]'));
  }

  /** Whether `now` is what the page drew in place of the receiver, which left the page. Looking the
   *  same is not enough (rows of fields without a name all do): it must be new, and hold the text of
   *  the old one or stand where that stood. One that lost the text is another field. */
  #isCopy(from: Element, now: Element): boolean {
    if (from.isConnected || this.#known.has(now) || now.getRootNode() !== this.#root || identityOf(from) !== identityOf(now)) return false;
    const held = contentOf(from);
    const holds = contentOf(now);
    if (held !== '' && holds === held) return true;
    const [was, is] = [this.#place, placeOf(now)];
    return (held === '' || holds !== '') && was?.parent === is.parent && was?.before === is.before && was?.after === is.after;
  }

  /** Whether the step may go to what has the focus now; the text then belongs there. */
  #admits(step: TypingStep): boolean {
    const now = this.#focused();
    const from = this.#receiver;
    if (!now || !from) return false;
    if (now === from) {
      // The page may have put the focus back: what it did before is no reason to follow later.
      this.#move.handling = false;
      return true;
    }
    // An element that left the page still tells what it was.
    const facts = factsOf(from);
    const to = factsOf(now);
    const copy = this.#isCopy(from, now);
    if (!this.#bound) {
      if (to.password && !facts.password) return false;
    } else {
      if (step.kind === 'clear') return false;
      const submits = step.kind === 'submit' && this.#move.typed > 0 && isField(from) && !!from.form
        && (now instanceof HTMLButtonElement || isInput(now)) && now.form === from.form && (now.type === 'submit' || now.type === 'image');
      if (!submits && !mayFollow(facts, to, { ...this.#move, gone: !from.isConnected, copy })) return false;
      // A copy the page put in the field's place is no other field.
      if (copy && this.#took.has(from)) this.#took.add(now);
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
      const now = this.#focused();
      this.#bind(now);
      this.#bound = step.bound === undefined && !!now && isText(now);
    } else if (this.#burst !== burst || !this.#admits(step)) return false;
    this.#survey();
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
    // The page got the Enter already, and what is left of it puts no text in a field that text may
    // not follow to (a password field, a button): it submits the form, as it does for a person.
    const entering = e.type === 'beforeinput' && (seen.key as KeyboardEvent | undefined)?.key === 'Enter';
    if (!this.#admits(seen.step) && !entering) {
      seen.strayed = true;
      return false;
    }
    if (!this.#busy) {
      // The page handles the event in this same task. The window ends with a task that goes before
      // the page's timers, also those that were due already: their focus moves are no reaction to
      // the typing. What the page itself put ahead of it (a user-blocking task, a frame callback
      // that runs first) cannot be told from one.
      this.#busy = true;
      void scheduler.postTask(() => { this.#busy = false; }, { priority: 'user-blocking' });
    }
    if (e.type === 'beforeinput') seen.before = e;
    else seen.key = e;
    if (seen.step.kind === 'clear') {
      // A handler of the page may have dropped the selection the engine made: one for the selection,
      // or for this very key, so it is looked at with the key and again with the delete. Made again
      // here, in the agent's own admitted key, so no input of a person can come in between.
      const field = this.#receiver!;
      if (this.#bound) selectAll(field);
      seen.clearing = { field, was: contentOf(field), empty: isEmpty(field) };
    } else if (e.type === 'keydown') this.#count((e as KeyboardEvent).key === 'Enter');
    return true;
  }

  /** The page got a character (or a whole text) in the field. */
  #count(entered: boolean) {
    this.#move = { ...this.#move, typed: this.#move.typed + 1, entered, handling: false };
    const field = this.#receiver!;
    if (this.#seen?.step.kind === 'text' && isText(field) && !this.#took.has(field)) {
      this.#took.add(field);
      this.#fields++;
    }
  }

  /** A trusted input event: the text is in the field. */
  landed() {
    const seen = this.#seen;
    if (!seen) return;
    seen.landed = true;
    // Looked at now: the page may put something back at once (a mask, a "0"), or draw the field anew.
    if (seen.clearing && isEmpty(seen.clearing.field)) seen.clearing.empty = true;
    if (!seen.key) this.#count(false);
  }

  /** Whether the clearing key did its work: the field was empty after it, or the page handled the
   *  key itself and left something else there (a mask). One character less is no clear: that is what
   *  the key does when the page dropped the selection at the last moment. */
  cleared(): boolean {
    const c = this.#seen?.clearing;
    if (!c) return false;
    const now = contentOf(c.field);
    const done = c.empty || (c.field.isConnected && (isEmpty(c.field) || (now !== c.was && !oneDeleted(c.was, now))));
    if (done && c.field === this.#receiver) this.#move.cleared = true;
    return done;
  }

  /** What the last step led to, asked once it was dispatched and answered. */
  evidence(): TypingEvidence | undefined {
    const s = this.#seen;
    if (!s) return undefined;
    const taken = [s.key, s.before, s.legacy].some((e) => e?.defaultPrevented);
    const now = this.#focused();
    const outcome = s.strayed ? 'strayed' : s.landed ? 'landed' : taken ? 'handled' : s.before ? 'refused' : s.key ? 'keyed'
      : this.#late || (now && EMBEDDED.includes(now.localName)) ? 'unknown' : 'none';
    return { outcome, bound: this.#bound, away: this.#bound && now !== this.#receiver, reached: !!(s.key || s.before), fields: this.#fields, ...(s.step.kind === 'clear' ? { cleared: this.cleared() } : {}) };
  }
}

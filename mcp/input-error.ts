// What a tool reports when an input batch fails. TIMEOUT has to mean that no input of the
// action reached the page, because an agent retries on it, and a retried click is a second click.

import { OvertakeError, ErrorCode, type TypedSoFar, type TypingProblem } from '../shared/protocol.ts';
import { bare } from '../shared/typed-text.ts';
import { checkAfter, HELD_BACK, RETRY_AFTER } from '../shared/input-blocked.ts';

/** `earlier` describes input this action already dispatched in a previous batch; without it, the
 *  batch was the whole action. */
export function inputFailure(e: unknown, earlier?: string): unknown {
  if (e instanceof OvertakeError && e.code === ErrorCode.INPUT_BLOCKED) {
    // The extension only knows its own batch, so it never says to retry outright.
    const end = e.message.indexOf(HELD_BACK);
    const cause = end < 0 ? 'Input of this action did not reach the page.' : e.message.slice(0, end + HELD_BACK.length);
    const data = e.data as { dispatched?: unknown; steps?: unknown; reached?: unknown } | undefined;
    if (!earlier) {
      // Nothing of the action went out before the input held back: retrying is safe.
      return data?.reached === false && end >= 0 ? new OvertakeError(ErrorCode.INPUT_BLOCKED, `${cause} ${RETRY_AFTER}`, data) : e;
    }
    // The action did more before this batch (browser_type's click), and retrying would do that again.
    const more = data?.reached === 'partial' && typeof data.dispatched === 'number' && typeof data.steps === 'number'
      ? `, then ${data.dispatched - 1} of ${data.steps} input steps of the next batch` : '';
    return new OvertakeError(ErrorCode.INPUT_BLOCKED, `${cause} ${checkAfter(earlier + more)}`, { ...data, reached: 'partial' });
  }
  // DIALOG_OPEN: nothing of this batch was dispatched, as with TIMEOUT.
  if (!(e instanceof OvertakeError) || (e.code !== ErrorCode.TIMEOUT && e.code !== ErrorCode.DIALOG_OPEN)) return e;
  const noReply = (e.data as { noReply?: boolean } | undefined)?.noReply === true;
  if (noReply) {
    // The extension did not answer at all, so nobody knows how much of the input went out.
    return new OvertakeError(ErrorCode.INPUT_INTERRUPTED,
      `${earlier ? `${earlier}. Then the` : 'The'} extension did not answer about the input in time (${e.message}); it may have reached the page. Check the page before you retry.`,
      { dispatched: 'unknown' });
  }
  if (!earlier) return e;
  return new OvertakeError(ErrorCode.INPUT_INTERRUPTED,
    `${earlier}, but the rest of the input was not dispatched: ${e.message} Check the page before you retry.`, e.data);
}

const count = (n: number, one = 'character') => `${n} ${one}${n === 1 ? '' : 's'}`;

export interface TypingContext {
  desc: string;
  /** browser_type clicked the target first. */
  clicked: boolean;
  /** Where the focus is now, for a focus that moved ("the focus is now on ..."). */
  now: string;
  slowly: boolean;
  /** Typing steps the text had: its characters, or one for a text that goes in at once. */
  chars: number;
  /** The input type when the target is one part of a date or time field. */
  part?: string;
  /** Enter was to follow that part. */
  submit?: boolean;
  data?: unknown;
}

/** What browser_type reports when its text did not go in whole. ELEMENT_NOT_ACTIONABLE when the
 *  field is as it was; INPUT_INTERRUPTED when some of the input may have changed it. */
export function typingFailure(problem: TypingProblem, typed: TypedSoFar, c: TypingContext): OvertakeError {
  const gone = typed.landed + typed.handled + typed.refused + typed.unknown;
  const touched = typed.cleared || typed.landed + typed.handled + typed.unknown > 0;
  const before = [c.clicked ? 'clicked' : '', typed.cleared ? 'cleared' : ''].filter(Boolean).join(' and ');
  const start = before ? `${c.desc} was ${before}, but ` : '';
  const fail = (code: 'ELEMENT_NOT_ACTIONABLE' | 'INPUT_INTERRUPTED', message: string) => new OvertakeError(ErrorCode[code], message[0].toUpperCase() + message.slice(1), c.data);
  if (problem === 'clear') {
    return fail('INPUT_INTERRUPTED', `${c.clicked ? `${c.desc} was clicked, but ` : ''}Overtake could not confirm that ${c.clicked ? 'it' : c.desc} was cleared, so the text was not typed. The page may have handled the Backspace itself. Check the page before you retry.`);
  }
  if (problem === 'refused' || problem === 'nowhere') {
    const what = problem === 'refused' ? c.part ? `it is one part of a ${c.part} field and took none of the text: type its digits, like "03" (AM or PM for that part), unless the field is read-only${c.submit ? '. Enter was not pressed' : ''}`
        : 'the field took none of the text (it is read-only or full, or does not accept these characters)'
      : `the text did not reach a text field${c.slowly ? '' : ': slowly sends it as key presses, which a page without one can take'}`;
    return touched ? fail('INPUT_INTERRUPTED', `${start}${what}${gone > 1 && !c.part ? ` after ${progress(typed, c.chars)}` : ''}. Check the page before you retry.`)
      : fail('ELEMENT_NOT_ACTIONABLE', `${start}${what}. Nothing was typed.`);
  }
  if (problem === 'refilled') {
    const what = 'the page put text back in the field after it was cleared, so ';
    if (!c.chars) return fail('INPUT_INTERRUPTED', `${start}${what}Enter was not pressed. Check the page before you go on.`);
    return fail('INPUT_INTERRUPTED', `${c.slowly ? progress(typed, c.chars) : 'the text was sent'}, but ${what}it does not hold the new text alone, and Enter was not pressed${gone < c.chars ? ' nor the rest typed' : ''}. Check the field: if it is right, send only what is missing.`);
  }
  if (problem === 'elsewhere') {
    return fail('INPUT_INTERRUPTED', `${gone > 1 ? `${progress(typed, c.chars)}, then` : start.replace(/, but $/, ', but then')} the page moved the focus as the text came (${c.now || 'nothing on the page has the focus any more'}): the text is not in ${c.clicked ? c.desc : 'the field it was meant for'} and may be in another field. Check the page before you go on.`.trim());
  }
  // All of the text went out, and only Enter is missing.
  if (c.chars > 0 && gone >= c.chars) {
    const text = typed.landed >= c.chars ? 'the text was typed'
      : c.slowly ? progress(typed, c.chars)
      : typed.unknown ? 'the text was sent, but whether it went in is not known'
      : typed.refused ? 'the field took none of the text' : 'the page got the text, but no text input followed';
    return fail('INPUT_INTERRUPTED', problem === 'enter'
      ? `${text}, but the page did not get the Enter after it (${c.now}): Chrome may show a list of suggestions. Check the page before you go on.`
      : `${text}, but then ${c.now}, so Enter was not pressed. Check the page before you go on.`);
  }
  if (problem === 'enter') return fail('INPUT_INTERRUPTED', `${start}the page did not get Enter (${c.now}): Chrome may show a list of suggestions. Check the page before you retry.`);
  if (gone > 0) return fail('INPUT_INTERRUPTED', `${progress(typed, c.chars)}, then the page moved the focus (${c.now}), so the rest was not typed. Check the page before you retry.`);
  if (typed.cleared) return fail('INPUT_INTERRUPTED', `${c.desc} was ${before}, but then the page moved the focus (${c.now}), so ${c.chars ? 'the text was not typed' : 'Enter was not pressed'}. Check the page before you retry.`);
  return fail('ELEMENT_NOT_ACTIONABLE', `${start}${c.now}, so ${c.chars ? 'nothing was typed' : 'Enter was not pressed'}. The page moved the focus; check the page before you retry.`);
}

function progress(typed: TypedSoFar, chars: number): string {
  return [
    `${typed.landed} of ${count(chars)} went into the ${typed.fields > 1 ? `${typed.fields} fields` : 'field'}`,
    typed.handled ? `${typed.handled} went to the page as key presses only` : '',
    typed.refused ? `${typed.refused} ${typed.refused === 1 ? 'was' : 'were'} not taken` : '',
    typed.unknown ? `for ${typed.unknown} it is not known` : '',
  ].filter(Boolean).join(', ');
}

/** The text that a value as browser_type returns it shows of its field: none for a password (the value
 *  is a stand-in), and without the mark at the end of one that was cut. */
export function shownText(value: unknown): string | null {
  return typeof value !== 'string' || /^\(password, \d+ chars\)$/.test(value) ? null : value.replace(/…\(\+\d+ chars\)$/, '');
}

/** What a finished browser_type cannot vouch for. Nothing when the field shows the text.
 *  `readable`: `value` is all that the field with the text holds, as far as the engine knows: not
 *  cut, not a password, not read after Enter, and not the last of several fields. */
export function typingNote(typed: TypedSoFar, text: string, value: unknown, readable = false): string | undefined {
  const field = shownText(value);
  const shown = field !== null && text !== '' && field.includes(text);
  // The field was seen empty, so what else it holds came back from the page: the old text, a "0", a mask.
  if (typed.refilled || (shown && readable && typed.cleared && bare(field) !== bare(text))) {
    return `The field was cleared and took the text, but it holds more than that now${readable ? ' (see value)' : ''}: the page put something back.`;
  }
  if (shown) return undefined;
  const total = typed.landed + typed.handled + typed.refused + typed.unknown;
  const of = (n: number) => (total === 1 ? 'the text' : `${n} of ${count(total)}`);
  const notes = [
    typed.refused ? `The field did not take ${of(typed.refused)} (it is full, or does not accept them).` : '',
    typed.handled ? `The page got ${of(typed.handled)}, but no text input followed (the page handled the input itself, or no text field had the focus): check the page.` : '',
    typed.unknown ? `Whether ${of(typed.unknown)} went in is not known (the page did not answer, or cannot tell): check the page.` : '',
  ].filter(Boolean);
  if (!notes.length && readable && field !== null && typed.landed && text.trim() && !(bare(text) && bare(field).includes(bare(text)))) {
    notes.push('The text went in, but the field that has the focus now does not show the text as it was typed (see value): the page may have changed it, cut it, moved the focus, or keep the text elsewhere.');
  }
  return notes.length ? notes.join(' ') : undefined;
}

/** One part of a date or time field: whether it is set, what it shows, and its number. */
export interface DatePart { set: boolean; shows: string; number: string }

/** Whether a part of a date or time field (of the input type `kind`) shows the text typed into it
 *  ("3" for "03", "a" for "AM"): Chrome drops keys a part does not take without a word, and a text
 *  too long for the part goes on in the parts after it. */
export function showsText(text: string, now: DatePart, kind: string): boolean {
  if (!now.set) return false;
  // Digits of any script as ASCII ones (each script has its ten in a row, zero first), and
  // "p. m." as "pm".
  const plain = (s: string) => s.toLowerCase().replace(/[\s.]/g, '').replace(/\p{Nd}/gu, (c) => {
    let n = 0;
    while (n < 9 && /\p{Nd}/u.test(String.fromCodePoint(c.codePointAt(0)! - n - 1))) n++;
    return String(n);
  });
  const [typed, shown] = [plain(text), plain(now.shows)];
  if (!typed) return false;
  const bare = (s: string) => s.replace(/^0+(?=\d)/, '');
  if (/^\d+$/.test(typed)) {
    if (/\d/.test(shown)) return typed.length <= shown.length && bare(typed) === bare(shown);
    // A month that shows its name. AM and PM have a number too but take no digits; these kinds have no such part.
    return /^(date|month|week)$/.test(kind) && bare(typed) === bare(now.number);
  }
  // "a" for AM; for a month at least "Mar", as "Ma" could be May.
  return typed === shown || (shown.startsWith(typed) && (typed.length >= 3 || !/^(date|month|week)$/.test(kind)));
}

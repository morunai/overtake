import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inputFailure, typingFailure, typingNote, showsText } from '../../mcp/input-error.ts';
import { ErrorCode, OvertakeError, type TypingProblem } from '../../shared/protocol.ts';

test('a TIMEOUT from the extension stays TIMEOUT when no earlier batch of the action ran', () => {
  const e = new OvertakeError(ErrorCode.TIMEOUT, 'The input burst expired before dispatch.');
  assert.equal(inputFailure(e), e);
  const other = new OvertakeError(ErrorCode.USER_IN_CONTROL, 'The human took over.');
  assert.equal(inputFailure(other, 'x was clicked'), other);
});

test('a TIMEOUT after an earlier batch of the action ran says what already happened', () => {
  const e = inputFailure(new OvertakeError(ErrorCode.TIMEOUT, 'The input burst expired before dispatch.'), '#name was clicked') as OvertakeError;
  assert.equal(e.code, ErrorCode.INPUT_INTERRUPTED);
  assert.match(e.message, /^#name was clicked, but the rest of the input was not dispatched/);
});

test('no reply from the extension is not a TIMEOUT: the input may have gone out', () => {
  const e = inputFailure(new OvertakeError(ErrorCode.TIMEOUT, 'input.batch timed out after 60000 ms.', { noReply: true })) as OvertakeError;
  assert.equal(e.code, ErrorCode.INPUT_INTERRUPTED);
  assert.match(e.message, /may have reached the page/);
});

test('INPUT_BLOCKED after an earlier batch of the action ran does not say to retry', async () => {
  const { inputBlocked } = await import('../../extension/src/background/input-blocked.ts');
  const { typeSteps } = await import('../../mcp/keys.ts');
  // browser_type: the click went out in its own batch, then the first key of the text was held back.
  const [down] = typeSteps('Q');
  const fromExtension = inputBlocked(down, 1, 2, false);
  const e = inputFailure(fromExtension, '#name was clicked') as OvertakeError;
  assert.equal(e.code, ErrorCode.INPUT_BLOCKED);
  assert.match(e.message, /^A key press did not reach the page: Chrome held the input back\./);
  assert.match(e.message, /Earlier input of this action went out before it \(#name was clicked\).*check the page and do only what is missing, rather than repeating the action\.$/);
  assert.doesNotMatch(e.message, /then retry/);
  assert.doesNotMatch(e.message, /Q/);
  assert.deepEqual(e.data, { dispatched: 1, steps: 2, reached: 'partial' });
  // Part of the text went in too.
  const partial = inputFailure(inputBlocked(down, 5, 8, true), '#name was clicked') as OvertakeError;
  assert.match(partial.message, /went out before it \(#name was clicked, then 4 of 8 input steps of the next batch\)/);
  assert.deepEqual(partial.data, { dispatched: 5, steps: 8, reached: 'partial' });
});

test('INPUT_BLOCKED from a batch that was the whole action says to retry, and keeps what the extension said held back', async () => {
  const { inputBlocked } = await import('../../extension/src/background/input-blocked.ts');
  const press = { method: 'Input.dispatchMouseEvent' as const, params: { type: 'mousePressed', x: 1, y: 2, button: 'left', clickCount: 1 } };
  const fromExtension = inputBlocked(press, 2, 3, false);
  const e = inputFailure(fromExtension) as OvertakeError;
  assert.equal(e.code, ErrorCode.INPUT_BLOCKED);
  assert.match(e.message, /^The mouse press did not reach the page: Chrome held the input back\..*close the dialog, then retry\.$/);
  assert.deepEqual(e.data, { dispatched: 2, steps: 3, reached: false });
  // Earlier input of the batch went out: the extension's own answer stands.
  const partial = inputBlocked(press, 4, 5, true);
  assert.equal(inputFailure(partial), partial);
  // A message the server does not know the shape of is passed on as is.
  const odd = new OvertakeError(ErrorCode.INPUT_BLOCKED, 'Held back.', { reached: false });
  assert.equal(inputFailure(odd), odd);
});

test('a dialog that kept back the text after the click of the same action says the click happened', () => {
  const held = new OvertakeError(ErrorCode.DIALOG_OPEN, 'A JavaScript alert dialog is open. None of the input was dispatched.', { dispatched: 0 });
  assert.equal(inputFailure(held), held);
  const e = inputFailure(held, '#name was clicked') as OvertakeError;
  assert.equal(e.code, ErrorCode.INPUT_INTERRUPTED);
  assert.match(e.message, /^#name was clicked, but the rest of the input was not dispatched: A JavaScript alert dialog is open/);
});

test('typing that stopped: ELEMENT_NOT_ACTIONABLE only when nothing went in', () => {
  const none = { landed: 0, handled: 0, refused: 0, unknown: 0, fields: 0, cleared: false };
  const c = { desc: '#user', clicked: true, now: 'the focus is now on textbox "Pass"', slowly: true, chars: 9 };
  const fail = (problem: TypingProblem, typed = {}, more = {}) => typingFailure(problem, { ...none, ...typed }, { ...c, ...more });
  assert.deepEqual([fail('moved').code, fail('moved').message], [ErrorCode.ELEMENT_NOT_ACTIONABLE, '#user was clicked, but the focus is now on textbox "Pass", so nothing was typed. The page moved the focus; check the page before you retry.']);
  assert.equal(fail('refused').code, ErrorCode.ELEMENT_NOT_ACTIONABLE);
  assert.equal(fail('nowhere').code, ErrorCode.ELEMENT_NOT_ACTIONABLE);
  // The page may have changed: never "nothing was typed".
  for (const [problem, typed] of [['moved', { cleared: true }], ['moved', { landed: 3, fields: 1 }], ['moved', { handled: 1 }], ['moved', { unknown: 1 }], ['refused', { cleared: true }], ['nowhere', { landed: 1 }], ['clear', {}], ['enter', { landed: 9 }]] as const) {
    const e = fail(problem, typed);
    assert.equal(e.code, ErrorCode.INPUT_INTERRUPTED, e.message);
    assert.doesNotMatch(e.message, /nothing was typed/i);
  }
  assert.match(fail('moved', { landed: 3, fields: 1 }).message, /^3 of 9 characters went into the field, then the page moved the focus/);
  assert.match(fail('moved', { landed: 9, fields: 1 }).message, /^The text was typed, but then .* so Enter was not pressed/);
  // "The text was typed" only when the field took all of it.
  for (const problem of ['moved', 'enter'] as const) {
    assert.match(fail(problem, { landed: 7, refused: 2, fields: 1 }).message, /^7 of 9 characters went into the field, 2 were not taken, but /);
    assert.match(fail(problem, { unknown: 9 }).message, /for 9 it is not known, but /);
    for (const typed of [{ unknown: 1 }, { handled: 1 }, { refused: 1 }]) assert.doesNotMatch(fail(problem, typed, { slowly: false, chars: 1 }).message, /was typed/);
  }
});

test('a finished browser_type says what it cannot vouch for, unless the field shows the text', () => {
  const typed = { landed: 3, handled: 0, refused: 2, unknown: 0, fields: 1, cleared: false };
  assert.match(typingNote(typed, 'abcde', 'abc')!, /did not take 2 of 5 characters/);
  assert.equal(typingNote({ ...typed, refused: 0, handled: 5 }, 'abcde', 'abcde'), undefined);
  assert.match(typingNote({ ...typed, landed: 0, refused: 0, unknown: 1 }, 'abcde', '(password, 5 chars)')!, /Whether the text went in is not known/);
  assert.equal(typingNote({ ...typed, refused: 0 }, 'abc', '(password, 3 chars)'), undefined);
  // A password's value is a stand-in: a word of it is not the text, nor is one of the mark of a cut value.
  for (const text of ['password', 'chars', '0']) {
    for (const value of ['(password, 0 chars)', `${'x'.repeat(200)}…(+10 chars)`]) assert.match(typingNote({ ...typed, landed: 0, refused: 0, unknown: 1 }, text, value)!, /Whether the text went in is not known/, `${text} in ${value}`);
  }
  // Everything landed: the note is about a field that shows something else, however it formats the text.
  const all = { ...typed, refused: 0 };
  for (const value of ['12', '', 'ab']) assert.match(typingNote(all, 'abc', value, true)!, /does not show the text as it was typed/, value);
  for (const [text, value] of [['5551234', '555-1234'], ['1.50', '$ 1.50'], ['ab c', 'AB-C'], ['\n', '']]) assert.equal(typingNote(all, text, value, true), undefined, text);
  assert.equal(typingNote(all, 'abc', '12'), undefined, 'a value that cannot be compared');
  // After a clear the field should hold the text alone.
  assert.match(typingNote({ ...all, cleared: true }, 'new', 'oldnew', true)!, /holds more than that now/);
  assert.equal(typingNote({ ...all, cleared: true }, '5', '$ 5', true), undefined);
  assert.equal(typingNote(all, 'new', 'oldnew', true), undefined, 'text added to what was there');
});

test('old text that came back, and a text led elsewhere, are never a plain success or "nothing was typed"', () => {
  const none = { landed: 0, handled: 0, refused: 0, unknown: 0, fields: 0, cleared: false };
  const c = { desc: '#user', clicked: true, now: 'the focus is now on textbox "Pass"', slowly: false, chars: 1 };
  const back = typingFailure('refilled', { ...none, landed: 1, fields: 1, cleared: true }, c);
  assert.equal(back.code, ErrorCode.INPUT_INTERRUPTED);
  assert.match(back.message, /^The text was sent, but the page put text back .* Enter was not pressed\. /);
  assert.match(typingFailure('refilled', { ...none, landed: 2, cleared: true }, { ...c, slowly: true, chars: 5 }).message, /^2 of 5 characters .* Enter was not pressed nor the rest typed\. /);
  assert.match(typingFailure('refilled', { ...none, cleared: true }, { ...c, chars: 0 }).message, /^#user was clicked and cleared, but the page put text back .* so Enter was not pressed\. /);
  for (const [clicked, start] of [[true, /^#user was clicked, but then the page moved the focus as the text came \(the focus is now on textbox "Pass"\): the text is not in #user/], [false, /^The page moved the focus as the text came .*not in the field it was meant for/]] as const) {
    const e = typingFailure('elsewhere', { ...none, handled: 1 }, { ...c, clicked });
    assert.equal(e.code, ErrorCode.INPUT_INTERRUPTED);
    assert.match(e.message, start);
  }
  // Only Enter was asked for: nothing about a text.
  const enter = typingFailure('moved', none, { ...c, chars: 0 });
  assert.equal(enter.code, ErrorCode.ELEMENT_NOT_ACTIONABLE);
  assert.match(enter.message, /so Enter was not pressed/);
  // Said of a password field too, whose value is not shown.
  assert.match(typingNote({ ...none, landed: 1, fields: 1, cleared: true, refilled: true }, 'new', '(password, 6 chars)')!, /holds more than that now: the page/);
});

test('a part of a date field shows the text typed into it, in its own script and wording', () => {
  const shows = (text: string, now: string, kind = 'date', number = '') => showsText(text, { set: true, shows: now, number }, kind);
  for (const [text, now, kind, number] of [
    ['3', '03'], ['03', '03'], ['27', '0027'], ['2027', '2027'], ['12', '12', 'time'], ['5', '05', 'week'],
    ['3', '\u0660\u0663'], ['\u06F3', '\u06F0\u06F3'], ['PM', 'PM', 'time'], ['p', 'PM', 'time'], ['PM', 'p.\u00A0m.', 'time'],
    ['03', 'March', 'month', '3'], ['Mar', 'March', 'month', '3'], ['may', 'May', 'month', '5'],
  ] as [string, string, string?, string?][]) assert.ok(shows(text, now, kind, number), `${text} in ${now}`);
  for (const [text, now, kind, number] of [
    ['13', '03'], ['0003', '03'], ['2028-11-05', '05'], ['Monday', '14'], ['1', '12'], ['\u0661', '\u0661\u0662'], ['', '14'],
    ['Ma', 'May', 'month', '5'], ['J', 'June', 'month', '6'], ['04', 'March', 'month', '3'], ['1', 'AM', 'time', '1'], ['AM', 'PM', 'time', '2'],
  ] as [string, string, string?, string?][]) assert.ok(!shows(text, now, kind, number), `${text} in ${now}`);
  assert.ok(!showsText('dd', { set: false, shows: 'dd', number: '' }, 'date'));
});

// Which changes of an element's name mean that it shows another item of a list (its ref is then
// refused), and which are the same control with another label (its ref goes on working).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import type { BrokerClient } from '../../mcp/broker-client.ts';
import { Engine } from '../../mcp/engine.ts';
import { showsAnotherItem } from '../../mcp/snapshot.ts';
import { OvertakeError } from '../../shared/protocol.ts';

/** Every element as [name when seen, name now], one role, in page order; asks about one of them. */
async function other(els: [string, string][], at: number) {
  const refs = els.map(([name, now], i) => ({ name, now, i }));
  const others = refs.filter((r) => r.i !== at).sort((a, b) => Math.abs(a.i - at) - Math.abs(b.i - at));
  let reads = 0;
  const verdict = await showsAnotherItem(els[at][0], els[at][1], others, async (o) => { reads++; return o.now; });
  return { verdict, reads };
}
const all = (was: string[], now: string[]) => was.map((w, i): [string, string] => [w, now[i] ?? '']);
const range = (n: number, f: (i: number) => string) => Array.from({ length: n }, (_, i) => f(i));

const REFUSED: [string, [string, string][], number][] = [
  ['a row was deleted from a list drawn by index', all(['Delete A', 'Delete B', 'Delete C', 'Delete D'], ['Delete A', 'Delete C', 'Delete D']), 2],
  ['the first of two rows was deleted', all(['Delete A', 'Delete B'], ['Delete B']), 0],
  ['a row was added on top', all(['Open Ann', 'Open Bob'], ['Open New', 'Open Ann']), 1],
  ['rows were sorted the other way', all(['Delete A', 'Delete B', 'Delete C'], ['Delete C', 'Delete B', 'Delete A']), 0],
  ['rows named by the item alone', all(['Ann', 'Bob', 'Cid'], ['Bob', 'Cid']), 0],
  ['a virtual list was scrolled', all(range(12, (i) => `Open row ${i + 1}`), range(12, (i) => `Open row ${i + 21}`)), 2],
  ['a virtual list reused only the rows that left the view', all(range(12, (i) => `Open row ${i + 1}`), range(12, (i) => `Open row ${i < 4 ? i + 13 : i + 1}`)), 1],
  ['a virtual list of items named by a title alone was scrolled', all(['Ann', 'Bob', 'Cid', 'Dan', 'Eve'], ['Fay', 'Gus', 'Hal', 'Ida', 'Jon']), 2],
  ['versions, which are not amounts', all(['Install 1.2.3', 'Install 1.2.4', 'Install 1.2.5'], ['Install 1.2.4', 'Install 1.2.5']), 0],
  ['several buttons in each row', all(['Ann', 'Bob', 'Cid', 'Dan'].flatMap((n) => [`Edit ${n}`, `Share ${n}`, `Delete ${n}`]), ['Eve', 'Fay', 'Gus', 'Hal'].flatMap((n) => [`Edit ${n}`, `Share ${n}`, `Delete ${n}`])), 5],
  ['items that end in a number', all(['Buy Phone 15', 'Buy Phone 16', 'Buy Phone 17'], ['Buy Phone 16', 'Buy Phone 17']), 0],
  ['the days of a calendar', all(range(14, (i) => `${i + 1}`), range(14, (i) => `${i + 4}`)), 3],
  ['a text in another script', all(['\u522a\u9664 \u7532', '\u522a\u9664 \u4e59'], ['\u522a\u9664 \u4e59']), 0],
];
for (const [what, els, at] of REFUSED) test(`another item: ${what}`, async () => assert.equal((await other(els, at)).verdict, true));

const SAME: [string, [string, string][], number][] = [
  ['Play to Pause', all(['Back', 'Play', 'Next'], ['Back', 'Pause', 'Next']), 1],
  ['Save to Saving, the other button changes too', all(['Save', 'Cancel', 'Help'], ['Saving...', 'Please wait', 'Help']), 0],
  ['Follow, in a feed where others are followed', all(['Follow', 'Follow', 'Following', 'Follow'], ['Following', 'Follow', 'Following', 'Follow']), 0],
  ['Mark as read, where others were toggled as well', all(['Mark as read', 'Mark as read', 'Mark as unread'], ['Mark as unread', 'Mark as read', 'Mark as read']), 0],
  ['two states traded', all(['Selected', 'Select'], ['Select', 'Selected']), 1],
  ['two states traded, with nothing in common', all(['Current', 'Switch'], ['Switch', 'Current']), 0],
  ['one of two panels opened and the other closed', all(['Show details', 'Hide details', 'Help'], ['Hide details', 'Show details', 'Help']), 0],
  // Not told apart from the panels above: a known gap.
  ['a list of only two rows was sorted', all(['Delete A', 'Delete B'], ['Delete B', 'Delete A']), 0],
  ['a counter in every row', all(['Like (3)', 'Like (10)', 'Like (7)'], ['Like (4)', 'Like (11)', 'Like (8)']), 0],
  ['a bare counter', all(['Reply 3', 'Repost 10', 'Like 240'], ['Reply 4', 'Repost 11', 'Like 241']), 2],
  ['counts in icon buttons', all(['3', '10', '240'], ['4', '11', '241']), 1],
  ['countdowns in every row', all(['Bid on lamp 0:12', 'Bid on vase 0:40', 'Bid on desk 1:10'], ['Bid on lamp 0:11', 'Bid on vase 0:39', 'Bid on desk 1:09']), 0],
  ['seconds left', all(range(5, (i) => `Bid ${i + 10}s`), range(5, (i) => `Bid ${i + 9}s`)), 2],
  ['ages of posts', all(range(5, (i) => `${i + 1} minutes ago`), range(5, (i) => `${i + 2} minutes ago`)), 2],
  ['prices that change live', all(['Buy 10.50', 'Buy 11.20', 'Buy 9.99'], ['Buy 10.52', 'Buy 11.18', 'Buy 9.98']), 0],
  ['prices of a thousand and more', all(['Buy 1,234.56', 'Buy 2,234.56', 'Buy 3,234.56'], ['Buy 1,235.01', 'Buy 2,235.01', 'Buy 3,235.01']), 0],
  ['prices with a decimal comma', all(['Buy 1.234,56', 'Buy 2.234,56', 'Buy 3.234,56'], ['Buy 1.235,01', 'Buy 2.235,01', 'Buy 3.235,01']), 0],
  ['counts in the millions', all(['Views 1,234,567', 'Views 2,234,567', 'Views 3,234,567'], ['Views 1,234,601', 'Views 2,234,580', 'Views 3,234,570']), 0],
  ['toggles side by side, each used once', all(['Mute', 'Stop video', 'Share screen', 'Leave'], ['Unmute', 'Start video', 'Stop sharing', 'Leave']), 0],
  ['all of a few toggles were used', all(['Play', 'Mute', 'Captions'], ['Pause', 'Unmute', 'Captions off']), 0],
  ['pickers named by their value', all(['January', '1', '2020'], ['March', '15', '1995']), 0],
  ['progress', all(range(4, (i) => `Upload ${i + 10}%`), range(4, (i) => `Upload ${i + 30}%`)), 0],
  ['select all', all(['Select Ann', 'Select Bob', 'Select Cid', 'Edit Ann', 'Edit Bob'], ['Deselect Ann', 'Deselect Bob', 'Deselect Cid', 'Edit Ann', 'Edit Bob']), 1],
  ['expand all', all(['Expand', 'Expand', 'Expand', 'Help'], ['Collapse', 'Collapse', 'Collapse', 'Help']), 1],
  ['the value chosen in one of several pickers', all(['Color: red', 'Color: blue', 'Color: pink'], ['Color: green', 'Color: blue', 'Color: pink']), 0],
  ['every row set to the same state', all(['Status open', 'Status new', 'Status held'], ['Status closed', 'Status closed', 'Status closed']), 0],
  ['labels that got an addition', all(['Email', 'Name', 'Phone'], ['Email is required', 'Name is required', 'Phone is required']), 0],
  ['a hint that rotates', all(['Try shoes', 'Search'], ['Try hats', 'Search']), 0],
  ['the page hid its other buttons', all(['Save', 'Close', 'Help'], ['Close', '', '']), 0],
];
for (const [what, els, at] of SAME) test(`same control: ${what}`, async () => assert.equal((await other(els, at)).verdict, false));

test('names of a match list are compared as far as they were cut', async () => {
  const long = (n: string) => `Open the ${'very '.repeat(12)}long report ${n}`;
  const was = ['one', 'two', 'six', 'ten'].map((n) => long(n).slice(0, 60));
  assert.equal((await other(was.map((w): [string, string] => [w, long('one')]), 0)).verdict, false);
});

test('an unchanged name reads nothing else, a changed one a few neighbours at most', async () => {
  assert.equal((await other(all(['Delete A', 'Delete B'], ['Delete A', 'Delete C']), 0)).reads, 0);
  const many = await other(all(range(300, (i) => `Open row ${i + 1}`), range(300, (i) => `Open row ${i + 401}`)), 150);
  assert.ok(many.verdict && many.reads <= 9, `${many.reads} reads`);
});

/** A page of buttons behind a fake broker: node ids from 11 on, named by `now`. */
function rig(names: string[], opts: { read?: () => never } = {}) {
  const page = { now: names.map((n): string | null => n), onScroll: () => {} };
  const input: unknown[] = [];
  let reads = 0;
  const node = (i: number) => ({ nodeId: `${i}`, ignored: false, parentId: 'root', role: { type: 'role', value: 'button' }, name: { type: 'computedString', value: page.now[i] }, backendDOMNodeId: 11 + i });
  const client = Object.assign(new EventEmitter(), {
    async request(op: string, args: { method: string; steps: unknown[]; params: { backendNodeId: number; expression?: string; functionDeclaration?: string } }) {
      if (op === 'spaces.list') return { spaces: [{ spaceId: 1, tabs: [{ tabId: 2 }] }] };
      if (op === 'tabs.list') return { tabs: [{ tabId: 2 }] };
      if (op === 'input.batch') { input.push(args.steps); return {}; }
      if (op !== 'cdp') return {};
      switch (args.method) {
        case 'Page.getFrameTree': return { frameTree: { frame: { id: 'top' } } };
        case 'Page.getLayoutMetrics': return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 } };
        case 'Accessibility.getFullAXTree': return { nodes: [{ nodeId: 'root', ignored: false, role: { type: 'role', value: 'RootWebArea' }, childIds: page.now.map((_, i) => `${i}`) }, ...page.now.map((_, i) => node(i))] };
        case 'Accessibility.getPartialAXTree': {
          reads++;
          opts.read?.();
          const i = args.params.backendNodeId - 11;
          if (page.now[i] === null) throw new OvertakeError('CDP_ERROR', 'No node found for given backend id');
          return { nodes: [node(i)] };
        }
        case 'DOMSnapshot.captureSnapshot': throw new OvertakeError('CDP_ERROR', 'not here');
        case 'DOM.scrollIntoViewIfNeeded': page.onScroll(); return {};
        case 'DOM.resolveNode': return { object: { objectId: `o${args.params.backendNodeId}` } };
        case 'DOM.getContentQuads': return { quads: [[0, 0, 10, 0, 10, 10, 0, 10]] };
        case 'Runtime.callFunctionOn': return { result: { value: args.params.functionDeclaration!.includes('elementsFromPoint') ? { ok: true } : args.params.functionDeclaration!.includes('detached') ? { detached: false } : null } };
        case 'Runtime.evaluate': return { result: { value: { url: 'http://127.0.0.1/', title: 'T', href: 'http://127.0.0.1/', state: 'complete' } } };
        default: return {};
      }
    },
  });
  const engine = new Engine(client as unknown as BrokerClient);
  const see = async () => {
    const { snapshot } = await engine.snapshot(2, { scope: 'full_page' });
    return (name: string) => new RegExp(`"${name}" (@\\d+)`).exec(snapshot)![1];
  };
  return { engine, page, input, see, reads: () => reads };
}
const refused = (e: unknown) => {
  assert.ok(e instanceof OvertakeError);
  assert.equal(e.code, 'ELEMENT_NOT_FOUND');
  assert.match(e.message, /^@\d+ now shows another item .*Nothing was done/);
  assert.doesNotMatch(e.message, /Delete|secret/, 'no name from the page');
  return true;
};

test('a ref to a reused element is refused before any input, each time, also with force', async () => {
  const { engine, page, input, see } = rig(['Delete A', 'Delete B', 'Delete C', 'Delete D']);
  const ref = (await see())('Delete C');
  page.now = ['Delete A', 'Delete C', 'Delete D', null];
  await assert.rejects(engine.click(2, ref), refused);
  await assert.rejects(engine.click(2, ref), refused, 'the refusal does not make the new item the one that was meant');
  await assert.rejects(engine.click(2, ref, { force: true }), refused);
  await assert.rejects(engine.type(2, { target: ref, text: 'secret' }), refused);
  await assert.rejects(engine.select(2, ref, 'x'), refused);
  await assert.rejects(engine.drag(2, '1,1', ref), refused);
  await assert.rejects(engine.drag(2, ref, '1,1'), refused);
  assert.deepEqual(input, []);
  // Seen again, it is the item it shows now.
  assert.equal((await see())('Delete D'), ref);
  await engine.click(2, ref);
  assert.equal(input.length, 1);
});

test('the check comes after the scroll to the element', async () => {
  const { engine, page, input, see } = rig(['Delete A', 'Delete B', 'Delete C']);
  const ref = (await see())('Delete A');
  page.onScroll = () => { page.now = ['Delete B', 'Delete C', null]; };
  await assert.rejects(engine.click(2, ref), refused);
  assert.deepEqual(input, []);
});

test('a changed label, a failed read or a selector does not stop a click', async () => {
  const { engine, page, input, see, reads } = rig(['Play', 'Next']);
  const ref = (await see())('Play');
  page.now = ['Pause', 'Next'];
  await engine.click(2, ref);
  await engine.click(2, ref);
  assert.equal(input.length, 2);
  const n = reads();
  await engine.click(2, '5,5');
  assert.equal(reads(), n);
  const broken = rig(['Play', 'Next'], { read: () => { throw new OvertakeError('CDP_ERROR', 'no'); } });
  await broken.engine.click(2, (await broken.see())('Play'));
  assert.equal(broken.input.length, 1);
});

test('the human taking over during the check stops the action', async () => {
  const { engine, input, see } = rig(['Play'], { read: () => { throw new OvertakeError('USER_IN_CONTROL', 'The human took over.'); } });
  await assert.rejects(engine.click(2, (await see())('Play')), (e: OvertakeError) => e.code === 'USER_IN_CONTROL');
  assert.deepEqual(input, []);
});

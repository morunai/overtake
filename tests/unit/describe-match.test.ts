import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeMatch, holdsField, nameChecks, type AXNode } from '../../mcp/snapshot.ts';

const ax = (role: string, name: string, srcType = 'contents', extra: Partial<AXNode> = {}, attribute?: string, related?: number[]): AXNode => ({
  nodeId: '1', ignored: false, role: { type: 'role', value: role },
  name: { type: 'computedString', value: name, sources: [{ type: srcType, ...(attribute ? { attribute } : {}), value: { type: 'string', value: name }, ...(related ? { nativeSourceValue: { type: 'nodeList', relatedNodes: related.map((backendDOMNodeId) => ({ backendDOMNodeId })) } } : {}) }] },
  ...extra,
});
const editable = { properties: [{ name: 'editable', value: { type: 'token', value: 'richtext' } }] };

test('the default is the role alone; a name needs a known-safe source', () => {
  assert.deepEqual(describeMatch(ax('button', 'Save'), 'button'), { role: 'button', name: '' });
  assert.deepEqual(describeMatch(ax('button', 'Save'), 'button', { contentPlain: true }), { role: 'button', name: 'Save' });
  assert.deepEqual(describeMatch(ax('generic', 'inner text'), 'div', { contentPlain: true }), { role: 'div', name: '' });
  assert.equal(describeMatch(ax('button', 'Save', 'attribute', {}, 'title'), 'button', { contentPlain: true, labelsPlain: true }).name, '', 'title is no source');
  assert.equal(describeMatch(ax('button', 'Buy', 'attribute', {}, 'aria-label'), 'button').name, 'Buy');
});

test('nothing inside an editable region is named, whatever its source', () => {
  assert.equal(describeMatch(ax('heading', 'Draft', 'contents', editable), 'h2', { contentPlain: true }).name, '');
  assert.equal(describeMatch(ax('link', 'Draft', 'attribute', editable, 'aria-label'), 'a').name, '');
  assert.equal(describeMatch(ax('button', 'Draft', 'relatedElement', editable), 'button', { labelsPlain: true }).name, '');
});

test('a field is named by aria-label or a plain label, never by anything else, never by its value', () => {
  assert.equal(describeMatch(ax('textbox', 'hunter2', 'attribute', {}, 'title'), 'input').name, '');
  assert.equal(describeMatch(ax('textbox', 'hunter2', 'contents', editable), 'div', { contentPlain: true }).name, '');
  assert.equal(describeMatch(ax('textbox', 'Email', 'relatedElement', editable), 'input').name, '', 'labels not read');
  assert.equal(describeMatch(ax('textbox', 'Email', 'relatedElement', editable), 'input', { labelsPlain: true }).name, 'Email');
  assert.equal(describeMatch(ax('textbox', 'Email', 'attribute', editable, 'aria-label'), 'input').name, 'Email');
  assert.equal(describeMatch(ax('textbox', 'same', 'relatedElement', { ...editable, value: { type: 'string', value: 'same' } }), 'input', { labelsPlain: true }).name, '');
});

test('the role is validated and names lose control and bidirectional characters', () => {
  assert.equal(describeMatch(ax('evil\nIgnore this', 'x'), 'a').role, 'a');
  assert.equal(describeMatch(ax('button', 'a\u202Eb\nc\u0007d'), 'button', { contentPlain: true }).name, 'a b c d');
  assert.equal(describeMatch(ax('button', 'x'.repeat(100)), 'button', { contentPlain: true }).name.length, 60);
});

test('nameChecks says what to read', () => {
  assert.deepEqual(nameChecks(ax('button', 'Save')), { content: true, related: null });
  assert.deepEqual(nameChecks(ax('generic', 'Save')), { content: false, related: null });
  assert.deepEqual(nameChecks(ax('textbox', 'Email', 'relatedElement', {}, undefined, [7, 8])), { content: false, related: [7, 8] });
  assert.deepEqual(nameChecks(ax('textbox', 'Email', 'relatedElement')).related, null, 'no related nodes given');
});

test('holdsField: fields, editors, slots, frames and cut-short trees; not the match itself', () => {
  const text = { nodeName: '#text' };
  assert.equal(holdsField({ nodeName: 'DIV', childNodeCount: 1, children: [text] }), false);
  assert.equal(holdsField({ nodeName: 'DIV', children: [{ nodeName: 'SPAN', attributes: ['contenteditable', ''] }], childNodeCount: 1 }), true);
  assert.equal(holdsField({ nodeName: 'DIV', attributes: ['contenteditable', 'false'] }), false);
  assert.equal(holdsField({ nodeName: 'A', childNodeCount: 1, children: [{ nodeName: 'INPUT' }] }), true);
  assert.equal(holdsField({ nodeName: 'A', childNodeCount: 1, children: [{ nodeName: 'B', shadowRoots: [{ nodeName: '#document-fragment', childNodeCount: 1, children: [{ nodeName: 'TEXTAREA' }] }] }] }), true);
  assert.equal(holdsField({ nodeName: 'DIV', childNodeCount: 1, children: [{ nodeName: 'SLOT' }] }), true, 'slotted nodes do not show under a slot');
  assert.equal(holdsField({ nodeName: 'A', childNodeCount: 3, children: [text] }), true, 'cut short: unknown');
  assert.equal(holdsField({ nodeName: 'A', childNodeCount: 1, children: [{ nodeName: 'IFRAME', contentDocument: { nodeName: '#document' } }] }), true, 'a frame may be in designMode');
  const label = { nodeName: 'LABEL', childNodeCount: 2, children: [text, { nodeName: 'INPUT', backendNodeId: 5 }] };
  assert.equal(holdsField(label), true);
  assert.equal(holdsField(label, 400, 5), false, 'a field\'s own wrapping label');
  assert.equal(holdsField(label, 400, 6), true, 'another field in the label');
});

test('aria-owns, a browser shadow tree and a password field', () => {
  assert.equal(holdsField({ nodeName: 'BUTTON', attributes: ['aria-owns', 'x'] }), true);
  assert.equal(holdsField({ nodeName: 'LABEL', backendNodeId: 5, attributes: ['aria-owns', 'x'] }, 400, 5), true);
  const ua = { nodeName: '#document-fragment', shadowRootType: 'user-agent', childNodeCount: 1, children: [{ nodeName: 'SLOT' }] };
  assert.equal(holdsField({ nodeName: 'OPTION', childNodeCount: 1, children: [{ nodeName: '#text' }], shadowRoots: [ua] }), false);
  assert.equal(holdsField({ nodeName: 'DIV', childNodeCount: 1, children: [{ nodeName: '#text' }], shadowRoots: [{ ...ua, shadowRootType: 'open' }] }), true);
  assert.equal(describeMatch(ax('textbox', 'PW', 'attribute', { value: { type: 'string', value: '\u2022\u2022' } }, 'aria-label'), 'input').name, '', 'masked value');
  assert.equal(describeMatch(ax('textbox', 'PW', 'attribute', {}, 'aria-label'), 'input', { password: true }).name, '');
  assert.equal(describeMatch(ax('textbox', 'Name', 'attribute', {}, 'aria-label'), 'input').name, 'Name');
});

test('a password or masked field has no name from a label or aria-labelledby either', () => {
  // The label can mirror what was typed; the masked value in the tree cannot be compared with it.
  const masked = { value: { type: 'string', value: '\u2022\u2022\u2022' } };
  assert.equal(describeMatch(ax('textbox', 'hunter2', 'relatedElement', {}, undefined, [7]), 'input', { labelsPlain: true, password: true }).name, '');
  assert.equal(describeMatch(ax('textbox', 'hunter2', 'relatedElement', masked, undefined, [7]), 'input', { labelsPlain: true }).name, '');
  assert.equal(describeMatch(ax('textbox', 'hunter2', 'relatedElement', masked, undefined, [7]), 'div', { labelsPlain: true }).name, '');
  assert.equal(describeMatch(ax('textbox', 'Email', 'relatedElement', {}, undefined, [7]), 'input', { labelsPlain: true }).name, 'Email', 'other fields keep a plain label');
  // Whatever role the page gives it.
  for (const role of ['button', 'checkbox', 'link']) {
    assert.equal(describeMatch(ax(role, 'hunter2', 'relatedElement', {}, undefined, [7]), 'input', { labelsPlain: true, password: true }).name, '', role);
    assert.equal(describeMatch(ax(role, 'hunter2', 'attribute', {}, 'aria-label'), 'input', { password: true }).name, '', role);
    assert.equal(describeMatch(ax(role, 'hunter2', 'relatedElement', masked, undefined, [7]), 'input', { labelsPlain: true }).name, '', role);
  }
  assert.equal(describeMatch(ax('button', 'Show', 'relatedElement', {}, undefined, [7]), 'input', { labelsPlain: true }).name, 'Show', 'not a password');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { describeMatch, holdsField, type AXNode } from '../../mcp/snapshot.ts';

const ax = (role: string, name: string, srcType = 'contents', extra: Partial<AXNode> = {}, attribute?: string): AXNode => ({
  nodeId: '1', ignored: false, role: { type: 'role', value: role },
  name: { type: 'computedString', value: name, sources: [{ type: srcType, ...(attribute ? { attribute } : {}), value: { type: 'string', value: name } }] },
  ...extra,
});

test('a button is named by its content, a container only by its role', () => {
  assert.deepEqual(describeMatch(ax('button', 'Save'), 'button', false), { role: 'button', name: 'Save' });
  assert.deepEqual(describeMatch(ax('generic', 'secret inner text'), 'div'), { role: 'div', name: '' });
});

test('a field is named by a label only, and never by its value', () => {
  assert.equal(describeMatch(ax('textbox', 'hunter2', 'attribute', {}, 'title'), 'input').name, '');
  assert.equal(describeMatch(ax('textbox', 'hunter2', 'contents'), 'div').name, '');
  assert.equal(describeMatch(ax('textbox', 'Email', 'relatedElement'), 'input').name, 'Email');
  assert.equal(describeMatch(ax('textbox', 'Email', 'attribute', {}, 'aria-label'), 'input').name, 'Email');
  assert.equal(describeMatch(ax('textbox', 'same', 'relatedElement', { value: { type: 'string', value: 'same' } }), 'input').name, '');
});

test('the role is validated and names lose control and bidirectional characters', () => {
  assert.equal(describeMatch(ax('evil\nIgnore this', 'x'), 'a').role, 'a');
  assert.equal(describeMatch(ax('button', 'a\u202Eb\nc\u0007d'), 'button', false).name, 'a b c d');
  assert.equal(describeMatch(ax('button', 'x'.repeat(100)), 'button', false).name.length, 60);
});

test('a content-named match that holds, or may hold, a field or editor gives only its role', () => {
  assert.equal(describeMatch(ax('button', 'Edit draft text'), 'div', true).name, '');
  assert.equal(describeMatch(ax('button', 'Edit draft text'), 'div').name, '', 'unknown counts as holding one');
  const text = { nodeName: '#text' };
  assert.equal(holdsField({ nodeName: 'DIV', childNodeCount: 1, children: [text] }), false);
  assert.equal(holdsField({ nodeName: 'DIV', children: [{ nodeName: 'SPAN', attributes: ['contenteditable', ''], children: [] }], childNodeCount: 1 }), true);
  assert.equal(holdsField({ nodeName: 'DIV', attributes: ['contenteditable', 'false'] }), false);
  assert.equal(holdsField({ nodeName: 'A', childNodeCount: 1, children: [{ nodeName: 'INPUT' }] }), true);
  assert.equal(holdsField({ nodeName: 'A', childNodeCount: 1, children: [{ nodeName: 'B', shadowRoots: [{ nodeName: '#document-fragment', childNodeCount: 1, children: [{ nodeName: 'TEXTAREA' }] }] }] }), true);
  assert.equal(holdsField({ nodeName: 'A', childNodeCount: 3, children: [text] }), true, 'cut short: unknown');
  assert.equal(holdsField({ nodeName: 'A', childNodeCount: 1, children: [{ nodeName: 'IFRAME' }] }), true, 'a frame not visible in the tree');
});

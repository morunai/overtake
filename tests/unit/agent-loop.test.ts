import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseLine } from '../../mcp/agent-loop.ts';

test('parseLine turns a reply line into a step', () => {
  assert.deepEqual(parseLine('click @12'), { step: { do: 'click', target: '@12' } });
  assert.deepEqual(parseLine('  click text=Next question  '), { step: { do: 'click', target: 'text=Next question' } });
  assert.deepEqual(parseLine('type @3 | Ada Lovelace'), { step: { do: 'type', target: '@3', text: 'Ada Lovelace', clear: true } });
  assert.deepEqual(parseLine('type #name | a | b'), { step: { do: 'type', target: '#name', text: 'a | b', clear: true } }, 'only the first bar separates');
  assert.deepEqual(parseLine('type @3 |'), { step: { do: 'type', target: '@3', text: '', clear: true } }, 'empty text clears the field');
  assert.deepEqual(parseLine('select @5 | Engineering'), { step: { do: 'select', target: '@5', text: 'Engineering' } });
  assert.deepEqual(parseLine('press Control+a'), { step: { do: 'press', keys: 'Control+a' } });
  assert.deepEqual(parseLine('scroll -300'), { step: { do: 'scroll', dy: -300 } });
});

test('parseLine reads the two ways a reply can end the task', () => {
  assert.deepEqual(parseLine('done 5 / 5'), { done: '5 / 5' });
  assert.deepEqual(parseLine('done'), { done: '' });
  assert.deepEqual(parseLine('fail the page asks for a password'), { fail: 'the page asks for a password' });
  assert.deepEqual(parseLine('fail'), { fail: 'no reason given' });
});

test('parseLine refuses anything that is not a command, with a message for the model', () => {
  for (const line of ['navigate https://example.com', 'evaluate document.cookie', 'I will click the button', 'clicker @1', '```'])
    assert.match((parseLine(line) as { error: string }).error, /^Unknown command/, line);
  assert.match((parseLine('click') as { error: string }).error, /TARGET/);
  assert.match((parseLine('type @3 hello') as { error: string }).error, /type TARGET \| TEXT/);
  assert.match((parseLine('select @3 |') as { error: string }).error, /select TARGET \| OPTION/);
  assert.match((parseLine('scroll down') as { error: string }).error, /number/);
  assert.match((parseLine('scroll') as { error: string }).error, /number/);
});

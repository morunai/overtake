import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Engine } from '../../mcp/engine.ts';
import type { BrokerClient } from '../../mcp/broker-client.ts';

const opening = (message: string) => ({ type: 'cdp', tabId: 1, method: 'Page.javascriptDialogOpening', params: { type: 'alert', message, defaultPrompt: '', url: 'https://app.test/' } });
const closed = { type: 'cdp', tabId: 1, method: 'Page.javascriptDialogClosed', params: { result: true, userInput: '' } };

/** A broker whose reply to Page.handleJavaScriptDialog comes after the given events. */
function broker(before: object[]) {
  const client = Object.assign(new EventEmitter(), {
    async request(_op: string, args: { method?: string }) {
      if (args.method === 'Page.handleJavaScriptDialog') for (const e of before) client.emit('event', e);
      return {};
    },
  });
  return client;
}

test('browser_dialog reports the dialog it closed when the close event comes before the reply', async () => {
  const client = broker([closed]);
  const engine = new Engine(client as unknown as BrokerClient);
  client.emit('event', opening('Saved'));
  const r = await engine.dialog(1, true);
  assert.equal(r.handled?.message, 'Saved');
  assert.equal(r.accepted, true);
  assert.equal(engine.pendingDialog(1), null);
});

test('browser_dialog keeps a dialog the page opened while the first one was closing', async () => {
  const client = broker([closed, opening('Are you sure?')]);
  const engine = new Engine(client as unknown as BrokerClient);
  client.emit('event', opening('Saved'));
  const r = await engine.dialog(1, true);
  assert.equal(r.handled?.message, 'Saved');
  assert.equal(engine.pendingDialog(1)?.message, 'Are you sure?', 'the second dialog is still known to be open');
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { Engine } from '../../mcp/engine.ts';
import type { BrokerClient } from '../../mcp/broker-client.ts';
import { ErrorCode, OvertakeError } from '../../shared/protocol.ts';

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

test('browser_dialog asks Chrome also when this process saw no dialog open', async () => {
  const client = broker([]);
  const engine = new Engine(client as unknown as BrokerClient);
  assert.deepEqual(await engine.dialog(1, true), { handled: null, accepted: true });
  client.request = async () => { throw new OvertakeError(ErrorCode.CDP_ERROR, 'Page.handleJavaScriptDialog: {"code":-32602,"message":"No dialog is showing"}'); };
  client.emit('event', opening('Gone'));
  await assert.rejects(engine.dialog(1, true), (e: OvertakeError) => e.code === ErrorCode.BAD_REQUEST && /No JavaScript dialog is open/.test(e.message));
  assert.equal(engine.pendingDialog(1), null);
});

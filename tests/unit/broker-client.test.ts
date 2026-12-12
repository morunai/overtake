import { test } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { EventEmitter } from 'node:events';
import { BrokerClient } from '../../mcp/broker-client.ts';
import type { WelcomeMessage } from '../../shared/protocol.ts';

test('client retains welcome browser identity and clears it on disconnect and legacy welcome', async (t) => {
  let socket = Object.assign(new EventEmitter(), { setEncoding() {}, write() {}, end() {} });
  t.mock.method(net, 'connect', () => socket);
  const client = new BrokerClient({ token: 'test' });
  const welcome = { t: 'welcome', agentKey: client.agentKey, extensionReady: true, browser: { key: 'brave', name: 'Brave' } } satisfies WelcomeMessage;
  const connecting = client.connect();
  socket.emit('connect');
  socket.emit('data', JSON.stringify(welcome) + '\n');
  await connecting;
  assert.deepEqual(client.browser, { key: 'brave', name: 'Brave' });
  socket.emit('close');
  assert.equal(client.browser, null);
  socket = Object.assign(new EventEmitter(), { setEncoding() {}, write() {}, end() {} });
  const reconnecting = client.connect();
  socket.emit('connect');
  socket.emit('data', JSON.stringify({ t: 'welcome', agentKey: client.agentKey, extensionReady: true }) + '\n');
  await reconnecting;
  assert.equal(client.browser, null);
  client.close();
});

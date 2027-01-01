import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { Duplex } from 'node:stream';
import { EventEmitter } from 'node:events';
import { BrokerClient } from '../../mcp/broker-client.ts';
import type { AgentEvent, WelcomeMessage } from '../../shared/protocol.ts';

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

/** A connected client whose socket is a real stream (so UTF-8 decoding is the real one); what
 *  the broker sends is pushed by the test, chunk by chunk. */
async function connected(t: TestContext) {
  const sockets: Duplex[] = [];
  t.mock.method(net, 'connect', () => {
    const s = new Duplex({ read() {}, write(_c, _e, done) { done(); } });
    sockets.push(s);
    setImmediate(() => s.emit('connect'));
    return s;
  });
  const client = new BrokerClient({ token: 'test' });
  const events: unknown[] = [];
  client.on('event', (e: AgentEvent) => events.push(e));
  const connect = async () => {
    const ready = client.connect();
    sockets.at(-1)!.push(line({ t: 'welcome', agentKey: client.agentKey, extensionReady: true }));
    await ready;
    return sockets.at(-1)!;
  };
  return { client, events, connect, socket: await connect() };
}
const line = (msg: unknown) => Buffer.from(JSON.stringify(msg) + '\n');
const settle = () => new Promise((r) => setImmediate(r));

test('messages are read whole wherever the stream is split', async (t) => {
  const { client, events, socket } = await connected(t);
  const texts = ['one', 'caf\u00e9 \u65e5\u672c \u{1f98a}', 'three'];
  const stream = Buffer.concat([
    line({ t: 'evt', event: texts[0] }), Buffer.from('\n{not json\n'),
    line({ t: 'evt', event: texts[1] }), line({ t: 'evt', event: texts[2] }),
  ]);
  for (let at = 0; at <= stream.length; at++) {
    events.length = 0;
    // The second chunk also starts the next message, which the third one ends.
    if (at) socket.push(stream.subarray(0, at));
    socket.push(Buffer.concat([stream.subarray(at), stream.subarray(0, at)]));
    if (at < stream.length) socket.push(stream.subarray(at));
    await settle();
    assert.deepEqual(events, [...texts, ...texts], `split at byte ${at}`);
  }
  events.length = 0;
  for (const byte of stream) socket.push(Buffer.of(byte));
  await settle();
  assert.deepEqual(events, texts, 'byte by byte');
  client.close();
});

test('a message cut off by a disconnect does not spoil the next connection', async (t) => {
  const { client, events, connect, socket } = await connected(t);
  const cut = line({ t: 'evt', event: '\u65e5' });
  socket.push(cut.subarray(0, cut.indexOf(0xe6) + 1)); // inside the character
  await settle();
  socket.destroy();
  await settle();
  assert.deepEqual(events, [{ type: 'extension', connected: false }]);
  const again = await connect();
  again.push(line({ t: 'evt', event: 'after' }));
  await settle();
  assert.equal(events.at(-1), 'after');
  client.close();
});

test('a large result is searched for its end once, not again for every chunk', async (t) => {
  const { client, socket } = await connected(t);
  const result = 'x'.repeat(4 << 20);
  const reply = client.request('spaces.list');
  await settle();
  const res = line({ t: 'res', id: 1, ok: true, result });
  const indexOf = String.prototype.indexOf;
  let searched = 0;
  const spy = t.mock.method(String.prototype, 'indexOf', function (this: string, what: string, from = 0) {
    if (what === '\n') searched += this.length - from;
    return indexOf.call(this, what, from);
  });
  for (let at = 0; at < res.length; at += 65536) socket.push(res.subarray(at, at + 65536));
  const got = await reply;
  spy.mock.restore();
  assert.ok(got === result, 'the result arrives unchanged');
  assert.ok(searched >= result.length && searched < 2 * res.length, `searched ${searched} characters for a message of ${res.length}`);
  client.close();
});

test('a listener that throws does not lose the messages after it', async (t) => {
  const { client, events, socket } = await connected(t);
  const thrown: unknown[] = [];
  t.mock.method(globalThis, 'queueMicrotask', (fn: () => void) => {
    try {
      fn();
    } catch (e) {
      thrown.push(e);
    }
  });
  client.on('event', (e: unknown) => { if (e === 'bad') throw new Error('listener'); });
  const reply = client.request('spaces.list');
  await settle();
  const last = line({ t: 'evt', event: 'last' });
  socket.push(Buffer.concat([line({ t: 'evt', event: 'bad' }), line({ t: 'res', id: 1, ok: true, result: 'answer' }), last.subarray(0, 9)]));
  await settle();
  socket.push(last.subarray(9));
  assert.equal(await reply, 'answer');
  await settle();
  assert.deepEqual(events, ['bad', 'last']);
  assert.equal(thrown.length, 1, 'the error is still raised');
  client.close();
});

test('a request lost with the connection says whether its action may have run', async (t) => {
  const { client, socket } = await connected(t);
  const t0 = Date.now();
  const lost = (['input.batch', 'cdp', 'tabs.create', 'spaces.list', 'downloads.list', 'screenshot'] as const).map((op) => client.request(op).then(() => null, (e) => [op, e.code, e.message]));
  await settle();
  socket.destroy();
  for (const [op, code, message] of (await Promise.all(lost)) as string[][]) {
    assert.equal(code, 'EXTENSION_NOT_CONNECTED', op);
    assert.match(message, /^The connection to Chrome closed while this was running/, op);
    assert.equal(/may have run: check the page before you repeat it/.test(message), ['input.batch', 'cdp', 'tabs.create'].includes(op), `${op}: ${message}`);
  }
  // The next request of the same call only finds no broker. A call that began later has run nothing.
  const gone = { code: 'EXTENSION_NOT_CONNECTED', message: 'The Overtake broker is not running.' };
  assert.match(client.lostDuring(gone, t0).message, /The action may have run/);
  assert.equal(client.lostDuring(gone, Date.now() + 1), gone);
  const other = { code: 'TIMEOUT', message: 'x' };
  assert.equal(client.lostDuring(other, t0), other);
  client.close();
});

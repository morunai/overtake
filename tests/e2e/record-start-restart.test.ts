import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrokerClient } from '../../mcp/broker-client.ts';
import { Engine } from '../../mcp/engine.ts';
import { Reports } from '../../mcp/report.ts';
import { Recorder } from '../../mcp/recorder.ts';
import { Harness, SITE, sleep } from './harness.ts';

const h = new Harness();
before(() => h.start());
after(() => h.stop());

test('a recording start pending across worker restart and reclaim is cancelled', async () => {
  const client = new BrokerClient({
    socketPath: join(h.home, 'run', 'broker.sock'),
    token: readFileSync(join(h.home, 'token'), 'utf8').trim(), agentName: 'pending-record-restart',
  });
  const dir = await mkdtemp(join(tmpdir(), 'record-start-restart-'));
  const engine = new Engine(client);
  const reports = new Reports(engine, () => 'pending-record-restart');
  const recorder = new Recorder(engine, reports, () => 'pending-record-restart', dir);
  let release!: () => void, reached!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  const ready = new Promise<void>(resolve => { reached = resolve; });
  let pending: Promise<unknown> | undefined;
  let tabId: number | undefined;
  try {
    const space = await client.request<{ spaceId: number; tabs: { tabId: number }[] }>('spaces.create', {
      name: 'Pending recording restart', url: `${SITE}/?pending-record=1`,
    });
    tabId = space.tabs[0].tabId;
    await engine.evaluate(tabId, '1');
    const evaluate = engine.evaluate.bind(engine);
    engine.evaluate = async (...args: Parameters<Engine['evaluate']>) => {
      const result = await evaluate(...args);
      reached();
      await held;
      return result;
    };
    pending = recorder.start(tabId);
    const rejected = assert.rejects(pending, /browser disconnected while the recording was starting/);
    await ready;
    let disconnects = 0;
    client.on('event', e => { if (e.type === 'extension' && !e.connected) disconnects++; });
    const ext = await h.extensionPage('overview.html');
    let versionId = '';
    const listener = (m: any) => {
      if (m.method === 'ServiceWorker.workerVersionUpdated') {
        for (const v of m.params.versions) if (v.scriptURL === `chrome-extension://${h.extensionId}/background.js`) versionId = v.versionId;
      }
    };
    h.browser.listeners.add(listener);
    try {
      await h.browser.send('ServiceWorker.enable', {}, ext);
      for (let i = 0; i < 100 && !versionId; i++) await sleep(30);
      assert.ok(versionId, 'the real worker was found');
      await h.browser.send('ServiceWorker.stopWorker', { versionId }, ext);
    } finally { h.browser.listeners.delete(listener); }
    // Wait for the old connection to drop before waking the worker. A successful
    // spaces.list below then proves the replacement worker is serving requests.
    let attempts = 100;
    while (!disconnects && attempts > 0) {
      attempts--;
      await sleep(50);
    }
    assert.ok(disconnects > 0, "the old worker connection dropped");
    await h.eval(ext, `chrome.runtime.sendMessage({ type: 'overtake:ui:get' })`);
    let released = false;
    for (let i = 0; i < 100 && !released; i++) {
      const list = await client.request<{ spaces: { spaceId: number; owner: string | null }[] }>('spaces.list').catch(() => null);
      released = list?.spaces.some(s => s.spaceId === space.spaceId && s.owner === null) ?? false;
      if (!released) await sleep(50);
    }
    assert.ok(released);
    await client.request('space.claim', { spaceId: space.spaceId });
    release();
    await rejected;
    assert.equal(recorder.active(tabId), false);
    engine.evaluate = evaluate;
    // A new explicit request still works after the cancelled one unwinds.
    await recorder.start(tabId);
    assert.equal(recorder.active(tabId), true);
    await recorder.stop(tabId);
  } finally {
    release();
    await pending?.catch(() => {});
    if (tabId !== undefined && recorder.active(tabId)) await recorder.stop(tabId).catch(() => {});
    client.close();
    await sleep(450);
    await rm(dir, { recursive: true, force: true });
  }
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { captureScale, ffmpegArgs, frameSize, moments, playerHtml, timeMap } from '../../mcp/recorder.ts';

test('idle gaps are shortened, and times map both ways', () => {
  const m = timeMap([100, 5100, 5200], 6000, 1000);
  assert.equal(m.duration, 100 + 1000 + 100 + 800);
  assert.equal(m.toOut(100), 100);
  assert.equal(m.toOut(3000), 1100, 'inside a long gap: capped');
  assert.equal(m.toOut(5100), 1100);
  assert.equal(m.toOut(5150), 1150);
  assert.equal(m.toIn(1100), 5100);
  assert.equal(m.toIn(600), 600);
  assert.equal(m.toIn(1150), 5150);
  const raw = timeMap([100, 5100], 6000, null);
  assert.equal(raw.duration, 6000);
  assert.equal(raw.toOut(3000), 3000);
  assert.equal(raw.toIn(4321), 4321);
});

test('frames are recorded at the pixels of the screen, within a size limit', () => {
  assert.equal(captureScale({ w: 1280, h: 800 }, 1), 1);
  assert.equal(captureScale({ w: 1280, h: 800 }, 2), 2);
  assert.equal(captureScale({ w: 390, h: 844 }, 3), 2, 'at most 2');
  const big = captureScale({ w: 1920, h: 1080 }, 2);
  assert.ok(big > 1.3 && big < 1.5, `a large viewport gets less: ${big}`);
  assert.equal(captureScale({ w: 3840, h: 2160 }, 2), 1, 'never under CSS pixels');
  assert.equal(captureScale({ w: 1280, h: 800 }, 0.5), 1, 'a zoomed-out page');
});

test('ffmpeg reads JPEG frames from stdin and writes MP4 or GIF', () => {
  const mp4 = ffmpegArgs('mp4', 15, '/x/out.mp4');
  assert.deepEqual(mp4.slice(mp4.indexOf('-f'), mp4.indexOf('-f') + 2), ['-f', 'image2pipe']);
  assert.ok(mp4.includes('libx264') && mp4.includes('yuv420p') && mp4.at(-1) === '/x/out.mp4');
  const gif = ffmpegArgs('gif', 8, '/x/out.gif');
  assert.ok(gif.some((a) => a.includes('palettegen')) && gif.at(-1) === '/x/out.gif');
});

test('the player gets its data without a way to end the script element', () => {
  const html = playerHtml('<script>const D = /*__OVERTAKE_DATA__*/null;</script>', { title: '</script><script>alert(1)</script>', price: '$&' });
  assert.doesNotMatch(html, /<\/script><script>alert/);
  assert.match(html, /\\u003c\/script>/);
  assert.match(html, /"price":"\$&"/, 'replacement patterns are not expanded');
});

test('idle time is judged by actions, steps and requests, not by repaints', () => {
  const frames = [0, 500, 1000, 1500].map((t) => ({ file: '', t, w: 1280, h: 717 }));
  const steps = [{ n: 1, title: 's', notes: [], t: 10, requests: [{ request: 'GET /a', status: '200', t: 20, ms: 300, failed: false }] }];
  const actions = [{ kind: 'click' as const, t: 900, tEnd: 950, says: 'Click' }];
  assert.deepEqual(moments({ frames, steps, actions }).sort((a, b) => a - b), [10, 20, 320, 900, 950]);
  assert.deepEqual(moments({ frames, steps: [], actions: [] }), [0, 500, 1000, 1500], 'nothing else known: frames');
  assert.deepEqual(frameSize([{ file: '', t: 0, w: 1280, h: 747 }, ...frames], { w: 1, h: 1 }), { w: 1280, h: 717 }, 'the size most frames have');
  assert.deepEqual(frameSize([], { w: 1280, h: 800 }), { w: 1280, h: 800 });
});


test('render mode draws a still frame after asynchronous image decoding', async () => {
  const template = readFileSync(new URL('../../mcp/recording-player.html', import.meta.url), 'utf8');
  const html = playerHtml(template, {
    render: true, live: true, durationMs: 1000, viewport: { w: 1280, h: 800 },
    frames: [{ t: 0, w: 1280, h: 800, src: 'test-frame' }], actions: [], steps: [],
  });
  let drawn = 0;
  const ctx = { fillRect() {}, drawImage() { drawn++; } };
  const cv = { getContext: () => ctx };
  const window: any = {};
  class DeferredImage {
    complete = false;
    naturalWidth = 0;
    naturalHeight = 0;
    async decode() {
      await Promise.resolve();
      this.complete = true;
      this.naturalWidth = 1280;
      this.naturalHeight = 800;
    }
  }
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)![1], {
    window, document: { getElementById: () => cv, body: { classList: { add() {} } } },
    location: { hash: '#render' }, Image: DeferredImage, Path2D: class {},
  });
  assert.equal(drawn, 0, 'initial draw runs before decoding');
  await window.__overtake.preload();
  assert.equal(window.__overtake.seek(0), true, 'first loaded frame must invalidate the placeholder');
  assert.equal(drawn, 1);
  assert.equal(window.__overtake.seek(0), false, 'a loaded unchanged frame can still be cached');
  assert.equal(drawn, 1);
});

test('disconnect finalizes captured recording frames without reconnecting to any page', async () => {
  const { Recorder } = await import('../../mcp/recorder.ts');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  let listener: (e: any) => void = () => {};
  let frame: (f: any) => void = () => {};
  let disconnected = false;
  let rejectSpace: ((e: Error) => void) | undefined;
  let browserCalls = 0;
  const browserCall = async () => { if (disconnected) browserCalls++; };
  const engine = {
    wantsActionNames: () => false, onAction: () => {},
    onFrame: (fn: typeof frame) => { frame = fn; }, subscribe: (fn: typeof listener) => { listener = fn; },
    evaluate: async () => ({ ok: true, value: { w: 800, h: 600, url: 'https://example.test/', title: 'Test' } }),
    recordState: browserCall, startScreencast: browserCall, stopScreencast: browserCall, panelData: browserCall, cdp: browserCall,
    overlayHiddenAt: () => false,
    spaceOf: () => new Promise((_, reject) => { rejectSpace = reject; }),
  };
  const dir = await mkdtemp(join(tmpdir(), 'record-restart-unit-'));
  try {
    const recorder = new Recorder(engine as any, { timeline: () => null } as any, () => 'test', dir);
    const started = await recorder.start(1, {});
    frame({ tabId: 1, data: Buffer.from('captured frame').toString('base64'), receivedAt: Date.now(), metadata: { deviceWidth: 800, deviceHeight: 600 } });
    listener({ type: 'space-closed', spaceId: 1 });
    disconnected = true;
    listener({ type: 'extension', connected: false });
    const stopped = await recorder.stop(1);
    const timeline = JSON.parse(await readFile(join(dir, started.recording, 'timeline.json'), 'utf8'));
    assert.equal(stopped.frames, 1);
    assert.equal(timeline.stoppedBy, 'the browser connection was lost');
    assert.equal(recorder.active(1), false);
    rejectSpace!(new Error('late Space close after recording finalized'));
    await new Promise(resolve => setTimeout(resolve, 450)); // delayed first-frame fallback must also stop
    assert.equal(browserCalls, 0);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

for (const phase of ['evaluate', 'recordState', 'startScreencast'] as const) {
  test(`disconnect cancels a recording start pending in ${phase} without disturbing a fresh start`, async () => {
    const { Recorder } = await import('../../mcp/recorder.ts');
    const { mkdtemp, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    let listener: (e: any) => void = () => {};
    let reached!: () => void, release!: () => void;
    const ready = new Promise<void>(resolve => { reached = resolve; });
    const held = new Promise<void>(resolve => { release = resolve; });
    let blocked = false;
    const calls: string[] = [];
    const wait = async (at: string) => {
      calls.push(at);
      if (phase === at && !blocked) { blocked = true; reached(); await held; }
    };
    const engine = {
      wantsActionNames: () => false, onAction: () => {}, onFrame: () => {},
      subscribe: (fn: typeof listener) => { listener = fn; },
      evaluate: async () => { await wait('evaluate'); return { ok: true, value: { w: 800, h: 600 } }; },
      recordState: async (_tabId: number, mode: unknown) => { await wait(mode ? 'recordState' : 'clearState'); },
      startScreencast: async () => { await wait('startScreencast'); },
      stopScreencast: async () => {}, panelData: async () => {}, cdp: async () => null,
    };
    const dir = await mkdtemp(join(tmpdir(), 'record-pending-disconnect-'));
    const recorder = new Recorder(engine as any, { timeline: () => null } as any, () => 'test', dir);
    try {
      const pending = recorder.start(1);
      const rejected = assert.rejects(pending, /browser disconnected while the recording was starting/);
      await ready;
      listener({ type: 'extension', connected: false });
      if (recorder.active(1)) await recorder.stop(1);
      // The reconnected owner can start a new recording before the old call unwinds.
      await recorder.start(1);
      const before = calls.length;
      release();
      await rejected;
      assert.equal(calls.length, before, 'the cancelled start makes no more browser calls');
      assert.equal(recorder.active(1), true, 'the stale start cannot delete a new recording');
      await recorder.stop(1);
    } finally {
      release();
      if (recorder.active(1)) await recorder.stop(1).catch(() => {});
      await new Promise(resolve => setTimeout(resolve, 450));
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test('a running screencast gets new settings: Chrome refuses a second start without a stop', async () => {
  const { EventEmitter } = await import('node:events');
  const { Engine } = await import('../../mcp/engine.ts');
  const client = new EventEmitter();
  let active = false;
  const sizes: number[] = [];
  Object.assign(client, { request: async (_op: string, args: any) => {
    if (args.method === 'Page.stopScreencast') active = false;
    if (args.method === 'Page.startScreencast') {
      if (active) throw new Error('Screencast is already active');
      active = true;
      sizes.push(args.params.maxWidth);
    }
    return {};
  } });
  const engine = new Engine(client as any);
  engine.ensureTab = async () => ({}) as any;
  await engine.startScreencast(1, { format: 'jpeg', maxWidth: 2880 });
  await engine.startScreencast(1, { format: 'jpeg', maxWidth: 1440 });
  assert.deepEqual(sizes, [2880, 1440]);
  await engine.stopScreencast(1);
  assert.equal(active, false, 'and it is stopped at the end');
});

test('a screencast restart that is refused keeps the old screencast known, so it is stopped at the end', async () => {
  const { EventEmitter } = await import('node:events');
  const { Engine } = await import('../../mcp/engine.ts');
  for (const refused of ['Page.stopScreencast', 'Page.startScreencast']) {
    const client = new EventEmitter();
    let active = false;
    let refuse = false;
    const sizes: number[] = [];
    Object.assign(client, { request: async (_op: string, args: any) => {
      if (refuse && args.method === refused) throw new Error('USER_IN_CONTROL');
      if (args.method === 'Page.stopScreencast') active = false;
      if (args.method === 'Page.startScreencast') {
        if (active) throw new Error('Screencast is already active');
        active = true;
        sizes.push(args.params.maxWidth);
      }
      return {};
    } });
    const engine = new Engine(client as any);
    engine.ensureTab = async () => ({}) as any;
    await engine.startScreencast(1, { format: 'jpeg', maxWidth: 2880 });
    refuse = true;
    await assert.rejects(engine.startScreencast(1, { format: 'jpeg', maxWidth: 1440 }), /USER_IN_CONTROL/);
    refuse = false;
    await engine.startScreencast(1, { format: 'jpeg', maxWidth: 1440 });
    assert.deepEqual(sizes, [2880, 1440], `${refused}: a later try works`);
    refuse = true;
    await assert.rejects(engine.startScreencast(1, { format: 'jpeg', maxWidth: 720 }), /USER_IN_CONTROL/);
    refuse = false;
    await engine.stopScreencast(1);
    assert.equal(active, false, `${refused}: stopped at the end`);
  }
});

test('screencast setup cannot continue after ensureTab spans a browser disconnect', async () => {
  const { EventEmitter } = await import('node:events');
  const { Engine } = await import('../../mcp/engine.ts');
  const client = new EventEmitter();
  const requests: string[] = [];
  Object.assign(client, { request: async (_op: string, args: any) => { requests.push(args.method); return {}; } });
  const engine = new Engine(client as any);
  let reached!: () => void, release!: () => void;
  const ready = new Promise<void>(resolve => { reached = resolve; });
  const held = new Promise<void>(resolve => { release = resolve; });
  engine.ensureTab = async () => { reached(); await held; return {} as any; };
  const pending = engine.startScreencast(1, { format: 'jpeg' });
  const rejected = assert.rejects(pending, /browser disconnected while the screencast was starting/);
  await ready;
  client.emit('event', { type: 'extension', connected: false });
  release();
  await rejected;
  assert.deepEqual(requests, []);
  client.emit('event', { type: 'debugger-attached', tabId: 1 });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, [], 'cancelled screencasts are not restarted on debugger attachment');
});

test('a debugger reattachment cannot revive a screencast after browser disconnect', async () => {
  const { EventEmitter } = await import('node:events');
  const { Engine } = await import('../../mcp/engine.ts');
  const client = new EventEmitter();
  const requests: string[] = [];
  Object.assign(client, { request: async (_op: string, args: any) => { requests.push(args.method); return {}; } });
  const engine = new Engine(client as any);
  engine.ensureTab = async () => ({} as any);
  await engine.startScreencast(1, { format: 'jpeg' });
  requests.length = 0;
  let release!: () => void;
  const held = new Promise<void>(resolve => { release = resolve; });
  engine.ensureTab = async () => { await held; return {} as any; };
  client.emit('event', { type: 'debugger-attached', tabId: 1 });
  client.emit('event', { type: 'extension', connected: false });
  release();
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(requests, []);
});

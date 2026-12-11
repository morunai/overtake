import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { ffmpegArgs, frameSize, moments, playerHtml, timeMap } from '../../mcp/recorder.ts';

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

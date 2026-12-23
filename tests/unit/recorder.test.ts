import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { actionList, captureScale, columnLayout, ffmpegArgs, frameSize, markTimes, moments, playerHtml, timeMap, withoutMisfits, viewerHints } from '../../mcp/recorder.ts';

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
  const marks = [{ note: 'n', box: { x: 0, y: 0, w: 1, h: 1 }, t: 600, tEnd: 4600 }];
  assert.ok(moments({ frames, actions, steps: [{ ...steps[0], marks }] }).includes(600), 'a note that points at something is one, or its box could fall into a wait that is cut');
  const shown = timeMap(moments({ frames: [], actions: [], steps: [{ ...steps[0], marks }] }), 60_000, 1500);
  assert.ok(shown.toOut(4600) - shown.toOut(600) >= 4000, 'the box is shown in full although nothing else happens');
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

/** The player in render mode on a canvas that keeps the text drawn since the last seek. */
async function player(data: Record<string, unknown>, image = { w: 1280, h: 720 }) {
  const template = readFileSync(new URL('../../mcp/recording-player.html', import.meta.url), 'utf8');
  const html = playerHtml(template, { render: true, live: true, durationMs: 10_000, viewport: { w: 1280, h: 720 }, moments: [0, 10_000], trim: { skipIdle: false }, frames: [{ t: 0, w: 1280, h: 720, src: 'f' }], actions: [], steps: [], ...data });
  let texts: { text: string; x: number; y: number }[] = [];
  const picture: number[] = [], cursor: number[] = []; // the last image's width and height, and the last cursor's place
  let boxes: number[][] = []; // the frames of marks (their red line) drawn since the last seek
  let box: number[] = [];
  const ctx: any = new Proxy({ font: '', measureText: (t: string) => ({ width: t.length * 7 }), fillText: (text: string, x: number, y: number) => { texts.push({ text, x, y }); },
    drawImage: (_i: unknown, _x: number, _y: number, w: number, h: number) => { picture.splice(0, 2, w, h); }, translate: (x: number, y: number) => { cursor.splice(0, 2, x, y); },
    roundRect: (...r: number[]) => { box = r.slice(0, 4); }, stroke: () => { if (ctx.strokeStyle === '#e5243b') boxes.push(box); } } as any,
    { get: (o, k) => (k in o ? o[k] : () => {}), set: (o, k, v) => { o[k] = v; return true; } });
  const cv: any = { getContext: () => ctx };
  const window: any = {};
  runInNewContext(html.match(/<script>([\s\S]*?)<\/script>/)![1], {
    window, document: { getElementById: () => cv, body: { classList: { add() {} } } }, location: { hash: '#render' }, Path2D: class {},
    Image: class { complete = true; naturalWidth = image.w; naturalHeight = image.h; async decode() {} },
  });
  await window.__overtake.preload();
  return { cv, picture, cursor, at(t: number) { const before = texts; texts = []; boxes = []; const changed = window.__overtake.seek(t); if (!changed) texts = before; return { changed, texts, boxes, all: texts.map((x) => x.text).join('\n') }; } };
}
const column = { layout: { col: 320, ui: 1 } };

test('a video shows the steps beside the page, and a request status only once the answer came', async () => {
  const p = await player({ ...column, report: { bugId: 'BUG-1', title: 'Cart stays empty' }, steps: [
    { n: 1, title: 'Open the page', how: 'As a guest', notes: [], t: 0, requests: [] },
    { n: 2, title: 'Add to cart', how: 'Click once', notes: [], t: 1000, requests: [{ request: 'POST /cart', status: '500', t: 1100, ms: 900, failed: true }] },
    { n: 3, title: 'Reload', notes: [], t: 5000, requests: [] },
  ] });
  assert.equal(p.cv.width, 1600, 'the column widens the picture');
  assert.match(p.at(500).all, /BUG-1[\s\S]*Cart stays empty[\s\S]*As a guest/);
  assert.doesNotMatch(p.at(1050).all, /POST/, 'not sent yet');
  const sent = p.at(1500);
  assert.match(sent.all, /POST \/cart/);
  assert.match(sent.all, /\.\.\./);
  assert.doesNotMatch(sent.all, /500/, 'sent, not answered yet');
  const answered = p.at(2100);
  assert.equal(answered.changed, true, 'the answer alone is a new picture');
  assert.match(answered.all, /500/);
  const later = p.at(6000);
  assert.match(later.all, /500/, 'a failed request stays when the step is over');
  assert.doesNotMatch(later.all, /Click once/, 'details only for the current step');
  assert.ok([...sent.texts, ...later.texts].every((x) => x.x >= 1280), 'nothing is drawn over the page');
});

test('the column follows the current step of a long report', async () => {
  const steps = Array.from({ length: 40 }, (_, i) => ({ n: i + 1, title: `Step number ${i + 1}`, how: 'Do it', notes: [], t: i * 200, requests: [] }));
  const p = await player({ ...column, steps });
  for (const k of [0, 15, 38, 39]) {
    const { texts } = p.at(k * 200 + 10);
    const now = texts.find((x) => x.text === `Step number ${k + 1}`);
    const how = texts.find((x) => x.text === 'Do it');
    assert.ok(now && now.y >= 0 && how && how.y < 720 - 18, `step ${k + 1} is in view: ${JSON.stringify([now, how])}`);
  }
});

test('a phone page in a recording that is mostly of the window is shown whole', async () => {
  const at = async (w: number, h: number) => { const p = await player({ frames: [{ t: 0, w, h, src: 'f' }] }, { w, h }); p.at(100); return p.picture.map(Math.round); };
  assert.deepEqual(await at(390, 844), [333, 720], 'fitted to the height');
  assert.deepEqual(await at(390, 750), [374, 720], 'a little taller too');
  assert.deepEqual(await at(1280, 760), [1280, 760], "the window without Chrome's debugging bar keeps its scale");
  assert.deepEqual(await at(1000, 720), [1000, 720]);
});

test('the drawn cursor is where the click was on a phone page that is scaled down', async () => {
  const view = { live: false, canvas: { w: 390, h: 844 }, actions: [{ kind: 'click', t: 1000, tEnd: 1000, says: 'Click', point: { x: 900, y: 2000 } }] };
  const cursor = async (zoom?: number) => { const p = await player({ ...view, frames: [{ t: 0, w: 390, h: 844, src: 'f', ...(zoom ? { zoom } : {}) }] }, { w: 390, h: 844 }); p.at(2000); return p.cursor; };
  assert.deepEqual(await cursor(0.4), [900 * 0.4 - 3, 2000 * 0.4 - 2]);
  assert.deepEqual(await cursor(), [900 - 3, 2000 - 2]);
});

const markBox = { x: 100, y: 200, w: 50, h: 20 };

test('the box of a note shows until the step ends, the page moves, the agent acts elsewhere, or 4 seconds passed', () => {
  const at = (t: number, stepEnd: number, moved: number[] = [], actions: any[] = [], more: any[] = []) => markTimes([{ note: 'n', box: markBox, t }, ...more], stepEnd, moved, actions)[0]?.tEnd;
  assert.equal(at(1000, 9000), 5000);
  assert.equal(at(1000, 3000), 3000, 'the step ends');
  assert.equal(at(1000, 9000, [500, 1000, 2500, 2600]), 2500, 'the first move after the note');
  assert.equal(at(1000, 9000, [], [{ t: 2000, point: { x: 120, y: 210 } }, { t: 2100 }]), 5000, 'an action on the element itself, or without a place');
  assert.equal(at(1000, 9000, [], [{ t: 2000, point: { x: 20, y: 210 } }]), 2000, 'an action elsewhere');
  assert.equal(at(1000, 9000, [], [], [{ note: 'o', box: markBox, t: 1800 }]), 1800, 'one at a time');
  assert.equal(at(-1, 9000), undefined, 'before the recording');
});

test('a video draws the box over the page and the note stands out in the column while it does', async () => {
  const marks = [{ note: 'Stays disabled', box: markBox, t: 2000, tEnd: 4000 }];
  const steps = [{ n: 1, title: 'Add to cart', notes: ['Stays disabled', 'Two', 'Three'], marks, t: 0, requests: [] }];
  const p = await player({ ...column, steps });
  assert.deepEqual(p.at(1900).boxes, []);
  assert.doesNotMatch(p.at(1900).all, /Stays disabled/, 'the column shows the last two notes');
  const on = p.at(2000);
  assert.equal(on.changed, true);
  assert.deepEqual(on.boxes, [[94, 194, 62, 32]]);
  assert.match(on.all, /Stays disabled[\s\S]*Two[\s\S]*Three/);
  assert.ok(on.texts.every((x) => x.x >= 1280), 'no words over the page');
  assert.equal(p.at(3000).changed, false, 'one picture as long as it shows');
  assert.deepEqual([p.at(4000).changed, p.at(4100).boxes.length], [true, 0]);

  const view = { canvas: { w: 390, h: 844 }, steps };
  const phone = await player({ ...view, frames: [{ t: 0, w: 390, h: 844, src: 'f', zoom: 0.4 }] }, { w: 390, h: 844 });
  assert.deepEqual(phone.at(2000).boxes, [[34, 74, 32, 20]], "in the frame's scale");
  const corner = await player({ steps: [{ ...steps[0], marks: [{ ...marks[0], box: { x: 0, y: 700, w: 1280, h: 90 } }] }] });
  assert.deepEqual(corner.at(2000).boxes, [[1.5, 694, 1277, 24.5]], 'cut at the edge of the page');
  assert.deepEqual((await player({ steps: [{ n: 1, title: 'Old', notes: ['x'], t: 0, requests: [] }] })).at(2000).boxes, [], 'a recording from before');
});

test('the drawn cursor is there from the first frame and glides to the first action', async () => {
  const p = await player({ live: false, actions: [{ kind: 'click', t: 3000, tEnd: 3000, says: 'Click', point: { x: 100, y: 100 } }] });
  const at = (t: number) => { p.at(t); return [...p.cursor]; };
  assert.deepEqual(at(1), [640 - 3, 360 - 2], 'in the middle of the page');
  const [x, y] = at(2650);
  assert.ok(x < 637 && x > 97 && y < 358 && y > 98, `on its way: ${[x, y]}`);
  assert.deepEqual(at(3000), [100 - 3, 100 - 2]);
});

test('hints name the steps and boxes shown too briefly to read', () => {
  const step = (title: string, t: number, tEnd?: number, marks: any[] = []) => ({ n: 1, title, notes: [], t, ...(tEnd === undefined ? {} : { tEnd }), marks, requests: [] });
  const box = (note: string, t: number, tEnd: number) => ({ note, box: markBox, t, tEnd });
  assert.deepEqual(viewerHints({ durationMs: 9000, steps: [step('A', 0, 4000, [box('n', 1000, 3500)]), step('B', 4000)] }), []);
  const hints = viewerHints({ durationMs: 9000, reduced: true, steps: [step('Quick', 0, 400), step('Slow', 400, 8500, [box('Gone', 1000, 1300), box('Fine', 2000, 5000)]), step('Last', 8500)] });
  assert.equal(hints.length, 3);
  assert.match(hints[0], /steps "Quick", "Last"\./);
  assert.match(hints[1], /note "Gone"\./);
  assert.match(hints[2], /lower resolution/);
});

test('without steps the column lists the actions, and without a column only the page is drawn', async () => {
  const a = (kind: any, t: number, says: string, desc?: string) => ({ kind, t, tEnd: t + 10, says, desc });
  const list = actionList([a('hover', 0, 'Hover over Save', 'Save'), a('click', 100, 'Click Save', 'Save'), a('scroll', 200, 'Scroll down', 'down'), a('scroll', 300, 'Scroll down', 'down'), a('press', 400, 'Press Enter')]);
  assert.deepEqual(list, [{ title: 'Click Save', t: 100 }, { title: 'Scroll down', t: 200 }, { title: 'Press Enter', t: 400 }]);
  assert.match((await player({ ...column, list })).at(250).all, /Click Save[\s\S]*Scroll down[\s\S]*Press Enter/);
  const bare = await player({ layout: { col: 0, ui: 1 }, list });
  assert.equal(bare.cv.width, 1280);
  assert.equal(bare.at(250).all, '');
});

test('the column fits the page: narrow for a phone, larger text in a GIF', () => {
  assert.deepEqual(columnLayout({ w: 390, h: 844 }, 'mp4'), { col: 280, ui: 1 });
  assert.deepEqual(columnLayout({ w: 1280, h: 720 }, 'mp4'), { col: 320, ui: 1 });
  assert.equal(columnLayout({ w: 1920, h: 1080 }, 'mp4').col, 420);
  const gif = columnLayout({ w: 1920, h: 1080 }, 'gif');
  assert.ok(gif.ui > columnLayout({ w: 1920, h: 1080 }, 'mp4').ui && gif.col > 420, JSON.stringify(gif));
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
    recordState: browserCall, pictureNow: browserCall, startScreencast: browserCall, stopScreencast: browserCall, panelData: browserCall, cdp: browserCall,
    overlayHiddenAt: () => false, emulatedView: () => null, holdsFrame: () => false, takeMisfit: () => null,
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

for (const phase of ['evaluate', 'recordState', 'pictureNow', 'startScreencast'] as const) {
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
      pictureNow: async () => { await wait('pictureNow'); },
      startScreencast: async () => { await wait('startScreencast'); },
      stopScreencast: async () => {}, panelData: async () => {}, cdp: async () => null,
      emulatedView: () => null, holdsFrame: () => false, takeMisfit: () => null,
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

test('a recording starts without an answer about the picture, too', async () => {
  const { Recorder } = await import('../../mcp/recorder.ts');
  const { mkdtemp, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const calls: string[] = [];
  const engine = {
    wantsActionNames: () => false, onAction: () => {}, onFrame: () => {}, subscribe: () => {},
    evaluate: async () => ({ ok: true, value: { w: 800, h: 600 } }),
    recordState: async (_tabId: number, mode: unknown) => { calls.push(mode ? 'hide' : 'show'); },
    pictureNow: async () => { calls.push('picture'); throw new Error('no answer'); },
    startScreencast: async () => { calls.push('screencast'); }, stopScreencast: async () => {}, panelData: async () => {}, cdp: async () => null,
    emulatedView: () => null, holdsFrame: () => false, takeMisfit: () => null,
  };
  const dir = await mkdtemp(join(tmpdir(), 'record-no-picture-'));
  try {
    const recorder = new Recorder(engine as any, { timeline: () => null } as any, () => 'test', dir);
    await recorder.start(1);
    assert.deepEqual(calls, ['hide', 'picture', 'screencast']);
    await recorder.stop(1);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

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

/** A frame as Chrome sends it: the view's size, and an image (only its header) of the same or another size. */
function shown(w: number, h: number, image = { w, h }) {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 0, 0, 0xff, 0xc0, 0, 17, 8, image.h >> 8, image.h & 255, image.w >> 8, image.w & 255, 3, 0, 0]);
  return { data: jpeg.toString('base64'), metadata: { deviceWidth: w, deviceHeight: h, pageScaleFactor: 1, offsetTop: 0, scrollOffsetX: 0, scrollOffsetY: 0 } };
}

/** An engine whose tab 1 is recorded as an emulated 390x844 phone, with the commands it sends and the frames it hands on. */
async function phone() {
  const { EventEmitter } = await import('node:events');
  const { Engine } = await import('../../mcp/engine.ts');
  const client: any = new EventEmitter();
  const sent: string[] = [];
  const frames: string[] = [];
  const answer: { on?: (method: string) => unknown } = {};
  Object.assign(client, { agentKey: 'me', request: async (_op: string, args: any) => { sent.push(args.method); return (await answer.on?.(args.method)) ?? { frameTree: { frame: { id: 'F' } }, result: {}, cssVisualViewport: {} }; } });
  const engine = new Engine(client);
  engine.onFrame((f) => frames.push(`${f.metadata.deviceWidth}x${f.metadata.deviceHeight}`));
  const event = (e: any) => client.emit('event', e);
  const control = (state: string, owner = 'me') => event({ type: 'control', space: { spaceId: 7, control: state, owner, tabs: [{ tabId: 1 }] } });
  control('AGENT_CONTROL');
  await engine.emulate(1, { width: 390, height: 844, mobile: true });
  await engine.startScreencast(1, { format: 'jpeg' });
  sent.length = 0;
  return {
    engine, sent, frames, answer, event, control,
    frame: (...a: Parameters<typeof shown>) => event({ type: 'cdp', tabId: 1, method: 'Page.screencastFrame', params: shown(...a) }),
    metrics: () => sent.filter((m) => m === 'Emulation.setDeviceMetricsOverride').length,
  };
}
const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

test('a frame of the window instead of the emulated phone is held back until the view has its size', async () => {
  const p = await phone();
  p.frame(1280, 717);
  assert.equal(p.metrics(), 1, 'sent again at once');
  p.frame(1280, 717);
  assert.equal(p.metrics(), 1, 'one at a time');
  await wait(200);
  assert.equal(p.metrics(), 2);
  assert.deepEqual(p.sent.slice(-2), ['Page.stopScreencast', 'Page.startScreencast'], 'a still page is asked for a frame');
  p.frame(390, 844, { w: 780, h: 437 });
  p.frame(390, 844, { w: 331, h: 717 });
  assert.deepEqual(p.frames, [], "the image is still of the window, or shrunk to the window's height");
  p.frame(390, 844, { w: 780, h: 1688 });
  assert.deepEqual(p.frames, ['390x844']);
  const n = p.sent.length;
  await wait(300);
  assert.equal(p.sent.length, n, 'nothing is sent once it fits');
  assert.deepEqual(p.frames, ['390x844'], 'the held frame is dropped');
});

test('a view that never takes the size is recorded as it is, and tried again after a navigation', async () => {
  const p = await phone();
  p.frame(1280, 717);
  await wait(12 * 125 + 400);
  assert.equal(p.metrics(), 12);
  assert.deepEqual(p.frames, ['1280x717']);
  p.frame(1280, 717);
  assert.equal(p.metrics(), 12);
  assert.equal(p.frames.length, 2, 'not held again');
  await wait(5);
  p.event({ type: 'cdp', tabId: 1, method: 'Page.frameNavigated', params: { frame: { id: 'F', url: 'https://example.test/' } } });
  p.frame(1280, 717);
  assert.equal(p.metrics(), 13);
  await p.engine.stopScreencast(1);
});

for (const [name, end, held] of [
  ['the recording stops', (p) => p.engine.stopScreencast(1), []],
  ['the human takes over', (p) => p.control('USER_CONTROL'), ['1280x717']],
  ['another agent has the Space', (p) => p.control('AGENT_CONTROL', 'other'), ['1280x717']],
  ['the human pauses the agent', (p) => p.control('AGENT_PAUSED'), ['1280x717']],
  ['the emulation is reset', (p) => p.engine.emulate(1, { reset: true }), ['1280x717']],
  ['the emulation is cleared with a raw command', (p) => p.engine.rawCdp(1, 'Emulation.clearDeviceMetricsOverride', {}), ['1280x717']],
  ['the tab closes', (p) => p.event({ type: 'tab-closed', tabId: 1 }), ['1280x717']],
  ['the debugger detaches', (p) => p.event({ type: 'debugger-detached', tabId: 1 }), ['1280x717']],
  ['the browser disconnects', (p) => p.event({ type: 'extension', connected: false }), ['1280x717']],
] as [string, (p: Awaited<ReturnType<typeof phone>>) => unknown, string[]][]) {
  test(`the metrics are not sent again once ${name}`, async () => {
    const p = await phone();
    p.frame(1280, 717);
    await wait(10);
    p.sent.length = 0;
    await end(p);
    await wait(300);
    assert.deepEqual(p.sent.filter((m) => m === 'Emulation.setDeviceMetricsOverride' || m === 'Page.startScreencast'), []);
    assert.deepEqual(p.frames, held, 'the held frame');
  });
}

test('a device larger than the pictures of the recording fits when it is shrunk to their size', async () => {
  const p = await phone();
  await p.engine.stopScreencast(1);
  await p.engine.startScreencast(1, { format: 'jpeg', maxWidth: 422, maxHeight: 422 });
  p.frame(390, 844, { w: 195, h: 422 });
  assert.deepEqual(p.frames, ['390x844']);
});

test('the metrics are not sent again while a change of the emulation is on its way', async () => {
  const p = await phone();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  p.answer.on = (m) => (m === 'Emulation.clearDeviceMetricsOverride' ? gate : undefined);
  p.frame(1280, 717);
  await wait(10);
  const reset = p.engine.emulate(1, { reset: true });
  await wait(300);
  assert.equal(p.metrics(), 1, 'only the one before the reset');
  release();
  await reset;
  await wait(300);
  assert.equal(p.metrics(), 1);
});

test('frames are not held back while a command waits for the end of a pause', async () => {
  const p = await phone();
  p.answer.on = () => new Promise(() => {}); // queued
  p.frame(1280, 717);
  p.control('AGENT_PAUSED');
  p.frame(1280, 717);
  assert.deepEqual(p.frames, ['1280x717']);
});

test('frames are held back for 1.5 s at most while the commands wait behind a long one', async () => {
  const p = await phone();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  p.answer.on = (m) => (m === 'Emulation.setDeviceMetricsOverride' ? gate : undefined);
  p.frame(1280, 717);
  await wait(1000);
  p.frame(1280, 700);
  assert.deepEqual(p.frames, []);
  assert.equal(p.engine.holdsFrame(1), true);
  await wait(700);
  assert.deepEqual(p.frames, ['1280x700'], 'the latest');
  assert.equal(p.engine.holdsFrame(1), false);
  assert.equal(p.engine.takeMisfit(1), null, 'it is recorded already');
  await p.engine.stopScreencast(1);

  await p.engine.startScreencast(1, { format: 'jpeg' });
  p.frames.length = 0;
  p.frame(1280, 717);
  await wait(1700);
  p.frame(1280, 710);
  assert.deepEqual(p.frames, ['1280x717', '1280x710'], 'recorded as they come');
  const n = p.metrics();
  release();
  await wait(200);
  assert.ok(p.metrics() > n, 'tried again once the long command is done');
  p.frame(390, 844);
  assert.equal(p.frames.at(-1), '390x844');
  const sent = p.sent.length;
  await wait(300);
  assert.equal(p.sent.length, sent, 'nothing is sent once it fits');
  assert.equal(p.frames.length, 3, 'no frame twice');
});

test('a frame of the wrong size is left out when the right one follows soon', () => {
  const f = (t: number, misfit?: boolean) => ({ t, ...(misfit ? { misfit } : {}) });
  assert.deepEqual(withoutMisfits([f(0, true), f(100, true), f(1600), f(5000, true), f(9000), f(9100, true)]), [f(1600), f(5000), f(9000), f(9100)]);
  assert.deepEqual(withoutMisfits([f(0, true)]), [f(0)], 'better than nothing');
});

test('frames handed on although they do not fit are marked, also a phone shrunk on a HiDPI screen', async () => {
  const p = await phone();
  const seen: (boolean | undefined)[] = [];
  p.engine.onFrame((f) => seen.push(f.misfit));
  p.answer.on = () => new Promise(() => {}); // nothing is put right
  p.frame(1280, 717);
  await wait(1700);
  p.frame(390, 844);
  assert.deepEqual(seen, [true, undefined]);
  p.answer.on = undefined;
  await p.engine.stopScreencast(1);

  p.answer.on = (m) => (m === 'Runtime.evaluate' ? { result: { value: 2 } } : undefined); // the screen's pixel ratio
  await p.engine.emulate(1, { reset: true });
  await p.engine.emulate(1, { width: 390, height: 844, mobile: true });
  await p.engine.startScreencast(1, { format: 'jpeg', maxWidth: 2560, maxHeight: 2560 });
  seen.length = 0;
  p.frame(390, 844, { w: 663, h: 1434 });
  assert.equal(p.engine.holdsFrame(1), true, 'as high as the window only');
  p.frame(390, 844, { w: 780, h: 1688 });
  assert.deepEqual(seen, [undefined]);
  await p.engine.stopScreencast(1);
});

test('a screencast that could not be started again is started when the agent has control again', async () => {
  const p = await phone();
  p.frame(1280, 717);
  p.answer.on = (m) => {
    if (m !== 'Page.startScreencast') return undefined;
    p.control('USER_CONTROL'); // took over right after the stop
    throw new Error('USER_IN_CONTROL');
  };
  await wait(200);
  assert.equal(p.sent.at(-1), 'Page.startScreencast');
  p.answer.on = undefined;
  p.sent.length = 0;
  await wait(200);
  assert.deepEqual(p.sent, [], 'nothing while the human has the page');
  p.control('AGENT_CONTROL');
  await wait(50);
  assert.equal(p.sent.filter((m) => m === 'Page.startScreencast').length, 1);
  await p.engine.stopScreencast(1);
});

for (const captured of [true, false]) {
  test(`a recording that ends on a held frame keeps ${captured ? 'a picture of the page then' : 'that frame when no picture can be taken'}`, async () => {
    const { Recorder } = await import('../../mcp/recorder.ts');
    const { mkdtemp, readFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    let frame: (f: any) => void = () => {};
    const casts: any[] = [];
    const held = { tabId: 1, receivedAt: Date.now(), ...shown(1280, 717) };
    held.metadata.pageScaleFactor = 0.4;
    const engine = {
      wantsActionNames: () => false, onAction: () => {}, subscribe: () => {}, onFrame: (fn: typeof frame) => { frame = fn; },
      evaluate: async () => ({ ok: true, value: { w: 980, h: 2121, dpr: 1 } }),
      recordState: async () => {}, pictureNow: async () => {}, stopScreencast: async () => {}, panelData: async () => {}, overlayHiddenAt: () => false,
      startScreencast: async (_tabId: number, params: unknown) => { casts.push(params); },
      emulatedView: () => ({ w: 390, h: 844, screenDpr: 2 }), holdsFrame: () => true, takeMisfit: () => held,
      cdp: async () => { if (!captured) throw new Error('gone'); return { data: Buffer.from('shot').toString('base64') }; },
    };
    const dir = await mkdtemp(join(tmpdir(), 'record-misfit-'));
    try {
      const recorder = new Recorder(engine as any, { timeline: () => null } as any, () => 'test', dir);
      const { recording } = await recorder.start(1);
      assert.ok(casts[0].maxWidth >= 780 && casts[0].maxHeight >= 1688, `room for the phone at the screen's density: ${JSON.stringify(casts)}`);
      frame({ tabId: 1, receivedAt: Date.now(), ...shown(390, 844) });
      frame({ tabId: 1, receivedAt: Date.now(), ...shown(390, 844) });
      await recorder.stop(1);
      const tl = JSON.parse(await readFile(join(dir, recording, 'timeline.json'), 'utf8'));
      assert.deepEqual(tl.viewport, { w: 390, h: 844 }, 'the screen, not the wider layout of a page without a viewport tag');
      assert.equal(tl.frames.length, 3);
      const last = tl.frames.at(-1);
      assert.deepEqual([last.w, last.h, last.zoom], captured ? [390, 844, 0.4] : [1280, 717, 0.4]);
      assert.ok(tl.frames.every((f: any, i: number) => !i || f.t >= tl.frames[i - 1].t), 'in order');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

for (const [code, tries] of [['PAGE_NAVIGATED', 2], ['CDP_ERROR', 1]] as const) {
  test(`a recording's own picture that fails with ${code} is ${tries > 1 ? 'taken once more' : 'not taken again'}`, async () => {
    const { Recorder } = await import('../../mcp/recorder.ts');
    const { OvertakeError, ErrorCode } = await import('../../shared/protocol.ts');
    const { mkdtemp, readFile, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    let shots = 0;
    const engine = {
      wantsActionNames: () => false, onAction: () => {}, subscribe: () => {}, onFrame: () => {},
      evaluate: async () => ({ ok: true, value: { w: 800, h: 600, dpr: 1 } }),
      recordState: async () => {}, pictureNow: async () => {}, startScreencast: async () => {}, stopScreencast: async () => {}, panelData: async () => {},
      overlayHiddenAt: () => false, emulatedView: () => null, holdsFrame: () => false, takeMisfit: () => null,
      cdp: async (_tabId: number, method: string) => {
        assert.equal(method, 'Page.captureScreenshot');
        if (!shots++) throw new OvertakeError(ErrorCode[code], 'no picture');
        return { data: Buffer.from('the new page').toString('base64') };
      },
    };
    const dir = await mkdtemp(join(tmpdir(), 'record-replaced-'));
    try {
      const recorder = new Recorder(engine as any, { timeline: () => null } as any, () => 'test', dir);
      const { recording } = await recorder.start(1);
      await recorder.stop(1);
      const tl = JSON.parse(await readFile(join(dir, recording, 'timeline.json'), 'utf8'));
      assert.equal(shots, tries);
      assert.equal(tl.frames.length, tries - 1);
      if (tries > 1) assert.equal(await readFile(join(dir, recording, tl.frames[0].file), 'utf8'), 'the new page');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

test('a scroll, a change of the view and a navigation while recording end the box of a note; without the column there is none', async () => {
  const { Recorder } = await import('../../mcp/recorder.ts');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  let frame: (f: any) => void = () => {}, listener: (e: any) => void = () => {};
  const engine = {
    wantsActionNames: () => false, onAction: () => {}, subscribe: (fn: typeof listener) => { listener = fn; }, onFrame: (fn: typeof frame) => { frame = fn; },
    evaluate: async () => ({ ok: true, value: { w: 800, h: 600, dpr: 1 } }), recordState: async () => {}, pictureNow: async () => {}, startScreencast: async () => {}, stopScreencast: async () => {}, panelData: async () => {},
    overlayHiddenAt: () => false, emulatedView: () => null, holdsFrame: () => false, takeMisfit: () => null, cdp: async () => null,
    isPageNavigation: (e: any) => e.params.frame.id === 'main',
  };
  const dir = await mkdtemp(join(tmpdir(), 'record-mark-'));
  try {
    for (const [name, change] of [
      ['scroll', () => frame(shot({ scrollOffsetY: 300 }))],
      ['size', () => frame(shot({ deviceHeight: 560 }))],
      ['navigation', () => listener({ type: 'cdp', tabId: 1, method: 'Page.frameNavigated', params: { frame: { id: 'main' } } })],
      ['navigation of a frame', () => listener({ type: 'cdp', tabId: 1, method: 'Page.frameNavigated', params: { frame: { id: 'ad' } } })],
      ['navigation of a frame, element in one', () => listener({ type: 'cdp', tabId: 1, method: 'Page.frameNavigated', params: { frame: { id: 'ad' } } })],
      ['nothing', () => frame(shot({}))],
    ] as [string, () => void][]) {
      let at = 0;
      const startedAt = Date.now();
      const reports = { timeline: () => ({ title: 'T', report: {}, steps: [{ n: 1, title: 'S', notes: ['n'], startedAt, endedAt: undefined, marks: [{ note: 'n', box: markBox, framed: name.endsWith('in one'), at }], requests: [] }] }) };
      const recorder = new Recorder(engine as any, reports as any, () => 'test', dir);
      const { recording } = await recorder.start(1);
      frame(shot({}));
      await wait(30);
      at = Date.now();
      await wait(30);
      change();
      const changed = Date.now();
      await wait(120);
      await recorder.stop(1);
      const tl = JSON.parse(await readFile(join(dir, recording, 'timeline.json'), 'utf8'));
      const [m] = tl.steps[0].marks;
      assert.equal(m.t, at - tl.startedAt);
      assert.equal('framed' in m, false);
      const end = name === 'nothing' || name === 'navigation of a frame' ? tl.durationMs : changed - tl.startedAt;
      assert.ok(Math.abs(m.tEnd - end) <= 5, `${name}: ${JSON.stringify([m, end])}`);
      const data = async (sidebar: boolean) => readFile((await recorder.export(recording, { sidebar })).file, 'utf8');
      assert.match(await data(true), /"marks":\[\{"note":"n"/);
      const bare = await data(false);
      assert.doesNotMatch(bare, /"marks":/, 'the page alone');
      assert.ok(!JSON.parse(/"moments":(\[[^\]]*\])/.exec(bare)![1]).includes(m.t), 'and no time for the box');
    }
  } finally { await rm(dir, { recursive: true, force: true }); }
  function shot(meta: Record<string, number>) {
    const f = shown(800, 600);
    return { tabId: 1, receivedAt: Date.now(), data: f.data, metadata: { ...f.metadata, ...meta } };
  }
});

test('a navigation is of the page itself only in its main frame', async () => {
  const p = await phone();
  assert.equal(p.engine.isPageNavigation({ tabId: 1, params: { frame: { id: 'F' } } }), true);
  assert.equal(p.engine.isPageNavigation({ tabId: 1, params: { frameId: 'F' } }), true);
  assert.equal(p.engine.isPageNavigation({ tabId: 1, params: { frame: { id: 'ad', parentId: 'F' } } }), false);
  assert.equal(p.engine.isPageNavigation({ tabId: 1, params: { frameId: 'ad' } }), false);
  assert.equal(p.engine.isPageNavigation({ tabId: 1, sessionId: 's', params: { frame: { id: 'ad' } } }), false);
  await p.engine.stopScreencast(1);
});

for (const [name, scroll, later, recorded] of [
  ['a page that stays still', 0, 0, ['before', 'after']],
  ['an element that a late layout pushes down', 0, 70, ['before', 'moved', 'after']],
  ['a page that scrolls right after the capture', 300, 0, ['before', 'moved', 'after']],
] as [string, number, number, string[]][]) {
  test(`frames without the overlay are left out of a live recording, except those that show where things ended up: ${name}`, async () => {
    const { EventEmitter } = await import('node:events');
    const { Engine } = await import('../../mcp/engine.ts');
    const { Recorder } = await import('../../mcp/recorder.ts');
    const { mkdtemp, readFile, readdir, rm } = await import('node:fs/promises');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');
    let shots = 0, reads = 0;
    const client: any = new EventEmitter();
    const frame = (data: string, scrollOffsetY = 0) => client.emit('event', { type: 'cdp', tabId: 1, method: 'Page.screencastFrame', params: { data: Buffer.from(data).toString('base64'), metadata: { ...shown(800, 600).metadata, scrollOffsetY } } });
    Object.assign(client, { agentKey: 'me', request: async (op: string, args: any) => {
      if (op === 'spaces.list') return { spaces: [{ spaceId: 7, tabs: [{ tabId: 1 }] }] };
      if (op === 'screenshot') { shots++; if (!scroll && !later) frame('hidden'); await wait(20); return { data: 'cGFnZQ==' }; }
      switch (args.method) {
        case 'Page.getLayoutMetrics': return { cssVisualViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 }, cssLayoutViewport: { pageX: 0, pageY: 0, clientWidth: 800, clientHeight: 600 }, cssContentSize: { x: 0, y: 0, width: 800, height: 600 } };
        case 'Page.getFrameTree': return { frameTree: { frame: { id: 'F' } } };
        case 'DOM.describeNode': return { node: { backendNodeId: 5, nodeName: 'BUTTON' } };
        case 'DOM.getContentQuads': {
          // The frames of the change come while the overlay is hidden for the capture before.
          if (shots && ++reads === 1) frame('moved', scroll);
          const y = 20 + (shots ? later : 0);
          return { quads: [[10, y, 40, y, 40, y + 40, 10, y + 40]] };
        }
        case 'Runtime.evaluate': return /innerWidth, h/.test(args.params.expression) ? { result: { value: { w: 800, h: 600, dpr: 1 } } } : /devicePixelRatio/.test(args.params.expression) ? { result: { value: [1, 800, 600] } } : { result: { type: 'object', subtype: 'node', objectId: 'o1' } };
        case 'Runtime.callFunctionOn': return { result: { value: null } };
        default: return {};
      }
    } });
    const engine = new Engine(client);
    client.emit('event', { type: 'control', space: { spaceId: 7, control: 'AGENT_CONTROL', owner: 'me', tabs: [{ tabId: 1 }] } });
    const dir = await mkdtemp(join(tmpdir(), 'record-moved-'));
    try {
      const recorder = new Recorder(engine, { timeline: () => null } as any, () => 'test', dir);
      const { recording } = await recorder.start(1, { smoothScroll: false });
      frame('before');
      await wait(110);
      const m = await engine.markedShot(1, '#el', 'Here');
      assert.equal(shots, later ? 2 : 1);
      assert.equal(m.box.y, 20 + later);
      frame('after', scroll); // the overlay is back
      await wait(400);
      const written = (await readdir(join(dir, recording, 'frames'))).length;
      await recorder.stop(1);
      const tl = JSON.parse(await readFile(join(dir, recording, 'timeline.json'), 'utf8'));
      const files = await Promise.all(tl.frames.map((f: any) => readFile(join(dir, recording, f.file), 'utf8')));
      assert.deepEqual(files, recorded);
      assert.equal(written, recorded.length, 'a page that then stays still has them before the stop');
      if (later) assert.ok(tl.startedAt + tl.frames[1].t <= m.at, 'the box is over the place it was drawn for');
    } finally { await rm(dir, { recursive: true, force: true }); }
  });
}

/** A recorder on a fake engine: tab 1 in a Space of this agent, whose control the test sets. */
async function recorderFor() {
  const { Recorder } = await import('../../mcp/recorder.ts');
  const { mkdtemp, readFile, rm } = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  let listener: (e: any) => void = () => {};
  let onFrame: (f: any) => void = () => {};
  const calls: string[] = [];
  const engine: any = {
    client: { agentKey: 'me' }, wantsActionNames: () => false, onAction: () => {}, onFrame: (fn: typeof onFrame) => { onFrame = fn; }, subscribe: (fn: typeof listener) => { listener = fn; },
    evaluate: async () => ({ ok: true, value: { w: 800, h: 600 } }), pictureNow: async () => {}, startScreencast: async () => {}, stopScreencast: async () => { calls.push('stop'); },
    recordState: async (_tabId: number, mode: unknown) => { calls.push(`state ${mode}`); }, panelData: async () => { calls.push('panel'); }, cdp: async () => { calls.push('cdp'); return null; },
    overlayHiddenAt: () => false, emulatedView: () => null, holdsFrame: () => false, takeMisfit: () => null,
  };
  const dir = await mkdtemp(join(tmpdir(), 'record-control-'));
  const recorder = new Recorder(engine, { timeline: () => null } as any, () => 'test', dir);
  const { recording } = await recorder.start(1);
  calls.length = 0;
  return {
    recorder, engine, dir, calls,
    control: (state: string, owner: string | null = 'me') => listener({ type: 'control', space: { spaceId: 7, control: state, owner, tabs: [{ tabId: 1 }] } }),
    frame: (word: string) => onFrame({ tabId: 1, data: Buffer.from(word).toString('base64'), receivedAt: Date.now(), metadata: { deviceWidth: 800, deviceHeight: 600 } }),
    async shown() {
      const tl = JSON.parse(await readFile(join(dir, recording, 'timeline.json'), 'utf8'));
      return { by: tl.stoppedBy, frames: await Promise.all(tl.frames.map((f: any) => readFile(join(dir, recording, f.file), 'utf8'))) };
    },
    end: () => rm(dir, { recursive: true, force: true }),
  };
}

test('frames of the time the person has the page are dropped, the ones still held too', async () => {
  const p = await recorderFor();
  try {
    p.frame('agent 1');
    p.frame('held'); // too soon after the first: waits for its turn
    p.control('USER_CONTROL');
    p.frame('person');
    await wait(150);
    p.control('AGENT_CONTROL');
    p.frame('agent 2');
    await p.recorder.stop(1);
    assert.deepEqual(await p.shown(), { by: 'the agent', frames: ['agent 1', 'agent 2'] });
  } finally { await p.end(); }
});

for (const [name, state, owner, by] of [['a stop', 'STOPPED', null, 'the user'], ['a release', 'USER_CONTROL', null, 'the release of the Space'], ['another agent', 'AGENT_CONTROL', 'other', 'the release of the Space']] as const) {
  test(`${name} ends the recording with the frames so far, and asks nothing of the page`, async () => {
    const p = await recorderFor();
    try {
      p.frame('agent');
      p.control(state, owner);
      p.control('AGENT_CONTROL');
      p.frame('later');
      assert.equal((await p.recorder.stop(1)).stoppedBy, by);
      assert.equal(p.recorder.active(1), false);
      assert.deepEqual(await p.shown(), { by, frames: ['agent'] });
      assert.deepEqual(p.calls, []);
    } finally { await p.end(); }
  });
}

test('a stop during a pause does not wait for a command that waits for its end', async () => {
  const p = await recorderFor();
  try {
    p.control('AGENT_PAUSED');
    p.engine.cdp = p.engine.stopScreencast = () => new Promise(() => {});
    const done = await Promise.race([p.recorder.stop(1), wait(1000)]);
    assert.ok(done, 'stopped');
    assert.equal(p.calls[0], 'state null');
  } finally { await p.end(); }
});

test('recordings older than 7 days go, whether or not another one starts', async () => {
  const { existsSync } = await import('node:fs');
  const { mkdir, utimes } = await import('node:fs/promises');
  const { join } = await import('node:path');
  const p = await recorderFor();
  try {
    await p.recorder.stop(1);
    for (const [id, days] of [['20260101-000000-old0', 8], ['20260101-000000-new0', 6]] as const) {
      await mkdir(join(p.dir, id));
      const at = Date.now() / 1000 - days * 86_400;
      await utimes(join(p.dir, id), at, at);
    }
    await p.recorder.cleanup();
    assert.deepEqual([existsSync(join(p.dir, '20260101-000000-old0')), existsSync(join(p.dir, '20260101-000000-new0'))], [false, true]);
  } finally { await p.end(); }
});

test('a new debugger session starts the screencast again once the agent has the page, and never after the Space was lost', async () => {
  const p = await phone();
  const starts = () => p.sent.filter((m) => m === 'Page.startScreencast').length;
  p.control('USER_CONTROL');
  p.answer.on = (m) => { if (m === 'Page.startScreencast') throw new Error('USER_IN_CONTROL'); };
  p.event({ type: 'debugger-attached', tabId: 1 });
  await wait(20);
  p.answer.on = undefined;
  p.sent.length = 0;
  p.control('AGENT_CONTROL');
  await wait(20);
  assert.equal(starts(), 1);
  p.control('STOPPED', null as any);
  p.control('AGENT_CONTROL');
  p.sent.length = 0;
  p.event({ type: 'debugger-attached', tabId: 1 });
  await wait(20);
  assert.equal(starts(), 0);
});

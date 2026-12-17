// Exercise real pixels and animation scheduling in both renderers. No pointer
// events are sent: the field must visibly animate as soon as the agent owns it.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { build } from 'esbuild';
import { join } from 'node:path';
import { Harness, SITE, sleep } from './harness.ts';

const h = new Harness({ softwareWebGL: true }); // the webgl case needs WebGL on GPU-less Linux too
let bundle: string;
const OUT = join(import.meta.dirname, '../../artifacts/field');

before(async () => {
  const built = await build({
    stdin: {
      contents: `import { AgentField } from './extension/src/content/agent-field.ts';
        window.field = new AgentField(document.body);`,
      resolveDir: join(import.meta.dirname, '../..'),
    },
    bundle: true, write: false, format: 'iife', target: 'chrome125',
  });
  bundle = built.outputFiles[0].text;
  await h.start();
});
after(async () => h.stop());

interface Probe {
  webgl: boolean;
  frames: number;
  fingerprint: number;
  alpha: number;
  lit: number;
}

// 'canvas-late' is the canvas path with every field frame requested after a change delayed by
// 1.3 s, which forces the late final frame that slow runners produce by chance.
for (const variant of ['webgl', 'canvas', 'shader-failure', 'canvas-late'] as const) {
  const renderer = variant === 'canvas-late' ? 'canvas' : variant;
  const late = variant === 'canvas-late';
  test(`dot waves animate, freeze, restart and clear (${variant})`, async () => {
    const { targetId } = await h.browser.send('Target.createTarget', { url: `${SITE}/?field=${renderer}` });
    const { sessionId } = await h.browser.send('Target.attachToTarget', { targetId, flatten: true });
    try {
      await h.browser.send('Emulation.setDeviceMetricsOverride', { width: 800, height: 500, deviceScaleFactor: 1, mobile: false }, sessionId);
      // A new tab starts with an empty document that is already 'complete': wait for the page itself.
      const loaded = `location.href.startsWith(${JSON.stringify(SITE)}) && document.readyState === 'complete'`;
      for (let i = 0; i < 100 && !(await h.eval(sessionId, loaded).catch(() => false)); i++) await sleep(50);
      // Keep the probe entirely in this test page. Intercept the renderer boundary
      // to read the framebuffer immediately after each draw (WebGL clears later).
      await h.eval(sessionId, `(() => {
        const style = document.createElement('style');
        style.textContent = '.field { position:fixed; inset:0; width:100%; height:100%; pointer-events:none; z-index:100; } body { background:#15171d; color:#e8eaf0; } .card { background:#1c1f27; }';
        document.head.append(style);
        const mode = ${JSON.stringify(renderer)};
        const originalContext = HTMLCanvasElement.prototype.getContext;
        HTMLCanvasElement.prototype.getContext = function(type, ...args) {
          if (mode === 'canvas' && type === 'webgl') return null;
          return originalContext.call(this, type, ...args);
        };
        if (mode === 'shader-failure') {
          const original = WebGLRenderingContext.prototype.getShaderParameter;
          WebGLRenderingContext.prototype.getShaderParameter = function(shader, param) {
            return param === this.COMPILE_STATUS ? false : original.call(this, shader, param);
          };
        }
        let dirty = false;
        // The last hidden WebGL frame can clear the buffer without drawing a quad.
        for (const [proto, method] of [[WebGLRenderingContext.prototype, 'clear'], [WebGLRenderingContext.prototype, 'drawArrays'], [CanvasRenderingContext2D.prototype, 'clearRect']]) {
          const original = proto[method];
          proto[method] = function(...args) { const result = original.apply(this, args); dirty = true; return result; };
        }
        window.probe = {frames:0};
        window.pendingFrames = 0; // field frames requested and not yet run
        window.rafDelay = 0;
        const raf = window.requestAnimationFrame;
        const caf = window.cancelAnimationFrame;
        window.rawRaf = raf.bind(window);
        // Each request gets its own nonzero handle, also while it waits for rafDelay: the field
        // takes 0 for "no frame scheduled" and would start a second loop.
        let lastHandle = 0;
        const requested = new Map(); // handle -> { timer } while delayed, then { frame }
        window.cancelAnimationFrame = handle => {
          const r = requested.get(handle);
          if (!r) return;
          requested.delete(handle);
          pendingFrames--;
          if (r.timer !== undefined) clearTimeout(r.timer);
          if (r.frame !== undefined) caf.call(window, r.frame);
        };
        window.requestAnimationFrame = callback => {
          pendingFrames++;
          const handle = ++lastHandle;
          const r = {};
          requested.set(handle, r);
          const request = () => { r.timer = undefined; r.frame = raf.call(window, time => {
          requested.delete(handle);
          pendingFrames--;
          callback(time);
          if (!dirty || !window.field) return;
          dirty = false;
          const canvas = field.canvas, w = canvas.width, height = canvas.height;
          const gl = field.usesWebGL ? canvas.getContext('webgl') : null;
          let pixels;
          if (gl) {
            pixels = new Uint8Array(w * height * 4);
            gl.readPixels(0, 0, w, height, gl.RGBA, gl.UNSIGNED_BYTE, pixels);
          } else pixels = canvas.getContext('2d').getImageData(0, 0, w, height).data;
          let fingerprint = 0, alpha = 0, lit = 0;
          for (let y = 4; y < height; y += 8) for (let x = 4; x < w; x += 8) {
            const a = pixels[((gl ? height - y - 1 : y) * w + x) * 4 + 3];
            fingerprint = (Math.imul(fingerprint, 31) + a) >>> 0;
            alpha += a;
            if (a > 10) lit++;
          }
          probe = {webgl:!!gl, frames:probe.frames + 1, fingerprint, alpha, lit};
          }); };
          if (rafDelay) r.timer = setTimeout(request, rafDelay); else request();
          return handle;
        };
      })()`);
      await h.eval(sessionId, bundle);
      await h.eval(sessionId, `field.setSurface(false); field.setVisible(true)`);
      const read = () => h.eval<Probe>(sessionId, 'probe');
      const until = async (cond: () => Promise<boolean>, what: string) => {
        for (let i = 0; i < 200; i++) {
          if (await cond()) return;
          await sleep(50);
        }
        assert.fail(`timed out waiting: ${what}`);
      };
      // Settled: no field frame is queued and nothing was drawn across two animation frames.
      // A frame that is merely late is therefore waited for, while a loop that never stops
      // (frames keep changing) still times out.
      const settled = async () => {
        await until(
          () => h.eval<boolean>(sessionId, `new Promise(resolve => {
            const before = probe.frames;
            rawRaf(() => rawRaf(() => resolve(pendingFrames === 0 && probe.frames === before)));
          })`),
          'the field to stop drawing',
        );
      };
      // Software WebGL can need seconds for its first frames, and the dots fade in over the
      // first ones: wait (bounded) until they are visible instead of reading at a fixed time.
      await until(() => read().then((p) => p.lit > 100), 'dots appear before the first pointer action');
      const first = await read();
      assert.equal(first.webgl, renderer === 'webgl', 'the requested rendering path is available');
      assert.ok(first.lit > 100, 'dots appear before the first pointer action');
      await h.screenshot(sessionId, join(OUT, `${renderer}-wave-a.png`));
      await sleep(450);
      const moving = await read();
      assert.ok(moving.frames > first.frames + 3);
      assert.notEqual(moving.fingerprint, first.fingerprint, 'the actual dot pixels change');
      await h.screenshot(sessionId, join(OUT, `${renderer}-wave-b.png`));

      await h.eval(sessionId, `field.setTone('paused')`);
      await settled();
      const paused = await read();
      await sleep(200);
      assert.deepEqual(await read(), paused, 'Pause stops drawing and freezes the field');
      await h.eval(sessionId, `field.setTone('agent')`);
      await until(async () => (await read()).frames > paused.frames + 3, 'Resume restarts animation');

      if (late) await h.eval(sessionId, 'rafDelay = 1300');
      await h.browser.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'reduce' }] }, sessionId);
      await settled();
      if (late) await h.eval(sessionId, 'rafDelay = 0');
      const reduced = await read();
      assert.ok(reduced.lit > 0, 'reduced motion retains a static presence');
      await sleep(200);
      assert.deepEqual(await read(), reduced, 'reduced motion stops the animation');
      await h.browser.send('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-reduced-motion', value: 'no-preference' }] }, sessionId);
      await until(async () => (await read()).frames > reduced.frames + 3, 'changing motion preference wakes an idle field');

      // Light pages use neutral grey so the white field stays legible there.
      await h.eval(sessionId, `document.body.style.background='#f5f6fa'; document.body.style.color='#191b22'; document.querySelectorAll('.card').forEach(c => c.style.background='white'); field.setSurface(true); field.pointer(220, 180, 'mousePressed')`);
      await sleep(60);
      await h.screenshot(sessionId, join(OUT, `${renderer}-light-click.png`));
      await h.eval(sessionId, 'field.setVisible(false)');
      await settled();
      const hidden = await read();
      assert.equal(hidden.alpha, 0, 'human takeover clears every sampled dot');
      await sleep(200);
      assert.deepEqual(await read(), hidden, 'a hidden field consumes no animation frames');
    } finally {
      await h.browser.send('Target.closeTarget', { targetId });
    }
  });
}

test('the overlay fills the viewport across reserved scrollbar gutters', async () => {
  const a = await h.agent('codex-scrollbar-check');
  const s = await a.call('spaces_create', { name: 'Scrollbar coverage', url: `${SITE}/?gutter=1` });
  try {
    await a.call('browser_wait', { tabId: s.tabId, load: true });
    const session = await h.humanSession('gutter=1');
    await h.eval(session, `(() => {
      const style = document.createElement('style');
      style.textContent = 'html { scrollbar-gutter:stable; overflow:scroll; } ::-webkit-scrollbar { width:14px; height:14px; }';
      document.head.append(style);
      document.body.style.minWidth = (innerWidth + 100) + 'px';
      document.body.style.minHeight = (innerHeight + 100) + 'px';
    })()`);
    for (const size of [{ width: 1280, height: 860 }, { width: 960, height: 720 }]) {
      await h.browser.send('Emulation.setDeviceMetricsOverride', { ...size, deviceScaleFactor: 1, mobile: false }, session);
      await sleep(100);
      const viewport = await h.eval(session, '({width:innerWidth,height:innerHeight,clientWidth:document.documentElement.clientWidth})');
      assert.ok(viewport.clientWidth < viewport.width, 'fixture has a reserved scrollbar gutter');
      for (const cls of ['wrap', 'field', 'edge']) {
        const node = await h.overlayElement(session, n => {
          const i = (n.attributes || []).indexOf('class');
          return i >= 0 && n.attributes[i + 1].split(' ').includes(cls);
        });
        assert.ok(node, `${cls} exists`);
        const { model } = await h.browser.send('DOM.getBoxModel', { backendNodeId: node.backendNodeId }, session);
        assert.deepEqual(model.border, [0, 0, viewport.width, 0, viewport.width, viewport.height, 0, viewport.height], `${cls} reaches every viewport edge`);
      }
    }
    await a.call('browser_click', { tabId: s.tabId, target: '#btn', label: 'Verify input after resizing' });
    assert.equal(await h.eval(session, 'document.querySelector("#count").dataset.count'), '1');
  } finally {
    await a.call('spaces_close', { spaceId: s.spaceId });
  }
});

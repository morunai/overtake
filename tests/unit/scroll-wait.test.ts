import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import type { BrokerClient } from '../../mcp/broker-client.ts';
import { Engine } from '../../mcp/engine.ts';
import { OvertakeError } from '../../shared/protocol.ts';

/** A page behind a fake broker. idle: what the watcher answers each time it is asked (ms since
 *  the last scroll event, -1 for none seen); 'hang' never answers. moved: what it says scrolled. */
function rig(opts: { idle?: (asked: number) => number | 'hang'; moved?: unknown; watcher?: 'none' | 'user-in-control'; input?: 'fails' } = {}) {
  const log: string[] = [];
  let asked = 0;
  const client = Object.assign(new EventEmitter(), {
    async request(op: string, args: { method: string; params: { expression?: string; functionDeclaration?: string } }) {
      if (op === 'spaces.list') return { spaces: [{ spaceId: 1, tabs: [{ tabId: 2 }] }] };
      if (op === 'input.batch') {
        log.push('input');
        if (opts.input === 'fails') throw new OvertakeError('INPUT_BLOCKED', 'Chrome held the input back.');
        return {};
      }
      assert.equal(op, 'cdp');
      switch (args.method) {
        case 'Page.getFrameTree': return { frameTree: { frame: { id: 'top' } } };
        case 'Page.enable': case 'Page.setLifecycleEventsEnabled': case 'Runtime.enable': case 'Network.enable': case 'Log.enable': return {};
        case 'Page.getLayoutMetrics': return { cssVisualViewport: { clientWidth: 800, clientHeight: 600 } };
        case 'Runtime.releaseObject': log.push('release'); return {};
        case 'Runtime.evaluate':
          if (args.params.expression!.includes("addEventListener('scroll'")) {
            log.push('watch');
            if (opts.watcher === 'user-in-control') throw new OvertakeError('USER_IN_CONTROL', 'The human took over.');
            if (opts.watcher === 'none') throw new OvertakeError('CDP_ERROR', 'no context');
            return { result: { objectId: 'w' } };
          }
          log.push('position');
          return { result: { value: { x: 0, y: 300, maxY: 2000 } } };
        case 'Runtime.callFunctionOn': {
          if (args.params.functionDeclaration!.includes('this.stop()')) { log.push('stop'); return {}; }
          log.push('idle');
          const v = (opts.idle ?? (() => 100))(++asked);
          if (v === 'hang') return new Promise(() => {});
          return { result: { value: { idle: v, moved: v < 0 ? null : opts.moved ?? 'page' } } };
        }
        default: assert.fail(`Unexpected CDP method ${args.method}`);
      }
    },
  });
  return { engine: new Engine(client as unknown as BrokerClient), log };
}
const timed = async <T>(p: Promise<T>) => { const t0 = performance.now(); const value = await p; return { value, ms: performance.now() - t0 }; };

test('scroll returns as soon as the page has been still for 60 ms', async () => {
  const { engine, log } = rig({ idle: (n) => (n < 3 ? 10 : 70) });
  const r = await timed(engine.scroll(2, { dy: 300 }));
  assert.equal(r.value.scroll?.y, 300);
  assert.equal(r.value.moved, 'page');
  assert.ok(r.ms < 200, `took ${Math.round(r.ms)} ms`);
  assert.equal(log.filter((x) => x === 'idle').length, 3, 'asked until it was still');
  assert.ok(log.indexOf('watch') < log.indexOf('input'), 'the watcher is there before the wheel input');
  assert.ok(log.includes('stop') && log.includes('release'), 'the watcher is removed');
});

test('scroll waits the full 250 ms when the top document saw no scroll event', async () => {
  // The wheel scrolled inside an iframe, or nothing could scroll: as before the change.
  const { engine } = rig({ idle: () => -1 });
  const r = await timed(engine.scroll(2, { dy: 300 }));
  assert.match(String(r.value.moved), /^nothing seen/);
  assert.ok(r.ms >= 240 && r.ms < 450, `took ${Math.round(r.ms)} ms`);
});

test('scroll keeps to 250 ms when the page does not answer', async () => {
  const { engine, log } = rig({ idle: () => 'hang' });
  const r = await timed(engine.scroll(2, { dy: 300 }));
  assert.ok(r.ms >= 240 && r.ms < 450, `took ${Math.round(r.ms)} ms`);
  assert.ok(!('moved' in r.value), 'and says nothing about what scrolled');
  assert.ok(log.includes('stop') && log.includes('release'));
});

test('an answer from before the page stopped answering is not reported', async () => {
  const { engine } = rig({ idle: (n) => (n === 1 ? -1 : 'hang') });
  const r = await timed(engine.scroll(2, { dy: 300 }));
  assert.ok(r.ms < 450, `took ${Math.round(r.ms)} ms`);
  assert.ok(!('moved' in r.value));
});

test('the element that scrolled is reported with its position, from the same answer', async () => {
  const moved = { element: 'main#list', x: 0, y: 600, maxY: 3400 };
  const { engine, log } = rig({ moved });
  assert.deepEqual((await engine.scroll(2, { dy: 600 })).moved, moved);
  assert.deepEqual(log.filter((x) => x === 'position' || x === 'idle'), ['idle', 'position'], 'no further question to the page');
});

test('scroll still works, with the old fixed wait, when the watcher cannot be installed', async () => {
  const { engine, log } = rig({ watcher: 'none' });
  const r = await timed(engine.scroll(2, { dy: 300 }));
  assert.equal(r.value.scroll?.y, 300);
  assert.ok(r.ms >= 240, `took ${Math.round(r.ms)} ms`);
  assert.ok(!log.includes('idle'));
});

test('a take-over while the watcher is installed stops the scroll before any input', async () => {
  const { engine, log } = rig({ watcher: 'user-in-control' });
  await assert.rejects(engine.scroll(2, { dy: 300 }), (e: OvertakeError) => e.code === 'USER_IN_CONTROL');
  assert.ok(!log.includes('input'), 'no wheel input was sent');
});

test('the watcher is removed when the wheel input fails', async () => {
  const { engine, log } = rig({ input: 'fails' });
  await assert.rejects(engine.scroll(2, { dy: 300 }), (e: OvertakeError) => e.code === 'INPUT_BLOCKED');
  assert.ok(log.includes('stop') && log.includes('release'));
  assert.ok(!log.includes('idle'));
});

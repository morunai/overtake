// Recordings: screencast frames and a timeline of the agent's actions and report steps,
// exported as a player page (and as MP4 when ffmpeg is installed).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { Harness, SITE, type Agent } from './harness.ts';
import { findExecutable } from '../../mcp/recorder.ts';

const h = new Harness();
let A: Agent;
let tabId: number;

before(async () => {
  await h.start();
  A = await h.agent('claude-code-record');
  ({ tabId } = await A.call('spaces_create', { name: 'Record', url: `${SITE}/shop` }));
  await A.call('browser_wait', { tabId, selector: '#add' });
});
after(() => h.stop());

test('a clean recording keeps frames, actions and report steps, and exports a player', async () => {
  await A.call('browser_report', { tabId, action: 'start', title: 'Add to cart' });
  const started = await A.call('browser_record', { tabId, action: 'start', live: false });
  assert.match(started.recording, /^\d{8}-\d{6}-[a-z0-9]{4}$/);
  const again = await A.callRaw('browser_record', { tabId, action: 'start' });
  assert.ok(again.isError && /already being recorded/.test(again.content[0].text), 'one recording per tab');

  await A.call('browser_report', { tabId, action: 'step', step: 'Add the lamp to the cart' });
  await A.call('browser_click', { tabId, target: '#add', waitForText: 'Cart: 1' }).catch(() => A.call('browser_wait', { tabId, selector: '#add' }));
  await A.call('browser_report', { tabId, action: 'step', step: 'Type a quantity' });
  await A.call('browser_type', { tabId, target: 'input[name=qty]', text: '3', clear: true });
  const status = await A.call('browser_record', { tabId, action: 'status' });
  assert.equal(status.recording, started.recording);

  const stopped = await A.call('browser_record', { tabId, action: 'stop' });
  assert.equal(stopped.recording, started.recording);
  assert.ok(stopped.frames > 0, `frames: ${JSON.stringify(stopped)}`);
  assert.equal(stopped.steps, 2);
  const tl = JSON.parse(readFileSync(join(stopped.dir, 'timeline.json'), 'utf8'));
  assert.equal(tl.live, false);
  const click = tl.actions.find((a: { kind: string }) => a.kind === 'click');
  assert.ok(click?.point && click.says === 'Click the "Add to cart" button', JSON.stringify(tl.actions));
  assert.ok(tl.steps[0].requests.some((q: { request: string }) => q.request.startsWith('POST /shop/cart/add')), JSON.stringify(tl.steps[0]));
  for (const f of tl.frames) assert.ok(existsSync(join(stopped.dir, f.file)), f.file);

  const html = await A.call('browser_record', { action: 'export', recording: stopped.recording });
  assert.equal(html.selfContained, true);
  const page = readFileSync(html.file, 'utf8');
  assert.match(page, /data:image\/jpeg;base64,/);
  assert.doesNotMatch(page, /\/\*__OVERTAKE_DATA__\*\/null/, 'data filled in');

  const stoppedTwice = await A.callRaw('browser_record', { tabId, action: 'stop' });
  assert.ok(stoppedTwice.isError, 'nothing to stop');
});

test('a live recording and an MP4 export (when ffmpeg is installed)', async (t) => {
  const r = await A.call('browser_record', { tabId, action: 'start' });
  assert.equal(r.live, true);
  await A.call('browser_navigate', { tabId, url: `${SITE}/shop`, waitFor: '#add' });
  await A.call('browser_hover', { tabId, target: '#add' });
  const stopped = await A.call('browser_record', { tabId, action: 'stop' });
  assert.ok(stopped.frames > 0);
  if (!findExecutable('ffmpeg', 'OVERTAKE_FFMPEG')) {
    t.skip('ffmpeg is not installed');
    return;
  }
  const mp4 = await A.call('browser_record', { action: 'export', recording: stopped.recording, format: 'mp4' });
  assert.ok(statSync(mp4.file).size > 1000, JSON.stringify(mp4));
  assert.ok(mp4.frames > 0);
});

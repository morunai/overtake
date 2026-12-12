// Throwaway: how long does a frame take to acknowledge, around the first focus of a text field?
import { test } from 'node:test';
import { Harness, SITE, sleep } from './harness.ts';
test('ack latency', { timeout: 3600_000 }, async () => {
  const N = Number(process.env.ACK_N ?? 3);
  for (let i = 0; i < N; i++) {
    const h = new Harness();
    try {
      await h.start();
      const A = await h.agent('ack');
      const { targetInfos } = await h.browser.send<any>('Target.getTargets');
      const w = targetInfos.find((t: any) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
      const { sessionId: sw } = await h.browser.send<any>('Target.attachToTarget', { targetId: w.targetId, flatten: true });
      await h.eval(sw, `(() => { globalThis.lat = []; const t0 = Date.now();
        const sm = chrome.tabs.sendMessage;
        chrome.tabs.sendMessage = (...a) => { const c = { at: Date.now() - t0, m: 'msg ' + a[1]?.type?.slice(9) }; if (!/cursor|state|busy/.test(c.m)) lat.push(c);
          const p = sm.apply(chrome.tabs, a); p.then((r) => { c.ms = Date.now() - t0 - c.at; c.r = typeof r === 'string' ? r : typeof r; }, (e) => { c.ms = Date.now() - t0 - c.at; c.err = String(e.message); }); return p; };
        const sc = chrome.debugger.sendCommand;
        chrome.debugger.sendCommand = (...a) => { const c = { at: Date.now() - t0, m: a[1], t: a[2]?.type ?? a[2]?.ignore }; if (a[1].startsWith('Input.')) lat.push(c);
          const p = sc.apply(chrome.debugger, a); p.then(() => { c.ms = Date.now() - t0 - c.at; }, (e) => { c.err = String(e.message); }); return p; };
        // The worker's own clock: a gap here means the worker itself did not run.
        globalThis.gaps = []; let last = Date.now(); setInterval(() => { const n = Date.now(); if (n - last > 60) gaps.push([last - t0, n - last]); last = n; }, 10);
      })()`);
      const s = await A.call('spaces_create', { name: 'ack' });
      await A.call('browser_navigate', { tabId: s.tabId, url: `${SITE}/` });
      const human = await h.humanSession(`${SITE}/`);
      await h.eval(human, `(() => { window.gaps = []; let last = Date.now(); setInterval(() => { const n = Date.now(); if (n - last > 60) gaps.push([n - last, document.activeElement.id]); last = n; }, 10); })()`);
      for (const target of process.env.ACK_ORDER === 'btn' ? ['#btn', '#name', '#name'] : ['#name', '#btn', '#name']) {
        await h.eval(sw, 'lat.length = 0; gaps.length = 0');
        const r = await A.call('browser_click', { tabId: s.tabId, target }).then(() => 'ok', (e: Error) => 'ERROR ' + e.message);
        await sleep(1200);
        const lat = await h.eval<any[]>(sw, 'lat');
        const slow = lat.filter((c) => !(c.ms < 60));
        console.log(`run ${i} ${target} ${r} max=${Math.max(...lat.map((c) => c.ms ?? 9999))}ms slow=${JSON.stringify(slow)} workerGaps=${JSON.stringify(await h.eval(sw, 'gaps'))} pageGaps=${JSON.stringify(await h.eval(human, 'gaps.splice(0)'))}`);
        if (r !== 'ok' || process.env.ALL) console.log(lat.map((c) => '   ' + JSON.stringify(c)).join('\n'));
      }
    } catch (e) { console.log(`run ${i} threw ${(e as Error).message}`); } finally { await h.stop(); }
  }
});

// Throwaway: where do keystrokes go when the burst test loses them?
import { test, before, after } from 'node:test';
import { Harness, SITE, sleep, type Agent } from './harness.ts';
const h = new Harness();
let A: Agent; let sw: string;
const BUDGET = Number(process.env.REPRO_MS ?? 60_000);
const MAX = Number(process.env.REPRO_MAX ?? 100_000);
before(async () => { await h.start(); });
after(async () => { await h.stop(); });
const REC = `(() => {
  if (window !== window.top) return;
  const log = window.__log = []; const n = window.__n = {};
  const d = (n) => n ? (n.id ? '#' + n.id : n.nodeName || 'window') : 'null';
  log.push({ at: Date.now(), t: 'document', vis: document.visibilityState });
  document.addEventListener('visibilitychange', () => log.push({ at: Date.now(), t: 'vis', vis: document.visibilityState }), true);
  window.addEventListener('load', () => log.push({ at: Date.now(), t: 'load' }));
  new PerformanceObserver((l) => { for (const e of l.getEntries()) log.push({ at: Math.round(performance.timeOrigin + e.startTime), t: e.name }); }).observe({ type: 'paint', buffered: true });
  for (const t of ['focusin','focusout','pointerdown','pointerup','pointermove','mousedown','mouseup','click','keydown','input','blur','focus'])
    window.addEventListener(t, (e) => { const k = t + '>' + d(e.target); n[k] = (n[k] || 0) + 1;
      if (log.length < 600) log.push({ at: Date.now(), t, to: d(e.target), x: e.clientX, b: e.buttons, a: d(document.activeElement), hf: document.hasFocus() }); }, true);
})()`;
test('repro', { timeout: BUDGET + 120_000 }, async () => {
  A = await h.agent('agent-alpha');
  const { targetInfos } = await h.browser.send<any>('Target.getTargets');
  const w = targetInfos.find((t: any) => t.type === 'service_worker' && t.url.startsWith(`chrome-extension://${h.extensionId}/`));
  ({ sessionId: sw } = await h.browser.send<any>('Target.attachToTarget', { targetId: w.targetId, flatten: true }));
  const s = await A.call('spaces_create', { name: 'repro' });
  await A.call('browser_navigate', { tabId: s.tabId, url: `${SITE}/?start` });
  const human = await h.humanSession('?start');
  await h.browser.send('Page.enable', {}, human);
  await h.browser.send('Page.addScriptToEvaluateOnNewDocument', { source: REC }, human);
  await h.eval(sw, `(() => { const send = chrome.debugger.sendCommand; globalThis.cmds = [];
    chrome.debugger.sendCommand = async (...a) => { if (!a[1].startsWith('Input.')) return send.apply(chrome.debugger, a);
      const c = { at: Date.now(), m: a[1].slice(6), t: a[2].type ?? a[2].ignore, x: a[2].x }; cmds.push(c);
      try { const r = await send.apply(chrome.debugger, a); c.ms = Date.now() - c.at; return r; } catch (e) { c.err = String(e.message ?? e); throw e; } }; })()`);
  const stat: Record<string, number> = {}; const end = Date.now() + BUDGET;
  const modes = (process.env.REPRO_MODES ?? 'tabs+human,human,plain').split(',');
  let i = 0;
  for (; i < MAX && Date.now() < end; i++) {
    const mode = modes[i % modes.length];
    const text = 'x'.repeat(i % 6 < 3 ? 12 : 60);
    if (mode.includes('tabs')) {
      const t = await A.call('browser_tabs', { action: 'new', spaceId: s.spaceId, url: `${SITE}/?closing=${i}` });
      await A.call('browser_wait', { tabId: t.tabId, load: true });
      const { targetInfos: ti } = await h.browser.send<any>('Target.getTargets');
      await h.browser.send('Target.closeTarget', { targetId: ti.find((x: any) => x.url.includes(`closing=${i}`)).targetId });
    }
    await h.eval(sw, 'cmds.length = 0');
    await A.call('browser_navigate', { tabId: s.tabId, url: `${SITE}/?burst=${i}` });
    const t0 = Date.now(); let stop = !mode.includes('human'); let n = 0;
    const spam = (async () => {
      if (stop) return;
      const box = await h.eval<{ x: number; y: number }>(human, `(() => { const r = document.getElementById('btn').getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
      while (!stop && n < 12_000) { await h.humanClick(human, box.x, box.y); n++; }
    })();
    let res: any; let err: any;
    try { res = await A.call('browser_type', { tabId: s.tabId, target: '#name', text, slowly: true }); } catch (e) { err = e; } finally { stop = true; }
    await spam;
    const st = await h.eval<any>(human, `({ len: document.getElementById('name').value.length, c: document.getElementById('count').dataset.count, a: document.activeElement.id || document.activeElement.nodeName, n: window.__n })`);
    const kind = err ? 'ERROR' : st.c !== '0' ? 'LANDED' : st.len !== text.length ? 'LOST' : !st.n['mousedown>#name'] ? 'NO_MOUSEDOWN' : !st.n['click>#name'] ? 'NO_CLICK' : 'ok';
    stat[`${mode} ${kind}`] = (stat[`${mode} ${kind}`] ?? 0) + 1;
    if (kind === 'LOST' || kind === 'ERROR' || kind === 'LANDED') {
      console.log(`BAD ${i} ${mode} ${kind}: ${Date.now() - t0}ms clicks=${n} landed=${st.c} len=${st.len}/${text.length} active=${st.a} value=${res ? JSON.stringify(res.value) : err?.message} seen=${JSON.stringify(st.n)}`);
      const log = await h.eval<any[]>(human, 'window.__log'); const cmds = await h.eval<any[]>(sw, 'cmds');
      const all = [...log.map((e) => ({ ...e, src: 'page' })), ...cmds.map((c) => ({ ...c, src: 'cmd ' }))].sort((a, b) => a.at - b.at);
      console.log(all.slice(0, 110).map((e: any) => `   ${e.at - t0} ${e.src} ${JSON.stringify({ ...e, at: undefined, src: undefined })}`).join('\n'));
    }
    if (i % 50 === 49) console.log(`after ${i + 1}: ${JSON.stringify(stat)}`);
  }
  console.log(`DONE ${i} ${JSON.stringify(stat)}`);
});

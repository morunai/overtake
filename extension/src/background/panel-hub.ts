// Side panel data: per-tab network and console logs taken from the CDP events the service
// worker already receives for agent tabs, the repro report the agent's server pushes, and the
// recording state. Credentials are masked before anything reaches the panel.

import { isSensitiveName, redactBody, redactHeaders, redactUrl } from '../../../mcp/redact.ts';
import type { ConsoleRow, NetDetail, NetRow, PanelReport, PanelRequest, PanelState, RecordingInfo } from '../panel/types.ts';
import type { SpaceSummary } from '../../../shared/protocol.ts';

const MAX_NET = 400;
const MAX_CONSOLE = 400;
const BODY_LIMIT = 20_000;

interface TabLog {
  net: Map<string, NetRow & { requestHeaders?: Record<string, unknown>; responseHeaders?: Record<string, unknown>; postData?: string; sessionId?: string }>;
  console: ConsoleRow[];
  report: PanelReport | null;
  last?: RecordingInfo['last'];
}

export interface HubEnv {
  /** The Space of a tab, as the panel shows it; null outside Spaces. */
  space(tabId: number): (SpaceSummary & { recording?: 'live' | 'clean' | null; recordingAt?: number }) | null;
  /** Tell the Space owner's server about a panel button (save the report, stop recording). */
  toAgent(tabId: number, action: 'save-report' | 'stop-recording'): boolean;
  agentConnected(tabId: number): boolean;
  /** Raw CDP for response bodies, when the tab is attached. */
  send<T>(tabId: number, method: string, params: Record<string, unknown>, sessionId?: string): Promise<T>;
}

let seq = 0;

const preview = (a: { type?: string; value?: unknown; description?: string; unserializableValue?: string; preview?: { properties?: { name: string; value?: string }[]; subtype?: string } }): string => {
  if (a.value !== undefined) return redactBody(typeof a.value === 'string' ? a.value : JSON.stringify(a.value)) ?? '';
  if (a.unserializableValue) return a.unserializableValue;
  if (a.preview?.properties && a.type === 'object') {
    const arr = a.preview.subtype === 'array';
    const inner = a.preview.properties.slice(0, 8).map((p) => (arr ? p.value : `${p.name}: ${isSensitiveName(p.name) ? '[redacted]' : p.value}`)).join(', ');
    return arr ? `[${inner}]` : `{${inner}}`;
  }
  return a.description ?? String(a.type ?? '');
};

export class PanelHub {
  #tabs = new Map<number, TabLog>();
  #ports = new Map<chrome.runtime.Port, { windowId: number; tabId: number | null }>();
  #timers = new Map<chrome.runtime.Port, ReturnType<typeof setTimeout>>();
  readonly #env: HubEnv;

  constructor(env: HubEnv) {
    this.#env = env;
  }

  #log(tabId: number): TabLog {
    let l = this.#tabs.get(tabId);
    if (!l) this.#tabs.set(tabId, (l = { net: new Map(), console: [], report: null }));
    return l;
  }

  // -------------------------------------------------------------------------
  // Capture (every CDP event of agent tabs passes here)

  onCdp(tabId: number, sessionId: string | undefined, method: string, p: Record<string, any>) {
    if (!/^(Network\.(requestWillBeSent|responseReceived|loadingFinished|loadingFailed|requestServedFromCache)|Runtime\.(consoleAPICalled|exceptionThrown)|Log\.entryAdded)$/.test(method)) return;
    const l = this.#log(tabId);
    switch (method) {
      case 'Network.requestWillBeSent': {
        const prev = l.net.get(p.requestId);
        if (prev && p.redirectResponse) {
          // A redirect reuses the id: keep the hop as its own row.
          let n = 1;
          while (l.net.has(`${p.requestId}.r${n}`)) n++;
          l.net.delete(p.requestId);
          l.net.set(`${p.requestId}.r${n}`, { ...prev, id: `${p.requestId}.r${n}`, status: p.redirectResponse.status, statusText: p.redirectResponse.statusText, redirectedTo: redactUrl(p.request.url), responseHeaders: redactHeaders(p.redirectResponse.headers) as Record<string, unknown>, ms: Math.max(0, Date.now() - prev.startedAt) });
        }
        if (/^data:/.test(p.request.url)) return;
        l.net.set(p.requestId, {
          id: p.requestId, method: p.request.method, url: redactUrl(p.request.url), type: p.type, startedAt: Date.now(), sessionId,
          requestHeaders: redactHeaders(p.request.headers) as Record<string, unknown>,
          postData: typeof p.request.postData === 'string' ? redactBody(p.request.postData, p.request.headers?.['Content-Type'] ?? p.request.headers?.['content-type'])?.slice(0, BODY_LIMIT) : undefined,
          ...(sessionId ? { frame: sessionId } : {}),
        });
        while (l.net.size > MAX_NET) l.net.delete(l.net.keys().next().value!);
        break;
      }
      case 'Network.responseReceived': {
        const e = l.net.get(p.requestId);
        if (!e) return;
        Object.assign(e, { status: p.response.status, statusText: p.response.statusText, mime: p.response.mimeType, fromCache: !!(p.response.fromDiskCache || p.response.fromServiceWorker || p.response.fromPrefetchCache) || e.fromCache, type: p.type ?? e.type, responseHeaders: redactHeaders(p.response.headers) as Record<string, unknown> });
        break;
      }
      case 'Network.requestServedFromCache': {
        const e = l.net.get(p.requestId);
        if (e) e.fromCache = true;
        break;
      }
      case 'Network.loadingFinished': {
        const e = l.net.get(p.requestId);
        if (e) Object.assign(e, { ms: Date.now() - e.startedAt, size: p.encodedDataLength });
        break;
      }
      case 'Network.loadingFailed': {
        const e = l.net.get(p.requestId);
        if (e) Object.assign(e, { ms: Date.now() - e.startedAt, failed: p.blockedReason ? `blocked: ${p.blockedReason}` : p.canceled ? 'canceled' : p.errorText });
        break;
      }
      case 'Runtime.consoleAPICalled': {
        const level = p.type === 'warning' ? 'warn' : p.type === 'error' || p.type === 'assert' ? 'error' : p.type === 'debug' ? 'debug' : p.type === 'info' ? 'info' : 'log';
        const top = p.stackTrace?.callFrames?.[0];
        this.#console(l, { level, kind: 'console', text: (p.args ?? []).map(preview).join(' ').slice(0, 4000), source: top ? `${redactUrl(top.url)}:${top.lineNumber + 1}` : undefined });
        break;
      }
      case 'Runtime.exceptionThrown': {
        const d = p.exceptionDetails ?? {};
        this.#console(l, { level: 'error', kind: 'exception', text: String(d.exception?.description ?? d.text ?? 'Uncaught exception').slice(0, 4000), source: d.url ? `${redactUrl(d.url)}:${(d.lineNumber ?? 0) + 1}` : undefined });
        break;
      }
      case 'Log.entryAdded': {
        const e = p.entry ?? {};
        const level = e.level === 'warning' ? 'warn' : e.level === 'error' ? 'error' : e.level === 'verbose' ? 'debug' : 'info';
        this.#console(l, { level, kind: 'browser', text: String(e.text ?? '').slice(0, 4000), source: e.url ? `${redactUrl(e.url)}${e.lineNumber !== undefined ? `:${e.lineNumber + 1}` : ''}` : undefined });
        break;
      }
    }
    this.changed(tabId);
  }

  #console(l: TabLog, r: Omit<ConsoleRow, 'seq' | 'at'>) {
    l.console.push({ seq: ++seq, at: Date.now(), ...r });
    if (l.console.length > MAX_CONSOLE) l.console.splice(0, l.console.length - MAX_CONSOLE);
  }

  /** From the agent's server: the report and recording of a tab. */
  setData(tabId: number, d: { report?: unknown; recording?: unknown }) {
    const l = this.#log(tabId);
    if (d.report !== undefined) l.report = (d.report as PanelReport | null) ?? null;
    if (d.recording && typeof d.recording === 'object') l.last = { ...(l.last ?? {}), ...(d.recording as RecordingInfo['last']) };
    this.changed(tabId);
  }

  forget(tabId: number) {
    this.#tabs.delete(tabId);
  }

  // -------------------------------------------------------------------------
  // Panels

  connect(port: chrome.runtime.Port, activeTab: (windowId: number) => Promise<number | null>) {
    this.#ports.set(port, { windowId: -1, tabId: null });
    port.onMessage.addListener((m: PanelRequest) => void this.#onRequest(port, m, activeTab));
    port.onDisconnect.addListener(() => {
      this.#ports.delete(port);
      const t = this.#timers.get(port);
      if (t) clearTimeout(t);
      this.#timers.delete(port);
    });
  }

  async #onRequest(port: chrome.runtime.Port, m: PanelRequest, activeTab: (windowId: number) => Promise<number | null>) {
    const w = this.#ports.get(port);
    if (!w || !m || typeof m.type !== 'string') return;
    const reply = (v: unknown) => {
      try {
        port.postMessage(v);
      } catch {
        /* panel closed */
      }
    };
    switch (m.type) {
      case 'watch':
        w.windowId = m.windowId;
        w.tabId = await activeTab(m.windowId);
        this.#send(port);
        return;
      case 'detail':
        reply({ type: 'panel:detail', tabId: m.tabId, id: m.id, detail: await this.#detail(m.tabId, m.id, !!m.body) });
        return;
      case 'clear': {
        const l = this.#tabs.get(m.tabId);
        if (l && m.what === 'net') l.net.clear();
        if (l && m.what === 'console') l.console = [];
        this.changed(m.tabId);
        return;
      }
      case 'save-report':
      case 'stop-recording':
        reply({ type: 'panel:ack', action: m.type, ok: this.#env.toAgent(m.tabId, m.type) });
        return;
    }
  }

  async #detail(tabId: number, id: string, body: boolean): Promise<NetDetail | null> {
    const e = this.#tabs.get(tabId)?.net.get(id);
    if (!e) return null;
    const d: NetDetail = { id, url: e.url, method: e.method, status: e.status, statusText: e.statusText, requestHeaders: e.requestHeaders, responseHeaders: e.responseHeaders, postData: e.postData };
    if (body) {
      if (/\.r\d+$/.test(id)) d.bodyNote = 'A redirect has no body.';
      else {
        try {
          const r = await this.#env.send<{ body: string; base64Encoded: boolean }>(tabId, 'Network.getResponseBody', { requestId: id }, e.sessionId);
          if (r.base64Encoded) d.bodyNote = `Binary body (${e.mime ?? 'unknown type'})`;
          else {
            const ct = String(Object.entries(e.responseHeaders ?? {}).find(([k]) => k.toLowerCase() === 'content-type')?.[1] ?? e.mime ?? '');
            let b = redactBody(r.body, ct) ?? '';
            if (/json/i.test(ct)) {
              try {
                b = JSON.stringify(JSON.parse(b), null, 2);
              } catch {
                /* keep */
              }
            }
            d.responseBody = b.length > BODY_LIMIT ? `${b.slice(0, BODY_LIMIT)}\n... (${b.length - BODY_LIMIT} more characters)` : b;
          }
        } catch {
          d.bodyNote = 'The body is no longer available (the page navigated or Chrome dropped it).';
        }
      }
    }
    return d;
  }

  /** A tab's data changed: update the panels that show it (throttled). */
  changed(tabId?: number) {
    for (const [port, w] of this.#ports) {
      if (tabId !== undefined && w.tabId !== tabId) continue;
      if (this.#timers.has(port)) continue;
      this.#timers.set(port, setTimeout(() => {
        this.#timers.delete(port);
        this.#send(port);
      }, 150));
    }
  }

  /** The active tab of a window changed. */
  async retarget(windowId: number, activeTab: (windowId: number) => Promise<number | null>) {
    for (const [port, w] of this.#ports) {
      if (w.windowId !== windowId) continue;
      w.tabId = await activeTab(windowId);
      this.#send(port);
    }
  }

  #send(port: chrome.runtime.Port) {
    const w = this.#ports.get(port);
    if (!w) return;
    const tabId = w.tabId;
    const space = tabId !== null ? this.#env.space(tabId) : null;
    const l = tabId !== null ? this.#tabs.get(tabId) : undefined;
    const msg: PanelState = {
      type: 'panel:state', tabId, windowId: w.windowId, space,
      report: l?.report ?? null,
      recording: { mode: space?.recording ?? null, startedAt: space?.recordingAt, last: l?.last },
      net: l ? [...l.net.values()].map(({ requestHeaders: _a, responseHeaders: _b, postData: _c, sessionId: _d, ...row }) => row) : [],
      console: l?.console ?? [],
      agentConnected: tabId !== null && this.#env.agentConnected(tabId),
    };
    try {
      port.postMessage(msg);
    } catch {
      this.#ports.delete(port);
    }
  }
}

// Real-browser E2E harness.
//  * Launches E2E_BROWSER (default chrome) with a throwaway profile (the user's
//    profile is never touched) and loads the unpacked extension via CDP
//    Extensions.loadUnpacked (branded Chrome ignores --load-extension).
//  * Installs the native host into that profile only; the browser launches the real broker.
//    Brave ignores --user-data-dir for native hosts, so it gets a folder inside the profile
//    and an environment that points it there (userDataDirLaunch in scripts/platform.mjs).
//  * Agents connect through the real MCP server over stdio (what Claude Code does).
//  * "Human" actions are trusted CDP mouse events from the harness's own
//    connection: they behave like a person clicking the page or the dock.

import { spawn, execFileSync, type ChildProcess } from 'node:child_process';
import { mkdtempSync, readFileSync, existsSync, rmSync } from 'node:fs';
import type { Server } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { BrokerClient } from '../../mcp/broker-client.ts';
import { ErrorCode, OvertakeError } from '../../shared/protocol.ts';
import { startTestServer } from '../../test-site/server.mjs';
import { browserInfo, browserPath, userDataDirLaunch } from '../../scripts/platform.mjs';

const ROOT = join(import.meta.dirname, '..', '..');
export const E2E_BROWSER = process.env.E2E_BROWSER || 'chrome';
const BROWSER = browserInfo(E2E_BROWSER);
const EXECUTABLE = browserPath(E2E_BROWSER);

function requireBrowser() {
  if (!EXECUTABLE || !existsSync(EXECUTABLE)) {
    throw new Error(`${BROWSER.displayName} (E2E_BROWSER=${E2E_BROWSER}) was not found at ${EXECUTABLE ?? 'a supported location'}. Install it or set ${E2E_BROWSER.toUpperCase()}_PATH.`);
  }
  return EXECUTABLE;
}

/**
 * A TCP port from the environment, or the default. The e2e ports can be moved so that two copies
 * of the suite, or a developer's own server, do not clash:
 *   E2E_SITE_PORT  (8765) the test site on 127.0.0.1; its cross-site frames use localhost on it
 *   E2E_FILES_PORT (8766) files.test.ts's own copy of the test site
 *   E2E_ALT_PORT   (8767) iframes.test.ts's second origin on 127.0.0.1
 *   E2E_ALT2_PORT  (8768) iframes.test.ts's third origin on 127.0.0.1
 */
export function envPort(name: string, fallback: number): number {
  return envInt(name, fallback, 1, 65535);
}

/** A whole number from the environment, or the default; anything else out of [min, max] fails. */
export function envInt(name: string, fallback: number, min: number, max: number): number {
  const raw = process.env[name]?.trim();
  if (!raw) return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n) || n < min || n > max) throw new Error(`${name}=${raw} is not a whole number from ${min} to ${max}`);
  return n;
}

/** How long one DevTools request may wait for its answer. */
const CDP_TIMEOUT_MS = envInt('E2E_CDP_MS', 120_000, 1000, 3_600_000);

export const SITE_PORT = envPort('E2E_SITE_PORT', 8765);
export const SITE = `http://127.0.0.1:${SITE_PORT}`;
/** The test site under another host name: another site to the browser, same server. */
export const REMOTE_SITE = `http://localhost:${SITE_PORT}`;
/** A string as a literal inside a RegExp, for assertions on URLs that hold the configured port. */
export const reEscape = (s: string) => s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');

/**
 * Start a copy of the test site. Its pages point their cross-site frames at the main site
 * (localhost on SITE_PORT) whatever port this copy listens on. A port that is taken fails with
 * a message that names it and the variable that moves it.
 */
export async function startSite(port: number, envName: string): Promise<Server> {
  try {
    return (await startTestServer(port, { sitePort: SITE_PORT })) as Server;
  } catch (e) {
    // Something holds the port but does not answer as the test site, e.g. a developer's own
    // server, or a VM or container port forward that outlived its server (Lima forwards guest
    // ports to the host's 127.0.0.1).
    if ((e as NodeJS.ErrnoException).code === 'EADDRINUSE') {
      throw new Error(`port ${port} is taken by a process that is not the test site; free it or set ${envName} to a free port, and rerun (lsof -nP -iTCP:${port})`);
    }
    throw e;
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

export class Cdp {
  ws: WebSocket;
  #id = 0;
  /** Why and when the connection closed, for the errors of requests that needed it. */
  #closed = '';
  #pending = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void; timer: ReturnType<typeof setTimeout> }>();
  listeners = new Set<(m: any) => void>();
  constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (ev) => {
      const m = JSON.parse(String(ev.data));
      if (m.id && this.#pending.has(m.id)) {
        const p = this.#pending.get(m.id)!;
        this.#pending.delete(m.id);
        clearTimeout(p.timer);
        if (m.error) p.reject(new Error(`${m.error.message} ${m.error.data || ''}`));
        else p.resolve(m.result);
      } else for (const l of this.listeners) l(m);
    };
    // A request nobody can answer any more must fail, not wait for the job's timeout.
    ws.onclose = (ev) => {
      this.#closed = `code ${ev.code}${ev.reason ? `, ${ev.reason}` : ''}, at ${new Date().toISOString()}`;
      for (const [id, p] of this.#pending) (clearTimeout(p.timer), this.#pending.delete(id), p.reject(new Error(`the DevTools connection closed with a request unanswered (${this.#closed})`)));
    };
  }
  static async connect(url: string, timeoutMs = 10_000) {
    const ws = new WebSocket(url);
    try {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`no answer from ${url} within ${timeoutMs} ms`)), timeoutMs);
        ws.onopen = () => { clearTimeout(timer); resolve(); };
        ws.onerror = () => { clearTimeout(timer); reject(new Error(`could not connect to ${url}`)); };
      });
    } catch (e) {
      ws.close();
      throw e;
    }
    return new Cdp(ws);
  }
  /** `timeoutMs` bounds the answer (E2E_CDP_MS, 2 minutes by default: longer than any wait the
   *  suite makes in one request); the error names the method. */
  send<T = any>(method: string, params: Record<string, unknown> = {}, sessionId?: string, timeoutMs = CDP_TIMEOUT_MS): Promise<T> {
    // A closed socket drops what is sent on it without an error.
    if (this.ws.readyState !== WebSocket.OPEN) return Promise.reject(new Error(`${method} was not sent: the DevTools connection is closed (${this.#closed || 'closing'})`));
    const id = ++this.#id;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id);
        reject(new Error(`no answer to ${method} within ${timeoutMs} ms (set E2E_CDP_MS to wait longer)`));
      }, timeoutMs);
      this.#pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  }
  close() {
    this.ws.close();
  }
}

export interface Agent {
  name: string;
  client: Client;
  call: (tool: string, args?: Record<string, unknown>) => Promise<any>;
  callRaw: (tool: string, args?: Record<string, unknown>) => Promise<{ isError?: boolean; content: any[] }>;
  close: () => Promise<void>;
}

export class Harness {
  chrome!: ChildProcess;
  profile!: string;
  home!: string;
  browser!: Cdp;
  server!: { close: () => void };
  extensionId = readFileSync(join(ROOT, 'keys', 'extension-id.txt'), 'utf8').trim();
  agents: Agent[] = [];
  /** The window Chrome opened at launch; helper pages open there (see extensionPage). */
  homeWindowId: number | null = null;
  softwareWebGL: boolean;

  constructor({ softwareWebGL = false } = {}) {
    this.softwareWebGL = softwareWebGL;
  }

  async start({ headful = process.env.E2E_HEADFUL === '1' } = {}) {
    requireBrowser();
    // Reuse a test site that is already running (e.g. `npm run test-site`), if it serves these
    // pages with their cross-site frames on this port (an older copy leaves the placeholder).
    const running = await fetch(`${SITE}/api/data`, { signal: AbortSignal.timeout(3000) }).then((r) => r.ok, () => false);
    if (running) {
      const page = await fetch(`${SITE}/index.html`, { signal: AbortSignal.timeout(3000) }).then((r) => r.text(), () => '');
      if (!page.includes(`${REMOTE_SITE}/`)) {
        throw new Error(`the test site already running on port ${SITE_PORT} is an older copy or uses another port for its cross-site frames; stop it and rerun (lsof -nP -iTCP:${SITE_PORT})`);
      }
    }
    this.server = running ? { close: () => {} } : await startSite(SITE_PORT, 'E2E_SITE_PORT');
    this.profile = mkdtempSync(join(tmpdir(), 'overtake-chrome-'));
    this.home = mkdtempSync(join(tmpdir(), 'overtake-home-'));
    execFileSync(process.execPath, [join(ROOT, 'scripts', 'install.mjs'), '--browser', E2E_BROWSER, '--user-data-dir', this.profile, '--home', this.home, '--test-profile-without-keychain'], { stdio: 'pipe' });
    await this.launchChrome(headful);
    const sock = join(this.home, 'run', 'broker.sock');
    // The broker can accept clients before the worker is ready. Only the worker answers hello.
    const deadline = Date.now() + 10_000;
    while (!existsSync(sock) && Date.now() < deadline) await sleep(100);
    if (!existsSync(sock)) {
      throw new Error(`broker did not start (native messaging; the host for ${BROWSER.displayName} was registered in ${userDataDirLaunch(E2E_BROWSER, this.profile).hostDir})`);
    }
    const probe = new BrokerClient({ socketPath: sock, token: readFileSync(join(this.home, 'token'), 'utf8').trim() });
    try {
      while (Date.now() < deadline) {
        try {
          await probe.request('hello', {}, Math.max(1, deadline - Date.now()));
          return;
        } catch (err) {
          if (!(err instanceof OvertakeError && err.code === ErrorCode.EXTENSION_NOT_CONNECTED)) throw err;
          await sleep(100);
        }
      }
      throw new Error('Overtake extension did not answer hello during startup');
    } finally {
      probe.close();
    }
  }

  /** Relaunch only the throwaway Chrome, keeping its profile and MCP processes. */
  async launchChrome(headful = process.env.E2E_HEADFUL === '1') {
    const executable = requireBrowser();
    const portFile = join(this.profile, 'DevToolsActivePort');
    rmSync(portFile, { force: true });
    const args = [
      `--user-data-dir=${this.profile}`, '--remote-debugging-port=0', '--enable-unsafe-extension-debugging', '--no-first-run',
      '--no-default-browser-check', '--disable-search-engine-choice-screen', '--window-size=1280,860', '--force-device-scale-factor=1', 'about:blank',
    ];
    if (!headful) args.unshift('--headless=new');
    // Linux VMs and CI runners have no GPU, and Chrome no longer falls back to software WebGL
    // by itself. Tests that need WebGL allow the SwiftShader fallback in this throwaway browser.
    // Off by default: software WebGL for every Space's overlay would load the CPU.
    if (this.softwareWebGL && process.platform === 'linux') args.push('--enable-unsafe-swiftshader');
    // Extra flags for this throwaway Chrome, e.g. E2E_CHROME_FLAGS=--ozone-platform=wayland.
    args.push(...(process.env.E2E_CHROME_FLAGS ?? '').split(/\s+/).filter(Boolean));
    // Brave ignores --user-data-dir for native hosts: install.mjs put this profile's host where
    // this environment makes Brave look. Chrome needs nothing extra.
    const launch = userDataDirLaunch(E2E_BROWSER, this.profile);
    args.push(...launch.args);
    const chrome = spawn(executable, args, { stdio: 'ignore', env: { ...process.env, ...launch.env } });
    this.chrome = chrome;
    // Without a listener, a failed spawn (e.g. ENOENT) would crash the test process.
    chrome.on('error', () => {});
    try {
      this.browser = await connectDevTools(chrome, portFile);
      const { targetInfos } = await this.browser.send('Target.getTargets');
      const blank = targetInfos.find((t: any) => t.type === 'page' && t.url === 'about:blank');
      this.homeWindowId = blank ? (await this.browser.send<{ windowId: number }>('Browser.getWindowForTarget', { targetId: blank.targetId })).windowId : null;
      if (!targetInfos.some((t: any) => t.url === `chrome-extension://${this.extensionId}/background.js`)) {
        const r = await this.browser.send<{ id: string }>('Extensions.loadUnpacked', { path: join(ROOT, 'dist', 'extension') });
        if (r.id !== this.extensionId) throw new Error(`unexpected extension id ${r.id}`);
      }
    } catch (e) {
      // Leave no Chrome behind: the caller may never reach stop(), and a live profile keeps
      // its folder from being removed.
      this.browser?.close();
      await stopProcess(chrome);
      throw e;
    }
  }

  /** Close Chrome through DevTools and wait, within a bound, for it to exit. Browser.close can
   *  fail because Chrome went before it answered; its error is reported if Chrome is still
   *  running a moment later. */
  async quitChrome(timeoutMs = 20_000) {
    const chrome = this.chrome;
    const gone = () => chrome.exitCode !== null || chrome.signalCode !== null;
    const exited = new Promise<void>((resolve) => { if (gone()) resolve(); else chrome.once('exit', () => resolve()); });
    let closeError: Error | null = null;
    if (!gone()) await this.browser.send('Browser.close', {}, undefined, timeoutMs).catch((e: Error) => { closeError = e; });
    // After a failed Browser.close, only the moment Chrome takes to go.
    const bound = closeError ? Math.min(5000, timeoutMs) : timeoutMs;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const inTime = await Promise.race([exited.then(() => true), new Promise<boolean>((r) => { timer = setTimeout(() => r(gone()), bound); })]);
    clearTimeout(timer);
    if (!inTime) {
      const why = closeError ? `; Browser.close failed: ${(closeError as Error).message}` : '';
      throw new Error(`Chrome (pid ${chrome.pid}) did not exit within ${bound} ms of Browser.close${why}`);
    }
    this.browser.close();
    await sleep(300);
  }

  /** `script`: what the client starts, by default the MCP server of this checkout. */
  async agent(name: string, home = this.home, env: Record<string, string> = {}, script = join(ROOT, 'mcp', 'server.ts')): Promise<Agent> {
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [script],
      env: { ...(process.env as Record<string, string>), OVERTAKE_HOME: home, OVERTAKE_AGENT_NAME: name, OVERTAKE_TIMING: '1', ...env },
      stderr: 'inherit',
    });
    const client = new Client({ name: `e2e-${name}`, version: '1.0.0' });
    await client.connect(transport);
    const callRaw = async (tool: string, args: Record<string, unknown> = {}) => (await client.callTool({ name: tool, arguments: args })) as { isError?: boolean; content: any[] };
    const call = async (tool: string, args: Record<string, unknown> = {}) => {
      const r = await callRaw(tool, args);
      const txt = r.content.find((c) => c.type === 'text')?.text ?? '';
      if (r.isError) {
        const err = new Error(txt) as Error & { code: string };
        err.code = txt.split(':')[0];
        throw err;
      }
      try {
        return JSON.parse(txt);
      } catch {
        return txt;
      }
    };
    const a: Agent = { name, client, call, callRaw, close: () => client.close() };
    this.agents.push(a);
    return a;
  }

  /** Attach the harness ("human") to a page by URL substring; returns a flat session. */
  async humanSession(urlPart: string): Promise<string> {
    const { targetInfos } = await this.browser.send<{ targetInfos: { targetId: string; type: string; url: string }[] }>('Target.getTargets');
    const t = targetInfos.find((x) => x.type === 'page' && x.url.includes(urlPart));
    if (!t) throw new Error(`no page matching ${urlPart}`);
    const { sessionId } = await this.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: t.targetId, flatten: true });
    return sessionId;
  }

  async humanClick(sessionId: string, x: number, y: number) {
    for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
      await this.browser.send('Input.dispatchMouseEvent', { type, x, y, button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1 }, sessionId);
    }
  }

  /** A human native drop of plain text (drag events reach the page even while Chrome ignores input). */
  async humanDrop(sessionId: string, x: number, y: number, text: string, html?: string) {
    const items = [{ mimeType: 'text/plain', data: text }, ...(html ? [{ mimeType: 'text/html', data: html }] : [])];
    const data = { items, dragOperationsMask: 1 };
    for (const type of ['dragEnter', 'dragOver', 'drop']) await this.browser.send('Input.dispatchDragEvent', { type, x, y, data }, sessionId);
  }

  async eval<T = any>(sessionId: string, expression: string): Promise<T> {
    const r = await this.browser.send<{ result: { value: T } }>('Runtime.evaluate', { expression, returnByValue: true, awaitPromise: true }, sessionId);
    return r.result.value;
  }

  /** Locate an element inside the overlay's closed shadow root (DOM.getDocument pierce). */
  async overlayElement(sessionId: string, predicate: (n: any) => boolean): Promise<any | null> {
    const { root } = await this.browser.send<{ root: any }>('DOM.getDocument', { depth: -1, pierce: true }, sessionId);
    let found: any = null;
    const walk = (n: any, inOverlay: boolean) => {
      if (found) return;
      const here = inOverlay || n.localName === 'overtake-overlay';
      if (here && predicate(n)) found = n;
      for (const c of [...(n.children || []), ...(n.shadowRoots || [])]) walk(c, here);
    };
    walk(root, false);
    return found;
  }

  async overlayButton(sessionId: string, label: string) {
    const btn = await this.overlayElement(sessionId, (n) => n.localName === 'button' && (n.children || []).some((c: any) => c.nodeValue === label));
    if (!btn) return null;
    const { model } = await this.browser.send<{ model: { content: number[]; width: number; height: number } }>('DOM.getBoxModel', { backendNodeId: btn.backendNodeId }, sessionId).catch(() => ({ model: null as any }));
    if (!model || !model.width) return null;
    const c = model.content;
    return { x: (c[0] + c[4]) / 2, y: (c[1] + c[5]) / 2 };
  }

  async overlayClasses(sessionId: string, cls: string): Promise<string> {
    const n = await this.overlayElement(sessionId, (x) => (x.attributes || []).some((a: string, i: number, arr: string[]) => a === 'class' && arr[i + 1]?.split(' ').includes(cls)));
    if (!n) return '';
    const i = n.attributes.indexOf('class');
    return n.attributes[i + 1];
  }

  async overlayStyle(sessionId: string, cls: string): Promise<string> {
    const n = await this.overlayElement(sessionId, (x) => (x.attributes || []).some((a: string, i: number, arr: string[]) => a === 'class' && arr[i + 1]?.split(' ').includes(cls)));
    if (!n) return '';
    const i = n.attributes.indexOf('style');
    return i >= 0 ? n.attributes[i + 1] : '';
  }

  /** Open an extension page (overview) and act like the human clicking its buttons. */
  /**
   * Open an extension page. `background` keeps the current tab in front: on an X server
   * with no window manager (Xvfb), a page brought to the front makes Chrome report the
   * idle X pointer to the tab behind it during the next press, which ends that press's
   * pointer capture. Use it when a test only reads state through the page.
   */
  async extensionPage(path: string, { background = false } = {}): Promise<string> {
    const url = `chrome-extension://${this.extensionId}/${path}`;
    const targetId = (await this.#openInHomeWindow(url, background))
      ?? (await this.browser.send<{ targetId: string }>('Target.createTarget', { url, background })).targetId;
    const { sessionId } = await this.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    await sleep(500);
    return sessionId;
  }

  /**
   * Open a tab in the window Chrome started with, through the extension's service worker.
   * Target.createTarget uses the last active window, and a compositor that focuses every new
   * window (mutter on Wayland) makes that the newest Space, so the helper page would join it.
   * Null when there is no such window or worker (the caller falls back to Target.createTarget).
   */
  async #openInHomeWindow(url: string, background: boolean): Promise<string | null> {
    if (this.homeWindowId == null) return null;
    type Info = { targetId: string; type: string; url: string };
    const { targetInfos } = await this.browser.send<{ targetInfos: Info[] }>('Target.getTargets');
    const worker = targetInfos.find((t) => t.type === 'service_worker' && t.url === `chrome-extension://${this.extensionId}/background.js`);
    if (!worker) return null;
    const before = new Set(targetInfos.map((t) => t.targetId));
    const { sessionId } = await this.browser.send<{ sessionId: string }>('Target.attachToTarget', { targetId: worker.targetId, flatten: true });
    let opened = false;
    try {
      opened = await this.eval<boolean>(sessionId,
        `chrome.tabs.create({ windowId: ${this.homeWindowId}, url: ${JSON.stringify(url)}, active: ${!background} }).then(() => true, () => false)`);
    } finally {
      await this.browser.send('Target.detachFromTarget', { sessionId }).catch(() => {});
    }
    if (!opened) return null;
    for (let i = 0; i < 100; i++) {
      const { targetInfos: now } = await this.browser.send<{ targetInfos: Info[] }>('Target.getTargets');
      const t = now.find((x) => x.type === 'page' && x.url === url && !before.has(x.targetId));
      if (t) return t.targetId;
      await sleep(50);
    }
    throw new Error(`the tab for ${url} did not appear`);
  }

  async humanAction(extSession: string, action: string, spaceId?: number, extra: Record<string, unknown> = {}) {
    return this.eval(extSession, `chrome.runtime.sendMessage(${JSON.stringify({ type: 'overtake:human', action, spaceId, extra })})`);
  }

  async screenshot(sessionId: string, path: string) {
    const { data } = await this.browser.send<{ data: string }>('Page.captureScreenshot', { format: 'png' }, sessionId);
    const { writeFileSync, mkdirSync } = await import('node:fs');
    mkdirSync(join(path, '..'), { recursive: true });
    writeFileSync(path, Buffer.from(data, 'base64'));
  }

  async stop() {
    for (const a of this.agents) await a.close().catch(() => {});
    this.browser?.close();
    // Wait for Chrome to exit: a profile still in use can gain files while it is being removed.
    if (this.chrome) await stopProcess(this.chrome);
    this.server?.close();
    await sleep(500);
    // A start that failed early has no profile or home yet. Throwing here would skip the rest
    // of a test's after hook (its own servers), and the open handles keep the file running.
    // Retries cover helper processes that write into the profile a moment after Chrome exits.
    if (this.profile) rmSync(this.profile, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
    if (this.home) rmSync(this.home, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}

/**
 * Connect to the browser endpoint of a Chrome started with --remote-debugging-port=0. Chrome
 * names the port it picked in DevToolsActivePort ("<port>\n/devtools/browser/<id>"), but the
 * file can exist before both lines are written, so read it until it is complete and the
 * socket answers. Fails early when Chrome exits, and at the deadline says what was missing.
 */
export async function connectDevTools(chrome: ChildProcess, portFile: string, timeoutMs = envInt('E2E_CHROME_START_MS', 30_000, 1000, 600_000)): Promise<Cdp> {
  let spawnError: Error | null = null;
  const onError = (e: Error) => { spawnError = e; };
  chrome.on('error', onError);
  const deadline = Date.now() + timeoutMs;
  let missing = `${portFile} was not written`;
  try {
    for (;;) {
      if (spawnError) throw new Error(`Chrome did not start (${chrome.spawnfile}): ${(spawnError as Error).message}`);
      if (chrome.exitCode !== null || chrome.signalCode !== null) {
        throw new Error(`Chrome exited (${chrome.signalCode ?? `code ${chrome.exitCode}`}) before its DevTools endpoint was ready; last state: ${missing}`);
      }
      let text: string | null = null;
      try {
        text = readFileSync(portFile, 'utf8');
      } catch {
        // Not written yet.
      }
      if (text !== null) {
        const m = /^(\d+)\r?\n(\/devtools\/browser\/[\w-]+)\s*$/.exec(text);
        const port = m ? Number(m[1]) : 0;
        if (!m || port < 1 || port > 65535) {
          missing = `${portFile} is incomplete: ${JSON.stringify(text)} (want "<port>\\n/devtools/browser/<id>")`;
        } else {
          try {
            return await Cdp.connect(`ws://127.0.0.1:${port}${m[2]}`, Math.max(1000, Math.min(5000, deadline - Date.now())));
          } catch (e) {
            missing = (e as Error).message;
          }
        }
      }
      if (Date.now() >= deadline) throw new Error(`Chrome's DevTools endpoint was not ready within ${timeoutMs} ms: ${missing} (set E2E_CHROME_START_MS to wait longer)`);
      await sleep(100);
    }
  } finally {
    chrome.off('error', onError);
  }
}

/** Stop a child process and wait for it to exit: SIGTERM, then SIGKILL after a grace period. */
export async function stopProcess(child: ChildProcess, graceMs = 5000): Promise<void> {
  const gone = () => child.exitCode !== null || child.signalCode !== null || child.pid === undefined;
  if (gone()) return;
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()));
  const within = (ms: number) => Promise.race([exited.then(() => true), sleep(ms).then(() => false)]);
  child.kill('SIGTERM');
  if (await within(graceMs)) return;
  child.kill('SIGKILL');
  await within(2000);
}

export function pngSize(b64: string): { width: number; height: number } {
  const b = Buffer.from(b64, 'base64');
  return { width: b.readUInt32BE(16), height: b.readUInt32BE(20) };
}

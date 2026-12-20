#!/usr/bin/env node
// Overtake MCP server (stdio). Claude Code launches one per session; each gets its
// own agent identity, so concurrent sessions own separate Spaces safely.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { BrokerClient } from './broker-client.ts';
import { Engine, DEVICES, isHardStop } from './engine.ts';
import { redactCdp } from './redact.ts';
import { readScriptFile, runScript, scriptName } from './run.ts';
import { runLoop, type LoopStep } from './agent-loop.ts';
import { checkHostPath, checkPageUrl } from './path-guard.ts';
import { isAbsolute } from 'node:path';
import { Reports } from './report.ts';
import { Recorder } from './recorder.ts';
import { OvertakeError, toWireError } from '../shared/protocol.ts';
import { overtakeHome } from '../bridge/paths.ts';
import { markVersionInUse } from '../bridge/layout.ts';
import { fileURLToPath } from 'node:url';
import { OVERTAKE_VERSION } from '../shared/version.ts';
import { updateNotice } from './update-notice.ts';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
type ToolResult = { content: Content[]; isError?: boolean };

const textSelectors = 'text=File matches any element whose text contains "file", in any case (when several do and one says just "File", that one); text="File" matches the whole text exactly, case-sensitive.';
const INSTRUCTIONS = `Overtake drives the user's real Google Chrome through agent Spaces (dedicated windows), with explicit human/agent control.
Rules:
- Work inside a Space you own. Create one per user goal (spaces_create) and keep using its spaceId; it starts with one tab.
- Prefer browser_snapshot (accessibility tree with @refs) to choose targets, then act with browser_click/browser_type using @refs. Use screenshots for visual checks and canvas-like pages. To read data from a page (table rows, values), use browser_evaluate or browser_run rather than screenshots.
- Selectors (CSS, text=, xpath=) and snapshots reach into iframes: the top document is searched first, then iframes. ${textSelectors}
- Pages often keep changing after load. To wait for an element, pass waitFor to browser_navigate or use browser_wait with a selector; do not guess with fixed delays.
- SPACE_CLOSED or TAB_CLOSED means the Space or tab is gone (the message says who closed it). Do not retry on it; tell the user or create a new Space. A tab that closed itself after starting a download says so: get the file with browser_downloads.
- Every tool call costs a model turn, which is far slower than the browser: do as much per call as you can predict. When you can tell the next steps from what you see (fill a form and submit, choose then confirm then continue), send them as one browser_batch; it returns the page once at the end.
- When the steps depend on values read from the page, or repeat (many questions, rows, forms or pages, a test suite, a multi-step task in a heavy web app), use browser_run as soon as you have seen one round of the pattern: the script reads the page with evaluate and acts in a loop, and returns only what it returns. Write a script file once and re-run it after fixing it.
- Use browser_select for native <select> dropdowns, not browser_evaluate.
- Pass snapshot: true to browser_click, browser_type, browser_select, browser_press, browser_drag, browser_navigate or browser_wait when you need to see the page after the action, instead of a separate browser_snapshot call. On big pages, pass root to browser_snapshot (the panel or iframe you work in) to keep it small; refs keep their numbers across snapshots.
- To wait for something to finish when you do not know the final wording, use browser_wait with textGone (e.g. "Running...").
- To confirm an action worked, pass waitForText (for example "Saved") to browser_click, browser_type, browser_select, browser_press or browser_drag: it waits for that text to appear because of the action, not text already on the page. Their results also list the requests the page made (method, URL, status; analytics and telemetry only as a count, and requests: false leaves the list out), an HTML modal the action opened (modal: its name and buttons), and navigated: "same-document" when an app changed its route without loading a new page. Action results include url and title only when they changed since you last saw them.
- A USER_IN_CONTROL error is a hard stop: the human took over. Do not retry or route around it. Tell the user, and resume only after they give control back (space_wait_for_control can wait for that).
- A TIMEOUT from browser_click, browser_type, browser_press or browser_drag means none of its input reached the page, so retrying is safe, unless the message says "The action ran": then only its waitForText timed out, the action happened, and repeating it would do it twice; check the page instead. INPUT_INTERRUPTED means some of the input reached the page (the message says how much): check the page before you act again.
- When the user must act (login without provided credentials, CAPTCHA, 2FA, permission prompts), call space_handoff with a short reason, end your turn, and resume later with space_resume.
- A CERT_ERROR (untrusted certificate, Chrome's "Privacy error" page) cannot be bypassed from the extension: hand off so the user clicks "Proceed" once, then navigate again.
- INPUT_BLOCKED means Chrome held the input back and the page did not get it, most likely because a browser dialog covers the tab (an HTTP sign-in prompt, a password breach warning), which page screenshots do not show. Hand off so the user closes it. Then retry if the message says to; when it says earlier input of the action went out first (or may have), check the page and do only what is missing.
- To show a person how to reproduce a bug (QC, another developer), build a report while you reproduce it: browser_report start, then step before each step (in plain words a person can follow), note the key requests by requestId (what the API does, expected vs actual), then export. It writes report.md with screenshots and cURL.
- To show it as a video too, browser_record start before the first step and stop after the last; export html gives a player page with the steps and requests as captions (mp4 or gif need ffmpeg: if it is missing, ask the user before installing anything).
- Use browser_cdp for anything the higher-level tools do not cover. Profile-wide cookie/cache operations are denied by design.
- When finished, close the Space with spaces_close (user-opened tabs are protected and kept).`;

const client = new BrokerClient();
const engine = new Engine(client);
const reports = new Reports(engine, () => client.agentName);
const recorder = new Recorder(engine, reports, () => client.agentName);
// Buttons in the side panel that this server carries out for the human.
engine.subscribe((e) => {
  if (e.type !== 'panel') return;
  if (e.action === 'save-report' && reports.active(e.tabId)) void reports.export(e.tabId).catch(() => {});
  if (e.action === 'stop-recording' && recorder.active(e.tabId)) {
    void recorder.stop(e.tabId, 'the user')
      .then((r) => recorder.export(r.recording))
      .then((x) => engine.panelData(e.tabId, { recording: { file: x.file } }))
      .catch(() => {});
  }
});
const server = new McpServer({ name: 'overtake', version: OVERTAKE_VERSION }, { instructions: INSTRUCTIONS });

function text(v: unknown): ToolResult {
  return { content: [{ type: 'text', text: typeof v === 'string' ? v : JSON.stringify(v, null, 1) }] };
}

// Per-process call log (tool, duration, outcome) for diagnosing agent sessions.
// Arguments and results are not logged: they can contain page data.
const logDir = join(overtakeHome(), 'logs');
try {
  mkdirSync(logDir, { recursive: true, mode: 0o700 });
} catch {
  /* logging is best-effort */
}
const logFile = join(logDir, `mcp-${process.pid}.log`);
function logCall(tool: string, ms: number, outcome: string) {
  try {
    appendFileSync(logFile, `${new Date().toISOString()} ${client.agentName} ${tool} ${ms}ms ${outcome}\n`, { mode: 0o600 });
  } catch {
    /* ignore */
  }
}

function wrap<A>(fn: (args: A) => Promise<ToolResult | unknown>) {
  return async (args: A): Promise<ToolResult> => {
    try {
      const r = await fn(args);
      if (r && typeof r === 'object' && 'content' in (r as object) && Array.isArray((r as ToolResult).content)) return r as ToolResult;
      return text(r);
    } catch (e) {
      const w = toWireError(e);
      return { isError: true, content: [{ type: 'text', text: `${w.code}: ${w.message}` }] };
    }
  };
}

const noticeOnce = updateNotice(OVERTAKE_VERSION);

// Time every tool call by name.
const register = server.registerTool.bind(server);
(server as unknown as { registerTool: typeof register }).registerTool = ((name: string, config: never, cb: (a: unknown) => Promise<ToolResult>) => {
  const timed = async (a: unknown) => {
    const t0 = Date.now();
    const r = await cb(a);
    logCall(name, Date.now() - t0, r.isError ? (r.content[0] as { text: string }).text.split(':')[0] : 'ok');
    // After an update the broker is newer than this process: say so once. Tools keep working.
    const notice = noticeOnce(client.brokerVersion);
    return notice ? { ...r, content: [...r.content, { type: 'text', text: notice }] } : r;
  };
  return register(name, config, timed as never);
}) as typeof register;

const tabId = z.number().int().describe('Tab id (from spaces_create, spaces_list or browser_tabs).');
const spaceId = z.number().int().describe('Space id.');
const snapshotOpts = {
  snapshot: z.boolean().default(false).describe('Also return an accessibility snapshot (with fresh @refs) of the page after the action, saving a browser_snapshot call.'),
  snapshotScope: z.enum(['viewport', 'full_page']).default('viewport').describe('Scope of that snapshot.'),
};
type SnapshotOpts = { snapshot: boolean; snapshotScope: 'viewport' | 'full_page' };

function snapshotText(r: { url?: string; title?: string; snapshot: string }) {
  // After an action, url and title appear only when they changed.
  const head = [r.url !== undefined ? `url: ${r.url}` : '', r.title !== undefined ? `title: ${r.title}` : ''].filter(Boolean).join('\n');
  return head ? `${head}\n\n${r.snapshot}` : r.snapshot;
}

/** The action's JSON receipt, plus a snapshot of the page afterwards when asked for. The
 *  snapshot is skipped (with the reason) when it cannot be taken safely: a dialog is open, the
 *  page is still loading, the agent was paused, or control changed after the action.
 *  `since` is when the action started (Date.now()), for input and navigation actions. */
async function afterAction(tabId: number, r: unknown, o: SnapshotOpts, since?: number): Promise<ToolResult> {
  const receipt = text(r);
  if (!o.snapshot) return receipt;
  const skipped = (why: string): ToolResult => ({ content: [...receipt.content, { type: 'text', text: `snapshot skipped: ${why}` }] });
  const v = (r ?? {}) as { dialog?: unknown; loaded?: boolean; note?: string };
  if (v.dialog || engine.pendingDialog(tabId)) return skipped('a JavaScript dialog is open; handle it with browser_dialog first.');
  if (v.note) return skipped(v.note);
  if (v.loaded === false) return skipped('the page is still loading; use browser_wait, then browser_snapshot.');
  try {
    // After an input action, let the page's own fetch-and-render finish first. browser_wait
    // passes no `since`: its condition already says the page is ready.
    if (since !== undefined) await engine.settle(tabId, since);
    if ((await engine.pageInfo(tabId)).readyState === 'loading') return skipped('the page is still loading; use browser_wait, then browser_snapshot.');
    const s = await engine.snapshot(tabId, { scope: o.snapshotScope, afterAction: true });
    return { content: [...receipt.content, { type: 'text', text: snapshotText(s) }] };
  } catch (e) {
    const w = toWireError(e);
    return skipped(`${w.code}: ${w.message}`);
  }
}

const target = z.string().describe(`Element: snapshot ref "@12", "text=Sign in", "xpath=//button", a CSS selector, or viewport coordinates "x,y". ${textSelectors}`);

const actionOpts = {
  waitForText: z.string().min(1).max(200).optional().describe('Text this action should make appear, such as "Saved". Waits until it shows up through a page change after the action (text already on the page does not count). TIMEOUT if it does not appear.'),
  waitTimeoutMs: z.number().int().min(100).max(60_000).default(10_000).describe('How long waitForText may wait.'),
  requests: z.boolean().default(true).describe('false: leave the list of requests the page made out of the result.'),
};
type ActionOpts = { waitForText?: string; waitTimeoutMs?: number; requests?: boolean };

/** Input actions run one at a time per tab, so one action's text, modal or requests
 *  are never credited to another queued behind it. */
const actChains = new Map<number, Promise<unknown>>();

/** How long after an action a modal may still open (a timer, an animation frame) and count. */
const MODAL_SETTLE_MS = 100;

/** Run an input action: watch for waitForText and note the open modals from before it starts,
 *  then add what it caused to the receipt (the text appearing, the requests the page made, a
 *  modal it opened) and the snapshot. */
async function act(a: { tabId: number } & ActionOpts & SnapshotOpts, run: () => Promise<unknown>): Promise<ToolResult> {
  const prev = actChains.get(a.tabId) ?? Promise.resolve();
  const mine = prev.catch(() => {}).then(async () => {
    const t0 = Date.now();
    // The watch outlives the action plus the wait by a margin, then stops itself.
    const watch = a.waitForText ? await engine.watchText(a.tabId, a.waitForText, (a.waitTimeoutMs ?? 10_000) + 60_000) : undefined;
    let r: Record<string, unknown>;
    let token: string | undefined;
    let started = 0;
    try {
      token = await engine.markModals(a.tabId);
      started = Date.now();
      r = (await run()) as Record<string, unknown>;
      if (watch) r = { ...r, ...(await engine.awaitText(a.tabId, watch, a.waitForText!, a.waitTimeoutMs ?? 10_000)) };
    } finally {
      if (watch) await engine.unwatchText(a.tabId, watch);
    }
    const ran = Date.now();
    // The wait for requests in flight runs even when the list is left out: it is also what
    // gives a modal opened after a fetch time to show, so requests: false misses none.
    const net = await engine.requestsSince(a.tabId, t0, 1000, reports.active(a.tabId)).catch(() => null);
    if (a.requests !== false) {
      if (net?.requests.length) r.requests = net.requests;
      if (net?.telemetry) r.telemetry = net.telemetry;
    }
    // The receipt was taken right after the input; the waits since can have seen the page
    // navigate or change its route (a fetch, then pushState).
    Object.assign(r, await engine.lateNavigation(a.tabId, started, r.navigated).catch(() => ({})));
    if (token && r.navigated !== true) {
      const modal = await engine.openedModal(a.tabId, token, ran + MODAL_SETTLE_MS);
      if (modal) r.modal = modal;
    }
    return { r, t0 };
  });
  actChains.set(a.tabId, mine);
  try {
    const { r, t0 } = await mine;
    return await afterAction(a.tabId, r, a, t0);
  } finally {
    if (actChains.get(a.tabId) === mine) actChains.delete(a.tabId);
  }
}

// ---------------------------------------------------------------------------
// Spaces and control

server.registerTool('spaces_list', { description: 'List the browser serving agents and Spaces with owner, control state (AGENT_CONTROL, AGENT_PAUSED, USER_CONTROL, STOPPED), status and tabs. `you` is your agent key.', inputSchema: {} },
  wrap(async () => {
    const spaces = await engine.listSpaces();
    return { you: client.agentKey, name: client.agentName, browser: client.browser, spaces };
  }));

server.registerTool('spaces_create', {
  description: 'Create an agent Space: a dedicated Chrome window (opened without stealing focus) owned by you, with one tab. Returns spaceId and tabId. Note: Spaces share the Chrome profile (cookies/logins).',
  inputSchema: { name: z.string().min(1).max(80).describe('Unique, descriptive goal name.'), url: z.string().optional().describe('Initial URL (default about:blank).') },
}, wrap(async ({ name, url }: { name: string; url?: string }) => {
  checkPageUrl(url);
  const s = await client.request<{ spaceId: number; tabs: { tabId: number }[] }>('spaces.create', { name, url });
  return { ...s, tabId: s.tabs[0]?.tabId };
}));

server.registerTool('spaces_close', { description: 'Close a Space you own and its agent tabs. User-opened tabs are protected: then the Space is released instead. closed: false means the window is still open; note says why.', inputSchema: { spaceId } },
  wrap(async ({ spaceId }: { spaceId: number }) => client.request('spaces.close', { spaceId })));

server.registerTool('spaces_switch', { description: 'Bring a Space window you own to the front (this takes focus from the user; only do it when asked). Returns switched: false when the window manager refuses (some Wayland desktops do).', inputSchema: { spaceId } },
  wrap(async ({ spaceId }: { spaceId: number }) => client.request('spaces.switch', { spaceId })));

server.registerTool('spaces_rename', { description: 'Rename a Space you own.', inputSchema: { spaceId, name: z.string().min(1).max(80) } },
  wrap(async (a: { spaceId: number; name: string }) => client.request('spaces.rename', a)));

server.registerTool('space_claim', { description: 'Claim an existing Space (one you released, an unowned one, or one whose agent disconnected). Never claim a Space the user took over; claim other Spaces only when the user asks.', inputSchema: { spaceId } },
  wrap(async ({ spaceId }: { spaceId: number }) => client.request('space.claim', { spaceId })));

server.registerTool('space_release', { description: 'Release ownership of a Space, keeping its tabs open for the user.', inputSchema: { spaceId } },
  wrap(async ({ spaceId }: { spaceId: number }) => client.request('space.release', { spaceId })));

server.registerTool('space_handoff', {
  description: 'Hand control to the human (e.g. login, CAPTCHA, 2FA, a decision). The page shows "Need your action" with your reason and unblocks human input. End your turn afterwards; resume with space_resume when the user says so.',
  inputSchema: { spaceId, reason: z.string().max(200).describe('What the user should do, shown in the dock.') },
}, wrap(async (a: { spaceId: number; reason: string }) => client.request('space.handoff', a)));

server.registerTool('space_resume', { description: 'Take control back after your own space_handoff. Fails while the human holds a Take Over (they must press "Return to agent").', inputSchema: { spaceId } },
  wrap(async ({ spaceId }: { spaceId: number }) => client.request('space.resume', { spaceId })));

server.registerTool('space_wait_for_control', {
  description: 'Wait (without taking control) until the human gives this Space back to you, or until timeout. Returns inControl.',
  inputSchema: { spaceId, timeoutMs: z.number().int().min(0).max(600_000).default(60_000) },
}, wrap(async ({ spaceId, timeoutMs }: { spaceId: number; timeoutMs: number }) => engine.waitForControl(spaceId, timeoutMs)));

server.registerTool('space_status', { description: 'Set the short status text shown in the agent dock and Spaces overview.', inputSchema: { spaceId, text: z.string().max(120) } },
  wrap(async (a: { spaceId: number; text: string }) => client.request('space.setStatus', a)));

server.registerTool('space_mark_error', { description: 'Mark the task in a Space as failed with a user-visible reason (keeps the Space).', inputSchema: { spaceId, message: z.string().max(300) } },
  wrap(async (a: { spaceId: number; message: string }) => client.request('space.markError', a)));

// ---------------------------------------------------------------------------
// Tabs and navigation

server.registerTool('browser_tabs', {
  description: 'Manage tabs in a Space. list: all tabs (managed = you may operate it). new: open a tab. close: close a tab you opened. select: activate. adopt: take over a user-opened tab in your Space so you can operate it.',
  inputSchema: { action: z.enum(['list', 'new', 'close', 'select', 'adopt']), spaceId: spaceId.optional(), tabId: tabId.optional(), url: z.string().optional() },
}, wrap(async (a: { action: string; spaceId?: number; tabId?: number; url?: string }) => {
  const need = (v: number | undefined, n: string) => {
    if (v === undefined) throw new OvertakeError('BAD_REQUEST', `${n} is required for action ${a.action}.`);
    return v;
  };
  switch (a.action) {
    case 'list': return client.request('tabs.list', { spaceId: need(a.spaceId, 'spaceId') });
    case 'new':
      checkPageUrl(a.url);
      return client.request('tabs.create', { spaceId: need(a.spaceId, 'spaceId'), url: a.url });
    case 'close': return client.request('tabs.close', { tabId: need(a.tabId, 'tabId') });
    case 'select': return client.request('tabs.activate', { tabId: need(a.tabId, 'tabId') });
    case 'adopt': return client.request('tabs.adopt', { tabId: need(a.tabId, 'tabId') });
  }
}));

server.registerTool('browser_navigate', {
  description: 'Navigate a tab to url, or reload it (reload: true, no url), and wait for load. A reload shows as "Reload the page" in a browser_report. Apps often keep changing after load (redirects, client rendering): pass waitFor with a selector to also wait until that element is visible.',
  inputSchema: {
    tabId, url: z.string().optional().describe('Where to go. Leave out with reload.'),
    reload: z.boolean().optional().describe('Reload the current page instead of opening url, like the reload button.'),
    ignoreCache: z.boolean().optional().describe('reload: bypass the cache (a hard reload).'),
    waitUntil: z.enum(['load', 'commit', 'none']).default('load'), timeoutMs: z.number().int().max(120_000).default(30_000),
    waitFor: z.string().optional().describe(`Selector or "text=..." that must be visible before this returns, e.g. "#add-card-btn"; the result says what it matched. Fails with TIMEOUT if it does not appear within timeoutMs. ${textSelectors}`),
    ...snapshotOpts,
  },
}, wrap(async (a: { tabId: number; url?: string; reload?: boolean; ignoreCache?: boolean; waitUntil: 'load' | 'commit' | 'none'; timeoutMs: number; waitFor?: string } & SnapshotOpts) => {
  const t0 = Date.now();
  if (a.reload) {
    if (a.url) throw new OvertakeError('BAD_REQUEST', 'Pass url or reload, not both.');
    return afterAction(a.tabId, await engine.reload(a.tabId, a), a, t0);
  }
  if (!a.url) throw new OvertakeError('BAD_REQUEST', 'url is required (or reload: true to reload the current page).');
  return afterAction(a.tabId, await engine.navigate(a.tabId, a.url, a), a, t0);
}));

server.registerTool('browser_wait', {
  description: 'Wait until all given conditions hold: selector state, page text appearing (text) or disappearing (textGone), URL substring, JS predicate, network idle, or load complete. Use delayMs for a plain pause (do not use page timers for delays). Fails immediately with USER_IN_CONTROL if the human takes over.',
  inputSchema: {
    tabId, delayMs: z.number().int().min(0).max(120_000).optional().describe('Plain pause in ms, measured outside the page.'),
    selector: z.string().optional().describe(`CSS, "xpath=..." or "text=..."; the result says what it matched. ${textSelectors}`), state: z.enum(['visible', 'attached', 'hidden']).optional(), text: z.string().optional(),
    textGone: z.string().optional().describe('Text that must no longer show anywhere on the page (including iframes), e.g. "Loading..." or "Running...", for when you do not know what will replace it.'), urlIncludes: z.string().optional(),
    function: z.string().optional().describe('JS expression evaluated in the page, truthy = done (may be async).'), networkIdleMs: z.number().int().optional(), load: z.boolean().optional(),
    timeoutMs: z.number().int().max(120_000).default(10_000), ...snapshotOpts,
  },
}, wrap(async (a: { tabId: number } & SnapshotOpts & Record<string, unknown>) => {
  const { snapshot, snapshotScope, ...cond } = a;
  return afterAction(a.tabId, await engine.wait(a.tabId, cond as Parameters<Engine['wait']>[1]), { snapshot, snapshotScope });
}));

// ---------------------------------------------------------------------------
// Observation

server.registerTool('browser_snapshot', {
  description: 'Accessibility snapshot of the page (includes iframe content) with @refs for interactive elements. Default scope is the viewport; use full_page for everything, or root for one part (an element or an iframe, by @ref or selector; root "main" also finds role=main, after a visible <main>), which keeps big pages small. An element keeps its @ref across snapshots until the page navigates.',
  inputSchema: {
    tabId, scope: z.enum(['viewport', 'full_page']).default('viewport'), maxLines: z.number().int().min(50).max(5000).optional(),
    root: z.string().optional().describe('Only this element\'s subtree, by @ref or selector, e.g. the main panel or an iframe ("iframe#editor"). The whole subtree, not just the viewport.'),
  },
}, wrap(async (a: { tabId: number; scope: 'viewport' | 'full_page'; maxLines?: number; root?: string }) => {
  return text(snapshotText(await engine.snapshot(a.tabId, a)));
}));

server.registerTool('browser_screenshot', {
  description: 'Screenshot via CDP Page.captureScreenshot: viewport (default), fullPage, or one element. For visual checks; to read data use browser_evaluate or browser_run. The image is in CSS pixels, the units click coordinates use (pass hiDpi for device pixels; a pinch-zoomed viewport is captured as it is; scale in the result is image pixels per CSS pixel). The Overtake overlay is hidden from the capture unless includeOverlay. Optionally saves to an absolute path (owner-only file; refuses an existing file unless overwrite is true, and any "." file or folder under the home folder, ~/Library and the Overtake state folder). Without a path a large image is saved under ~/.overtake/captures.',
  inputSchema: {
    tabId, fullPage: z.boolean().default(false), target: target.optional(), format: z.enum(['png', 'jpeg', 'webp']).default('png'), quality: z.number().int().min(1).max(100).optional(),
    path: z.string().optional().describe('Absolute file path to save the image. With a path, the image is not also returned inline unless inline is true (saves context).'),
    overwrite: z.boolean().optional().describe('Replace an existing file at path. Default false.'),
    inline: z.boolean().optional().describe('Return the image inline. Default: true without path, false with path.'), includeOverlay: z.boolean().default(false),
    hiDpi: z.boolean().default(false).describe('Capture in device pixels (sharper on HiDPI screens); divide image coordinates by scale before clicking.'),
  },
}, wrap(async (a: { tabId: number; fullPage: boolean; target?: string; format: 'png' | 'jpeg' | 'webp'; quality?: number; path?: string; overwrite?: boolean; inline?: boolean; includeOverlay: boolean; hiDpi: boolean }) => {
  const r = await engine.screenshot(a.tabId, a);
  const meta = { mimeType: r.mimeType, bytes: r.bytes, savedTo: r.savedTo, viewport: r.viewport, contentSize: r.contentSize, clip: r.clip, fullPage: r.fullPage, scale: r.scale, note: r.note };
  const content: Content[] = [{ type: 'text', text: JSON.stringify(meta) }];
  if (r.data && (a.inline ?? !a.path)) content.unshift({ type: 'image', data: r.data, mimeType: r.mimeType });
  return { content };
}));

server.registerTool('browser_evaluate', {
  description: 'Evaluate JavaScript in the page (console-style: top-level await allowed; a returned Promise, such as an async IIFE, is awaited). Returns the JSON value or the exception. Good for reading data (rows, values) as compact JSON instead of screenshots. Pass expression, or file (absolute path to a .js file) to run a script you wrote once without re-sending it. Use frameId (from browser_frames) for iframes.',
  inputSchema: {
    tabId, expression: z.string().optional(), file: z.string().optional().describe('Absolute path to a .js, .mjs or .cjs file (max 1 MB) whose contents are evaluated instead of expression.'),
    frameId: z.string().optional(), awaitPromise: z.boolean().default(true), timeoutMs: z.number().int().max(120_000).optional(),
  },
}, wrap(async (a: { tabId: number; expression?: string; file?: string; frameId?: string; awaitPromise: boolean; timeoutMs?: number }) => {
  if (!!a.expression === !!a.file) throw new OvertakeError('BAD_REQUEST', 'Pass exactly one of expression or file.');
  if (a.file && isAbsolute(a.file)) checkHostPath(a.file, 'read');
  return engine.evaluate(a.tabId, a.file ? readScriptFile(a.file) : a.expression!, a);
}));

const batchStep = z.object({
  do: z.enum(['click', 'type', 'press', 'select', 'hover', 'scroll', 'wait', 'navigate']),
  target: target.optional().describe('click, type, select, hover, scroll: the element. wait: a selector that must become visible. type without a target types into the focused element.'),
  text: z.string().optional().describe('type: the text. select: the option label or value. wait: text that must show on the page.'),
  keys: z.string().optional().describe('press: e.g. "Enter", "Control+a".'),
  clear: z.boolean().optional().describe('type: replace what the field holds.'),
  submit: z.boolean().optional().describe('type: press Enter afterwards.'),
  dy: z.number().optional().describe('scroll: pixels down (negative: up). Default 600.'),
  dx: z.number().optional(),
  textGone: z.string().optional().describe('wait: text that must no longer show.'),
  ms: z.number().int().min(0).max(10_000).optional().describe('wait: a plain pause. Rarely needed: every step already waits for the page to settle.'),
  url: z.string().optional().describe('navigate: where to go.'),
  timeoutMs: z.number().int().min(100).max(60_000).optional().describe('wait, navigate: the limit.'),
});
type BatchStep = z.infer<typeof batchStep>;

/** Refuses a step the batch could not carry out as written, before any step runs. */
function checkBatchStep(s: BatchStep, n: number) {
  const bad = (why: string) => new OvertakeError('BAD_REQUEST', `Step ${n} ("${s.do}") ${why}. No step ran.`);
  const blank = (v: string | undefined) => v === undefined || !v.trim();
  if (s.target !== undefined && blank(s.target)) throw bad('has an empty target');
  if ((s.do === 'click' || s.do === 'select' || s.do === 'hover') && s.target === undefined) throw bad('needs target');
  // An empty text is a value: it clears a field, or chooses the option whose value is empty.
  if ((s.do === 'type' || s.do === 'select') && s.text === undefined) throw bad('needs text');
  if (s.do === 'press' && blank(s.keys)) throw bad('needs keys');
  if (s.do === 'navigate') {
    if (blank(s.url)) throw bad('needs url');
    checkPageUrl(s.url);
  }
  if (s.do === 'wait') {
    const conds = [s.target, s.text, s.textGone].filter((v) => v !== undefined);
    if (conds.some((v) => blank(v))) throw bad('has an empty condition');
    if (!conds.length && s.ms === undefined) throw bad('needs target, text, textGone or ms');
    // A pause that ends while the human has paused the agent returns without checking anything
    // else, so a pause is never combined with a condition.
    if (conds.length && s.ms !== undefined) throw bad('takes either ms or a condition, not both');
  }
}

function runBatchStep(tabId: number, s: BatchStep): Promise<unknown> {
  switch (s.do) {
    case 'click': return engine.click(tabId, s.target!);
    case 'type': return engine.type(tabId, { target: s.target, text: s.text!, clear: s.clear, submit: s.submit });
    case 'press': return engine.press(tabId, s.keys!);
    case 'select': return engine.select(tabId, s.target!, s.text!);
    case 'hover': return engine.hover(tabId, s.target!);
    case 'scroll': return engine.scroll(tabId, { target: s.target, dx: s.dx ?? 0, dy: s.dy ?? 600 });
    case 'navigate': return engine.navigate(tabId, s.url!, { timeoutMs: s.timeoutMs });
    case 'wait':
      if (s.ms !== undefined) return engine.wait(tabId, { delayMs: s.ms });
      return engine.wait(tabId, { ...(s.target !== undefined ? { selector: s.target, state: 'visible' as const } : {}), text: s.text, textGone: s.textGone, timeoutMs: s.timeoutMs ?? 10_000 });
  }
}

server.registerTool('browser_batch', {
  description: [
    'Do several steps in this tab in one call, in order, and get the page back once at the end. Use it whenever you can already tell the next steps from what you see: fill a form and submit it, pick an option then confirm then go on, open a menu and choose an item. One call instead of one per step.',
    'Each step uses the same real input and checks as browser_click, browser_type, browser_press, browser_select, browser_hover, browser_scroll, browser_wait and browser_navigate. After each step the page is given time to settle (its requests finish, the DOM goes quiet), so the next step sees what the step before caused; a "wait" step is only for something slower than that.',
    'Targets are the same: @refs from your last snapshot, CSS, "text=...", "xpath=...", or "x,y". For an element that only appears after an earlier step of the same call, use "text=..." or a selector, since it has no @ref yet.',
    'If a step fails, the steps after it do not run: the result says which step failed and why, with the page as it is then. USER_IN_CONTROL, STOPPED and SPACE_CLOSED end the batch for good, also if control comes back before the next step, and come back as a tool error that says how many steps completed.',
    'To loop, branch or read values along the way, use browser_run.',
  ].join(' '),
  inputSchema: {
    tabId,
    steps: z.array(batchStep).min(1).max(50),
    observe: z.enum(['snapshot', 'screenshot', 'none']).default('snapshot').describe('What to return of the page at the end: an accessibility snapshot with fresh @refs (default), a JPEG screenshot (for canvas-like pages; 1 image pixel = 1 coordinate unit), or nothing.'),
    snapshotScope: snapshotOpts.snapshotScope,
  },
}, wrap(async (a: { tabId: number; steps: BatchStep[]; observe: 'snapshot' | 'screenshot' | 'none'; snapshotScope: 'viewport' | 'full_page' }) => {
  a.steps.forEach((s, i) => checkBatchStep(s, i + 1));
  const space = await engine.spaceOf(a.tabId);
  // Once the human takes over, stops the agent or closes the Space, the batch is over for good:
  // giving control back before the next step must not let the rest run on a page the human has
  // changed. Latched from the moment the batch is submitted, also while it waits its turn.
  let lost: OvertakeError | null = null;
  let onLost: (() => void) | null = null;
  const unsubscribe = engine.subscribe((e) => {
    if (lost) return;
    if (e.type === 'extension' && !e.connected) lost = new OvertakeError('EXTENSION_NOT_CONNECTED', 'The Overtake extension disconnected.');
    else if (e.type === 'space-closed' && e.spaceId === space) lost = new OvertakeError('SPACE_CLOSED', e.reason || `Space ${space} was closed.`);
    else if (e.type === 'control' && e.space.spaceId === space) lost = engine.controlLost(space);
    if (lost) onLost?.();
  });
  const total = a.steps.length;
  const prev = actChains.get(a.tabId) ?? Promise.resolve();
  const mine = prev.catch(() => {}).then(async (): Promise<ToolResult> => {
    const t0 = Date.now();
    let done = 0;
    let since: number | undefined;
    let error: { step: number; do: string; code: string; message: string } | undefined;
    let shown: { url?: string; title?: string } = {};
    const notes: { step: number; note: string }[] = [];
    const stopped = (w: { code: string; message: string }) =>
      new OvertakeError(w.code, `${w.message} browser_batch stopped at step ${done + 1} of ${total}: ${done} completed before it, and that step may have partly run.`);
    for (const s of a.steps) {
      if (lost) throw stopped(lost);
      // A JavaScript dialog blocks the page: a step sent now would only time out.
      if (engine.pendingDialog(a.tabId)) {
        error = { step: done + 1, do: s.do, code: 'DIALOG_OPEN', message: 'A JavaScript dialog is open; handle it with browser_dialog, then go on.' };
        break;
      }
      const started = Date.now();
      try {
        const step = runBatchStep(a.tabId, s);
        step.catch(() => {}); // when the batch ends first, the step's own failure has nowhere to go
        const r = (await Promise.race([step, new Promise<never>((_, reject) => {
          onLost = () => reject(lost);
          if (lost) reject(lost);
        })])) as { note?: string; loaded?: boolean; url?: string; title?: string } | undefined;
        onLost = null;
        if (s.do !== 'wait') since = started;
        if (s.do === 'navigate' && r?.loaded === false) {
          error = { step: done + 1, do: s.do, code: 'TIMEOUT', message: 'The navigation started, but the page had not finished loading within timeoutMs.' };
          break;
        }
        done++;
        if (r?.note) notes.push({ step: done, note: r.note });
        // Where a step took the page: the snapshot at the end leaves out a url the engine has
        // already reported, and these step results are not passed on.
        if (r?.url !== undefined) shown = { url: r.url, title: r.title ?? shown.title };
        if (s.do === 'wait' || done === total) continue;
        // What this step set off (a fetch, a render) finishes before the next step looks at the
        // page. The limit counts from now: a slow step has not used it up.
        await engine.settle(a.tabId, started, { quietMs: 60, maxMs: Date.now() - started + 1500 });
      } catch (e) {
        onLost = null;
        const w = toWireError(lost ?? e);
        if (lost || isHardStop(w.code)) throw stopped(w);
        error = { step: done + 1, do: s.do, code: w.code, message: w.message };
        break;
      }
    }
    const net = since === undefined ? null : await engine.requestsSince(a.tabId, t0, 1000, reports.active(a.tabId)).catch(() => null);
    const dialog = engine.pendingDialog(a.tabId) ? { dialog: 'A JavaScript dialog is open; handle it with browser_dialog.' } : {};
    const receipt = { done, of: total, ...(error ? { error } : {}), ...shown, ...dialog, ...(notes.length ? { notes } : {}), ...(net?.requests.length ? { requests: net.requests } : {}), ms: Date.now() - t0 };
    // The page is read before the next queued action on this tab may start, so it shows what
    // this batch did and nothing after it.
    if (a.observe === 'none') return text(receipt);
    if (a.observe === 'snapshot') return afterAction(a.tabId, receipt, { snapshot: true, snapshotScope: a.snapshotScope }, since);
    const head = text(receipt);
    if ('dialog' in dialog) return head;
    try {
      if (since !== undefined) await engine.settle(a.tabId, since, { maxMs: Date.now() - since + 1500 });
      const shot = await engine.screenshot(a.tabId, { format: 'jpeg', quality: 70 });
      return shot.data ? { content: [...head.content, { type: 'image', data: shot.data, mimeType: shot.mimeType }] } : head;
    } catch (e) {
      const w = toWireError(e);
      return { content: [...head.content, { type: 'text', text: `screenshot skipped: ${w.code}: ${w.message}` }] };
    }
  }).finally(unsubscribe);
  actChains.set(a.tabId, mine);
  try {
    return await mine;
  } finally {
    if (actChains.get(a.tabId) === mine) actChains.delete(a.tabId);
  }
}));

// Experimental, off unless OVERTAKE_AGENT=1: it starts the claude CLI (the user's own login and
// usage) from this server, which the other tools never do.
if (process.env.OVERTAKE_AGENT === '1') {
  server.registerTool('browser_agent', {
    description: [
      'Hand a whole sub-task on this tab to a fast inner loop and get the result back in one call: a model reads the page, writes commands that run the moment they are written, looks again, and repeats until the sub-task is done. Much faster than doing the same steps yourself one call at a time, because no step costs you a turn.',
      'Use it for work that needs many looks at the page: answer every question of a quiz, fill a long or multi-page form, click through a wizard, work through a list. Say exactly what to do and what to return, with every value it needs (names, texts to type): the inner model sees only your task and the page, not this conversation.',
      'It acts only on this tab with click, type, select, press and scroll, through the same real input and checks as the other tools; it cannot navigate by URL, run scripts or use other tabs. Navigate to the right page first.',
      'Returns ok, the answer (or the reason it gave up), the commands it ran, and a snapshot of the page at the end. USER_IN_CONTROL, STOPPED and SPACE_CLOSED come back as a tool error.',
    ].join(' '),
    inputSchema: {
      tabId,
      task: z.string().min(1).max(4000).describe('What to do on this page and what to return, with every value needed.'),
      model: z.string().max(60).optional().describe('Model for the inner loop (default: OVERTAKE_AGENT_MODEL, or "sonnet").'),
      maxTurns: z.number().int().min(1).max(100).default(40).describe('Limit on looks at the page.'),
      timeoutMs: z.number().int().min(5000).max(600_000).default(180_000),
      ...snapshotOpts,
    },
  }, wrap(async (a: { tabId: number; task: string; model?: string; maxTurns: number; timeoutMs: number } & SnapshotOpts) => {
    const prev = actChains.get(a.tabId) ?? Promise.resolve();
    let since: number | undefined;
    const mine = prev.catch(() => {}).then(() => runLoop({
      run: async (s: LoopStep) => {
        const started = Date.now();
        await runBatchStep(a.tabId, s as BatchStep);
        since = started;
        if (engine.pendingDialog(a.tabId)) throw new OvertakeError('DIALOG_OPEN', 'A JavaScript dialog opened and blocks the page.');
        await engine.settle(a.tabId, started, { quietMs: 60 });
      },
      observe: async () => snapshotText(await engine.snapshot(a.tabId, { scope: 'full_page', maxLines: 600 })),
      isHardStop,
    }, { task: a.task, model: a.model || process.env.OVERTAKE_AGENT_MODEL || 'sonnet', maxTurns: a.maxTurns, timeoutMs: a.timeoutMs, command: process.env.OVERTAKE_AGENT_CMD }));
    actChains.set(a.tabId, mine);
    let r: Awaited<typeof mine>;
    try {
      r = await mine;
    } finally {
      if (actChains.get(a.tabId) === mine) actChains.delete(a.tabId);
    }
    return afterAction(a.tabId, r, { snapshot: a.snapshot || !r.ok, snapshotScope: a.snapshotScope }, since);
  }));
}

server.registerTool('browser_run', {
  description: [
    'Run a whole flow from one script in this tab, so you are in the loop only at the start and the end. The preferred way to do multi-step tasks: one call, and only the result you return comes back. Write the script to a file once (file), then re-run it after fixes; or pass a short one inline (script).',
    'The script is the body of an async function. Each call uses the same real input and checks as the tools:',
    'click(target, {button, clickCount, force, humanlike, label}), type(target|null, text, {clear, submit, slowly}), fill(target, text), select(target, valueOrLabel | [values]), press(keys, {repeat}), hover(target), scroll({target, dx, dy}), drag(from, to), upload(target, files), dialog(accept, promptText), (a target or selector must be a non-empty string: an empty, missing or non-string one fails with BAD_REQUEST; only type() and scroll() accept null for none),',
    'navigate(url, {waitFor, waitUntil, timeoutMs}), reload({ignoreCache, waitFor}), wait(selector | ms | {selector, state, text, textGone, urlIncludes, function, networkIdleMs, load, timeoutMs}), sleep(ms), snapshot({scope, root}) -> text with @refs, url(), evaluate(expressionOrFunction, ...args) -> value in the page,',
    'assert(condition, message), log(...values), console.log, args (your input), step(title, {how, expect}) to mark a step of a browser_report started on this tab. Targets are the same as the tools: @refs, CSS, "text=...", "xpath=...".',
    'Errors are thrown into the script (e.code, e.message) and may be caught. Uncaught ones fail the run with the step, the script line and a snapshot of the page.',
    'USER_IN_CONTROL, STOPPED and SPACE_CLOSED end the script at once, cannot be caught, and come back as a tool error. The return value of the script is returned as result.',
  ].join(' '),
  inputSchema: {
    tabId,
    file: z.string().optional().describe('Absolute path to a .js, .mjs or .cjs script file (max 1 MB).'),
    script: z.string().max(100_000).optional().describe('The script inline, for short one-off flows.'),
    args: z.unknown().optional().describe('Any JSON value, available to the script as args.'),
    timeoutMs: z.number().int().min(1000).max(600_000).default(120_000).describe('Limit for the whole run.'),
    maxSteps: z.number().int().min(1).max(5000).default(1000).describe('Limit on API calls.'),
    ...snapshotOpts,
  },
}, wrap(async (a: { tabId: number; file?: string; script?: string; args?: unknown; timeoutMs: number; maxSteps: number } & SnapshotOpts) => {
  if (!!a.file === !!a.script) throw new OvertakeError('BAD_REQUEST', 'Pass exactly one of file or script.');
  if (a.file && isAbsolute(a.file)) checkHostPath(a.file, 'read');
  const code = a.file ? readScriptFile(a.file) : a.script!;
  const r = await runScript(engine, client, {
    tabId: a.tabId, code, filename: a.file || scriptName(), args: a.args, timeoutMs: a.timeoutMs, maxSteps: a.maxSteps,
    onStep: (title, o) => reports.step(a.tabId, { title, how: o.how, expect: o.expect }),
  });
  if (r.hardStop) {
    const where = [r.error?.step && `step ${r.error.step}`, r.error?.line && `line ${r.error.line}`].filter(Boolean).join(', ');
    throw new OvertakeError(r.hardStop.code, `${r.hardStop.message} browser_run stopped${where ? ` at ${where}` : ''}; the steps before it ran.`);
  }
  const { hardStop: _h, lastActionAt, ...receipt } = r;
  // A failed run always comes with the page, so the script can be fixed without another call;
  // not while paused, where a snapshot would queue behind the pause.
  const paused = engine.isPaused(await engine.spaceOf(a.tabId));
  return afterAction(a.tabId, paused ? { ...receipt, note: 'The human paused the agent, so no snapshot was taken; your next command will wait for Resume.' } : receipt, { ...a, snapshot: a.snapshot || !r.ok }, lastActionAt);
}));

server.registerTool('browser_network', {
  description: 'Inspect network traffic captured since the tab was first used: list (filters), get (headers, post data, response body), or clear. Credentials (auth headers, cookies, token/password fields) are masked.',
  inputSchema: { tabId, action: z.enum(['list', 'get', 'clear']).default('list'), requestId: z.string().optional(), urlIncludes: z.string().optional(), type: z.string().optional(), status: z.number().int().optional(), failedOnly: z.boolean().optional(), includeBody: z.boolean().default(true), limit: z.number().int().max(400).default(50) },
}, wrap(async (a: { tabId: number; action: string; requestId?: string; urlIncludes?: string; type?: string; status?: number; failedOnly?: boolean; includeBody: boolean; limit: number }) => {
  await engine.ensureTab(a.tabId);
  if (a.action === 'clear') {
    engine.clearNetwork(a.tabId);
    return { cleared: true };
  }
  if (a.action === 'get') {
    if (!a.requestId) throw new OvertakeError('BAD_REQUEST', 'requestId is required.');
    return engine.networkDetail(a.tabId, a.requestId, a.includeBody);
  }
  return { requests: engine.network(a.tabId, a) };
}));

server.registerTool('browser_console', {
  description: 'Console messages, uncaught exceptions (with stacks) and browser log entries for a tab.',
  inputSchema: { tabId, level: z.string().optional().describe('Filter, e.g. "error", "exception", "warning".'), sinceSeq: z.number().int().optional(), limit: z.number().int().max(400).default(100) },
}, wrap(async (a: { tabId: number; level?: string; sinceSeq?: number; limit: number }) => {
  await engine.ensureTab(a.tabId);
  return { entries: engine.consoleEntries(a.tabId, a) };
}));

server.registerTool('browser_events', {
  description: 'Raw CDP events received for a tab (for domains you enabled with browser_cdp), filtered by method prefix and sequence.',
  inputSchema: { tabId, methodPrefix: z.string().optional(), sinceSeq: z.number().int().optional(), limit: z.number().int().max(500).default(50) },
}, wrap(async (a: { tabId: number; methodPrefix?: string; sinceSeq?: number; limit: number }) => ({ latestSeq: engine.latestSeq(), events: engine.events(a.tabId, a) })));

server.registerTool('browser_frames', { description: 'Frame tree of a tab, including out-of-process iframes and their CDP session ids. owner is an @ref for each frame\'s <iframe> element (use it as a snapshot root or a target), ownerElement a readable selector for it in its own document; name is Chrome\'s frame name, which can come from the element\'s id.', inputSchema: { tabId } },
  wrap(async ({ tabId }: { tabId: number }) => engine.frames(tabId)));

// ---------------------------------------------------------------------------
// Input (real CDP Input events behind the Overtake input gate)

// ---------------------------------------------------------------------------
// Repro reports

const field = z.object({ name: z.string().max(100), expected: z.string().max(300).optional(), actual: z.string().max(300).optional(), note: z.string().max(300).optional() });
server.registerTool('browser_report', {
  description: [
    'Build a bug repro report while you reproduce it, for a person (QC, another developer) to follow by hand: the steps, the requests each step caused (captured by Overtake, credentials masked), a screenshot after each step, and your notes. export writes report.md (for a ticket or chat), report.json and the screenshots.',
    'start: begin on this tab with title (and bugId, environment, preconditions, expected, actual). step: call BEFORE doing each step, with step (a short title) and how (what a person does, in plain words, with the details that matter, e.g. "normal reload, not a hard reload"); without how, the report lists your actions. The previous step is closed with its requests (with requestIds) and a screenshot, and returned.',
    'note: with requestId, say what that API does (purpose), compare fields (expected vs actual; token-like values are shortened in the report) or add a note; it becomes a key request with its body and a cURL to replay it. Without requestId, note adds a line to the current step.',
    'update: change the report fields, attempts ({reproduced, total}) or hypothesis (shown as a hypothesis, for a developer to confirm). get: the draft, with requestIds. export: write the files (dir: absolute folder, not inside any "." folder under the home folder, ~/Library or the Overtake state folder; default ~/.overtake/reports).',
    'Refer to requests by requestId; never type request details yourself. The report labels your words as yours and the requests and screenshots as captured.',
  ].join(' '),
  inputSchema: {
    tabId,
    action: z.enum(['start', 'step', 'note', 'update', 'get', 'export']),
    title: z.string().max(200).optional().describe('start, update: the bug, e.g. "Add to cart does nothing after a reload".'),
    bugId: z.string().max(60).optional(),
    environment: z.string().max(300).optional().describe('start, update: where and as whom, e.g. "staging, logged in as a test customer". Browser, viewport and time are added automatically.'),
    preconditions: z.array(z.string().max(300)).max(20).optional().describe('start, update: what must be true before step 1.'),
    expected: z.string().max(1000).optional(),
    actual: z.string().max(1000).optional(),
    attempts: z.object({ reproduced: z.number().int().min(0), total: z.number().int().min(1) }).optional(),
    hypothesis: z.string().max(2000).optional(),
    step: z.string().max(200).optional().describe('step: the step title, e.g. "Reload the product page".'),
    how: z.string().max(1000).optional().describe('step: what a person does in this step.'),
    expect: z.string().max(500).optional().describe('step: what should happen after it.'),
    requestId: z.string().optional().describe('note: a requestId from a closed step, browser_report get, an action result or browser_network.'),
    purpose: z.string().max(300).optional().describe('note: what this API does, in a few words.'),
    fields: z.array(field).max(20).optional().describe('note: values compared, expected vs actual.'),
    note: z.string().max(1000).optional(),
    dir: z.string().optional().describe('export: absolute folder to write into.'),
  },
}, wrap(async (a: {
  tabId: number; action: 'start' | 'step' | 'note' | 'update' | 'get' | 'export'; title?: string; bugId?: string; environment?: string; preconditions?: string[]; expected?: string; actual?: string;
  attempts?: { reproduced: number; total: number }; hypothesis?: string; step?: string; how?: string; expect?: string; requestId?: string; purpose?: string; fields?: z.infer<typeof field>[]; note?: string; dir?: string;
}) => {
  const fields = { title: a.title, bugId: a.bugId, environment: a.environment, preconditions: a.preconditions, expected: a.expected, actual: a.actual, attempts: a.attempts, hypothesis: a.hypothesis };
  switch (a.action) {
    case 'start': await engine.spaceOf(a.tabId); return reports.start(a.tabId, fields);
    case 'update': return reports.update(a.tabId, fields);
    case 'step': return reports.step(a.tabId, { title: a.step, how: a.how, expect: a.expect });
    case 'note': return reports.note(a.tabId, { requestId: a.requestId, purpose: a.purpose, fields: a.fields, note: a.note });
    case 'get': return reports.get(a.tabId);
    case 'export': return reports.export(a.tabId, a.dir);
  }
}));

// ---------------------------------------------------------------------------
// Recordings

server.registerTool('browser_record', {
  description: [
    'Record the page while you work, for a person to watch how a bug reproduces: the page as it changes, your clicks and typing, and, with a browser_report on the same tab, its steps and requests as captions.',
    'start: begin on this tab. The Overtake dock and visual effects are hidden while recording. live (default true) keeps your real cursor in the recording; live false hides it too and draws a cursor and clicks at export. maxMinutes: stops by itself after it (default 5, max 15).',
    'stop: end it; returns the recording id. status: frames and size so far.',
    'export (recording id): format html (default) writes recording.html, a player page with the steps beside the video, no extra software; frames up to 60 MB are embedded (one file to share), above that the page reads the frames/ folder next to it (selfContained false: share the whole folder); mp4 or gif need ffmpeg (FFMPEG_MISSING if not installed: never install it without asking the user). skipIdle (default true) shortens waits longer than maxIdleMs.',
    'Recordings are kept 7 days in ~/.overtake/recordings. Page content in the frames is not masked: record test accounts.',
  ].join(' '),
  inputSchema: {
    tabId: tabId.optional().describe('start, stop, status: the tab.'),
    action: z.enum(['start', 'stop', 'status', 'export']),
    live: z.boolean().optional(),
    maxMinutes: z.number().min(0.1).max(15).optional(),
    recording: z.string().optional().describe('export: the recording id from stop.'),
    format: z.enum(['html', 'mp4', 'gif']).optional(),
    skipIdle: z.boolean().optional(),
    maxIdleMs: z.number().int().min(300).max(10000).optional(),
  },
}, wrap(async (a: { tabId?: number; action: 'start' | 'stop' | 'status' | 'export'; live?: boolean; maxMinutes?: number; recording?: string; format?: 'html' | 'mp4' | 'gif'; skipIdle?: boolean; maxIdleMs?: number }) => {
  if (a.action === 'export') {
    if (!a.recording) throw new OvertakeError('BAD_REQUEST', 'export needs recording (the id from stop).');
    return recorder.export(a.recording, { format: a.format, skipIdle: a.skipIdle, maxIdleMs: a.maxIdleMs });
  }
  if (a.tabId === undefined) throw new OvertakeError('BAD_REQUEST', `${a.action} needs tabId.`);
  switch (a.action) {
    case 'start': await engine.spaceOf(a.tabId); return recorder.start(a.tabId, { live: a.live, maxMinutes: a.maxMinutes });
    case 'stop': return recorder.stop(a.tabId);
    case 'status': return recorder.status(a.tabId);
  }
}));

server.registerTool('browser_click', {
  description: 'Click an element with real CDP mouse input (the visible agent cursor glides there). Verifies the element is the top hit target unless force. Returns navigation, popups and dialogs observed, and disabled: true when the element was disabled (the page most likely ignored the click).',
  inputSchema: {
    tabId, target, button: z.enum(['left', 'right', 'middle']).default('left'), clickCount: z.number().int().min(1).max(3).default(1), force: z.boolean().default(false),
    humanlike: z.boolean().default(false).describe('Also send real pointer moves along the path (slower; for pages that react to hover on the way).'),
    label: z.string().max(60).optional().describe('3-6 word description shown next to the agent cursor.'), ...actionOpts, ...snapshotOpts,
  },
}, wrap(async (a: { tabId: number; target: string; button: 'left' | 'right' | 'middle'; clickCount: number; force: boolean; humanlike: boolean; label?: string } & ActionOpts & SnapshotOpts) => act(a, () => engine.click(a.tabId, a.target, a))));

server.registerTool('browser_hover', { description: 'Move the mouse over an element.', inputSchema: { tabId, target, label: z.string().max(60).optional() } },
  wrap(async (a: { tabId: number; target: string; label?: string }) => engine.hover(a.tabId, a.target, a.label)));

server.registerTool('browser_select', {
  description: 'Choose option(s) in a native <select> by value or visible label (several for a multiple select). Checks the element like a click (visible, on top). For a custom dropdown built from other elements, click it and then click the option instead.',
  inputSchema: { tabId, target, values: z.union([z.string(), z.array(z.string()).min(1).max(100)]).describe('Option value or visible label, or a list for a multiple select.'), force: z.boolean().default(false), label: z.string().max(60).optional(), ...actionOpts, ...snapshotOpts },
}, wrap(async (a: { tabId: number; target: string; values: string | string[]; force: boolean; label?: string } & ActionOpts & SnapshotOpts) => act(a, () => engine.select(a.tabId, a.target, a.values, a))));

server.registerTool('browser_type', {
  description: 'Type text. With target, clicks it first; when the target is a text field and the page then moves the focus elsewhere or removes the field, nothing is typed and the error names what has the focus (retrying is safe). receivedBy names the element that took the text when it is not the target itself (the field a label is for, a field inside the target). clear replaces existing text; submit presses Enter; slowly sends per-key events instead of a single insertText; use it for canvas-based editors (spreadsheets, some code editors), which often ignore bulk text insertion. Returns the focused field\'s value afterwards (also inside iframes; null when focus is not on an editable field; long values are cut).',
  inputSchema: { tabId, text: z.string(), target: target.optional(), clear: z.boolean().default(false), submit: z.boolean().default(false), slowly: z.boolean().default(false), label: z.string().max(60).optional(), ...actionOpts, ...snapshotOpts },
}, wrap(async (a: { tabId: number; text: string; target?: string; clear: boolean; submit: boolean; slowly: boolean; label?: string } & ActionOpts & SnapshotOpts) => act(a, () => engine.type(a.tabId, a))));

server.registerTool('browser_press', {
  description: 'Press a key or chord, Playwright syntax: "Enter", "Tab", "Shift+Tab", "ControlOrMeta+a", "ArrowDown".',
  inputSchema: { tabId, keys: z.string(), repeat: z.number().int().min(1).max(50).default(1), ...actionOpts, ...snapshotOpts },
}, wrap(async (a: { tabId: number; keys: string; repeat: number } & ActionOpts & SnapshotOpts) => act(a, () => engine.press(a.tabId, a.keys, a.repeat))));

server.registerTool('browser_scroll', {
  description: 'Scroll with real mouse-wheel input at an element or the viewport center. Positive dy scrolls down.',
  inputSchema: { tabId, target: target.optional(), dx: z.number().default(0), dy: z.number().default(600), label: z.string().max(60).optional() },
}, wrap(async (a: { tabId: number; target?: string; dx: number; dy: number; label?: string }) => engine.scroll(a.tabId, a)));

server.registerTool('browser_drag', { description: 'Drag with real mouse input from one target to another. Works for pointer-event drags and native HTML5 drag and drop (draggable elements, SortableJS, react-dnd): when the page starts a native drag, it is completed with real drag events carrying the page\'s own drag data. Returns kind: "pointer" or "html5". Native drags into or out of a cross-site iframe are cancelled with an error. Snapshots mark native drag sources [draggable].', inputSchema: { tabId, from: target, to: target, label: z.string().max(60).optional(), ...actionOpts, ...snapshotOpts } },
  wrap(async (a: { tabId: number; from: string; to: string; label?: string } & ActionOpts & SnapshotOpts) => act(a, () => engine.drag(a.tabId, a.from, a.to, a.label))));

server.registerTool('browser_upload', {
  description: 'Upload local files: target an <input type=file> directly, or a button/area that opens the file chooser (it is clicked and the chooser is answered). Paths must be absolute. Files in home dot-folders (~/.ssh, ~/.config), ~/Library and the Overtake state folder (except its reports, recordings and captures) are refused.',
  inputSchema: { tabId, target, files: z.array(z.string()).min(1).max(20).describe('Absolute file paths.'), label: z.string().max(60).optional() },
}, wrap(async (a: { tabId: number; target: string; files: string[]; label?: string }) => engine.upload(a.tabId, a.target, a.files, a.label)));

server.registerTool('browser_downloads', {
  description: 'Downloads started from your Space. list; wait (for downloadId, or the newest download started since sinceMs, default the last 15 s) until it completes; save (copy a completed download to an absolute path; refuses an existing file unless overwrite is true, and any "." file or folder under the home folder, ~/Library and the Overtake state folder). Files land in the user\'s normal download folder first.',
  inputSchema: {
    spaceId, action: z.enum(['list', 'wait', 'save']).default('list'), downloadId: z.number().int().optional(),
    sinceMs: z.number().int().optional().describe('Epoch ms; wait picks the newest download started after this.'),
    timeoutMs: z.number().int().min(0).max(600_000).default(30_000), path: z.string().optional().describe('save: absolute destination path.'),
    overwrite: z.boolean().optional().describe('save: replace an existing file at path. Default false.'),
  },
}, wrap(async (a: { spaceId: number; action: 'list' | 'wait' | 'save'; downloadId?: number; sinceMs?: number; timeoutMs: number; path?: string; overwrite?: boolean }) => engine.downloads(a.spaceId, a)));

server.registerTool('browser_dialog', { description: 'Accept or dismiss an open JavaScript alert/confirm/prompt.', inputSchema: { tabId, accept: z.boolean(), promptText: z.string().optional() } },
  wrap(async (a: { tabId: number; accept: boolean; promptText?: string }) => engine.dialog(a.tabId, a.accept, a.promptText)));

// ---------------------------------------------------------------------------
// Advanced CDP

server.registerTool('browser_intercept', {
  description: 'Intercept network requests in a tab (CDP Fetch): add a rule that fulfills (mock) or blocks matching URLs (glob with *), remove/clear rules, or list them. Rules also apply to requests made inside the tab\'s cross-site iframes. Interception is lifted automatically while the human has control.',
  inputSchema: { tabId, action: z.enum(['add', 'remove', 'list', 'clear']), urlPattern: z.string().optional(), block: z.boolean().optional(), status: z.number().int().optional(), body: z.string().optional(), contentType: z.string().optional(), headers: z.record(z.string(), z.string()).optional(), ruleId: z.number().int().optional() },
}, wrap(async (a: { tabId: number; action: 'add' | 'remove' | 'list' | 'clear' } & Record<string, unknown>) => engine.intercept(a.tabId, a as Parameters<Engine['intercept']>[1])));

server.registerTool('browser_emulate', {
  description: `Device/viewport emulation. Presets: ${Object.keys(DEVICES).join(', ')}. Or set width/height/deviceScaleFactor/mobile, userAgent, touch, colorScheme, offline. New width/height without touch set touch from mobile; a device without a user agent restores the browser's own. reset clears all. The emulation is lifted while the user has control of the Space (hand-off, take over) and applied again when you get control back.`,
  inputSchema: { tabId, device: z.string().optional(), width: z.number().int().optional(), height: z.number().int().optional(), deviceScaleFactor: z.number().optional(), mobile: z.boolean().optional(), userAgent: z.string().optional(), touch: z.boolean().optional(), colorScheme: z.enum(['light', 'dark']).optional(), offline: z.boolean().optional(), reset: z.boolean().optional() },
}, wrap(async (a: { tabId: number } & Record<string, unknown>) => engine.emulate(a.tabId, a as Parameters<Engine['emulate']>[1])));

server.registerTool('browser_trace', {
  description: 'Performance tracing: start, then stop to save a Chrome trace JSON (loadable in DevTools Performance) with a metrics summary. path: absolute file (same location rules as browser_screenshot; an existing file is refused unless overwrite is true, and the trace keeps running for a retry; if the path fails once the trace has ended, it is saved under ~/.overtake/captures with a warning); default ~/.overtake/captures.',
  inputSchema: {
    tabId, action: z.enum(['start', 'stop']),
    categories: z.array(z.string()).optional().describe('Trace categories (default: the page timeline). Only categories about the page itself are accepted: devtools.timeline, disabled-by-default-devtools.timeline, disabled-by-default-devtools.timeline.frame, disabled-by-default-devtools.timeline.stack, disabled-by-default-v8.cpu_profiler, v8.execute, v8, blink.user_timing, blink.console, loading, latencyInfo.'),
    path: z.string().optional(),
    overwrite: z.boolean().optional().describe('stop: replace an existing file at path. Default false.'),
  },
}, wrap(async (a: { tabId: number; action: 'start' | 'stop'; categories?: string[]; path?: string; overwrite?: boolean }) => (a.action === 'start' ? engine.traceStart(a.tabId, a.categories) : engine.traceStop(a.tabId, a.path, !!a.overwrite))));

server.registerTool('browser_debug', {
  description: 'JavaScript debugger: enable, set_breakpoint (url|urlRegex + 1-based line, optional condition), remove_breakpoint, pause, resume, step_over, step_into, step_out, state (call frames + locals), evaluate (on the top paused frame), disable.',
  inputSchema: { tabId, action: z.enum(['enable', 'disable', 'set_breakpoint', 'remove_breakpoint', 'pause', 'resume', 'step_over', 'step_into', 'step_out', 'state', 'evaluate']), url: z.string().optional(), urlRegex: z.string().optional(), line: z.number().int().optional(), column: z.number().int().optional(), condition: z.string().optional(), breakpointId: z.string().optional(), expression: z.string().optional() },
}, wrap(async (a: { tabId: number; action: string } & Record<string, unknown>) => engine.debug(a.tabId, a as Parameters<Engine['debug']>[1])));

server.registerTool('browser_cdp', {
  description: 'Send any Chrome DevTools Protocol command to a tab you control (validated; Input.* goes through the input gate; profile-wide commands (cookies, cache, background services, web apps, extensions) are denied, and commands that name an origin, url to load, storage key or cookie domain must name the tab\'s own site; credentials in results such as headers, cookie values and token fields are masked). Use sessionId (browser_frames) for out-of-process iframes. Events arrive in browser_events.',
  inputSchema: { tabId, method: z.string().regex(/^[A-Z][A-Za-z]+\.[a-z][A-Za-z]+$/), params: z.record(z.string(), z.unknown()).default({}), sessionId: z.string().optional() },
}, wrap(async (a: { tabId: number; method: string; params: Record<string, unknown>; sessionId?: string }) => {
  if (a.method.startsWith('Network.') || a.method.startsWith('Runtime.') || a.method.startsWith('Page.')) await engine.ensureTab(a.tabId);
  // Raw results can carry credentials (headers, cookies, bodies); mask them like browser_network does.
  return redactCdp(await engine.rawCdp(a.tabId, a.method, a.params, a.sessionId));
}));

server.registerTool('browser_capabilities', { description: 'Probe which CDP domains work on this tab through the extension-owned debugger, and whether the browser-level input gate is available.', inputSchema: { tabId } },
  wrap(async ({ tabId }: { tabId: number }) => client.request('capabilities', { tabId }, 60_000)));

// While this server runs, its release folder is kept (browser_run and recording export load
// files from it). No-op when it runs from the checkout.
const unmarkVersion = markVersionInUse(overtakeHome(), fileURLToPath(import.meta.url));
process.on('exit', unmarkVersion);

await server.connect(new StdioServerTransport());
process.stdin.on('end', () => {
  client.close();
  process.exit(0);
});

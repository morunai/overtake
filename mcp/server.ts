#!/usr/bin/env node
// Overtake MCP server (stdio). Claude Code launches one per session; each gets its
// own agent identity, so concurrent sessions own separate Spaces safely.

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import { BrokerClient } from './broker-client.ts';
import { Engine, DEVICES, type SaveTo } from './engine.ts';
import { redactCdp } from './redact.ts';
import { activeRuns, readScriptFile, runScript, scriptName } from './run.ts';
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
import { capResult, type Content, type ToolResult } from './result-size.ts';
import { appendFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

// Every tool definition is sent to the model, in many clients all of them with each session: say
// what an agent needs to choose and call the tool, once. Edge cases belong in the error or result
// that reports them. tests/unit/server-load.test.ts keeps the total size.
const textSelectors = 'text=File: contains it, any case (a whole match first); text="File": the whole text exactly.';
// Keep this under 4,000 characters: Claude Code cuts server instructions at about 4,096 and drops
// the rest. Control and hand-off come first, so that a client that cuts earlier still passes them on.
// What a tool description or an error message already says in full does not need repeating here.
const INSTRUCTIONS = `Overtake drives the user's real Google Chrome through agent Spaces (dedicated windows), with explicit human/agent control.
Rules:
- A USER_IN_CONTROL error is a hard stop: the human took over. Do not retry or route around it. Tell the user, and resume only after they give control back (space_wait_for_control can wait for that).
- When the user must act (login without provided credentials, CAPTCHA, 2FA, permission prompts), call space_handoff with a short reason, end your turn, and resume later with space_resume. A CERT_ERROR (untrusted certificate) cannot be bypassed: hand off so the user clicks "Proceed" once, then navigate again.
- Work inside a Space you own. Create one per user goal (spaces_create), keep using its spaceId, and close it with spaces_close when finished (user-opened tabs are protected and kept).
- A TIMEOUT from browser_click, browser_type, browser_press or browser_drag means none of its input reached the page, so retrying is safe, unless the message says "The action ran": then only its waitForText or download failed, and repeating it would do it twice: check the page instead. INPUT_INTERRUPTED means some of the input reached the page, or may have (the message says what is known): check the page before you act again.
- INPUT_BLOCKED means Chrome held the input back, most likely a dialog of Chrome itself covers the tab, which page screenshots do not show. Hand off so the user closes it. Then retry only if the message says to; when it says earlier input of the action went out first (or may have), check the page and do only what is missing.
- An alert, confirm, prompt or "Leave site?" that opens is in the result (dialog) or the error. The page answers nothing (DIALOG_OPEN) until browser_dialog answers it; then check the page before you repeat anything.
- SPACE_CLOSED or TAB_CLOSED means the Space or tab is gone. Do not retry on it; tell the user or create a new Space. A tab that closed itself after starting a download says so: get the file with browser_downloads.
- Choose targets from browser_snapshot (@refs), then act on them. Where a tool takes snapshot: true, pass it when you need to see the page afterwards, instead of a separate browser_snapshot call. On big pages pass root to browser_snapshot. Use screenshots for visual checks and canvas-like pages; read data with browser_evaluate or browser_run.
- For many steps or repeated flows (test suites, many forms or pages, a multi-step task in a heavy web app), write a script file once and run it with browser_run instead of one tool call per step. Re-run the same file after fixing it.
- Selectors (CSS, text=, xpath=) and snapshots reach into iframes: the top document is searched first. Use browser_select for native <select> dropdowns, not browser_evaluate.
- Do not guess with fixed delays: pass waitFor to browser_navigate, or use browser_wait with a selector, or with textGone (e.g. "Running...") when you do not know the final wording. To confirm an action worked, pass waitForText (e.g. "Saved") to browser_click, browser_type, browser_select, browser_press or browser_drag.
- Action results list the requests the page made (analytics and telemetry only as a count), a modal the action opened, and navigated: "same-document" for a route change; url and title only when they changed.
- To show a person how to reproduce a bug, build a report while you reproduce it: browser_report start, step before each step (in plain words), note the key requests by requestId (expected vs actual), then export.
- To show it as a video too, browser_report start and browser_record start before the first step, and browser_record stop after the last; the export shows the steps beside the page. Never add captions or banners to the page itself: they cover it and change what is recorded. If ffmpeg is missing (mp4, gif), ask the user before installing anything.
- Use browser_cdp for anything the other tools do not cover. Profile-wide cookie/cache operations are denied by design.`;

const client = new BrokerClient();
const engine = new Engine(client);
/** Tool calls and panel buttons this server is working on (see overtake/idle below). */
let running = 0;
const reports = new Reports(engine, () => client.agentName);
const recorder = new Recorder(engine, reports, () => client.agentName);
void recorder.cleanup().catch(() => {});
// Buttons in the side panel that this server carries out for the human.
engine.subscribe((e) => {
  if (e.type !== 'panel') return;
  const work = (p: Promise<unknown>) => {
    running++;
    void p.catch(() => {}).finally(() => running--);
  };
  if (e.action === 'save-report' && reports.active(e.tabId)) work(reports.export(e.tabId));
  if (e.action === 'stop-recording' && recorder.active(e.tabId)) {
    work(recorder.stop(e.tabId, 'the user')
      .then((r) => recorder.export(r.recording))
      .then((x) => engine.panelData(e.tabId, { recording: { file: x.file } })));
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

/** What the SDK gives a call beside its arguments: signal aborts when the client cancels the call. */
type CallExtra = { signal: AbortSignal };

function wrap<A>(fn: (args: A, extra: CallExtra) => Promise<ToolResult | unknown>) {
  return async (args: A, extra: CallExtra): Promise<ToolResult> => {
    try {
      const r = await fn(args, extra);
      if (r && typeof r === 'object' && 'content' in (r as object) && Array.isArray((r as ToolResult).content)) return r as ToolResult;
      return text(r);
    } catch (e) {
      const w = toWireError(e);
      return { isError: true, content: [{ type: 'text', text: `${w.code}: ${w.message}` }] };
    }
  };
}

// Behind the launcher the session moves to a new version by itself, and the launcher says so when
// it cannot (mcp/launcher.ts).
const noticeOnce = process.env.OVERTAKE_LAUNCHER ? () => null : updateNotice(OVERTAKE_VERSION);

/** What tools/list sends for a tool. The SDK's own list adds, to every tool, a $schema line and the
 *  safe-integer limits of each whole number: about 5,000 characters that tell the agent nothing.
 *  The SDK still checks the arguments of a call against the full schema. */
function toolDefinition(name: string, { inputSchema: shape, ...rest }: { description: string; inputSchema: z.ZodRawShape }) {
  const { $schema: _, ...inputSchema } = z.toJSONSchema(z.object(shape), {
    target: 'draft-7', io: 'input',
    override: ({ jsonSchema: j }) => {
      if (j.minimum === Number.MIN_SAFE_INTEGER) delete j.minimum;
      if (j.maximum === Number.MAX_SAFE_INTEGER) delete j.maximum;
    },
  });
  return { name, ...rest, inputSchema: inputSchema as { type: 'object' } };
}
const toolList: ReturnType<typeof toolDefinition>[] = [];

// Time every tool call by name, and keep its result to a size the client can read.
const register = server.registerTool.bind(server);
(server as unknown as { registerTool: typeof register }).registerTool = ((name: string, config: never, cb: (a: unknown, extra: CallExtra) => Promise<ToolResult>) => {
  toolList.push(toolDefinition(name, config));
  const timed = async (a: unknown, extra: CallExtra) => {
    const t0 = Date.now();
    running++;
    const r = capResult(await cb(a, extra).finally(() => running--));
    logCall(name, Date.now() - t0, r.isError ? (r.content[0] as { text: string }).text.split(':')[0] : 'ok');
    // After an update the broker is newer than this process: say so once. Tools keep working.
    const notice = noticeOnce(client.brokerVersion);
    return notice ? { ...r, content: [...r.content, { type: 'text', text: notice }] } : r;
  };
  return register(name, config, timed as never);
}) as typeof register;

const tabId = z.number().int().describe('From spaces_create, spaces_list or browser_tabs.');
const spaceId = z.number().int();
const snapshotOpts = {
  snapshot: z.boolean().default(false).describe('Also return a snapshot of the page afterwards, with fresh @refs.'),
  snapshotScope: z.enum(['viewport', 'full_page']).default('viewport'),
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

const target = z.string().describe(`Snapshot ref "@12", CSS, "text=Sign in", "xpath=//button" or viewport "x,y". ${textSelectors}`);

const actionOpts = {
  waitForText: z.string().min(1).max(200).optional().describe('Wait for text this action makes appear, e.g. "Saved" (text already on the page does not count); else TIMEOUT.'),
  waitTimeoutMs: z.number().int().min(100).max(60_000).default(10_000).describe('For waitForText.'),
  requests: z.boolean().default(true).describe('false: do not list the requests the page made.'),
};
type ActionOpts = { waitForText?: string; waitTimeoutMs?: number; requests?: boolean };

/** Input actions run one at a time per tab, so one action's text, modal or requests
 *  are never credited to another queued behind it. */
const actChains = new Map<number, Promise<unknown>>();

/** How long after an action a modal may still open (a timer, an animation frame) and count. */
const MODAL_SETTLE_MS = 100;
/** How long a script stays on a note while the tab is recorded: its box ends with the next action. */
const NOTE_HOLD_MS = 2500;

/** A click whose download could not be saved did click: its receipt says both. */
function clickReceipt(e: unknown): Record<string, unknown> {
  const receipt = ((e as OvertakeError).data as { receipt?: Record<string, unknown> } | undefined)?.receipt;
  if (!receipt) throw e;
  return receipt;
}

/** Run an input action: watch for waitForText and note the open modals from before it starts,
 *  then add what it caused to the receipt (the text appearing, the requests the page made, a
 *  modal it opened) and the snapshot. */
async function act(a: { tabId: number } & SaveTo & ActionOpts & SnapshotOpts, run: () => Promise<unknown>): Promise<ToolResult> {
  const prev = actChains.get(a.tabId) ?? Promise.resolve();
  const mine = prev.catch(() => {}).then(async () => {
    const t0 = Date.now();
    // The watch outlives the action plus the wait by a margin, then stops itself.
    const watch = a.waitForText ? await engine.watchText(a.tabId, a.waitForText, (a.waitTimeoutMs ?? 10_000) + 60_000 + (a.saveTo === undefined ? 0 : a.downloadTimeoutMs ?? 60_000)) : undefined;
    let r: Record<string, unknown>;
    let token: string | undefined;
    let started = 0;
    let ran = 0;
    try {
      token = await engine.markModals(a.tabId);
      started = Date.now();
      r = (await run()) as Record<string, unknown>;
      ran = Date.now(); // before waitForText: a modal has that wait to open in too
      // With a JavaScript dialog open the page shows nothing new until it is answered.
      if (watch) r = { ...r, ...(r.dialog ? { appeared: false } : await engine.awaitText(a.tabId, watch, a.waitForText!, a.waitTimeoutMs ?? 10_000)) };
    } finally {
      if (watch) await engine.unwatchText(a.tabId, watch);
    }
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
    // One that opened since the receipt was taken (a timer, a reply from the server).
    const dialog = engine.pendingDialog(a.tabId);
    if (dialog && !r.dialog) r.dialog = dialog;
    // Nor had a download begun yet, maybe.
    const late = r.downloads ? {} : await engine.startedDownload(a.tabId, { at: started });
    const saved = r.download as { downloadId?: number } | undefined;
    if (!saved) Object.assign(r, late);
    // Further ones of a click whose download was saved.
    else if (a.saveTo !== undefined && late.downloads) r.otherDownloads = late.downloads.filter((d) => (d as typeof saved).downloadId !== saved.downloadId);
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

server.registerTool('spaces_list', { description: 'List Spaces with owner, control state (AGENT_CONTROL, AGENT_PAUSED, USER_CONTROL, STOPPED), status and tabs. `you` is your agent key. scripts: your browser_run calls still running there.', inputSchema: {} },
  wrap(async () => {
    const spaces = (await engine.listSpaces()).map((s) => {
      const scripts = [...activeRuns].filter((r) => r.spaceId === s.spaceId).map((r) => ({ tabId: r.tabId, step: r.step, seconds: Math.round((Date.now() - r.startedAt) / 1000) }));
      return scripts.length ? { ...s, scripts } : s;
    });
    return { you: client.agentKey, name: client.agentName, browser: client.browser, spaces };
  }));

server.registerTool('spaces_create', {
  description: 'Create an agent Space: your own Chrome window with one tab, opened without taking focus. Returns spaceId and tabId. Spaces share the Chrome profile (cookies, logins).',
  inputSchema: { name: z.string().min(1).max(80).describe('Unique, descriptive goal name.'), url: z.string().optional().describe('Initial URL (default about:blank).') },
}, wrap(async ({ name, url }: { name: string; url?: string }) => {
  checkPageUrl(url);
  const s = await client.request<{ spaceId: number; tabs: { tabId: number }[] }>('spaces.create', { name, url });
  return { ...s, tabId: s.tabs[0]?.tabId };
}));

server.registerTool('spaces_close', { description: 'Close a Space you own and its agent tabs. Refused while the user has taken it over or paused you. With user-opened tabs it is released instead. closed: false: the window is still open; note says why.', inputSchema: { spaceId } },
  wrap(async ({ spaceId }: { spaceId: number }) => client.request('spaces.close', { spaceId })));

server.registerTool('spaces_switch', { description: 'Bring your Space window to the front. It takes focus from the user: only when asked.', inputSchema: { spaceId } },
  wrap(async ({ spaceId }: { spaceId: number }) => client.request('spaces.switch', { spaceId })));

server.registerTool('spaces_rename', { description: 'Rename a Space you own.', inputSchema: { spaceId, name: z.string().min(1).max(80) } },
  wrap(async (a: { spaceId: number; name: string }) => client.request('spaces.rename', a)));

server.registerTool('space_claim', { description: 'Claim an existing Space you released, that has no owner, or whose agent disconnected; others, or one the user stopped, only when the user asks. Refused while the user has taken it over or paused you, even after a release or reconnect.', inputSchema: { spaceId } },
  wrap(async ({ spaceId }: { spaceId: number }) => client.request('space.claim', { spaceId })));

server.registerTool('space_release', { description: 'Give up a Space and keep its tabs open for the user.', inputSchema: { spaceId } },
  wrap(async ({ spaceId }: { spaceId: number }) => client.request('space.release', { spaceId })));

server.registerTool('space_handoff', {
  description: 'Hand control to the human (login, CAPTCHA, 2FA, a decision); the page shows your reason. End your turn afterwards; space_resume when the user says so.',
  inputSchema: { spaceId, reason: z.string().max(200).describe('What the user should do, shown in the dock.') },
}, wrap(async (a: { spaceId: number; reason: string }) => client.request('space.handoff', a)));

server.registerTool('space_resume', { description: 'Take control back after your own space_handoff. Fails while the human holds a Take Over (they must press "Return to agent").', inputSchema: { spaceId } },
  wrap(async ({ spaceId }: { spaceId: number }) => client.request('space.resume', { spaceId })));

server.registerTool('space_wait_for_control', {
  description: 'Wait until the human gives this Space back, or until timeout; does not take control. Returns inControl; a note says when space_claim is needed.',
  inputSchema: { spaceId, timeoutMs: z.number().int().min(0).max(600_000).default(60_000) },
}, wrap(async ({ spaceId, timeoutMs }: { spaceId: number; timeoutMs: number }) => engine.waitForControl(spaceId, timeoutMs)));

server.registerTool('space_status', { description: 'Set the short status shown in the dock and overview.', inputSchema: { spaceId, text: z.string().max(120) } },
  wrap(async (a: { spaceId: number; text: string }) => client.request('space.setStatus', a)));

server.registerTool('space_mark_error', { description: 'Mark the task as failed with a reason the user sees (keeps the Space).', inputSchema: { spaceId, message: z.string().max(300) } },
  wrap(async (a: { spaceId: number; message: string }) => client.request('space.markError', a)));

// ---------------------------------------------------------------------------
// Tabs and navigation

server.registerTool('browser_tabs', {
  description: 'Tabs of a Space. list (managed: you may operate it; tabs the user opened in your Space show no url or title until adopted), new, close (one you opened), select, adopt (take over a user-opened tab in your Space).',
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
  description: 'Open url, or reload the page, and wait for load. When the page keeps changing after load, pass waitFor.',
  inputSchema: {
    tabId, url: z.string().optional().describe('Not with reload.'),
    reload: z.boolean().optional().describe('Reload the current page.'),
    ignoreCache: z.boolean().optional().describe('reload: bypass the cache (a hard reload).'),
    waitUntil: z.enum(['load', 'commit', 'none']).default('load'), timeoutMs: z.number().int().max(120_000).default(30_000),
    waitFor: z.string().optional().describe(`Selector or "text=..." that must be visible before this returns, else TIMEOUT. ${textSelectors}`),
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
  description: 'Wait until all given conditions hold. INTERRUPTED: a popup opened over the page meanwhile; nothing was clicked.',
  inputSchema: {
    tabId, delayMs: z.number().int().min(0).max(120_000).optional().describe('Plain pause.'),
    onInterrupt: z.enum(['error', 'ignore']).optional().describe('ignore: wait on behind a popup.'),
    selector: z.string().optional().describe(`CSS, "xpath=..." or "text=...". ${textSelectors}`), state: z.enum(['visible', 'attached', 'hidden']).optional(), text: z.string().optional(),
    textGone: z.string().optional().describe('Text that must no longer show, e.g. "Loading...", when you do not know what replaces it.'), urlIncludes: z.string().optional(),
    function: z.string().optional().describe('JS expression, truthy = done (may be async).'), networkIdleMs: z.number().int().optional(), load: z.boolean().optional(),
    timeoutMs: z.number().int().max(120_000).default(10_000), ...snapshotOpts,
  },
}, wrap(async (a: { tabId: number } & SnapshotOpts & Record<string, unknown>) => {
  const { snapshot, snapshotScope, ...cond } = a;
  return afterAction(a.tabId, await engine.wait(a.tabId, cond as Parameters<Engine['wait']>[1]), { snapshot, snapshotScope });
}));

// ---------------------------------------------------------------------------
// Observation

server.registerTool('browser_snapshot', {
  description: 'Accessibility snapshot of the page and its iframes, with @refs to act on. Default: the viewport; full_page for everything, root for one part of a big page. @refs last until the page navigates.',
  inputSchema: {
    tabId, scope: z.enum(['viewport', 'full_page']).default('viewport'), maxLines: z.number().int().min(50).max(5000).optional(),
    root: z.string().optional().describe('Only this element or iframe, by @ref or selector, e.g. "main": its whole subtree, not just the viewport.'),
  },
}, wrap(async (a: { tabId: number; scope: 'viewport' | 'full_page'; maxLines?: number; root?: string }) => {
  return text(snapshotText(await engine.snapshot(a.tabId, a)));
}));

server.registerTool('browser_screenshot', {
  description: 'Screenshot of the viewport (default), the full page or one element, for visual checks; read data with browser_evaluate or browser_run. Divide image coordinates by the returned scale before you click (1 unless hiDpi or pinch zoom). Images over 4.5 MB are only saved, by default in ~/.overtake/captures. path: not in "." folders of the home folder, ~/Library or the Overtake state folder.',
  inputSchema: {
    tabId, fullPage: z.boolean().default(false), target: target.optional(), format: z.enum(['png', 'jpeg', 'webp']).default('png'), quality: z.number().int().min(1).max(100).optional(),
    path: z.string().optional().describe('Absolute path to save to; the image is then not returned unless inline is true.'),
    overwrite: z.boolean().optional().describe('Replace an existing file.'),
    inline: z.boolean().optional().describe('Return the image. Default: only without path.'), includeOverlay: z.boolean().default(false),
    hiDpi: z.boolean().default(false).describe('Device pixels (sharper).'),
  },
}, wrap(async (a: { tabId: number; fullPage: boolean; target?: string; format: 'png' | 'jpeg' | 'webp'; quality?: number; path?: string; overwrite?: boolean; inline?: boolean; includeOverlay: boolean; hiDpi: boolean }) => {
  const r = await engine.screenshot(a.tabId, a);
  const meta = { mimeType: r.mimeType, bytes: r.bytes, savedTo: r.savedTo, viewport: r.viewport, contentSize: r.contentSize, clip: r.clip, fullPage: r.fullPage, scale: r.scale, note: r.note };
  const content: Content[] = [{ type: 'text', text: JSON.stringify(meta) }];
  if (r.data && (a.inline ?? !a.path)) content.unshift({ type: 'image', data: r.data, mimeType: r.mimeType });
  return { content };
}));

server.registerTool('browser_evaluate', {
  description: 'Evaluate JavaScript in the page (console-style, top-level await) and return its JSON value: the way to read data. Pass expression or file. frameId (browser_frames) for an iframe.',
  inputSchema: {
    tabId, expression: z.string().optional(), file: z.string().optional().describe('Absolute path to a .js file to evaluate instead of expression.'),
    frameId: z.string().optional(), awaitPromise: z.boolean().default(true), timeoutMs: z.number().int().max(120_000).optional(),
  },
}, wrap(async (a: { tabId: number; expression?: string; file?: string; frameId?: string; awaitPromise: boolean; timeoutMs?: number }) => {
  if (!!a.expression === !!a.file) throw new OvertakeError('BAD_REQUEST', 'Pass exactly one of expression or file.');
  if (a.file && isAbsolute(a.file)) checkHostPath(a.file, 'read');
  return engine.evaluate(a.tabId, a.file ? readScriptFile(a.file) : a.expression!, a);
}));

server.registerTool('browser_run', {
  description: [
    'Run a whole flow as one script in this tab: the preferred way for multi-step tasks, since only its result, logs and a short trail of the calls come back. Pass script, or file (write it once, re-run it after fixes).',
    'The script is the body of an async function. Its calls use the same real input, checks and targets as the tools (a target must be a non-empty string; only type() and scroll() take null for none):',
    'click(target, {button, clickCount, force, humanlike, label, saveTo, downloadTimeoutMs}), type(target|null, text, {clear, submit, slowly}), fill(target, text), select(target, valueOrLabel | [values]), press(keys, {repeat}), hover(target), scroll({target, dx, dy}), drag(from, to), upload(target, files), dialog(accept, promptText),',
    'navigate(url, {waitFor, waitUntil, timeoutMs}), reload({ignoreCache, waitFor}), wait(selector | ms | {selector, state, text, textGone, urlIncludes, function, networkIdleMs, load, timeoutMs, onInterrupt}), sleep(ms), snapshot({scope, root}) -> text with @refs, url(), evaluate(expressionOrFunction, ...args) -> value in the page,',
    'assert(condition, message), log(...values), args, step(title, {how, expect}) and note(text, {target, holdMs}) for a browser_report on this tab (a note with a target is a box around it in the report and the recording; the script then waits holdMs, by default 2500 while recording, so it can be read).',
    'Errors are thrown (e.code, e.message). An uncaught one fails the run with the step, the line and a snapshot. USER_IN_CONTROL, STOPPED and SPACE_CLOSED end the script at once and cannot be caught.',
  ].join(' '),
  inputSchema: {
    tabId,
    file: z.string().optional().describe('Absolute path to a .js, .mjs or .cjs file (max 1 MB).'),
    script: z.string().max(100_000).optional().describe('The script inline.'),
    args: z.unknown().optional().describe('JSON value the script sees as args.'),
    timeoutMs: z.number().int().min(1000).max(600_000).default(120_000),
    maxSteps: z.number().int().min(1).max(5000).default(1000).describe('Limit on calls.'),
    ...snapshotOpts,
  },
}, wrap(async (a: { tabId: number; file?: string; script?: string; args?: unknown; timeoutMs: number; maxSteps: number } & SnapshotOpts, { signal }) => {
  if (!!a.file === !!a.script) throw new OvertakeError('BAD_REQUEST', 'Pass exactly one of file or script.');
  if (a.file && isAbsolute(a.file)) checkHostPath(a.file, 'read');
  const code = a.file ? readScriptFile(a.file) : a.script!;
  const r = await runScript(engine, client, {
    tabId: a.tabId, code, filename: a.file || scriptName(), args: a.args, timeoutMs: a.timeoutMs, maxSteps: a.maxSteps, signal,
    onStep: (title, o) => reports.step(a.tabId, { title, how: o.how, expect: o.expect }),
    onNote: async (text, o) => {
      await reports.note(a.tabId, { note: text, target: o.target });
      return { holdMs: o.target && recorder.active(a.tabId) ? NOTE_HOLD_MS : 0 };
    },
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
  description: 'Network traffic since the tab was first used: list (filters), get (headers, post data, body of a requestId), clear. Credentials are masked. whileUserHadControl: made while the user had control.',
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
  description: 'Console messages, uncaught exceptions with stacks and browser log entries, also from while the user had control.',
  inputSchema: { tabId, level: z.string().optional().describe('Filter, e.g. "error", "exception", "warning".'), sinceSeq: z.number().int().optional(), limit: z.number().int().max(400).default(100) },
}, wrap(async (a: { tabId: number; level?: string; sinceSeq?: number; limit: number }) => {
  await engine.ensureTab(a.tabId);
  return { entries: engine.consoleEntries(a.tabId, a) };
}));

server.registerTool('browser_events', {
  description: 'CDP events received for a tab, for domains you enabled with browser_cdp.',
  inputSchema: { tabId, methodPrefix: z.string().optional(), sinceSeq: z.number().int().optional(), limit: z.number().int().max(500).default(50) },
}, wrap(async (a: { tabId: number; methodPrefix?: string; sinceSeq?: number; limit: number }) => ({ latestSeq: engine.latestSeq(), events: engine.events(a.tabId, a) })));

server.registerTool('browser_frames', { description: 'Frame tree, with the CDP session ids of out-of-process iframes. owner is an @ref for the <iframe> element (a snapshot root or a target), ownerElement a selector for it in its own document.', inputSchema: { tabId } },
  wrap(async ({ tabId }: { tabId: number }) => engine.frames(tabId)));

// ---------------------------------------------------------------------------
// Input (real CDP Input events behind the Overtake input gate)

// ---------------------------------------------------------------------------
// Repro reports

const field = z.object({ name: z.string().max(100), expected: z.string().max(300).optional(), actual: z.string().max(300).optional(), note: z.string().max(300).optional() });
server.registerTool('browser_report', {
  description: [
    'Build a bug repro report while you reproduce the bug, for a person to follow by hand: steps, the requests each caused (credentials masked; those made while the user had control only if you note one by requestId), screenshots and your notes.',
    'start: with title. step: BEFORE doing each step, with step (short title) and how (what a person does, in plain words); it closes the previous step and returns its requests. note: with requestId, what that API does (purpose) and compared fields (expected vs actual): it becomes a key request with a cURL. Without requestId, a line in the current step; with target too, a box around that element with your note beside it: for the one thing the reader has to see, in one short sentence. update: change the fields, attempts or hypothesis. get: the draft. export: writes report.md, report.json and the screenshots.',
    'Refer to requests by requestId; never type request details yourself.',
  ].join(' '),
  inputSchema: {
    tabId,
    action: z.enum(['start', 'step', 'note', 'update', 'get', 'export']),
    title: z.string().max(200).optional().describe('start, update: the bug, e.g. "Add to cart does nothing after a reload".'),
    bugId: z.string().max(60).optional(),
    environment: z.string().max(300).optional().describe('start, update: where and as whom, e.g. "staging, as a test customer" (browser, viewport and time are added).'),
    preconditions: z.array(z.string().max(300)).max(20).optional().describe('start, update: what must be true before step 1.'),
    expected: z.string().max(1000).optional(),
    actual: z.string().max(1000).optional(),
    attempts: z.object({ reproduced: z.number().int().min(0), total: z.number().int().min(1) }).optional(),
    hypothesis: z.string().max(2000).optional(),
    step: z.string().max(200).optional().describe('step: the step title, e.g. "Reload the product page".'),
    how: z.string().max(1000).optional().describe('step: what a person does in this step.'),
    expect: z.string().max(500).optional().describe('step: what should happen after it.'),
    target: z.string().optional().describe('note: the element it is about (not coordinates, not with requestId).'),
    requestId: z.string().optional().describe('note: from a closed step, get, an action result or browser_network.'),
    purpose: z.string().max(300).optional().describe('note: what this API does, in a few words.'),
    fields: z.array(field).max(20).optional().describe('note: values compared, expected vs actual.'),
    note: z.string().max(1000).optional(),
    dir: z.string().optional().describe('export: absolute folder (not in a "." folder of the home folder, ~/Library or the Overtake state folder); default ~/.overtake/reports.'),
  },
}, wrap(async (a: {
  tabId: number; action: 'start' | 'step' | 'note' | 'update' | 'get' | 'export'; title?: string; bugId?: string; environment?: string; preconditions?: string[]; expected?: string; actual?: string;
  attempts?: { reproduced: number; total: number }; hypothesis?: string; step?: string; how?: string; expect?: string; target?: string; requestId?: string; purpose?: string; fields?: z.infer<typeof field>[]; note?: string; dir?: string;
}) => {
  const fields = { title: a.title, bugId: a.bugId, environment: a.environment, preconditions: a.preconditions, expected: a.expected, actual: a.actual, attempts: a.attempts, hypothesis: a.hypothesis };
  switch (a.action) {
    case 'start': await engine.spaceOf(a.tabId); return reports.start(a.tabId, fields);
    case 'update': return reports.update(a.tabId, fields);
    case 'step': return reports.step(a.tabId, { title: a.step, how: a.how, expect: a.expect });
    case 'note': return reports.note(a.tabId, { target: a.target, requestId: a.requestId, purpose: a.purpose, fields: a.fields, note: a.note });
    case 'get': return reports.get(a.tabId);
    case 'export': return reports.export(a.tabId, a.dir);
  }
}));

// ---------------------------------------------------------------------------
// Recordings

server.registerTool('browser_record', {
  description: [
    'Record the page while you work, for a person to watch: the page, your clicks and typing, and beside it the steps and requests of a browser_report on the same tab (start one, or the column only lists your actions). Never add captions or banners to the page itself. Nothing is recorded while the user has control; stop, a release or another owner ends the recording.',
    'start, stop (returns the recording id, and what a viewer may miss: read hints before you export), status, export: html (default, a player page; if the result says it is not selfContained, share the whole folder), mp4 or gif (need ffmpeg: never install it without asking the user).',
    'Kept 7 days. Page content is not masked: record test accounts.',
  ].join(' '),
  inputSchema: {
    tabId: tabId.optional().describe('start, stop, status: the tab.'),
    action: z.enum(['start', 'stop', 'status', 'export']),
    live: z.boolean().optional().describe('start: default true keeps your real cursor in the recording; false draws one at export.'),
    maxMinutes: z.number().min(0.1).max(15).optional().describe('start: stops by itself after it (default 5).'),
    smoothScroll: z.boolean().optional().describe('start: default true; false when the bug depends on timing or scroll events.'),
    recording: z.string().optional().describe('export: the recording id from stop.'),
    format: z.enum(['html', 'mp4', 'gif']).optional(),
    skipIdle: z.boolean().optional().describe('export: shorten waits longer than maxIdleMs (default true).'),
    maxIdleMs: z.number().int().min(300).max(10000).optional(),
    sidebar: z.boolean().optional().describe('export: the steps column and the boxes of notes (default true); false only when the user wants the page alone.'),
    requests: z.boolean().optional().describe('export: the requests under the steps (default true); false for a product demo.'),
    credits: z.boolean().optional().describe('export html: the line that says what was captured and what you wrote (default true); false only when the user asks.'),
  },
}, wrap(async (a: { tabId?: number; action: 'start' | 'stop' | 'status' | 'export'; live?: boolean; maxMinutes?: number; smoothScroll?: boolean; recording?: string; format?: 'html' | 'mp4' | 'gif'; skipIdle?: boolean; maxIdleMs?: number; sidebar?: boolean; requests?: boolean; credits?: boolean }) => {
  if (a.action === 'export') {
    if (!a.recording) throw new OvertakeError('BAD_REQUEST', 'export needs recording (the id from stop).');
    return recorder.export(a.recording, { format: a.format, skipIdle: a.skipIdle, maxIdleMs: a.maxIdleMs, sidebar: a.sidebar, requests: a.requests, credits: a.credits });
  }
  if (a.tabId === undefined) throw new OvertakeError('BAD_REQUEST', `${a.action} needs tabId.`);
  switch (a.action) {
    case 'start': await engine.spaceOf(a.tabId); return recorder.start(a.tabId, { live: a.live, maxMinutes: a.maxMinutes, smoothScroll: a.smoothScroll });
    case 'stop': return recorder.stop(a.tabId);
    case 'status': return recorder.status(a.tabId);
  }
}));

server.registerTool('browser_click', {
  description: 'Click an element with real mouse input. Fails when it is covered, unless force. Returns navigation, popups, dialogs, downloads; disabled: true: most likely ignored.',
  inputSchema: {
    tabId, target, button: z.enum(['left', 'right', 'middle']).default('left'), clickCount: z.number().int().min(1).max(3).default(1), force: z.boolean().default(false),
    humanlike: z.boolean().default(false).describe('Move the pointer along a path (slower).'),
    label: z.string().max(60).optional().describe('3-6 words shown next to the agent cursor.'),
    saveTo: z.string().optional().describe('Save the download this click starts to this absolute file or folder/ path.'),
    downloadTimeoutMs: z.number().optional(), overwrite: z.boolean().optional(), removeOriginal: z.boolean().optional(), ...actionOpts, ...snapshotOpts,
  },
}, wrap(async (a: { tabId: number; target: string; button: 'left' | 'right' | 'middle'; clickCount: number; force: boolean; humanlike: boolean; label?: string } & SaveTo & ActionOpts & SnapshotOpts) => act(a, () => engine.click(a.tabId, a.target, a).catch(clickReceipt))));

server.registerTool('browser_hover', { description: 'Move the mouse over an element.', inputSchema: { tabId, target, label: z.string().max(60).optional() } },
  wrap(async (a: { tabId: number; target: string; label?: string }) => engine.hover(a.tabId, a.target, a.label)));

server.registerTool('browser_select', {
  description: 'Choose option(s) in a native <select>. For a custom dropdown, click it and then the option.',
  inputSchema: { tabId, target, values: z.union([z.string(), z.array(z.string()).min(1).max(100)]).describe('Option value or visible label; a list for a multiple select.'), force: z.boolean().default(false), label: z.string().max(60).optional(), ...actionOpts, ...snapshotOpts },
}, wrap(async (a: { tabId: number; target: string; values: string | string[]; force: boolean; label?: string } & ActionOpts & SnapshotOpts) => act(a, () => engine.select(a.tabId, a.target, a.values, a))));

server.registerTool('browser_type', {
  description: 'Type text with real input. With target, clicks it first. When the page moves the focus away before typing, nothing is typed; during it, part of the text may be in (INPUT_INTERRUPTED). clear replaces the existing text; submit presses Enter; slowly sends per-key events, for canvas editors, one-time code boxes, and date or time fields. Returns the field\'s value (null: focus is not on an editable field); receivedBy: another element took the text; note: what could not be confirmed.',
  inputSchema: { tabId, text: z.string(), target: target.optional(), clear: z.boolean().default(false), submit: z.boolean().default(false), slowly: z.boolean().default(false), label: z.string().max(60).optional(), ...actionOpts, ...snapshotOpts },
}, wrap(async (a: { tabId: number; text: string; target?: string; clear: boolean; submit: boolean; slowly: boolean; label?: string } & ActionOpts & SnapshotOpts) => act(a, () => engine.type(a.tabId, a))));

server.registerTool('browser_press', {
  description: 'Press a key or chord, Playwright names: "Enter", "Shift+Tab", "ControlOrMeta+a", "ArrowDown".',
  inputSchema: { tabId, keys: z.string(), repeat: z.number().int().min(1).max(50).default(1), ...actionOpts, ...snapshotOpts },
}, wrap(async (a: { tabId: number; keys: string; repeat: number } & ActionOpts & SnapshotOpts) => act(a, () => engine.press(a.tabId, a.keys, a.repeat))));

server.registerTool('browser_scroll', {
  description: 'Scroll with the mouse wheel at an element or the viewport center; positive dy is down. moved says what scrolled, or that nothing was seen to; maxY is the end (in scroll for the page).',
  inputSchema: { tabId, target: target.optional(), dx: z.number().default(0), dy: z.number().default(600), label: z.string().max(60).optional() },
}, wrap(async (a: { tabId: number; target?: string; dx: number; dy: number; label?: string }) => engine.scroll(a.tabId, a)));

server.registerTool('browser_drag', { description: 'Drag with real mouse input from one target to another: pointer drags and native HTML5 drag and drop (sources are marked [draggable] in snapshots; not across a cross-site iframe).', inputSchema: { tabId, from: target, to: target, label: z.string().max(60).optional(), ...actionOpts, ...snapshotOpts } },
  wrap(async (a: { tabId: number; from: string; to: string; label?: string } & ActionOpts & SnapshotOpts) => act(a, () => engine.drag(a.tabId, a.from, a.to, a.label))));

server.registerTool('browser_upload', {
  description: 'Upload local files to an <input type=file>, or to a button or area that opens the file chooser. Files in "." folders of the home folder, ~/Library and the Overtake state folder are refused (its reports, recordings and captures are fine).',
  inputSchema: { tabId, target, files: z.array(z.string()).min(1).max(20).describe('Absolute file paths.'), label: z.string().max(60).optional() },
}, wrap(async (a: { tabId: number; target: string; files: string[]; label?: string }) => engine.upload(a.tabId, a.target, a.files, a.label)));

server.registerTool('browser_downloads', {
  description: 'Downloads of your Space: list; wait (for downloadId, or the newest since sinceMs) until complete, in the user\'s download folder; save: copy to an absolute file or folder/ path (saves: several); keeps the original unless removeOriginal.',
  inputSchema: {
    spaceId, action: z.enum(['list', 'wait', 'save']).default('list'), downloadId: z.number().int().optional(),
    sinceMs: z.number().int().optional().describe('Epoch ms; default: last 15 s.'),
    timeoutMs: z.number().int().min(0).max(600_000).default(30_000), path: z.string().optional(),
    saves: z.array(z.object({ downloadId: z.number().int(), path: z.string() })).optional(),
    overwrite: z.boolean().optional(), removeOriginal: z.boolean().optional(),
  },
}, wrap(async (a: { spaceId: number; action: 'list' | 'wait' | 'save'; downloadId?: number; sinceMs?: number; timeoutMs: number; path?: string; saves?: { downloadId: number; path: string }[]; overwrite?: boolean; removeOriginal?: boolean }) => engine.downloads(a.spaceId, a)));

server.registerTool('browser_dialog', { description: 'Answer an open alert, confirm, prompt or "Leave site?" (accept leaves).', inputSchema: { tabId, accept: z.boolean(), promptText: z.string().optional() } },
  wrap(async (a: { tabId: number; accept: boolean; promptText?: string }) => engine.dialog(a.tabId, a.accept, a.promptText)));

// ---------------------------------------------------------------------------
// Advanced CDP

server.registerTool('browser_intercept', {
  description: 'Mock (status, body) or block requests whose URL matches a glob, iframes included: add, remove, list, clear. Lifted while the human has control.',
  inputSchema: { tabId, action: z.enum(['add', 'remove', 'list', 'clear']), urlPattern: z.string().optional(), block: z.boolean().optional(), status: z.number().int().optional(), body: z.string().optional(), contentType: z.string().optional(), headers: z.record(z.string(), z.string()).optional(), ruleId: z.number().int().optional() },
}, wrap(async (a: { tabId: number; action: 'add' | 'remove' | 'list' | 'clear' } & Record<string, unknown>) => engine.intercept(a.tabId, a as Parameters<Engine['intercept']>[1])));

server.registerTool('browser_emulate', {
  description: `Emulate a device (${Object.keys(DEVICES).join(', ')}) or single values; width and height go together, and touch follows mobile. reset clears all. Lifted while the user has control.`,
  inputSchema: { tabId, device: z.string().optional(), width: z.number().int().optional(), height: z.number().int().optional(), deviceScaleFactor: z.number().optional(), mobile: z.boolean().optional(), userAgent: z.string().optional(), touch: z.boolean().optional(), colorScheme: z.enum(['light', 'dark']).optional(), offline: z.boolean().optional(), reset: z.boolean().optional() },
}, wrap(async (a: { tabId: number } & Record<string, unknown>) => engine.emulate(a.tabId, a as Parameters<Engine['emulate']>[1])));

server.registerTool('browser_trace', {
  description: 'Performance trace: start, then stop to save a Chrome trace JSON (path or ~/.overtake/captures) with a metrics summary.',
  inputSchema: {
    tabId, action: z.enum(['start', 'stop']),
    categories: z.array(z.string()).optional().describe('Default: the page timeline. Only categories about the page itself, e.g. devtools.timeline, disabled-by-default-v8.cpu_profiler, v8, blink.user_timing, loading.'),
    path: z.string().optional().describe('stop: absolute file, same places as browser_screenshot. If it is refused the trace still runs: stop again.'),
    overwrite: z.boolean().optional().describe('stop: replace an existing file.'),
  },
}, wrap(async (a: { tabId: number; action: 'start' | 'stop'; categories?: string[]; path?: string; overwrite?: boolean }) => (a.action === 'start' ? engine.traceStart(a.tabId, a.categories) : engine.traceStop(a.tabId, a.path, !!a.overwrite))));

server.registerTool('browser_debug', {
  description: 'JavaScript debugger. set_breakpoint takes url or urlRegex and a 1-based line; state returns call frames and locals; evaluate runs on the top paused frame.',
  inputSchema: { tabId, action: z.enum(['enable', 'disable', 'set_breakpoint', 'remove_breakpoint', 'pause', 'resume', 'step_over', 'step_into', 'step_out', 'state', 'evaluate']), url: z.string().optional(), urlRegex: z.string().optional(), line: z.number().int().optional(), column: z.number().int().optional(), condition: z.string().optional(), breakpointId: z.string().optional(), expression: z.string().optional() },
}, wrap(async (a: { tabId: number; action: string } & Record<string, unknown>) => engine.debug(a.tabId, a as Parameters<Engine['debug']>[1])));

server.registerTool('browser_cdp', {
  description: 'Send a Chrome DevTools Protocol command to a tab you control, for what the other tools do not cover. Profile-wide commands (cookies, cache, extensions) and other sites\' data are denied; credentials in results are masked. sessionId (browser_frames) for out-of-process iframes. Events arrive in browser_events.',
  inputSchema: { tabId, method: z.string().regex(/^[A-Z][A-Za-z]+\.[a-z][A-Za-z]+$/), params: z.record(z.string(), z.unknown()).default({}), sessionId: z.string().optional() },
}, wrap(async (a: { tabId: number; method: string; params: Record<string, unknown>; sessionId?: string }) => {
  if (a.method.startsWith('Network.') || a.method.startsWith('Runtime.') || a.method.startsWith('Page.')) await engine.ensureTab(a.tabId);
  // Raw results can carry credentials (headers, cookies, bodies); mask them like browser_network does.
  return redactCdp(await engine.rawCdp(a.tabId, a.method, a.params, a.sessionId));
}));

server.registerTool('browser_capabilities', { description: 'Probe which CDP domains work on this tab, and whether the input gate is available.', inputSchema: { tabId } },
  wrap(async ({ tabId }: { tabId: number }) => client.request('capabilities', { tabId }, 60_000)));

// The launcher asks this before it ends this server for a newer one: does the agent hold a Space,
// or is anything going on that only this process has? Anything unclear is a reason. `human` says
// that the person has control of a Space of this agent.
server.server.setRequestHandler(z.object({ method: z.literal('overtake/idle') }), async () => {
  const reason = (): string | null =>
    running ? 'a call or script is still running'
      : recorder.running ? 'a recording is running (browser_record stop ends it)'
        : reports.unsaved ? 'a report is not exported yet (browser_report export)' : null;
  // Refused for its protocol, this agent has no Space and gets none; other errors say nothing.
  const space = await engine.holdsSpace(4000).catch(() => (client.protocolRefused ? null : 'unclear'));
  const why = reason()
    ?? (space === 'human' ? 'the person has control of a Space of this agent'
      : space === 'held' ? 'this agent holds a Space (spaces_close or space_release ends that)'
        : space === 'kept' ? 'a Space this agent held before the browser connection was lost is still kept for it (space_claim it, then spaces_close or space_release ends that)'
          : space === 'unclear' ? 'the browser did not say whether this agent holds a Space' : null);
  return { idle: !why, ...(why ? { reason: why } : {}), ...(space === 'human' ? { human: true } : {}) };
});

// While this server runs, its release folder is kept (browser_run and recording export load
// files from it). No-op when it runs from the checkout.
const unmarkVersion = markVersionInUse(overtakeHome(), fileURLToPath(import.meta.url));
process.on('exit', unmarkVersion);

server.server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: toolList }));
await server.connect(new StdioServerTransport());
process.stdin.on('end', () => {
  client.close();
  process.exit(0);
});

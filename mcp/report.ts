// Repro reports: the steps a person can follow to reproduce a bug, the requests each step
// caused, a screenshot after each step, and the agent's notes, exported as Markdown (for a
// ticket or a chat) plus JSON and PNGs.
//
// Facts come from Overtake's own capture: requests, statuses, timings and screenshots. The
// agent adds the words: titles, how to do each step, what an API does, expected values and a
// hypothesis. The agent never types request details; it refers to captured request ids. The
// report says which parts are which.

import { mkdir, writeFile } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import type { ActionEvent, Engine, NetEntry } from './engine.ts';
import { isSensitiveHeader, redactNetworkEntry, redactUrl } from './redact.ts';
import { overtakeHome } from '../bridge/paths.ts';
import { checkHostPath } from './path-guard.ts';
import { OvertakeError, ErrorCode } from '../shared/protocol.ts';
import { agentIdentity } from '../extension/src/ui/identity.ts';

export interface ReqRow {
  requestId: string;
  method: string;
  url: string; // redacted
  type?: string;
  status?: number;
  ms?: number;
  fromCache?: boolean;
  failed?: string;
  redirectedTo?: string; // redacted
  startedAt: number;
}

export interface Field { name: string; expected?: string; actual?: string; note?: string }

export interface KeyDetail {
  statusText?: string;
  location?: string;
  requestHeaders: Record<string, string>;
  postData?: string;
  responseBody?: string;
  bodyNote?: string;
  curl: string;
}

export interface RequestNote { requestId: string; purpose?: string; fields?: Field[]; note?: string }

/** The element a note points at: its box in the view (CSS pixels) when the note was made, whether
 *  it is in a frame, and the view then, as captured and with the box and the note's text drawn on it
 *  (see markedShot). */
export interface Mark { note: string; element: string; box: { x: number; y: number; w: number; h: number }; framed?: boolean; at: number; plain: Buffer; marked?: Buffer }
/** File names in an exported report. */
interface MarkFiles { picture: string; plain?: string }

export interface Step {
  n: number;
  title: string;
  how?: string;
  expect?: string;
  notes: string[];
  marks?: Mark[];
  startedAt: number;
  endedAt?: number;
  actions: ActionEvent[];
  requests: ReqRow[];
  others: Record<string, number>;
  screenshot?: Buffer;
  screenshotError?: string;
}

export interface Report {
  tabId: number;
  title: string;
  bugId?: string;
  environment?: string;
  auto: { url?: string; browser?: string; viewport?: string; date: string; agent: string };
  preconditions: string[];
  expected?: string;
  actual?: string;
  attempts?: { reproduced: number; total: number };
  hypothesis?: string;
  startedAt: number;
  steps: Step[];
  notes: Map<string, RequestNote>;
  rows: Map<string, ReqRow>; // every request a note or a detail refers to
  details: Map<string, KeyDetail>;
  exported?: { dir: string; at: number };
  /** Holds something no export has written yet (a new report, step, note or changed field). */
  unsaved?: boolean;
}

/** What the side panel shows for a report (no screenshots, bodies or headers). */
export interface PanelRow {
  requestId: string; method: string; path: string; status: string; code?: number; ms?: number; failed: boolean; fromCache?: boolean;
  purpose?: string; note?: string; fields?: Field[]; repeats?: number;
}
export interface PanelReport {
  title: string; bugId?: string; environment?: string; auto: Report['auto']; preconditions: string[]; expected?: string; actual?: string;
  attempts?: { reproduced: number; total: number }; hypothesis?: string;
  steps: { n: number; title: string; how?: string; expect?: string; notes: string[]; open: boolean; actions: string[]; requests: PanelRow[]; others: number }[];
  markdown: string;
  exported?: { dir: string; at: number };
}

const MAX_STEPS = 60;
const MAX_ACTIONS = 200;
const MAX_MARKS = 20; // each holds two pictures until the export
const MAX_DETAILS_PER_STEP = 5;
const BODY_LIMIT = 3000;

// ---------------------------------------------------------------------------
// Pure helpers (unit tested)

const NOISE_TYPES = new Set(['Ping', 'CSPViolationReport', 'Preflight']);
const PAGE_TYPES = new Set(['Document', 'XHR', 'Fetch']);

/** Requests worth a row: pages, XHR and fetch, anything that writes, and anything that failed.
 *  Images, scripts, styles, fonts and beacons are only counted. What the page did while the person
 *  had it is not part of the agent's steps. */
export function isRelevant(e: { type?: string; method: string; status?: number; failed?: string; url: string; byPerson?: boolean }): boolean {
  if (e.byPerson || /^(data|blob):/.test(e.url)) return false;
  if (e.failed || (e.status ?? 0) >= 400) return true;
  if (NOISE_TYPES.has(e.type || '') || e.method === 'OPTIONS') return false;
  return PAGE_TYPES.has(e.type || '') || e.method !== 'GET';
}

export function rowOf(e: NetEntry): ReqRow {
  return {
    requestId: e.requestId, method: e.method, url: redactUrl(e.url), type: e.type, status: e.status, startedAt: e.startedAt,
    ...(e.endedAt ? { ms: e.endedAt - e.startedAt } : {}), ...(e.fromCache ? { fromCache: true } : {}), ...(e.failed ? { failed: e.failed } : {}),
    ...(e.redirectedTo ? { redirectedTo: redactUrl(e.redirectedTo) } : {}),
  };
}

/** Path and query for a URL on the page's own site, host too for another site. */
export function shortUrl(url: string, base?: string, max = 120): string {
  let out = url;
  try {
    const u = new URL(url);
    const same = base ? new URL(base).origin === u.origin : false;
    out = same ? `${u.pathname}${u.search}` : `${u.host}${u.pathname}${u.search}`;
  } catch {
    /* keep as is */
  }
  return out.length > max ? `${out.slice(0, max - 1)}…` : out;
}

export function statusText(r: ReqRow, base?: string): string {
  if (r.failed) return `failed (${r.failed})`;
  if (r.status === undefined) return 'pending';
  if (r.redirectedTo) return `${r.status} → ${shortUrl(r.redirectedTo, base, 80)}`;
  return r.fromCache ? `${r.status} (cache)` : String(r.status);
}

export function duration(ms?: number): string {
  if (ms === undefined) return '';
  return ms >= 1000 ? `${(ms / 1000).toFixed(1)} s` : `${ms} ms`;
}

/** Long token-like values in compared fields, shortened to their first 4 and last 2
 *  characters: enough to see that two differ, not enough to reuse. */
export function shortenTokens(v: string): string {
  return v.replace(/[A-Za-z0-9_-]{16,}/g, (m) => (/[A-Za-z]/.test(m) && /\d/.test(m) ? `${m.slice(0, 4)}…${m.slice(-2)}` : m));
}

const ROLE_WORD: Record<string, string> = { textbox: 'field', searchbox: 'search field', combobox: 'dropdown', link: 'link', button: 'button', checkbox: 'checkbox', radio: 'option', tab: 'tab', menuitem: 'menu item', option: 'option', switch: 'switch' };

/** "button "Add to cart"" reads as: the "Add to cart" button. */
export function target(desc?: string): string {
  if (!desc) return 'the page';
  const m = /^(\w+) "(.*)"$/.exec(desc);
  if (m && ROLE_WORD[m[1]]) return `the "${m[2]}" ${ROLE_WORD[m[1]]}`;
  return desc;
}

/** One action as a person would do it. */
export function describeAction(e: ActionEvent): string {
  switch (e.kind) {
    case 'click': return `${e.count === 2 ? 'Double-click' : e.button === 'right' ? 'Right-click' : 'Click'} ${target(e.desc)}`;
    case 'type': {
      const what = e.secret || e.text === undefined ? `Type into ${target(e.desc)} (value hidden)` : `Type "${e.text}" into ${target(e.desc)}`;
      return e.submit ? `${what} and press Enter` : what;
    }
    case 'select': return `Choose ${(e.values ?? []).map((v) => `"${v}"`).join(', ')} in ${target(e.desc)}`;
    case 'press': return e.secret ? 'Press a key (value hidden)' : `Press ${e.keys}${e.count && e.count > 1 ? ` ${e.count} times` : ''}`;
    case 'hover': return `Hover over ${target(e.desc)}`;
    case 'scroll': return `Scroll ${e.desc || 'down'}`;
    case 'drag': return `Drag ${target(e.desc)} onto ${target(e.to)}`;
    case 'upload': return `Upload ${(e.files ?? []).join(', ')}`;
    case 'navigate': return e.reload ? 'Reload the page' : `Open ${redactUrl(e.url ?? '')}`;
    case 'dialog': return `${e.accept ? 'Accept' : 'Dismiss'} the ${e.desc || 'browser'} dialog`;
  }
}

/** The actions of a step as instructions: a hover right before a click on the same element
 *  is part of the click, and a run of scrolls is one scroll. */
export function instructions(actions: ActionEvent[], say = describeAction): string[] {
  const out: string[] = [];
  actions.forEach((a, i) => {
    const next = actions[i + 1];
    if (a.kind === 'hover' && next && next.kind !== 'hover' && next.desc === a.desc) return;
    if (a.kind === 'scroll' && next?.kind === 'scroll' && next.desc === a.desc) return;
    out.push(say(a));
  });
  return out;
}

/** Text from the page or its server as plain text in Markdown: no formatting, links with another
 *  text, images or HTML, and no mention of a person or an issue (a zero-width space breaks those). */
function plain(s: string): string {
  return s.replace(/\s+/g, ' ').replace(/[\\`*[\]<>!~]|(?<![^\W_])_|_(?![^\W_])/g, '\\$&').replace(/(?<!\w)(?:@(?=\w)|#(?=\d))/g, '$&\u200b');
}

/** A URL in Markdown text: it still works, but holds nothing that formats. */
function plainUrl(url: string): string {
  return url.replace(/[ \t\r\n\\`*[\]<>()!|]/g, (c) => `%${c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')}`);
}

function plainAction(e: ActionEvent): string {
  return e.kind === 'navigate' && !e.reload ? `Open ${plainUrl(redactUrl(e.url ?? ''))}` : plain(describeAction(e));
}

const CURL_HEADERS = /^(content-type|accept|accept-language|x-requested-with|origin|referer|x-[\w-]+)$/i;
const sq = (s: string) => `'${s.replace(/'/g, `'\\''`)}'`;

/** A cURL command to replay a request: its URL, method, useful headers and body, all already
 *  redacted, with placeholders where the developer adds their own session. */
export function toCurl(e: { method: string; url: string; requestHeaders?: Record<string, unknown>; postData?: string }): string {
  const parts = [`curl${e.method === 'GET' ? '' : ` -X ${/^[A-Z]+$/i.test(e.method) ? e.method : sq(e.method)}`} ${sq(e.url)}`];
  for (const [k, v] of Object.entries(e.requestHeaders ?? {})) {
    const lower = k.toLowerCase();
    if (lower.startsWith(':') || lower === 'cookie') continue;
    if (lower === 'authorization' || lower === 'proxy-authorization') {
      const scheme = /^(\w+)\s/.exec(String(v))?.[1];
      parts.push(`-H ${sq(`${k}: ${scheme ? `${scheme} ` : ''}<your token>`)}`);
      continue;
    }
    if (!CURL_HEADERS.test(lower)) continue;
    parts.push(`-H ${sq(`${k}: ${isSensitiveHeader(lower) ? '<redacted>' : String(v)}`)}`);
  }
  parts.push(`-H ${sq('Cookie: <your session cookies>')}`);
  if (e.postData) parts.push(`--data-raw ${sq(e.postData)}`);
  return parts.join(' \\\n  ');
}

function cell(s: string): string {
  return s.replace(/\|/g, '\\|').replace(/\s*\n\s*/g, ' ');
}

/** A step's requests with repeats folded: reads (GET or HEAD) with the same URL and outcome
 *  (status, failure, redirect target and cache use; a page polling for news, for one) show once,
 *  at the first, with how many there were. Writes keep their own rows, since each may carry a
 *  different payload, and so do rows a note refers to. */
export function foldRepeats<T extends { method: string; url: string; status?: number; failed?: string | boolean; redirectedTo?: string; fromCache?: boolean; requestId: string }>(rows: T[], keep: (q: T) => boolean = () => false): { row: T; repeats: number }[] {
  const out: { row: T; repeats: number }[] = [];
  const at = new Map<string, number>();
  for (const q of rows) {
    if (keep(q) || (q.method !== 'GET' && q.method !== 'HEAD')) {
      out.push({ row: q, repeats: 1 });
      continue;
    }
    const k = JSON.stringify([q.method, q.url, q.status ?? null, q.failed ?? null, q.redirectedTo ?? null, !!q.fromCache]);
    const i = at.get(k);
    if (i !== undefined) out[i].repeats++;
    else {
      at.set(k, out.length);
      out.push({ row: q, repeats: 1 });
    }
  }
  return out;
}

function code(s: string): string {
  return `\`${s.replace(/`/g, "'")}\``;
}

function fence(text: string, lang = ''): string {
  // Longer than any run of backticks in the text, which could end the block.
  const ticks = '`'.repeat(Math.max(3, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1)));
  return `${ticks}${lang}\n${text}\n${ticks}`;
}

function othersLine(others: Record<string, number>): string {
  const total = Object.values(others).reduce((a, b) => a + b, 0);
  if (!total) return '';
  const parts = Object.entries(others).sort((a, b) => b[1] - a[1]).map(([t, n]) => `${n} ${t}`);
  return `+ ${total} other request${total === 1 ? '' : 's'} (${parts.join(', ')})`;
}

/** Which requests get a section of their own: those the agent noted, and those that failed. */
export function keyRequests(r: Report): string[] {
  const ids = [...r.notes.keys()];
  for (const s of r.steps) for (const q of s.requests) if ((q.failed || (q.status ?? 0) >= 500) && !ids.includes(q.requestId)) ids.push(q.requestId);
  return ids.slice(0, 12);
}

function stepOf(r: Report, id: string): number | undefined {
  return r.steps.find((s) => s.requests.some((q) => q.requestId === id))?.n;
}

/** What an API does, said once, applies to every call of the same endpoint. */
export function purposes(r: Report): (q: ReqRow) => string | undefined {
  const endpoint = (q: ReqRow) => `${q.method} ${shortUrl(q.url.split('?')[0], r.auto.url)}`;
  const byEndpoint = new Map<string, string>();
  for (const n of r.notes.values()) {
    const q = r.rows.get(n.requestId);
    if (q && n.purpose && !byEndpoint.has(endpoint(q))) byEndpoint.set(endpoint(q), n.purpose);
  }
  return (q) => r.notes.get(q.requestId)?.purpose ?? byEndpoint.get(endpoint(q));
}

/** The report as the side panel shows it. openRows: the open step's requests so far. */
export function panelReport(r: Report, openRows: (s: Step) => ReqRow[]): PanelReport {
  const purposeOf = purposes(r);
  const row = ({ row: q, repeats }: { row: ReqRow; repeats: number }): PanelRow => {
    const n = r.notes.get(q.requestId);
    return {
      requestId: q.requestId, method: q.method, path: shortUrl(q.url, r.auto.url, 90), status: statusText(q, r.auto.url), code: q.status, ms: q.ms,
      failed: !!q.failed || (q.status ?? 0) >= 400, fromCache: q.fromCache, purpose: purposeOf(q), note: n?.note,
      fields: n?.fields?.map((f) => ({ ...f, expected: f.expected && shortenTokens(f.expected), actual: f.actual && shortenTokens(f.actual) })),
      ...(repeats > 1 ? { repeats } : {}),
    };
  };
  const noted = (q: ReqRow) => r.notes.has(q.requestId);
  return {
    title: r.title, bugId: r.bugId, environment: r.environment, auto: r.auto, preconditions: r.preconditions, expected: r.expected, actual: r.actual, attempts: r.attempts, hypothesis: r.hypothesis,
    steps: r.steps.map((s) => ({
      n: s.n, title: s.title, how: s.how, expect: s.expect, notes: s.notes, open: !s.endedAt, actions: instructions(s.actions),
      requests: foldRepeats(s.endedAt ? s.requests : openRows(s), noted).map(row), others: Object.values(s.others).reduce((a, b) => a + b, 0),
    })),
    markdown: renderMarkdown(r, new Map()),
    exported: r.exported,
  };
}

export function renderMarkdown(r: Report, shots: Map<number, string>, markFiles = new Map<Mark, MarkFiles>()): string {
  const base = r.auto.url;
  const L: string[] = [];
  L.push(`# ${r.bugId ? `${r.bugId} · ` : ''}${r.title}`, '');
  const meta = [
    r.attempts ? `**Reproduced ${r.attempts.reproduced}/${r.attempts.total}**` : '',
    r.environment || '', r.auto.browser || '', r.auto.viewport || '', r.auto.date,
  ].filter(Boolean);
  L.push(meta.join(' · '));
  if (base) L.push('', `Start page: ${plainUrl(redactUrl(base))}`);
  if (r.preconditions.length) L.push('', '## Before you start', '', ...r.preconditions.map((p) => `- ${p}`));
  if (r.expected) L.push('', '## Expected', '', r.expected);
  if (r.actual) L.push('', '## Actual', '', r.actual);
  if (r.steps.length) L.push('', '## Steps to reproduce');
  const purposeOf = purposes(r);
  for (const s of r.steps) {
    L.push('', `### ${s.n}. ${s.title}`);
    const blocks: string[] = [];
    const how = s.how ? [s.how] : instructions(s.actions, plainAction).map((h) => `- ${h}`);
    if (how.length) blocks.push(how.join('\n'));
    if (s.expect) blocks.push(`Expect: ${s.expect}`);
    const marks = [...(s.marks ?? [])];
    for (const n of s.notes) {
      blocks.push(`> Note: ${n}`);
      const f = marks[0]?.note === n ? markFiles.get(marks.shift()!) : undefined;
      if (f) blocks.push(`![Step ${s.n}, what the note points at](${f.picture})${f.plain ? `\n\n[The same picture without the mark](${f.plain})` : ''}`);
    }
    const shot = shots.get(s.n);
    // The step ended on the very picture a note is drawn on: it is shown above.
    if (shot && ![...markFiles.values()].some((f) => f.plain === shot || f.picture === shot)) blocks.push(`![After step ${s.n}](${shot})`);
    if (s.requests.length) {
      blocks.push(['| Request | Status | Time | What it does |', '|---|---|---|---|', ...foldRepeats(s.requests, (q) => r.notes.has(q.requestId)).map(({ row: q, repeats }) => {
        const purpose = purposeOf(q) ?? '';
        return `| ${cell(code(`${q.method} ${shortUrl(q.url, base)}`))}${repeats > 1 ? ` ×${repeats}` : ''} | ${cell(plain(statusText(q, base)))} | ${duration(q.ms)} | ${cell(purpose)} |`;
      })].join('\n'));
    }
    const others = othersLine(s.others);
    if (others) blocks.push(`_${others}_`);
    for (const b of blocks) L.push('', b);
  }

  const keys = keyRequests(r);
  if (keys.length) L.push('', '## Key requests');
  for (const id of keys) {
    const q = r.rows.get(id) ?? r.steps.flatMap((s) => s.requests).find((x) => x.requestId === id);
    if (!q) continue;
    const n = r.notes.get(id);
    const d = r.details.get(id);
    const at = stepOf(r, id);
    L.push('', `### ${code(`${q.method} ${shortUrl(q.url, base)}`)} → ${plain(statusText(q, base))}${at ? ` (step ${at})` : ''}`);
    if (n?.purpose) L.push('', `What it does: ${n.purpose}`);
    if (n?.note) L.push('', n.note);
    if (n?.fields?.length) {
      L.push('', '| Field | Expected | Actual | Note |', '|---|---|---|---|');
      for (const f of n.fields) L.push(`| ${cell(f.name)} | ${cell(shortenTokens(f.expected ?? ''))} | ${cell(shortenTokens(f.actual ?? ''))} | ${cell(f.note ?? '')} |`);
    }
    if (d) {
      if (d.postData) L.push('', 'Request body:', '', fence(d.postData));
      const resp = [q.status !== undefined ? `${q.status}${d.statusText ? ` ${plain(d.statusText)}` : ''}` : plain(statusText(q, base)), d.location ? `Location: ${plainUrl(d.location)}` : ''].filter(Boolean).join(' · ');
      L.push('', `Response: ${resp}`);
      if (d.responseBody) L.push('', fence(d.responseBody, /^\s*[[{]/.test(d.responseBody) ? 'json' : ''));
      else if (d.bodyNote) L.push('', `_${d.bodyNote}_`);
      L.push('', 'Replay (add your own session cookies):', '', fence(d.curl, 'bash'));
    }
  }

  if (r.hypothesis) {
    L.push('', '## Likely cause (hypothesis)', '', r.hypothesis, '');
    L.push(`_Not verified${r.attempts ? `; seen in ${r.attempts.reproduced} of ${r.attempts.total} attempts` : ''}. For a developer to confirm._`);
  }
  L.push('', '---', '', `Captured with Overtake. Requests, statuses, timings and screenshots were recorded by Overtake; the step descriptions, API notes, expected values and the likely cause were written by ${r.auto.agent}. Credentials in headers, cookies and token fields are masked.`, '');
  return L.join('\n');
}

function slug(s: string): string {
  return s.toLowerCase().normalize('NFKD').replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40) || 'report';
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

function localDate(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  const tz = Intl.DateTimeFormat().resolvedOptions().timeZone;
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}${tz ? ` (${tz})` : ''}`;
}

const trunc = (s: string | undefined, n: number) => (s && s.length > n ? `${s.slice(0, n)}\n… (${s.length - n} more characters)` : s);

// ---------------------------------------------------------------------------
// Reports per tab

export class Reports {
  #byTab = new Map<number, Report>();
  #disconnectGeneration = 0;
  readonly #engine: Engine;
  readonly #agent: () => string;

  constructor(engine: Engine, agentName: () => string) {
    this.#engine = engine;
    this.#agent = agentName;
    engine.wantsActionNames = (tabId) => this.#byTab.has(tabId);
    engine.onAction((e) => {
      if (this.#gone.has(e.tabId)) return;
      const r = this.#byTab.get(e.tabId);
      const s = r?.steps.at(-1);
      if (s && s.actions.length < MAX_ACTIONS) s.actions.push({ ...e, ...(e.url ? { url: redactUrl(e.url) } : {}) });
      if (r) this.#push(e.tabId);
    });
    engine.subscribe((e) => {
      if (e.type === 'extension' && !e.connected) {
        this.#disconnectGeneration++;
        for (const [tabId, r] of this.#byTab) {
          this.#gone.set(tabId, 'The browser connection was lost.');
          const step = r.steps.at(-1);
          if (step && !step.endedAt) {
            step.endedAt = Date.now();
            const entries = this.#lastEntries.get(tabId) ?? [];
            this.#collect(r, step, entries);
            for (const q of step.requests.filter((q) => q.failed || (q.status ?? 0) >= 400 || (q.method !== 'GET' && q.method !== 'HEAD')).slice(0, MAX_DETAILS_PER_STEP)) {
              const raw = entries.find((x) => x.requestId === q.requestId);
              if (raw && !r.details.has(q.requestId)) this.#saveDetail(r, q, redactNetworkEntry({ ...raw }));
            }
          }
          this.#lastEntries.delete(tabId);
          const timer = this.#pushTimers.get(tabId);
          if (timer) clearTimeout(timer);
          this.#pushTimers.delete(tabId);
        }
      }
      if (e.type === 'cdp' && e.method.startsWith('Network.') && this.#byTab.has(e.tabId)) {
        // The engine drops its tab state before the close notification. Keep the last
        // captured entries so an open step remains exportable after the tab disappears.
        this.#lastEntries.set(e.tabId, engine.requestEntries(e.tabId));
      }
      if (e.type === 'tab-closed') {
        this.#gone.set(e.tabId, e.reason || `Tab ${e.tabId} was closed.`);
        const r = this.#byTab.get(e.tabId), s = r?.steps.at(-1);
        if (r && s && (!s.endedAt || (s.actions.at(-1)?.endedAt ?? 0) > s.endedAt)) {
          s.endedAt = Date.now();
          this.#collect(r, s, this.#lastEntries.get(e.tabId) ?? []);
          for (const q of s.requests.filter((q) => q.failed || (q.status ?? 0) >= 400 || (q.method !== 'GET' && q.method !== 'HEAD')).slice(0, MAX_DETAILS_PER_STEP)) {
            const raw = this.#lastEntries.get(e.tabId)?.find((x) => x.requestId === q.requestId);
            if (raw && !r.details.has(q.requestId)) this.#saveDetail(r, q, redactNetworkEntry({ ...raw }));
          }
        }
        this.#lastEntries.delete(e.tabId);
      }
    });
  }

  /** Tabs that closed: their reports can still be read and exported, not extended. */
  #gone = new Map<number, string>();
  #lastEntries = new Map<number, NetEntry[]>();

  #open(tabId: number): Report {
    const r = this.#need(tabId);
    const gone = this.#gone.get(tabId);
    if (gone) throw new OvertakeError(ErrorCode.TAB_CLOSED, `${gone} The report is kept: browser_report export still writes it, without new screenshots.`);
    return r;
  }

  #pushTimers = new Map<number, ReturnType<typeof setTimeout>>();

  /** Show the report in the side panel (soon, once per burst of changes). Best effort. */
  #push(tabId: number) {
    if (this.#gone.has(tabId) || this.#pushTimers.has(tabId)) return;
    this.#pushTimers.set(tabId, setTimeout(() => {
      this.#pushTimers.delete(tabId);
      const r = this.#byTab.get(tabId);
      if (!r) return;
      const live = (s: Step) => this.#engine.requestEntries(tabId).filter((e) => e.startedAt >= s.startedAt && isRelevant(e)).map(rowOf);
      void this.#engine.panelData(tabId, { report: panelReport(r, live) }).catch(() => {});
    }, 250));
  }

  active(tabId: number): boolean {
    return this.#byTab.has(tabId);
  }

  /** A report was started or changed and not exported since: only this process has it. */
  get unsaved(): boolean {
    return [...this.#byTab.values()].some((r) => r.unsaved);
  }

  #need(tabId: number): Report {
    const r = this.#byTab.get(tabId);
    if (!r) throw new OvertakeError(ErrorCode.BAD_REQUEST, `No report on tab ${tabId}. Start one with browser_report action "start".`);
    return r;
  }

  async start(tabId: number, o: Partial<Pick<Report, 'title' | 'bugId' | 'environment' | 'preconditions' | 'expected' | 'actual' | 'attempts' | 'hypothesis'>>) {
    if (!o.title) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'start needs a title.');
    const gone = this.#gone.get(tabId);
    const generation = this.#disconnectGeneration;
    const env = await this.#engine.evaluate(tabId, '({ ua: navigator.userAgent, w: innerWidth, h: innerHeight, url: location.href })').catch(() => null);
    if (generation !== this.#disconnectGeneration) throw new OvertakeError(ErrorCode.EXTENSION_NOT_CONNECTED, 'The browser disconnected while the report was starting.');
    if (gone && !env?.ok) throw new OvertakeError(ErrorCode.TAB_CLOSED, gone);
    this.#gone.delete(tabId);
    this.#lastEntries.delete(tabId);
    const v = (env?.ok ? env.value : null) as { ua: string; w: number; h: number; url: string } | null;
    const chrome = v ? /Chrome\/(\d+)/.exec(v.ua)?.[1] : undefined;
    const r: Report = {
      tabId, title: o.title, bugId: o.bugId, environment: o.environment, preconditions: o.preconditions ?? [], expected: o.expected, actual: o.actual, attempts: o.attempts, hypothesis: o.hypothesis,
      auto: { url: v && /^https?:/.test(v.url) ? redactUrl(v.url) : undefined, browser: chrome ? `Chrome ${chrome}` : undefined, viewport: v ? `${v.w}×${v.h}` : undefined, date: localDate(), agent: agentIdentity(this.#agent()).label },
      startedAt: Date.now(), steps: [], notes: new Map(), rows: new Map(), details: new Map(), unsaved: true,
    };
    this.#byTab.set(tabId, r);
    this.#push(tabId);
    return { started: r.title, next: 'Call browser_report with action "step" before each step (step, how).' };
  }

  update(tabId: number, o: Partial<Pick<Report, 'title' | 'bugId' | 'environment' | 'preconditions' | 'expected' | 'actual' | 'attempts' | 'hypothesis'>>) {
    const r = this.#need(tabId);
    for (const k of ['title', 'bugId', 'environment', 'preconditions', 'expected', 'actual', 'attempts', 'hypothesis'] as const) {
      if (o[k] !== undefined) (r as unknown as Record<string, unknown>)[k] = o[k];
    }
    r.unsaved = true;
    this.#push(tabId);
    return { updated: true };
  }

  async step(tabId: number, o: { title?: string; how?: string; expect?: string }) {
    const r = this.#open(tabId);
    if (!o.title) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'step needs a title (step).');
    if (r.steps.length >= MAX_STEPS) throw new OvertakeError(ErrorCode.BAD_REQUEST, `A report holds at most ${MAX_STEPS} steps.`);
    const prev = r.steps.at(-1);
    const closed = prev ? await this.#close(r, prev) : undefined;
    if (this.#open(tabId) !== r) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'The report was replaced while the step was pending.');
    const s: Step = { n: r.steps.length + 1, title: o.title, how: o.how, expect: o.expect, notes: [], startedAt: Date.now(), actions: [], requests: [], others: {} };
    r.steps.push(s);
    r.unsaved = true;
    this.#push(tabId);
    return { step: s.n, ...(closed ? { closed } : {}) };
  }

  /** Close a step: let the page settle, take its requests and a screenshot. Again later only
   *  if more actions happened since. */
  async #close(r: Report, s: Step) {
    if (this.#gone.has(r.tabId)) return this.#summary(r, s);
    const last = s.actions.at(-1)?.endedAt ?? s.startedAt;
    if (s.endedAt && last <= s.endedAt) return this.#summary(r, s);
    await this.#engine.settle(r.tabId, last).catch(() => {});
    if (this.#gone.has(r.tabId) || this.#byTab.get(r.tabId) !== r) return this.#summary(r, s);
    s.endedAt = Date.now();
    this.#collect(r, s, this.#engine.requestEntries(r.tabId));
    // Details now, while the page still has the bodies: anything that writes or failed.
    const worth = s.requests.filter((q) => q.failed || (q.status ?? 0) >= 400 || (q.method !== 'GET' && q.method !== 'HEAD')).slice(0, MAX_DETAILS_PER_STEP);
    for (const q of worth) await this.#detail(r, q);
    if (this.#gone.has(r.tabId) || this.#byTab.get(r.tabId) !== r) return this.#summary(r, s);
    try {
      const shot = await this.#engine.screenshot(r.tabId, { format: 'png' });
      if (this.#gone.has(r.tabId) || this.#byTab.get(r.tabId) !== r) return this.#summary(r, s);
      if (shot.data) s.screenshot = Buffer.from(shot.data, 'base64');
      s.screenshotError = undefined;
    } catch (e) {
      s.screenshotError = (e as Error).message;
    }
    return this.#summary(r, s);
  }

  #collect(r: Report, s: Step, entries: NetEntry[]) {
    s.requests = [];
    s.others = {};
    for (const e of entries.filter((e) => e.startedAt >= s.startedAt && e.startedAt <= (s.endedAt ?? Date.now()))) {
      if (isRelevant(e) || r.notes.has(e.requestId)) s.requests.push(rowOf(e));
      else if (!e.byPerson && !/^(data|blob):/.test(e.url)) s.others[e.type || 'Other'] = (s.others[e.type || 'Other'] ?? 0) + 1;
    }
  }

  #summary(r: Report, s: Step) {
    return {
      n: s.n, title: s.title, actions: instructions(s.actions),
      requests: this.#rows(r, s.requests),
      otherRequests: Object.values(s.others).reduce((a, b) => a + b, 0),
      screenshot: s.screenshot ? 'taken' : s.screenshotError ? `not taken: ${s.screenshotError}` : 'not taken',
    };
  }

  /** A step's requests for the agent, repeats folded (repeats: how many identical ones). */
  #rows(r: Report, rows: ReqRow[]) {
    return foldRepeats(rows, (q) => r.notes.has(q.requestId)).map(({ row: q, repeats }) => ({
      requestId: q.requestId, request: `${q.method} ${shortUrl(q.url, r.auto.url)}`, status: statusText(q, r.auto.url), ...(repeats > 1 ? { repeats } : {}),
    }));
  }

  async #detail(r: Report, q: ReqRow) {
    if (this.#gone.has(r.tabId) || r.details.has(q.requestId)) return;
    const d = await this.#engine.networkDetail(r.tabId, q.requestId, true).catch(() => null) as (Record<string, unknown> & { requestHeaders?: Record<string, unknown>; responseHeaders?: Record<string, unknown> }) | null;
    if (!d || this.#gone.has(r.tabId) || this.#byTab.get(r.tabId) !== r) return;
    this.#saveDetail(r, q, d);
  }

  #saveDetail(r: Report, q: ReqRow, d: Record<string, unknown> & { requestHeaders?: Record<string, unknown>; responseHeaders?: Record<string, unknown> }) {
    const header = (h: Record<string, unknown> | undefined, name: string) => Object.entries(h ?? {}).find(([k]) => k.toLowerCase() === name)?.[1] as string | undefined;
    const keep: Record<string, string> = {};
    for (const [k, v] of Object.entries(d.requestHeaders ?? {})) if (/^(content-type|x-requested-with|origin|referer)$/i.test(k)) keep[k] = String(v);
    let body = typeof d.responseBody === 'string' ? d.responseBody : undefined;
    let bodyNote: string | undefined = this.#gone.has(r.tabId) ? 'Response body not available after the tab closed' : undefined;
    const mime = String(d.mimeType ?? header(d.responseHeaders, 'content-type') ?? '');
    if (body && (q.type === 'Document' || /html/i.test(mime))) {
      bodyNote = `HTML page, ${body.length} characters (not included)`;
      body = undefined;
    } else if (body && /json/i.test(mime)) {
      try {
        body = JSON.stringify(JSON.parse(body), null, 2);
      } catch {
        /* keep as sent */
      }
    }
    if (!body && !bodyNote && typeof d.bodyError === 'string') bodyNote = 'Response body not available';
    const location = header(d.responseHeaders, 'location');
    r.details.set(q.requestId, {
      statusText: typeof d.statusText === 'string' && d.statusText ? d.statusText : undefined,
      location: location ? redactUrl(location) : undefined,
      requestHeaders: keep,
      postData: trunc(typeof d.postData === 'string' ? d.postData : undefined, BODY_LIMIT),
      responseBody: trunc(body, BODY_LIMIT),
      bodyNote,
      curl: toCurl({ method: q.method, url: q.url, requestHeaders: d.requestHeaders, postData: typeof d.postData === 'string' ? d.postData : undefined }),
    });
  }

  async note(tabId: number, o: { target?: string; requestId?: string; purpose?: string; fields?: Field[]; note?: string }) {
    const r = this.#open(tabId);
    if (o.target !== undefined && o.requestId) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'Give target (an element) or requestId (a request), not both.');
    if (!o.requestId) {
      const s = r.steps.at(-1);
      if (!s) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'A note without requestId goes on the current step; add a step first.');
      if (!o.note) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'Give note (text), or a requestId to note a request.');
      if (o.target !== undefined) return this.#mark(r, s, o.target, o.note);
      s.notes.push(o.note);
      r.unsaved = true;
      this.#push(tabId);
      return { noted: `step ${s.n}` };
    }
    let q = r.steps.flatMap((s) => s.requests).find((x) => x.requestId === o.requestId) ?? r.rows.get(o.requestId);
    if (!q) {
      const e = this.#engine.requestEntries(tabId).find((x) => x.requestId === o.requestId);
      if (!e) throw new OvertakeError(ErrorCode.BAD_REQUEST, `Unknown requestId ${o.requestId}: use an id from a closed step (browser_report get) or browser_network. The log keeps the latest 400 requests per tab.`);
      q = rowOf(e);
      // A request that was only counted (a script, say) becomes a row of its step.
      const s = r.steps.find((x) => x.endedAt && e.startedAt >= x.startedAt && e.startedAt <= x.endedAt);
      if (s && !s.requests.some((x) => x.requestId === q!.requestId)) {
        s.requests.push(q);
        s.requests.sort((a, b) => a.startedAt - b.startedAt);
        const t = e.type || 'Other';
        if (s.others[t]) s.others[t]--;
        if (s.others[t] === 0) delete s.others[t];
      }
    }
    r.rows.set(q.requestId, q);
    r.unsaved = true;
    const prev = r.notes.get(q.requestId) ?? { requestId: q.requestId };
    r.notes.set(q.requestId, { ...prev, ...(o.purpose !== undefined ? { purpose: o.purpose } : {}), ...(o.fields !== undefined ? { fields: o.fields } : {}), ...(o.note !== undefined ? { note: o.note } : {}) });
    await this.#detail(r, q);
    this.#push(tabId);
    return { noted: `${q.method} ${shortUrl(q.url, r.auto.url)}`, status: statusText(q, r.auto.url) };
  }

  /** A note that points at an element. Nothing is added when the element cannot be marked. */
  async #mark(r: Report, s: Step, target: string, note: string) {
    const check = () => {
      if (this.#open(r.tabId) !== r) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'The report was replaced while the note was pending.');
      if (s.endedAt || r.steps.at(-1) !== s) throw new OvertakeError(ErrorCode.BAD_REQUEST, `Step ${s.n} is closed; a note with target goes on an open step. Add a step first, or leave out target.`);
      if (r.steps.reduce((n, x) => n + (x.marks?.length ?? 0), 0) >= MAX_MARKS) throw new OvertakeError(ErrorCode.BAD_REQUEST, `A report holds at most ${MAX_MARKS} notes with target.`);
    };
    check();
    const m = await this.#engine.markedShot(r.tabId, target, note);
    check();
    s.notes.push(note);
    r.unsaved = true;
    (s.marks ??= []).push({ note, element: m.element, box: m.box, framed: m.framed, at: m.at, plain: Buffer.from(m.data, 'base64'), ...(m.marked ? { marked: Buffer.from(m.marked, 'base64') } : {}) });
    this.#push(r.tabId);
    return { noted: `step ${s.n}`, pointsAt: m.element, ...(m.marked ? {} : { warning: 'The box could not be drawn on the picture (the extension may be older than this server); the report shows the picture without it.' }) };
  }

  /** The report's steps with their times and requests, for a recording of the same tab (the
   *  open step's requests so far). Null without a report. */
  timeline(tabId: number) {
    const r = this.#byTab.get(tabId);
    if (!r) return null;
    const purposeOf = purposes(r);
    return {
      title: r.bugId ? `${r.bugId} · ${r.title}` : r.title,
      report: { title: r.title, bugId: r.bugId, expected: r.expected, actual: r.actual, attempts: r.attempts },
      steps: r.steps.map((s) => {
        const rows = s.endedAt ? s.requests : this.#engine.requestEntries(tabId).filter((e) => e.startedAt >= s.startedAt && isRelevant(e)).map(rowOf);
        return {
          n: s.n, title: s.title, how: s.how, expect: s.expect, notes: s.notes, startedAt: s.startedAt, endedAt: s.endedAt,
          marks: (s.marks ?? []).map(({ note, box, framed, at }) => ({ note, box, framed, at })),
          requests: rows.map((q) => ({ request: `${q.method} ${shortUrl(q.url, r.auto.url, 80)}`, status: statusText(q, r.auto.url), purpose: purposeOf(q), startedAt: q.startedAt, ms: q.ms, failed: !!q.failed || (q.status ?? 0) >= 400 })),
        };
      }),
    };
  }

  get(tabId: number) {
    const r = this.#need(tabId);
    const live = (s: Step) => {
      if (s.endedAt) return this.#summary(r, s);
      const rows = this.#engine.requestEntries(tabId).filter((e) => e.startedAt >= s.startedAt && isRelevant(e)).map(rowOf);
      return { n: s.n, title: s.title, open: true, actions: instructions(s.actions), requests: this.#rows(r, rows) };
    };
    return {
      title: r.title, bugId: r.bugId, environment: r.environment, auto: r.auto, preconditions: r.preconditions, expected: r.expected, actual: r.actual, attempts: r.attempts, hypothesis: r.hypothesis,
      steps: r.steps.map(live), notes: [...r.notes.values()],
    };
  }

  async export(tabId: number, dir?: string) {
    const r = this.#need(tabId);
    if (dir && !isAbsolute(dir)) throw new OvertakeError(ErrorCode.BAD_REQUEST, `dir must be an absolute path: ${dir}`);
    if (dir) checkHostPath(dir, 'write');
    const before = r.unsaved;
    r.unsaved = false; // a change while the files are written sets it again
    try {
      return await this.#write(r, tabId, dir);
    } catch (e) {
      r.unsaved ||= before;
      throw e;
    }
  }

  async #write(r: Report, tabId: number, dir?: string) {
    const open = r.steps.at(-1);
    if (open) await this.#close(r, open);
    for (const id of keyRequests(r)) {
      const q = r.rows.get(id) ?? r.steps.flatMap((s) => s.requests).find((x) => x.requestId === id);
      if (q) await this.#detail(r, q);
    }
    const folder = join(dir ?? join(overtakeHome(), 'reports'), `${stamp()}-${slug(r.bugId ? `${r.bugId} ${r.title}` : r.title)}`);
    await mkdir(folder, { recursive: true, mode: 0o700 });
    const shots = new Map<number, string>();
    const markFiles = new Map<Mark, MarkFiles>();
    const files: string[] = [];
    const save = async (name: string, png: Buffer) => {
      await writeFile(join(folder, name), png, { mode: 0o600 });
      files.push(name);
      return name;
    };
    for (const s of r.steps) {
      if (s.screenshot) shots.set(s.n, await save(`step-${s.n}.png`, s.screenshot));
      for (const [i, m] of (s.marks ?? []).entries()) {
        const name = `step-${s.n}-mark-${i + 1}`;
        // The step's own picture is the unmarked one, unless the page changed after the note.
        const plain = s.screenshot?.equals(m.plain) ? shots.get(s.n)! : await save(`${name}-plain.png`, m.plain);
        markFiles.set(m, m.marked ? { picture: await save(`${name}.png`, m.marked), plain } : { picture: plain });
      }
    }
    await writeFile(join(folder, 'report.md'), renderMarkdown(r, shots, markFiles), { mode: 0o600 });
    const json = {
      title: r.title, bugId: r.bugId, environment: r.environment, auto: r.auto, preconditions: r.preconditions, expected: r.expected, actual: r.actual, attempts: r.attempts, hypothesis: r.hypothesis,
      steps: r.steps.map((s) => ({ n: s.n, title: s.title, how: s.how, expect: s.expect, notes: s.notes, ...(s.marks ? { marks: s.marks.map((m) => ({ note: m.note, element: m.element, box: m.box, at: m.at, ...markFiles.get(m) })) } : {}), startedAt: s.startedAt, endedAt: s.endedAt, actions: s.actions.map(({ tabId: _t, ...a }) => ({ ...a, says: describeAction(a as ActionEvent) })), requests: s.requests, others: s.others, screenshot: shots.get(s.n) })),
      keyRequests: keyRequests(r).map((id) => ({ ...(r.rows.get(id) ?? r.steps.flatMap((s) => s.requests).find((x) => x.requestId === id)), note: r.notes.get(id), detail: r.details.get(id) })),
    };
    await writeFile(join(folder, 'report.json'), JSON.stringify(json, null, 2), { mode: 0o600 });
    files.unshift('report.md', 'report.json');
    r.exported = { dir: folder, at: Date.now() };
    this.#push(tabId);
    return { dir: folder, files, steps: r.steps.length, keyRequests: keyRequests(r).length, missingScreenshots: r.steps.filter((s) => !s.screenshot).map((s) => s.n) };
  }
}

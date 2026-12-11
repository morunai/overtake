// Overtake side panel: what the agent is doing in the active tab of this window. The repro
// report (steps, the requests each caused and what the APIs do), the tab's network and console,
// and controls that stay out of recordings (the in-page dock is hidden while recording).

import { activity, controls, el, human, ownerState, type SpaceV } from '../overview/ui.ts';
import { agentIdentity } from '../ui/identity.ts';
import { isCurrentDetail } from './detail.ts';
import type { ConsoleRow, NetDetail, NetRow, PanelReport, PanelRequest, PanelState } from './types.ts';

type PanelRow = PanelReport['steps'][number]['requests'][number];

const $ = (id: string) => document.getElementById(id)!;
let state: PanelState | null = null;
let tab: 'repro' | 'net' | 'console' = 'repro';
let netKind = 'all';
let netFilter = '';
let conLevel = 'all';
let selected: string | null = null;
let detail: NetDetail | null = null;
let savedAt = 0;
const port = chrome.runtime.connect({ name: 'overtake-panel' });
const send = (m: PanelRequest) => port.postMessage(m);

port.onMessage.addListener((m: { type: string } & Record<string, unknown>) => {
  if (m.type === 'panel:state') {
    if (state?.tabId !== m.tabId) {
      selected = null;
      detail = null;
      $('netDetail').replaceChildren();
    }
    state = m as unknown as PanelState;
    render();
  } else if (m.type === 'panel:detail') {
    if (!isCurrentDetail(state?.tabId, selected, { tabId: m.tabId, id: m.id })) return;
    detail = (m.detail as NetDetail | null) ?? null;
    if (!detail) selected = null;
    renderDetail();
  } else if (m.type === 'panel:ack' && !m.ok) {
    toast('The agent is not connected, so it cannot do that now.');
  }
});

void (async () => {
  const q = Number(new URLSearchParams(location.search).get('windowId'));
  const windowId = Number.isFinite(q) && q > 0 ? q : (await chrome.windows.getCurrent()).id!;
  send({ type: 'watch', windowId });
})();

// ---------------------------------------------------------------------------
// Chrome: tabs, status, recording

for (const b of document.querySelectorAll<HTMLButtonElement>('.tabs button')) {
  b.addEventListener('click', () => {
    tab = b.dataset.tab as typeof tab;
    for (const x of document.querySelectorAll<HTMLButtonElement>('.tabs button')) x.setAttribute('aria-selected', String(x === b));
    render();
  });
}

function toast(text: string) {
  const t = $('toast');
  t.textContent = text;
  t.hidden = false;
  setTimeout(() => (t.hidden = true), 2200);
}

const fmtTime = (ms: number) => {
  const s = Math.max(0, Math.round(ms / 1000));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
};
const fmtMs = (ms?: number) => (ms === undefined ? '' : ms < 1000 ? `${Math.round(ms)} ms` : `${(ms / 1000).toFixed(1)} s`);

function chip(status: string, code?: number, failed?: boolean): HTMLElement {
  const kind = failed || (code ?? 0) >= 400 ? 'bad' : code && code >= 300 && code < 400 ? 'redir' : code ? 'ok' : 'wait';
  return el('span', { class: `chip ${kind}` }, status);
}

function renderStatus() {
  const s = state?.space as unknown as SpaceV | null;
  $('space').hidden = !s;
  $('status').hidden = !s;
  if (!s) return;
  const own = ownerState(s);
  $('space').className = `space ${own.key}`;
  $('spaceName').textContent = s.name;
  const who = s.owner ? agentIdentity(s.ownerName).label : 'You';
  $('whoDot').className = `dot ${own.key}`;
  $('whoText').textContent = own.key === 'agent' ? `${who} is driving` : own.key === 'paused' ? `${who} is paused` : own.key === 'needs' ? `${who} needs you` : own.key === 'human' ? 'You are in control' : own.label;
  const open = state?.report?.steps.find((x) => x.open);
  $('whoSub').textContent = [state?.report && open ? `Step ${open.n} of ${state.report.steps.length}` : '', activity(s)].filter(Boolean).join(' · ');
  const ctl = $('ctl');
  ctl.replaceChildren(...controls(s).map((c) => {
    const b = el('button', { class: `btn ${c.kind === 'icon' ? 'icon' : c.kind ?? ''}`, title: c.label, 'aria-label': c.label });
    if (c.icon) b.innerHTML = c.icon;
    else b.textContent = c.label;
    b.addEventListener('click', () => void human(c.action, s.spaceId).catch((e) => toast(String(e.message ?? e))));
    return b;
  }));
}

function renderRec() {
  const r = state?.recording;
  const on = !!r?.mode;
  $('rec').hidden = !on;
  if (on) {
    $('recTime').textContent = r!.startedAt ? fmtTime(Date.now() - r!.startedAt) : '';
    $('recMode').textContent = r!.mode === 'clean' ? 'cursor drawn at export' : 'agent cursor recorded';
  }
  const last = r?.last;
  const done = $('recDone');
  done.hidden = on || !last?.id;
  if (!done.hidden) {
    const path = last!.file ?? last!.dir ?? '';
    const copy = el('button', { class: 'btn small ghost' }, 'Copy path');
    copy.addEventListener('click', () => void navigator.clipboard.writeText(path).then(() => toast('Path copied')));
    done.replaceChildren(`Recording ${last!.seconds !== undefined ? `(${fmtTime(last!.seconds * 1000)}) ` : ''}${last!.stoppedBy === 'the user' ? 'stopped by you' : 'saved'}: `, el('code', {}, path), ' ', copy);
  }
}
setInterval(() => state?.recording?.mode && renderRec(), 1000);
$('recStop').addEventListener('click', () => state?.tabId && send({ type: 'stop-recording', tabId: state.tabId }));

// ---------------------------------------------------------------------------
// Repro

function renderRepro() {
  const pane = $('pane-repro');
  const r = state?.report;
  $('actions').hidden = !r || tab !== 'repro';
  if (!state?.space) {
    pane.replaceChildren(el('div', { class: 'empty' }, el('b', {}, 'Not an agent tab'), 'Switch to a tab in an agent Space to see its steps, network and console.'));
    return;
  }
  if (!r) {
    pane.replaceChildren(el('div', { class: 'empty' }, el('b', {}, 'No repro report yet'), 'Ask the agent to reproduce a bug and make a repro report, for example ', el('code', {}, '"Reproduce BUG-118 and make a repro report for QC"'), '. Its steps and the requests each one caused show up here as it works.'));
    return;
  }
  const kids: Node[] = [];
  const head = el('div', { class: 'rhead' }, el('span', { class: 'rid' }, [r.bugId, 'QC repro'].filter(Boolean).join(' · ')));
  if (r.attempts) head.append(el('span', { class: `badge ${r.attempts.reproduced ? 'red' : 'gray'}` }, `Reproduced ${r.attempts.reproduced}/${r.attempts.total}`));
  kids.push(head, el('h1', {}, r.title));
  kids.push(el('div', { class: 'meta' }, [r.environment, r.auto.browser, r.auto.viewport].filter(Boolean).join(' · ')));
  if (r.expected || r.actual) {
    kids.push(el('div', { class: 'ea' },
      el('div', {}, el('small', {}, 'Expected'), r.expected ?? '-'),
      el('div', { class: 'actual' }, el('small', {}, 'Actual'), r.actual ?? '-')));
  }
  if (r.preconditions.length) kids.push(el('ul', { class: 'pre' }, ...r.preconditions.map((p) => el('li', {}, p))));
  for (const s of r.steps) kids.push(stepEl(r, s));
  if (r.hypothesis) {
    const c = el('div', { class: 'cause' }, el('div', { class: 'ch' }, el('b', {}, 'Likely cause'), el('span', { class: 'badge gray' }, 'Hypothesis'),
      r.attempts ? el('small', {}, `seen in ${r.attempts.reproduced}/${r.attempts.total} attempts`) : null), el('p', {}, r.hypothesis), el('small', {}, 'For a developer to confirm.'));
    kids.push(c);
  }
  pane.replaceChildren(...kids);
  const saved = $('saved');
  if (r.exported) {
    const copy = el('button', { class: 'btn small ghost' }, 'Copy path');
    copy.addEventListener('click', () => void navigator.clipboard.writeText(r.exported!.dir).then(() => toast('Path copied')));
    saved.replaceChildren('Saved to ', el('code', {}, r.exported.dir), ' ', copy);
    if (r.exported.at > savedAt && savedAt) toast('Report saved');
    savedAt = r.exported.at;
  } else saved.replaceChildren();
  ($('saveReport') as HTMLButtonElement).disabled = !state?.agentConnected;
  $('saveReport').title = state?.agentConnected ? 'Write report.md, report.json and the screenshots' : 'The agent is not connected';
}

function stepEl(r: PanelReport, s: PanelReport['steps'][number]): HTMLElement {
  const bad = s.requests.some((q) => q.failed);
  const cached = s.requests.some((q) => q.fromCache && /^(GET)$/.test(q.method) && !/\./.test(q.path.split('?')[0].split('/').pop() ?? ''));
  const head = el('div', { class: 'shead' }, el('span', { class: 'num' }, String(s.n)), el('b', {}, s.title));
  if (cached) head.append(el('span', { class: 'tag' }, 'cache HIT'));
  if (s.open) head.append(el('span', { class: 'tag red' }, 'now'));
  const body = el('div', { class: 'sbody' });
  if (s.how) body.append(el('div', { class: 'how' }, s.how));
  else if (s.actions.length) body.append(el('div', { class: 'how' }, el('ul', {}, ...s.actions.map((a) => el('li', {}, a)))));
  if (s.expect) body.append(el('div', { class: 'expect' }, `Expect: ${s.expect}`));
  for (const n of s.notes) body.append(el('div', { class: 'note' }, n));
  for (const q of s.requests) {
    body.append(reqEl(q));
    if (q.fields?.length || q.note) body.append(keyEl(r, q));
  }
  if (s.others) body.append(el('div', { class: 'others' }, `+ ${s.others} other request${s.others === 1 ? '' : 's'} (images, scripts, styles)`));
  return el('div', { class: `step${s.open ? ' open' : ''}${bad ? ' bad' : ''}` }, head, body);
}

function reqEl(q: PanelRow): HTMLElement {
  const row = el('div', { class: 'req', title: 'Show in Network' }, el('span', { class: 'm' }, q.method), el('span', { class: 'p' }, q.path, q.repeats ? el('small', { class: 'rep', title: `${q.repeats} identical requests` }, ` ×${q.repeats}`) : null), chip(q.status, q.code, q.failed), el('span', { class: 't' }, fmtMs(q.ms)));
  if (q.purpose) row.append(el('span', { class: 'why' }, q.purpose));
  row.addEventListener('click', () => openRequest(q.requestId));
  return row;
}

function keyEl(r: PanelReport, q: PanelRow): HTMLElement {
  const box = el('div', { class: 'key' }, el('div', { class: 'kh' }, el('span', {}, 'Compared'), el('span', {}, `Noted by ${r.auto.agent}`)));
  for (const f of q.fields ?? []) {
    const g = el('div', { class: 'field' }, el('span', { class: 'n' }, f.name));
    if (f.expected !== undefined) g.append(el('span', { class: 'l' }, 'expected'), el('span', { class: 'exp' }, f.expected));
    if (f.actual !== undefined) g.append(el('span', { class: 'l' }, 'actual'), el('span', { class: 'act' }, f.actual));
    if (f.note) g.append(el('span', { class: 'fn' }, f.note));
    box.append(g);
  }
  if (q.note) box.append(el('div', { class: 'note' }, q.note));
  return box;
}

function openRequest(id: string) {
  tab = 'net';
  for (const x of document.querySelectorAll<HTMLButtonElement>('.tabs button')) x.setAttribute('aria-selected', String(x.dataset.tab === 'net'));
  selected = state?.net.some((n) => n.id === id) ? id : null;
  if (!selected) toast('That request is no longer in the log.');
  detail = null;
  render();
  if (selected) send({ type: 'detail', tabId: state!.tabId!, id: selected });
}

$('copyReport').addEventListener('click', () => {
  const md = state?.report?.markdown;
  if (md) void navigator.clipboard.writeText(md).then(() => toast('Bug report copied as Markdown'), () => toast('Could not copy'));
});
$('saveReport').addEventListener('click', () => {
  if (!state?.tabId) return;
  savedAt = savedAt || 1;
  send({ type: 'save-report', tabId: state.tabId });
  toast('Saving...');
});

// ---------------------------------------------------------------------------
// Network

const isApi = (n: NetRow) => n.type === 'XHR' || n.type === 'Fetch';
const isErr = (n: NetRow) => !!n.failed || (n.status ?? 0) >= 400;
function shortPath(url: string): string {
  try {
    const u = new URL(url);
    return u.pathname + u.search;
  } catch {
    return url;
  }
}

function renderNet() {
  const list = $('netList');
  const rows = (state?.net ?? []).filter((n) => (netKind === 'all' || (netKind === 'api' && isApi(n)) || (netKind === 'doc' && n.type === 'Document') || (netKind === 'err' && isErr(n)))
    && (!netFilter || `${n.method} ${n.url}`.toLowerCase().includes(netFilter)));
  list.replaceChildren(...(rows.length ? rows.map((n) => {
    const status = n.failed ? 'failed' : n.status ? String(n.status) : '...';
    const r = el('div', { class: `nrow${n.id === selected ? ' sel' : ''}`, title: n.url },
      el('span', { class: 'm' }, n.method), el('span', { class: 'p' }, shortPath(n.url), n.type ? el('small', {}, n.fromCache ? `${n.type} · cache` : n.type) : null),
      chip(status, n.status, !!n.failed), el('span', { class: 't' }, fmtMs(n.ms)));
    r.addEventListener('click', () => {
      selected = n.id;
      detail = null;
      renderNet();
      send({ type: 'detail', tabId: state!.tabId!, id: n.id });
    });
    return r;
  }) : [el('div', { class: 'empty' }, state?.space ? 'No requests yet.' : 'Not an agent tab.')]));
  renderDetail();
}

function kv(h?: Record<string, unknown>): HTMLElement {
  const g = el('div', { class: 'kv' });
  for (const [k, v] of Object.entries(h ?? {})) g.append(el('span', {}, k), el('span', {}, String(v)));
  return g;
}

function renderDetail() {
  const box = $('netDetail');
  box.hidden = !selected || tab !== 'net';
  if (box.hidden) {
    box.replaceChildren();
    return;
  }
  if (!detail || detail.id !== selected) {
    box.replaceChildren(el('div', { class: 'empty' }, 'Loading...'));
    return;
  }
  const d = detail;
  const close = el('button', { class: 'btn small ghost' }, 'Close');
  close.addEventListener('click', () => {
    selected = null;
    renderNet();
  });
  const kids: Node[] = [el('div', { class: 'dh' }, el('b', {}, `${d.method} ${d.status ?? ''} ${d.statusText ?? ''}`), close), el('div', { class: 'url' }, d.url)];
  if (d.postData) kids.push(el('h3', {}, 'Payload'), el('pre', {}, d.postData));
  kids.push(el('h3', {}, 'Response'));
  if (d.responseBody !== undefined) kids.push(el('pre', {}, d.responseBody || '(empty)'));
  else if (d.bodyNote) kids.push(el('div', { class: 'note' }, d.bodyNote));
  else {
    const load = el('button', { class: 'btn small' }, 'Load response body');
    load.addEventListener('click', () => send({ type: 'detail', tabId: state!.tabId!, id: d.id, body: true }));
    kids.push(load);
  }
  kids.push(el('h3', {}, 'Response headers'), kv(d.responseHeaders), el('h3', {}, 'Request headers'), kv(d.requestHeaders));
  kids.push(el('div', { class: 'others' }, 'Credentials in headers, cookies and token fields are masked.'));
  box.replaceChildren(...kids);
}

$('netFilter').addEventListener('input', (e) => {
  netFilter = (e.target as HTMLInputElement).value.trim().toLowerCase();
  renderNet();
});
for (const b of document.querySelectorAll<HTMLButtonElement>('#netKinds button')) {
  b.addEventListener('click', () => {
    netKind = b.dataset.k!;
    for (const x of document.querySelectorAll('#netKinds button')) x.classList.toggle('on', x === b);
    renderNet();
  });
}
$('netClear').addEventListener('click', () => state?.tabId && send({ type: 'clear', tabId: state.tabId, what: 'net' }));

// ---------------------------------------------------------------------------
// Console

function renderConsole() {
  const rows = (state?.console ?? []).filter((c: ConsoleRow) => conLevel === 'all' || c.level === conLevel);
  const list = $('conList');
  const atEnd = list.parentElement!.scrollHeight - list.parentElement!.scrollTop - list.parentElement!.clientHeight < 40;
  list.replaceChildren(...(rows.length ? rows.map((c) => el('div', { class: `crow ${c.level}` }, el('span', { class: 'lv' }), el('span', { class: 'tx' }, c.text, c.source ? el('span', { class: 'src' }, c.source) : null)))
    : [el('div', { class: 'empty' }, state?.space ? 'No console messages.' : 'Not an agent tab.')]));
  if (atEnd) list.parentElement!.scrollTop = list.parentElement!.scrollHeight;
}
for (const b of document.querySelectorAll<HTMLButtonElement>('#conLevels button')) {
  b.addEventListener('click', () => {
    conLevel = b.dataset.l!;
    for (const x of document.querySelectorAll('#conLevels button')) x.classList.toggle('on', x === b);
    renderConsole();
  });
}
$('conClear').addEventListener('click', () => state?.tabId && send({ type: 'clear', tabId: state.tabId, what: 'console' }));

// ---------------------------------------------------------------------------

function render() {
  const net = state?.net ?? [];
  const con = state?.console ?? [];
  $('netCount').textContent = net.length ? `· ${net.length}` : '';
  const errs = con.filter((c) => c.level === 'error').length;
  $('conCount').textContent = con.length ? `· ${errs || con.length}` : '';
  $('conCount').style.color = errs ? 'var(--red-text)' : '';
  $('pane-repro').hidden = tab !== 'repro';
  $('pane-net').hidden = tab !== 'net';
  $('pane-console').hidden = tab !== 'console';
  renderStatus();
  renderRec();
  renderRepro();
  if (tab === 'net') renderNet();
  if (tab === 'console') renderConsole();
}

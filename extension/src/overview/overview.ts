// Spaces overview: one bordered card per Space in a stable order (preview, who and what,
// the actions that fit its state), filters for the Spaces that need the user, a New Space
// tile, and an empty state that walks through setup.
import { apply, loadChoice, parseChoice, readMirror, writeMirror, STORAGE_KEY, type Choice } from './theme.ts';
import { NOTIFY_KEY } from '../background/handoff-notice.ts';
import { canGiveBack, human, identityOf, el, activeTab, oldNode, requestRemote, requestUpdates, updateControls, updateSummary, versionChip, type Snapshot, type SpaceV } from './ui.ts';

type Kind = 'agent' | 'needs' | 'paused' | 'human' | 'idle' | 'failed' | 'stopped';
type Filter = 'all' | 'needs' | 'paused';
interface Act { action: string; label: string; icon?: string }

let snap: Snapshot = { spaces: [], agents: [], saved: [], brokerConnected: false, strictInputGate: null };
const previews: Record<number, { dataUrl: string; at: number }> = {};
const busy = new Set<number>();
let selected: number | null = null;
let confirming: number | null = null;
let renaming: number | null = null;
let menuFor: number | null = null;
let detailsOpen = false;
/** A request to the updater is on its way: its controls keep what the user chose until the answer. */
let askingUpdates = false;
let filter: Filter = 'all';
let newTileNode: HTMLElement | null = null;
let firstSnapshot = true;

const $ = (id: string) => document.getElementById(id)!;
const grid = $('grid');
const panel = $('panel');
const toast = $('toast');
const agentsBtn = $('agents');
const versionBtn = $('version');
const reduced = matchMedia('(prefers-reduced-motion: reduce)');

const svg = (body: string, vb = '0 0 24 24') => `<svg viewBox="${vb}" aria-hidden="true">${body}</svg>`;
const ICONS = {
  pause: svg('<path d="M9 5v14M15 5v14" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>'),
  square: svg('<rect x="4" y="4" width="16" height="16" rx="3" fill="currentColor"/>'),
  giveback: svg('<path d="M9 6 4.5 10.5 9 15M5 10.5h9a5 5 0 0 1 5 5V18" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"/>'),
  more: svg('<circle cx="5.5" cy="12" r="1.8" fill="currentColor"/><circle cx="12" cy="12" r="1.8" fill="currentColor"/><circle cx="18.5" cy="12" r="1.8" fill="currentColor"/>'),
  close: svg('<path d="m6 6 12 12M18 6 6 18" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"/>'),
  plus: svg('<path d="M12 5v14M5 12h14" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round"/>'),
  lock: svg('<g fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><rect x="5" y="11" width="14" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></g>'),
  check: svg('<path d="M5 12l5 5 9-10" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"/>'),
  cursor: '<svg class="cursor" viewBox="0 0 16 18" aria-hidden="true"><path d="M1 1 L1 15 L5 11.5 L8 17 L10.5 15.8 L7.6 10.4 L13 10 Z" fill="#e5243b" stroke="#0b0b0c" stroke-width="1.2" stroke-linejoin="round"/></svg>',
};

function flash(msg: string) {
  toast.textContent = msg;
  toast.classList.add('show');
  setTimeout(() => toast.classList.remove('show'), 2800);
}

async function act(action: string, spaceId?: number, extra?: Record<string, unknown>) {
  try {
    await human(action, spaceId, extra);
  } catch (e) {
    flash((e as Error).message);
  }
}

/** Stable order (oldest first): a card never jumps because its state changed. */
function ordered(): SpaceV[] {
  return [...snap.spaces].sort((a, b) => a.createdAt - b.createdAt || a.spaceId - b.spaceId);
}

/** Who drives the Space right now, as the card shows it. */
function kind(s: SpaceV): { key: Kind; label: string } {
  if (s.error) return { key: 'failed', label: 'Failed' };
  switch (s.control) {
    case 'AGENT_CONTROL': return { key: 'agent', label: 'Agent driving' };
    case 'AGENT_PAUSED': return { key: 'paused', label: 'Paused' };
    case 'STOPPED': return { key: 'stopped', label: 'Stopped' };
  }
  if (s.userReason === 'handoff') return { key: 'needs', label: 'Needs you' };
  if (s.userReason === 'takeover') return { key: 'human', label: 'You have control' };
  if (s.userReason === 'agent-disconnected') return { key: 'idle', label: 'Agent left' };
  return { key: 'idle', label: s.createdBy === 'user' && !s.owner ? 'No agent' : 'Idle' };
}

function matches(s: SpaceV, f: Filter): boolean {
  const k = kind(s).key;
  if (f === 'needs') return k === 'needs' || k === 'failed';
  if (f === 'paused') return k === 'paused' || k === 'human';
  return true;
}

function who(s: SpaceV): string {
  const id = identityOf(s);
  if (id) return id.label;
  return s.createdBy === 'user' ? 'You' : 'Agent';
}

/** The latest thing that happened in the Space, one line. */
function lastLine(s: SpaceV): string {
  if (s.error) return s.error;
  if (s.control === 'AGENT_CONTROL') return s.statusText && s.statusText !== 'Starting' ? s.statusText : 'starting';
  if (s.control === 'AGENT_PAUSED') return 'paused by you';
  if (s.control === 'STOPPED') return 'stopped';
  if (s.userReason === 'handoff') return 'waiting for you';
  if (s.userReason === 'takeover') return s.ownerConnected ? 'you took over · agent waiting' : 'yours until you give it back';
  if (s.userReason === 'agent-disconnected') return 'agent disconnected';
  const title = activeTab(s)?.title;
  return title && title !== 'New Tab' ? title : 'idle';
}

function ago(t?: number): string {
  if (!t) return '';
  const s = Math.max(0, Math.round((Date.now() - t) / 1000));
  if (s < 2) return 'just now';
  if (s < 60) return `${s}s ago`;
  if (s < 3600) return `${Math.floor(s / 60)}m ago`;
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
  return `${Math.floor(s / 86400)}d ago`;
}

/** Address bar text: host and path only. Query strings and fragments can hold tokens. */
function where(s: SpaceV): { text: string; secure: boolean } {
  const url = activeTab(s)?.url;
  if (!url || url === 'about:blank' || url.startsWith('chrome://newtab')) return { text: 'New tab', secure: false };
  try {
    const u = new URL(url);
    const text = (/^https?:$/.test(u.protocol) ? `${u.host}${u.pathname}` : `${u.protocol}//${u.host}${u.pathname}`).replace(/\/$/, '');
    return { text, secure: u.protocol === 'https:' };
  } catch {
    return { text: 'New tab', secure: false };
  }
}

/** Contextual actions only: one primary button and the icons that make sense in this state. */
function actions(s: SpaceV): { primary: Act; icons: Act[] } {
  const k = kind(s).key;
  if (k === 'failed') return { primary: { action: 'dismissError', label: 'Dismiss' }, icons: [] };
  if (k === 'agent') return { primary: { action: 'takeover', label: 'Take over' }, icons: [{ action: 'pause', label: 'Pause', icon: ICONS.pause }] };
  if (k === 'paused') return { primary: { action: 'resume', label: 'Resume' }, icons: [] };
  if (k === 'needs') return { primary: { action: 'switch', label: 'Open Space' }, icons: canGiveBack(s) ? [{ action: 'giveback', label: 'Hand back to agent', icon: ICONS.giveback }] : [] };
  if (k === 'human' && canGiveBack(s)) return { primary: { action: 'giveback', label: s.ownerConnected ? 'Hand back to agent' : 'Give back to agents' }, icons: [] };
  return { primary: { action: 'switch', label: 'Open Space' }, icons: [] };
}

function run(action: string, spaceId: number) {
  if (action === 'switch') openSpace(spaceId);
  else void act(action, spaceId);
}

function iconButton(label: string, icon: string, cls = ''): HTMLButtonElement {
  const b = el('button', { class: `ico ${cls}`.trim(), title: label, 'aria-label': label });
  b.innerHTML = icon;
  return b;
}

function skeleton(): HTMLElement {
  const bar = (w = '') => el('span', w ? { style: `width:${w}` } : {});
  return el('div', { class: 'skel', 'aria-hidden': 'true' },
    el('div', {}, bar(), bar('80%'), bar('60%')),
    el('div', {}, el('span', { class: 'block' }), bar('90%'), bar('70%'), bar('50%')));
}

function card(s: SpaceV): HTMLElement {
  const k = kind(s).key;
  const url = el('div', { class: 'url' });
  url.innerHTML = ICONS.lock;
  url.append(el('span'));
  const prev = previews[s.spaceId];
  const view = el('div', { class: 'view' }, prev ? el('img', { src: prev.dataUrl, alt: '' }) : skeleton());
  const shot = el('div', { class: 'shot' }, url, view);
  if (k === 'agent') shot.insertAdjacentHTML('beforeend', ICONS.cursor);
  if (k === 'needs') {
    const pill = el('span');
    pill.innerHTML = ICONS.lock;
    pill.append(el('i', { class: 'why' }));
    shot.append(el('div', { class: 'ask' }, pill));
  }
  if (confirming === s.spaceId) {
    const yes = el('button', { class: 'danger' }, 'Close');
    const no = el('button', {}, 'Cancel');
    yes.addEventListener('click', () => {
      confirming = null;
      void act('close', s.spaceId);
    });
    no.addEventListener('click', () => {
      confirming = null;
      render();
    });
    const box = el('div', { class: 'confirm' }, el('p', {}, k === 'agent' ? 'Stop the task and close this Space?' : 'Close this Space and its window?'), el('div', {}, no, yes));
    box.addEventListener('click', (e) => e.stopPropagation());
    shot.append(box);
  }

  const task = renaming === s.spaceId ? renameInput(s) : (() => {
    const t = el('div', { class: 'task', title: 'Double-click to rename' });
    t.addEventListener('dblclick', (e) => {
      e.stopPropagation();
      renaming = s.spaceId;
      render();
    });
    return t;
  })();
  const body = el('div', { class: 'body' },
    el('div', { class: 'top' }, el('span', { class: 'who' }), el('span', { class: 'state' })),
    task,
    el('div', { class: 'meta' }, el('span', { class: 'status' }), el('span', { class: 'ago' })));

  const { primary, icons } = actions(s);
  const main = el('button', { class: 'act' }, primary.label);
  main.addEventListener('click', () => run(primary.action, s.spaceId));
  const foot = el('div', { class: 'foot' }, main);
  for (const a of icons) {
    const b = iconButton(a.label, a.icon!);
    b.addEventListener('click', () => run(a.action, s.spaceId));
    foot.append(b);
  }
  const x = iconButton(k === 'agent' ? 'Stop and close Space' : 'Close Space', ICONS.square, 'close');
  x.addEventListener('click', () => {
    confirming = s.spaceId;
    menuFor = null;
    render();
  });
  const more = iconButton('More actions', ICONS.more, 'more');
  more.setAttribute('aria-haspopup', 'menu');
  more.setAttribute('aria-expanded', String(menuFor === s.spaceId));
  more.addEventListener('click', () => {
    menuFor = menuFor === s.spaceId ? null : s.spaceId;
    render();
  });
  foot.append(x, more);
  if (menuFor === s.spaceId) foot.append(cardMenu(s));
  // The footer holds buttons only: a click between them does not open the Space.
  foot.addEventListener('click', (e) => e.stopPropagation());

  const c = el('article', { class: 'card', tabindex: '0', 'data-space': String(s.spaceId) }, shot, body, foot, el('div', { class: 'flow' }));
  // One click opens the Space. Never rebuild the grid from pointer or focus handlers:
  // replacing the card between mousedown and mouseup makes the browser drop the click.
  c.addEventListener('click', (e) => {
    if (e.detail > 1) return; // the second click of a double click (rename) is not a second open
    select(s.spaceId);
    openSpace(s.spaceId);
  });
  c.addEventListener('focus', () => select(s.spaceId));
  return c;
}

/** The "..." menu on a card: rename, details, and stopping the agent without closing. */
function cardMenu(s: SpaceV): HTMLElement {
  const item = (label: string, fn: () => void, cls = '') => {
    const b = el('button', { role: 'menuitem', class: cls }, label);
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      menuFor = null;
      fn();
    });
    return b;
  };
  const shown = detailsOpen && selected === s.spaceId;
  const pop = el('div', { class: 'pop', role: 'menu' },
    item('Rename', () => { renaming = s.spaceId; render(); }),
    item(shown ? 'Hide details' : 'Show details', () => { select(s.spaceId); toggleDetails(!shown); render(); }),
    s.windowId !== null ? item('Open side panel', () => {
      // Within the click (Chrome requires a user gesture), then bring the window forward.
      void chrome.sidePanel.open({ windowId: s.windowId! }).then(() => act('switch', s.spaceId)).catch(() => {});
    }) : null,
    s.control === 'AGENT_CONTROL' ? item('Stop agent, keep window', () => void act('stop', s.spaceId), 'danger') : null,
  );
  return pop;
}

function renameInput(s: SpaceV): HTMLElement {
  const i = el('input', { value: s.name, 'aria-label': 'Space name', maxlength: '80' });
  const commit = async () => {
    if (renaming !== s.spaceId) return;
    renaming = null;
    if (i.value.trim() && i.value.trim() !== s.name) await act('rename', s.spaceId, { name: i.value });
    render();
  };
  i.addEventListener('click', (e) => e.stopPropagation());
  i.addEventListener('keydown', (e) => {
    e.stopPropagation();
    if (e.key === 'Enter') void commit();
    if (e.key === 'Escape') {
      renaming = null;
      render();
    }
  });
  i.addEventListener('blur', () => void commit());
  setTimeout(() => i.select(), 0);
  return el('div', { class: 'task' }, i);
}

/** Card structure: anything that changes which elements a card has. Text and state
 *  classes are patched in place (patchCard), so frequent agent updates never rebuild it. */
function cardKey(s: SpaceV): string {
  const a = actions(s);
  return [kind(s).key, a.primary.label, a.icons.map((x) => x.action).join(','), confirming === s.spaceId, renaming === s.spaceId, menuFor === s.spaceId].join('|');
}

function setText(root: Element, sel: string, text: string, title = false) {
  const n = root.querySelector(sel);
  if (!n) return;
  if (n.textContent !== text) n.textContent = text;
  if (title && n.getAttribute('title') !== text) n.setAttribute('title', text);
}

function patchCard(c: HTMLElement, s: SpaceV) {
  const st = kind(s);
  const cls = `card ${st.key}${busy.has(s.spaceId) ? ' busy' : ''}${selected === s.spaceId ? ' sel' : ''}`;
  if (c.className !== cls) c.className = cls;
  c.setAttribute('aria-label', `${s.name}, ${who(s)}, ${st.label}`);
  const w = where(s);
  setText(c, '.url span', w.text, true);
  c.querySelector('.url')?.classList.toggle('plain', !w.secure);
  setText(c, '.ask .why', s.actionRequired || 'The agent needs your help', true);
  setText(c, '.who', who(s));
  setText(c, '.state', st.label);
  if (renaming !== s.spaceId) setText(c, '.task', s.name);
  setText(c, '.meta .status', lastLine(s), true);
  setText(c, '.meta .ago', ago(s.activityAt ?? s.createdAt));
}

function select(id: number) {
  if (selected === id) return;
  selected = id;
  for (const c of grid.querySelectorAll<HTMLElement>('.card[data-space]')) c.classList.toggle('sel', Number(c.dataset.space) === id);
  renderPanel();
}

/** Opening a Space: its preview grows to fill the view, then its window comes forward. */
function openSpace(id: number) {
  const shot = grid.querySelector<HTMLElement>(`.card[data-space="${id}"] .shot`);
  if (!shot || reduced.matches || document.body.classList.contains('entering')) {
    void act('switch', id);
    return;
  }
  const r = shot.getBoundingClientRect();
  const z = el('div', { class: 'zoom' });
  const img = shot.querySelector('img');
  if (img) z.append(el('img', { src: img.src, alt: '' }));
  Object.assign(z.style, { left: `${r.left}px`, top: `${r.top}px`, width: `${r.width}px`, height: `${r.height}px` });
  document.body.append(z);
  document.body.classList.add('entering');
  void z.offsetWidth;
  Object.assign(z.style, { left: '0px', top: '0px', width: `${innerWidth}px`, height: `${innerHeight}px`, borderRadius: '0px' });
  setTimeout(() => void act('switch', id), 240);
  setTimeout(() => {
    z.remove();
    document.body.classList.remove('entering');
  }, 900);
}

function newTile(): HTMLElement {
  const t = el('button', { class: 'new', title: 'New Space (N)' }, el('b', {}, 'New Space'), el('span', {}, 'Open a window for an agent · press N'));
  t.insertAdjacentHTML('afterbegin', ICONS.plus);
  t.addEventListener('click', () => void newSpace());
  return t;
}

async function newSpace() {
  await act('create', undefined, { name: `Space ${snap.spaces.length + 1}` });
}

// The details are rebuilt with every change of a Space; the updates part stays in place, so a
// click or the focus on its controls is not lost meanwhile.
const panelHead = el('div', { class: 'head' }, el('b', {}, 'Details'));
const panelInfo = el('div');
const phoneBox = el('section', { id: 'phone', 'aria-label': 'Phone' });
const updatesBox = el('section', { id: 'updates', 'aria-label': 'Updates' });
const autoBox = el('input', { type: 'checkbox', id: 'updatesAuto' });
const updatesText = el('p', { id: 'updatesText', role: 'status' });
const checkBtn = el('button', { id: 'updatesCheck' }, 'Check for updates');
const installBtn = el('button', { id: 'updatesInstall', class: 'primary' });
{
  const close = el('button', { class: 'close', title: 'Close (Esc)', 'aria-label': 'Close details' });
  close.innerHTML = ICONS.close;
  close.addEventListener('click', () => toggleDetails(false));
  panelHead.append(close);
  updatesBox.append(el('h3', {}, 'Updates'), el('label', {}, autoBox, 'Install updates automatically'), updatesText,
    el('div', { class: 'buttons' }, checkBtn, installBtn),
    el('p', { class: 'note', id: 'updatesNote' }, 'Security fixes do not install by themselves while this is off.'));
  panel.append(panelHead, panelInfo, phoneBox, updatesBox);
  const once = (request: () => Parameters<typeof requestUpdates>[0]) => async () => {
    if (askingUpdates) return;
    askingUpdates = true;
    const r = request();
    for (const c of [autoBox, checkBtn, installBtn]) c.disabled = true;
    try {
      // The state with the answer: the next snapshot comes a moment later.
      snap.update = (await requestUpdates(r)) ?? snap.update;
    } catch (e) {
      flash((e as Error).message);
    }
    askingUpdates = false;
    renderVersion();
    renderUpdates();
  };
  autoBox.addEventListener('change', once(() => ({ action: 'auto', on: autoBox.checked })));
  checkBtn.addEventListener('click', once(() => ({ action: 'check' })));
  installBtn.addEventListener('click', once(() => ({ action: 'install', version: installBtn.dataset.version! })));
}

// Remote handoff (docs/remote-handoff.md): the switch, the phone's address, pairing and the phones.
const phoneOn = el('input', { type: 'checkbox', id: 'phoneOn' });
const phoneText = el('p', { id: 'phoneText', role: 'status' });
const phoneMore = el('div');
const phoneUrl = el('input', { id: 'phoneUrl', placeholder: 'https://your-computer.your-tailnet.ts.net', 'aria-label': 'Address for the phone', spellcheck: 'false' });
const phonePair = el('button', { id: 'phonePair', class: 'primary' });
const phoneCode = el('p', { id: 'phoneCode', 'aria-live': 'polite' });
const phoneList = el('div', { id: 'phoneList' });
async function askPhone(request: Record<string, unknown>) {
  try {
    snap.remote = await requestRemote(request);
  } catch (e) {
    flash((e as Error).message);
  }
  renderPhone();
}
{
  phoneBox.append(el('h3', {}, 'Phone (experimental)'), el('label', {}, phoneOn, 'Do handoffs from my phone'), phoneText, phoneMore);
  phoneMore.append(el('p', { class: 'note' }, 'The phone reaches this computer through Tailscale. Run this once, then enter the https address it prints:'),
    el('code', { id: 'phoneCommand' }), phoneUrl, el('div', { class: 'buttons' }, phonePair), phoneCode, phoneList);
  phoneOn.addEventListener('change', () => void askPhone({ action: 'switch', on: phoneOn.checked }));
  phoneUrl.addEventListener('change', () => void askPhone({ action: 'address', url: phoneUrl.value }));
  phonePair.addEventListener('click', () => void askPhone({ action: snap.remote?.pairing ? 'cancel' : 'pair' }));
}

function renderPhone() {
  const r = snap.brokerConnected ? snap.remote ?? null : null;
  phoneBox.hidden = !r;
  if (!r) return;
  phoneOn.checked = r.on;
  phoneMore.hidden = !r.on;
  setTextOf(phoneText, !r.on ? 'When an agent needs you (a sign-in, a code), fill it in from your phone. Off: nothing listens.'
    : r.error ?? (r.listening ? 'On. Your phone shows a Space only while it waits for you.' : 'Starting...'));
  setTextOf($in(phoneMore, '#phoneCommand'), `tailscale serve --bg ${r.port}`);
  if (document.activeElement !== phoneUrl && phoneUrl.value !== (r.publicUrl ?? '')) phoneUrl.value = r.publicUrl ?? '';
  setTextOf(phonePair, r.pairing ? 'Cancel' : 'Pair a phone');
  phonePair.toggleAttribute('disabled', !r.listening);
  setTextOf(phoneCode, r.pairing ? `Open ${r.publicUrl ?? `http://127.0.0.1:${r.port}`} on the phone and enter ${r.pairing.code.slice(0, 4)} ${r.pairing.code.slice(4)}. The code works once, for ${Math.max(0, Math.ceil((r.pairing.until - Date.now()) / 1000))} s.`
    : r.paired === 'paired' ? 'Paired.' : r.paired === 'tries' ? 'Too many wrong codes. Press Pair a phone for a new one.' : r.paired === 'expired' ? 'The code has expired.' : '');
  const key = r.devices.map((d) => d.id).join();
  if (phoneList.dataset.key === key) return;
  phoneList.dataset.key = key;
  phoneList.replaceChildren(...r.devices.map((d) => {
    const remove = el('button', { 'data-remove': d.id }, 'Remove');
    remove.addEventListener('click', () => void askPhone({ action: 'remove', id: d.id }));
    return el('div', { class: 'tab device' }, d.name, remove);
  }));
}
const $in = (root: HTMLElement, sel: string) => root.querySelector<HTMLElement>(sel)!;
/** Only when it changed: a status line is read out again otherwise. */
function setTextOf(node: HTMLElement, text: string) {
  if (node.textContent !== text) node.textContent = text;
}

function renderVersion() {
  const u = snap.brokerConnected ? snap.update : null;
  const c = versionChip(snap.version, u);
  const cls = `chip${c.tone ? ` ${c.tone}` : ''}`;
  if (versionBtn.className !== cls) versionBtn.className = cls;
  const label = versionBtn.querySelector('span')!;
  if (label.textContent !== c.text) label.textContent = c.text;
  const title = `Updates: ${updateSummary(u, (t) => ago(t)).text}`;
  if (versionBtn.title !== title) versionBtn.title = title;
  versionBtn.hidden = !snap.version;
}

function renderUpdates() {
  const c = snap.brokerConnected ? updateControls(snap.update) : null;
  updatesBox.hidden = !c;
  if (!c || askingUpdates) return;
  const s = updateSummary(snap.update, (t) => ago(t));
  if (updatesText.textContent !== s.text) updatesText.replaceChildren(s.release ? el('a', { href: s.release, target: '_blank', rel: 'noreferrer' }, s.text) : s.text);
  autoBox.checked = c.auto;
  autoBox.disabled = false;
  checkBtn.disabled = installBtn.disabled = c.busy;
  installBtn.hidden = !c.install;
  installBtn.dataset.version = c.install ?? '';
  const label = `Install ${c.install ?? ''}`;
  if (installBtn.textContent !== label) installBtn.textContent = label;
  $('updatesNote').hidden = c.auto;
}

function renderPanel() {
  panel.classList.toggle('open', detailsOpen);
  panel.setAttribute('aria-hidden', String(!detailsOpen));
  panel.inert = !detailsOpen;
  if (!detailsOpen) return;
  const s = snap.spaces.find((x) => x.spaceId === selected) || ordered()[0];
  renderUpdates();
  renderPhone();
  panelInfo.replaceChildren();
  if (s) {
    panelInfo.append(el('h2', {}, s.name));
    const dl = el('dl');
    const row = (k: string, v: string) => dl.append(el('dt', {}, k), el('dd', {}, v));
    row('space id', String(s.spaceId));
    row('window id', String(s.windowId ?? '-'));
    row('created by', s.createdBy);
    row('control', s.control);
    row('reason', s.userReason ?? '-');
    row('owner name', s.ownerName ?? '-');
    row('owner key', s.owner ?? '-');
    row('connected', String(s.ownerConnected));
    row('status', s.statusText || '-');
    panelInfo.append(el('h3', {}, 'Space'), dl);
    panelInfo.append(el('h3', {}, `Tabs (${s.tabs.length})`));
    for (const t of s.tabs) panelInfo.append(el('div', { class: 'tab' }, `#${t.tabId} · ${t.openedBy}${t.managed ? ' · managed' : ''}${t.active ? ' · active' : ''}\n${t.url || ''}`));
    const free = snap.agents.filter((a) => a.connected);
    if (free.length && (!s.owner || !s.ownerConnected)) {
      const sel = el('select', { 'aria-label': 'Assign agent' }, el('option', { value: '' }, 'Assign to agent…'));
      for (const a of free) sel.append(el('option', { value: a.agentKey }, a.name));
      sel.addEventListener('change', () => sel.value && act('assign', s.spaceId, { agentKey: sel.value }));
      panelInfo.append(el('h3', {}, 'Assign'), sel);
    }
    panelInfo.append(el('p', { class: 'note' }, 'Spaces on this profile share cookies and storage. For a separate identity use the isolated Chrome mode.'));
  }
  panelInfo.append(el('h3', {}, 'Bridge'));
  const dl = el('dl');
  dl.append(el('dt', {}, 'broker'), el('dd', {}, snap.brokerConnected ? 'connected' : 'offline'));
  dl.append(el('dt', {}, 'input gate'), el('dd', {}, snap.strictInputGate === false ? 'page-level only' : 'browser-level'));
  const brokerVersion = snap.update?.version;
  dl.append(el('dt', {}, 'version'), el('dd', {}, `${snap.version ?? '?'}${brokerVersion && brokerVersion !== snap.version ? ` (broker ${brokerVersion})` : ''}`));
  if (updatesBox.hidden) {
    const upd = updateSummary(snap.update, (t) => ago(t));
    dl.append(el('dt', {}, 'updates'), el('dd', { id: 'updateState' }, upd.release ? el('a', { href: upd.release, target: '_blank', rel: 'noreferrer' }, upd.text) : upd.text));
  }
  panelInfo.append(dl, el('h3', {}, `Agents (${snap.agents.length})`));
  for (const a of snap.agents) panelInfo.append(el('div', { class: 'tab' }, `${a.name}${a.connected ? '' : ' (disconnected)'}\n${a.agentKey}`));
}

function toggleDetails(open = !detailsOpen) {
  detailsOpen = open;
  renderPanel();
}

/** Empty state: setup steps that follow what is actually connected. */
function renderEmpty(connected: number) {
  const step2 = $('step2');
  const step3 = $('step3');
  const state2 = step2.querySelector('.state')!;
  const state3 = step3.querySelector('.state')!;
  const names = [...new Set(snap.agents.filter((a) => a.connected).map((a) => identityOf({ owner: a.agentKey, ownerName: a.name } as SpaceV)?.label ?? a.name))];
  step2.className = connected ? 'done' : 'current';
  step3.className = connected ? 'current' : '';
  state2.innerHTML = connected ? `${ICONS.check}Done` : snap.brokerConnected ? 'Waiting' : 'Bridge offline';
  state3.textContent = connected ? 'Next' : '';
  step2.querySelector('p')!.textContent = connected
    ? `${names.join(', ')} ${names.length === 1 ? 'is' : 'are'} connected.`
    : snap.brokerConnected
      ? 'Add the Overtake MCP server to Claude Code or any MCP client.'
      : 'The local bridge is not running. Run npm run install:host, then reload the extension.';
}

for (const b of $('filters').querySelectorAll<HTMLElement>('[data-filter]')) {
  b.addEventListener('click', () => {
    filter = b.dataset.filter as Filter;
    menuFor = null;
    confirming = null;
    render();
  });
}
agentsBtn.addEventListener('click', () => toggleDetails());
// The version opens the details at the updates, wherever they were scrolled to.
versionBtn.addEventListener('click', () => {
  toggleDetails(true);
  const target = updatesBox.hidden ? document.getElementById('updateState') : updatesBox;
  if (target) panel.scrollTop = target.offsetTop - panelHead.offsetHeight - 16;
});

// Theme: Auto follows the system; the choice is kept in chrome.storage.local (theme-init.ts has
// already applied it before first paint).
const systemDark = matchMedia('(prefers-color-scheme: dark)');
let themeChoice: Choice = 'auto';
function showTheme(c: Choice) {
  themeChoice = c;
  apply(document.documentElement, c, systemDark.matches);
  for (const b of $('theme').querySelectorAll<HTMLElement>('[data-theme-choice]')) {
    const on = b.dataset.themeChoice === c;
    b.setAttribute('aria-checked', String(on));
    b.tabIndex = on ? 0 : -1;
  }
}
function pickTheme(c: Choice) {
  const before = themeChoice;
  showTheme(c);
  writeMirror(c);
  // A failed save puts the previous choice (and its local copy) back, so the page never
  // shows a choice that will not survive a reload.
  chrome.storage.local.set({ [STORAGE_KEY]: c }).catch((e) => {
    showTheme(before);
    writeMirror(before);
    flash((e as Error).message);
  });
}
const themeButtons = [...$('theme').querySelectorAll<HTMLElement>('[data-theme-choice]')];
for (const b of themeButtons) b.addEventListener('click', () => pickTheme(parseChoice(b.dataset.themeChoice)));
$('theme').addEventListener('keydown', (e) => {
  const step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
  if (!step) return;
  e.preventDefault();
  const next = themeButtons[(themeButtons.findIndex((b) => b.dataset.themeChoice === themeChoice) + step + themeButtons.length) % themeButtons.length];
  pickTheme(parseChoice(next.dataset.themeChoice));
  next.focus();
});
systemDark.addEventListener('change', () => showTheme(themeChoice));
chrome.storage.onChanged.addListener((ch, area) => {
  if (area === 'local' && ch[STORAGE_KEY]) {
    const c = parseChoice(ch[STORAGE_KEY].newValue);
    writeMirror(c);
    showTheme(c);
  }
});
void loadChoice().then((c) => { if (c) showTheme(c); });
showTheme(readMirror() ?? 'auto');
// Hand-off notifications: off until switched on here. The permission is optional and asked
// for from this click; the switch shows the setting only while the permission is granted.
const notifyBtn = $('notify');
const hasNotifyPermission = () => chrome.permissions.contains({ permissions: ['notifications'] }).catch(() => false);
async function showNotify() {
  const on = (await chrome.storage.local.get(NOTIFY_KEY).catch(() => ({} as Record<string, unknown>)))[NOTIFY_KEY] === true && await hasNotifyPermission();
  notifyBtn.setAttribute('aria-checked', String(on));
}
notifyBtn.addEventListener('click', () => {
  const turnOn = notifyBtn.getAttribute('aria-checked') !== 'true';
  // permissions.request needs the click's user gesture: nothing may be awaited before it.
  const asked = turnOn ? chrome.permissions.request({ permissions: ['notifications'] }) : Promise.resolve(true);
  void asked.then(async (granted) => {
    if (turnOn && !granted) { flash('Notifications were not allowed.'); return; }
    await chrome.storage.local.set({ [NOTIFY_KEY]: turnOn });
    if (!turnOn) await chrome.permissions.remove({ permissions: ['notifications'] }).catch(() => false);
  }).catch((e) => flash((e as Error).message)).finally(() => void showNotify());
});
chrome.storage.onChanged.addListener((ch, area) => { if (area === 'local' && ch[NOTIFY_KEY]) void showNotify(); });
chrome.permissions.onRemoved.addListener(() => void showNotify());
chrome.permissions.onAdded.addListener(() => void showNotify());
void showNotify();
$('newTop').addEventListener('click', () => void newSpace());
$('newEmpty').addEventListener('click', () => void newSpace());
document.addEventListener('click', (e) => {
  if (menuFor !== null && !(e.target as HTMLElement).closest?.('.pop, .ico.more')) {
    menuFor = null;
    render();
  }
});

// A card can still be rebuilt when its structure changes (e.g. control state). Never do
// that while a mouse button is down, or the click in progress is lost.
let held = false;
let renderPending = false;
addEventListener('pointerdown', () => (held = true), true);
addEventListener('pointerup', () => {
  held = false;
  setTimeout(() => {
    if (!held && renderPending) {
      renderPending = false;
      render();
    }
  }, 0);
}, true);

function render() {
  if (held) {
    renderPending = true;
    return;
  }
  const all = ordered();
  const connected = snap.agents.filter((a) => a.connected).length;
  agentsBtn.className = `chip${!snap.brokerConnected ? ' off' : connected ? ' on' : ''}`;
  $('agentText').textContent = !snap.brokerConnected ? 'Bridge offline' : connected ? `${connected} agent${connected === 1 ? '' : 's'} connected` : 'No agents connected';
  agentsBtn.title = snap.brokerConnected ? 'Show details' : 'Bridge offline: agents cannot reach Chrome. Show details';
  document.title = `${all.length} Space${all.length === 1 ? '' : 's'} · Overtake`;

  renderVersion();
  // Not only in the details: nobody looks there while everything seems to work.
  const node = snap.brokerConnected ? oldNode(snap.update) : null;
  $('oldNode').hidden = !node;
  if (node && $('oldNodeVersion').textContent !== node) $('oldNodeVersion').textContent = node;

  const has = all.length > 0;
  $('list').hidden = !has;
  $('empty').hidden = has;
  $('emptyHint').hidden = has;
  $('newTop').hidden = !has;
  if (!has) {
    filter = 'all';
    renderEmpty(connected);
  }

  for (const b of $('filters').querySelectorAll<HTMLElement>('[data-filter]')) {
    const f = b.dataset.filter as Filter;
    const n = all.filter((s) => matches(s, f)).length;
    b.setAttribute('aria-selected', String(f === filter));
    b.classList.toggle('has', n > 0);
    const count = b.querySelector('span')!;
    if (count.textContent !== String(n)) count.textContent = String(n);
  }

  const list = all.filter((s) => matches(s, filter));
  if (selected !== null && !list.some((s) => s.spaceId === selected)) selected = null;
  if (selected === null && list.length) {
    // Start on the Space that most needs the user, else the one an agent is driving.
    const pick = list.find((s) => s.userReason === 'handoff' || s.error) || list.find((s) => s.control === 'AGENT_CONTROL') || list[list.length - 1];
    selected = pick.spaceId;
  }

  const focused = document.activeElement?.closest?.('.card') ? selected : null;
  // Keyed update: keep each card element while its structure is unchanged, patch text and
  // classes in place, and only touch the DOM where something actually moved.
  const existing = new Map<number, HTMLElement>();
  for (const c of grid.querySelectorAll<HTMLElement>('.card[data-space]')) existing.set(Number(c.dataset.space), c);
  const nodes: HTMLElement[] = [];
  for (const s of list) {
    const key = cardKey(s);
    let c = existing.get(s.spaceId);
    if (!c || c.dataset.key !== key) {
      c = card(s);
      c.dataset.key = key;
    }
    patchCard(c, s);
    nodes.push(c);
  }
  if (filter === 'all') nodes.push(newTileNode ??= newTile());
  nodes.forEach((node, i) => {
    if (grid.children[i] !== node) grid.insertBefore(node, grid.children[i] ?? null);
  });
  while (grid.children.length > nodes.length) grid.lastElementChild!.remove();
  if (focused !== null && !document.activeElement?.closest?.('.card')) (grid.querySelector('.card.sel') as HTMLElement | null)?.focus({ preventScroll: true });

  const none = $('none');
  none.hidden = !has || list.length > 0;
  none.textContent = filter === 'needs' ? 'Nothing needs you right now.' : 'No paused Spaces.';
  renderSaved();
  renderPanel();
}

/** Spaces saved before Chrome restarted: nothing opens until the user restores one. */
function renderSaved() {
  const saved = snap.saved ?? [];
  const box = $('saved');
  box.hidden = saved.length === 0;
  const items = saved.map((d) => {
    const restore = el('button', { class: 'primary', 'data-restore': String(d.spaceId) }, 'Restore');
    const forget = el('button', { class: 'secondary', 'data-forget': String(d.spaceId) }, 'Forget');
    restore.addEventListener('click', () => void act('restore', d.spaceId));
    forget.addEventListener('click', () => void act('forget', d.spaceId));
    return el('li', { 'data-saved': String(d.spaceId) }, el('b', {}, d.name),
      el('span', {}, `${d.tabCount} tab${d.tabCount === 1 ? '' : 's'} · saved ${ago(d.savedAt)}`), restore, forget);
  });
  $('savedList').replaceChildren(...items);
}

// "2s ago" keeps counting without re-rendering the cards.
setInterval(() => {
  for (const c of grid.querySelectorAll<HTMLElement>('.card[data-space]')) {
    const s = snap.spaces.find((x) => x.spaceId === Number(c.dataset.space));
    if (s) setText(c, '.meta .ago', ago(s.activityAt ?? s.createdAt));
  }
  // A release can be installed once its cool-down is over, also while nothing else changes.
  renderVersion();
  if (detailsOpen) {
    renderUpdates();
    renderPhone();
  }
}, 1000);

function columns(): number {
  return getComputedStyle(grid).gridTemplateColumns.split(' ').filter(Boolean).length || 1;
}

document.addEventListener('keydown', (e) => {
  const target = e.target as HTMLElement;
  if (target.tagName === 'INPUT' || target.tagName === 'SELECT' || target.closest('[role="tablist"], [role="radiogroup"]')) return;
  const list = ordered().filter((s) => matches(s, filter));
  const i = list.findIndex((s) => s.spaceId === selected);
  const move = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: columns(), ArrowUp: -columns() }[e.key];
  if (move !== undefined && list.length) {
    e.preventDefault();
    const next = list[Math.max(0, Math.min(list.length - 1, (i < 0 ? 0 : i + move)))];
    select(next.spaceId);
    grid.querySelector<HTMLElement>(`.card[data-space="${next.spaceId}"]`)?.focus({ preventScroll: false });
  } else if (e.key === 'Enter' && selected !== null && target.closest('.card')) {
    openSpace(selected);
  } else if (e.key === 'i') {
    toggleDetails();
  } else if ((e.key === 'n' || e.key === 'N') && !e.metaKey && !e.ctrlKey && !e.altKey) {
    e.preventDefault();
    void newSpace();
  } else if (e.key === 'Escape') {
    if (detailsOpen) toggleDetails(false);
    if (menuFor !== null || confirming !== null) {
      menuFor = null;
      confirming = null;
      render();
    }
  }
});

let lastStatus = new Map<number, string>();
const port = chrome.runtime.connect({ name: 'overtake-overview' });
port.onMessage.addListener((msg) => {
  if (msg.type === 'overtake:spaces') {
    snap = msg;
    // "busy" = the agent's status changed recently (real activity reported by the bridge).
    for (const s of snap.spaces) {
      const key = `${s.statusText}|${s.tabs.map((t) => t.url).join()}`;
      if (!firstSnapshot && s.control === 'AGENT_CONTROL' && lastStatus.get(s.spaceId) !== key) {
        busy.add(s.spaceId);
        setTimeout(() => {
          busy.delete(s.spaceId);
          if (renaming === null) render();
        }, 4000);
      }
    }
    firstSnapshot = false;
    lastStatus = new Map(snap.spaces.map((s) => [s.spaceId, `${s.statusText}|${s.tabs.map((t) => t.url).join()}`]));
    if (renaming === null) render();
  } else if (msg.type === 'overtake:previews') {
    Object.assign(previews, msg.previews);
    // Swap preview images in place, the first one too: no re-render, no flicker.
    for (const [id, p] of Object.entries(msg.previews as Record<string, { dataUrl: string }>)) {
      const view = grid.querySelector(`.card[data-space="${Number(id)}"] .view`);
      if (!view) continue;
      const img = view.querySelector('img');
      if (img) {
        if (img.src !== p.dataUrl) img.src = p.dataUrl;
      } else view.replaceChildren(el('img', { src: p.dataUrl, alt: '' }));
    }
  }
});

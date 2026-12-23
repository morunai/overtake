// Recordings: the page as the agent drives it, for a person to watch how a bug reproduces.
//
// Two tracks, merged only on export:
//   frames/      screencast frames (JPEG), written as the page changes, at most MAX_FPS
//                (MOTION_FPS while the page scrolls)
//   timeline.json  frame times, the agent's actions (with points) and, when a browser_report
//                runs on the same tab, its steps, requests and the boxes of notes with a target
// While recording, the Overtake dock, dot field and edge light are hidden (the person watching can
// move the mouse over the page to show the dock). live: true keeps the agent's real cursor in the
// frames; live: false hides it too, and export draws a cursor and clicks from the timeline.
//
// Export: recording.html is a self-contained player (no extra software). MP4 and GIF need
// ffmpeg, which Overtake never installs: FFMPEG_MISSING says how the user can. Frames for a
// video are rendered by the same player in a headless Chrome with its own temporary profile,
// then piped to ffmpeg.

import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import type { ActionEvent, Engine, ScreencastFrame } from './engine.ts';
import type { Reports } from './report.ts';
import { describeAction } from './report.ts';
import { redactUrl } from './redact.ts';
import { overtakeHome } from '../bridge/paths.ts';
import { OvertakeError, ErrorCode, type ControlState } from '../shared/protocol.ts';
import { agentIdentity } from '../extension/src/ui/identity.ts';

const MARK_MS = 4000; // a note's box on the page, at most
const MIN_READ_MS = 1000; // a step or box shown for less cannot be read
const KEEP_MOVED_MS = 3000; // long enough for the frame with the overlay back
const SHOWN_MS = 3000; // for the browser to show the page without the effects, at most
const AFTER_HIDDEN_MS = 200; // for a newer frame to come first
const REDUCE_RETRY_MS = 2000;
const MISFIT_MS = 3000;
const MAX_FPS = 10;
const MOTION_FPS = 25; // while the page scrolls
const MAX_BYTES = 400 * 1024 * 1024;
const MAX_FRAME_PIXELS = 2560 * 1600;
const MAX_VIDEO_WIDTH = 3840;
const GIF_WIDTH = 1280;
const KEEP_DAYS = 7;
const EMBED_LIMIT = 60 * 1024 * 1024; // frames above this stay files next to recording.html
const ID_RE = /^\d{8}-\d{6}-[a-z0-9]{4}$/;

/** zoom: the page's own scale in the frame, when it is not 1 (a page wider than a phone's screen):
 *  the points of actions are in the page's pixels, w and h in the view's. */
export interface TimelineFrame { file: string; t: number; w: number; h: number; zoom?: number }
export interface TimelineAction extends Omit<ActionEvent, 'tabId' | 'at' | 'endedAt'> { t: number; tEnd: number; says: string }
export interface TimelineStep {
  n: number; title: string; how?: string; expect?: string; notes: string[]; t: number; tEnd?: number;
  /** Elements that notes point at: a box in the page's pixels (as the points of actions), shown from t to tEnd. */
  marks?: TimelineMark[];
  requests: { request: string; status: string; purpose?: string; t: number; ms?: number; failed: boolean }[];
}
export interface TimelineMark { note: string; box: { x: number; y: number; w: number; h: number }; t: number; tEnd: number }
export interface Timeline {
  version: 1;
  id: string;
  live: boolean;
  startedAt: number;
  durationMs: number;
  stoppedBy: string;
  url?: string;
  title?: string;
  agent: string;
  viewport: { w: number; h: number };
  /** Image pixels per CSS pixel in the frames (absent in older recordings: 1). */
  scale?: number;
  /** Later frames have 1 image pixel per CSS pixel: the recording got too large. */
  reduced?: boolean;
  frames: TimelineFrame[];
  actions: TimelineAction[];
  steps: TimelineStep[];
  /** The report's heading, when one ran on the tab. */
  report?: { title?: string; bugId?: string; expected?: string; actual?: string; attempts?: { reproduced: number; total: number } };
}

interface Rec {
  id: string;
  tabId: number;
  dir: string;
  live: boolean;
  startedAt: number;
  frames: (TimelineFrame & { misfit?: boolean })[];
  actions: TimelineAction[];
  bytes: number;
  lastWritten: number;
  pending: ScreencastFrame | null;
  flushTimer: ReturnType<typeof setTimeout> | null;
  limitTimer: ReturnType<typeof setTimeout>;
  writing: Promise<void>;
  url?: string;
  title?: string;
  viewport: { w: number; h: number };
  scale: number;
  /** The page's own scale at the start, for a first frame taken as a screenshot. */
  zoom: number;
  reduced: boolean;
  smooth: boolean;
  motionUntil: number;
  /** What the screencast last showed of the page (its scroll position, size and scale), and when
   *  that changed or a document was replaced: a box around an element may be wrong from then on. */
  view: number[];
  moved: number[];
  /** When a frame in the page was navigated: only a box around something in a frame can be wrong. */
  frameNavs: number[];
  /** The latest frame left out because the overlay was hidden for a screenshot, and until when such
   *  frames are kept: the page moved meanwhile, and a still page sends no other frame of that. */
  skipped: ScreencastFrame | null;
  keepUntil: number;
  /** Who has the page: a pause leaves it to the agent, but its commands wait. */
  control: ControlState;
  stopping: Promise<Timeline> | null;
}

// ---------------------------------------------------------------------------
// Pure helpers (unit tested)

/** When something happened: actions, steps, notes that point at an element, and requests (start and
 *  end). Not frames: a blinking caret or the live overlay repaints all the time. Frames only when
 *  nothing else is known. */
export function moments(tl: Pick<Timeline, 'frames' | 'actions' | 'steps'>): number[] {
  const m: number[] = [];
  for (const a of tl.actions) m.push(a.t, a.tEnd);
  for (const s of tl.steps) {
    m.push(s.t);
    // All the time a box is shown, so that skipping idle time does not cut it short.
    for (const k of s.marks ?? []) for (let t = k.t; t <= k.tEnd; t += 500) m.push(t);
    for (const q of s.requests) m.push(q.t, q.t + (q.ms ?? 0));
  }
  if (!m.length) for (const f of tl.frames) m.push(f.t);
  return m;
}

/** Frames of the wrong size are recorded when nothing better comes for a while (a slow computer).
 *  One that the right size follows soon after is left out: the frame before it, or the one after it
 *  at the start, stands for that time. */
export function withoutMisfits<F extends { t: number; misfit?: boolean }>(frames: F[]): Omit<F, 'misfit'>[] {
  let good = Infinity;
  const kept: Omit<F, 'misfit'>[] = [];
  for (const { misfit, ...f } of frames.toReversed()) {
    if (!misfit) good = f.t;
    else if (good - f.t <= MISFIT_MS) continue;
    kept.push(f);
  }
  return kept.reverse();
}

/** The size most frames have (the viewport can change while recording, e.g. when Chrome shows
 *  its debugging bar). */
export function frameSize(frames: TimelineFrame[], fallback: { w: number; h: number }): { w: number; h: number } {
  const n = new Map<string, number>();
  for (const f of frames) n.set(`${f.w}x${f.h}`, (n.get(`${f.w}x${f.h}`) ?? 0) + 1);
  const top = [...n.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
  if (!top) return fallback;
  const [w, h] = top.split('x').map((x) => Math.round(Number(x)));
  return w > 0 && h > 0 ? { w, h } : fallback;
}

/** Image pixels per CSS pixel to record at: the screen's own (text recorded at 1 on a high-density
 *  screen is blurred), at most 2, and less for a viewport so large that its frames would fill the
 *  size limit within minutes. */
export function captureScale(viewport: { w: number; h: number }, dpr: number): number {
  const wanted = Math.min(Math.max(dpr || 1, 1), 2);
  return Math.min(wanted, Math.max(1, Math.sqrt(MAX_FRAME_PIXELS / (viewport.w * viewport.h))));
}

/** The column beside the page in the picture: its width and text scale. A GIF is shrunk to
 *  GIF_WIDTH, so its column gets larger text to stay readable. */
export function columnLayout(canvas: { w: number; h: number }, format: 'html' | 'mp4' | 'gif'): { col: number; ui: number } {
  let col = Math.min(Math.max(canvas.w * 0.25, 280), 420);
  let ui = Math.max(1, col / 340);
  if (format === 'gif') {
    const shrink = Math.min(Math.max((canvas.w + col) / GIF_WIDTH, 1), 1.6);
    col *= shrink;
    ui *= shrink;
  }
  return { col: Math.round(col), ui: Math.round(ui * 100) / 100 };
}

/** The actions as a list to follow, for a recording without report steps. A hover right before an
 *  action on the same element is part of it, and a run of scrolls is one. */
export function actionList(actions: TimelineAction[]): { title: string; t: number }[] {
  const out: { title: string; t: number }[] = [];
  actions.forEach((a, i) => {
    const prev = actions[i - 1], next = actions[i + 1];
    if (a.kind === 'hover' && next && next.kind !== 'hover' && next.desc === a.desc) return;
    if (a.kind === 'scroll' && prev?.kind === 'scroll' && prev.desc === a.desc) return;
    out.push({ title: a.says, t: a.t });
  });
  return out;
}

/** When the box of each note shows: from the note until its step ends, the page moves (`moved`: a
 *  scroll, another size, a navigation), the agent acts elsewhere, another note points at
 *  something, or MARK_MS passed. For an element in a frame also until a frame navigates
 *  (`frameNavs`). Times are in the recording's; one made before it is left out. */
export function markTimes(marks: (Omit<TimelineMark, 'tEnd'> & { framed?: boolean })[], stepEnd: number, moved: number[], actions: Pick<TimelineAction, 't' | 'point'>[], frameNavs: number[] = []): TimelineMark[] {
  return marks.filter((m) => m.t >= 0).map(({ framed, ...m }) => {
    const { x, y, w, h } = m.box;
    const elsewhere = actions.filter(({ point: p }) => p && (p.x < x || p.y < y || p.x > x + w || p.y > y + h)).map((a) => a.t);
    const ends = [stepEnd, ...moved, ...(framed ? frameNavs : []), ...elsewhere, ...marks.map((o) => o.t)].filter((t) => t > m.t);
    return { ...m, tEnd: Math.min(m.t + MARK_MS, ...ends) };
  });
}

/** What a person watching may miss, for the agent to fix before it shows them the recording. */
export function viewerHints(tl: Pick<Timeline, 'durationMs' | 'steps' | 'reduced'>): string[] {
  const hints: string[] = [];
  const name = (xs: string[]) => xs.slice(0, 3).map((x) => `"${x.length > 60 ? `${x.slice(0, 57)}...` : x}"`).join(', ') + (xs.length > 3 ? ` and ${xs.length - 3} more` : '');
  const short = tl.steps.filter((s) => (s.tEnd ?? tl.durationMs) - s.t < MIN_READ_MS).map((s) => s.title);
  if (short.length) hints.push(`Shown for under a second, too short to read: ${short.length === 1 ? 'step' : 'steps'} ${name(short)}. Wait after the step, or join it with another.`);
  const marks = tl.steps.flatMap((s) => s.marks ?? []).filter((m) => m.tEnd - m.t < MIN_READ_MS).map((m) => m.note);
  if (marks.length) hints.push(`The box was gone within a second: ${marks.length === 1 ? 'note' : 'notes'} ${name(marks)}. It ends when the step ends, the page moves or you act elsewhere: wait 2 to 3 s after the note.`);
  if (tl.reduced) hints.push('The recording got too large, so its later frames have a lower resolution. Record less at once for sharp text throughout.');
  return hints;
}

/** Output time for a recording with long idle gaps shortened: between two moments where
 *  something happened, at most maxIdleMs pass. */
export function timeMap(moments: number[], end: number, maxIdleMs: number | null) {
  const pts = [...new Set([0, ...moments.filter((t) => t >= 0 && t <= end), end])].sort((a, b) => a - b);
  const outAt: number[] = [0];
  for (let i = 1; i < pts.length; i++) outAt.push(outAt[i - 1] + (maxIdleMs === null ? pts[i] - pts[i - 1] : Math.min(pts[i] - pts[i - 1], maxIdleMs)));
  const find = (xs: number[], v: number) => {
    let lo = 0, hi = xs.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (xs[mid] <= v) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  };
  return {
    duration: outAt.at(-1)!,
    toOut(t: number) {
      const i = find(pts, Math.max(0, Math.min(t, end)));
      return outAt[i] + Math.min(t - pts[i], (outAt[i + 1] ?? outAt[i]) - outAt[i]);
    },
    toIn(o: number) {
      const i = find(outAt, Math.max(0, o));
      return Math.min(pts[i] + (o - outAt[i]), pts[i + 1] ?? pts[i]);
    },
  };
}

/** ffmpeg arguments for JPEG frames on stdin at fps to an MP4 or GIF file. */
export function ffmpegArgs(format: 'mp4' | 'gif', fps: number, out: string): string[] {
  const input = ['-hide_banner', '-loglevel', 'error', '-y', '-f', 'image2pipe', '-framerate', String(fps), '-c:v', 'mjpeg', '-i', '-'];
  if (format === 'gif') {
    return [...input, '-vf', `fps=${fps},scale='min(${GIF_WIDTH},iw)':-2:flags=lanczos,split[a][b];[a]palettegen=stats_mode=diff[p];[b][p]paletteuse=dither=bayer:bayer_scale=4`, '-loop', '0', out];
  }
  return [...input, '-vf', 'scale=trunc(iw/2)*2:trunc(ih/2)*2', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', out];
}

/** The player page with the recording's data. Frames are data: URIs when embedded, else paths
 *  relative to the recording folder. */
export function playerHtml(template: string, data: unknown): string {
  // JSON in a script element: escape what could end it or open a comment.
  const json = JSON.stringify(data).replace(/</g, '\\u003c').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  return template.replace('/*__OVERTAKE_DATA__*/null', () => json);
}

function stamp(d = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** An executable named name: from env, PATH, then the usual install folders. */
export function findExecutable(name: string, envVar: string, extra: string[] = []): string | null {
  const fromEnv = process.env[envVar];
  if (fromEnv) return existsSync(fromEnv) ? fromEnv : null;
  const dirs = [...(process.env.PATH || '').split(delimiter), '/opt/homebrew/bin', '/usr/local/bin', '/usr/bin'];
  for (const d of dirs) if (d && existsSync(join(d, name))) return join(d, name);
  for (const p of extra) if (existsSync(p)) return p;
  return null;
}

const findFfmpeg = () => findExecutable('ffmpeg', 'OVERTAKE_FFMPEG');
const findChrome = () => {
  const env = process.env.CHROME_PATH;
  if (env) return existsSync(env) ? env : null;
  for (const p of [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/usr/bin/google-chrome', '/usr/bin/google-chrome-stable', '/opt/google/chrome/chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ]) if (existsSync(p)) return p;
  return null;
};

// ---------------------------------------------------------------------------
// Recorder

export class Recorder {
  #active = new Map<number, Rec>();
  #disconnectGeneration = 0;
  readonly #engine: Engine;
  readonly #reports: Reports;
  readonly #agent: () => string;
  readonly root: string;

  constructor(engine: Engine, reports: Reports, agentName: () => string, root = join(overtakeHome(), 'recordings')) {
    this.#engine = engine;
    this.#reports = reports;
    this.#agent = agentName;
    this.root = root;
    const named = engine.wantsActionNames;
    engine.wantsActionNames = (tabId) => named(tabId) || this.#active.has(tabId);
    engine.wantsSmoothScroll = (tabId) => {
      const r = this.#active.get(tabId);
      return !!r && !r.stopping && r.smooth;
    };
    engine.onMotion = (tabId, ms) => {
      const r = this.#active.get(tabId);
      if (r) r.motionUntil = Date.now() + ms;
    };
    engine.onMarkMoved = (tabId) => {
      const r = this.#active.get(tabId);
      if (!r) return;
      r.keepUntil = Date.now() + KEEP_MOVED_MS;
      if (r.skipped) this.#frame(r.skipped);
    };
    engine.onFrame((f) => this.#frame(f));
    engine.onAction((e) => {
      const r = this.#active.get(e.tabId);
      if (!r || r.stopping) return;
      const { tabId: _t, at, endedAt, ...rest } = e;
      r.actions.push({ ...rest, ...(rest.url ? { url: redactUrl(rest.url) } : {}), t: at - r.startedAt, tEnd: endedAt - r.startedAt, says: describeAction(e) });
    });
    engine.subscribe((e) => {
      if (e.type === 'extension' && !e.connected) {
        this.#disconnectGeneration++;
        for (const r of this.#active.values()) void this.#finish(r.tabId, 'the browser connection was lost', true).catch(() => {});
      }
      if (e.type === 'cdp' && (e.method === 'Page.frameNavigated' || e.method === 'Page.navigatedWithinDocument')) {
        const r = this.#active.get(e.tabId);
        if (r) (engine.isPageNavigation(e) ? r.moved : r.frameNavs).push(Date.now() - r.startedAt);
      }
      if (e.type === 'control') for (const t of e.space.tabs) {
        const r = this.#active.get(t.tabId);
        if (!r) continue;
        r.control = e.space.control;
        // Over for good, whoever gets the Space next: a recording is never resumed by itself.
        if (e.space.owner !== engine.client.agentKey) void this.#finish(t.tabId, e.space.control === 'STOPPED' ? 'the user' : 'the release of the Space', true).catch(() => {});
        // Nothing of the person's own use of the page: the last frame of the agent stands for it.
        else if (r.control === 'USER_CONTROL') r.pending = r.skipped = null;
      }
      if (e.type === 'tab-closed') void this.#finish(e.tabId, 'the tab was closed').catch(() => {});
      if (e.type === 'space-closed') for (const r of this.#active.values()) void this.#engine.spaceOf(r.tabId).catch(() => this.#finish(r.tabId, 'the Space was closed')).catch(() => {});
    });
  }

  active(tabId: number): boolean {
    return this.#active.has(tabId);
  }

  /** A recording runs or is being written. */
  get running(): boolean {
    return this.#active.size > 0;
  }

  async start(tabId: number, o: { live?: boolean; maxMinutes?: number; smoothScroll?: boolean } = {}) {
    if (this.#active.has(tabId)) throw new OvertakeError(ErrorCode.BAD_REQUEST, `Tab ${tabId} is already being recorded (${this.#active.get(tabId)!.id}). Stop it first.`);
    const generation = this.#disconnectGeneration;
    let r: Rec | undefined;
    const checkStarting = () => {
      if (generation !== this.#disconnectGeneration) throw new OvertakeError(ErrorCode.EXTENSION_NOT_CONNECTED, 'The browser disconnected while the recording was starting.');
      if (r && (r.stopping || this.#active.get(tabId) !== r)) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'The recording was stopped while it was starting.');
    };
    await this.cleanup();
    checkStarting();
    const env = await this.#engine.evaluate(tabId, '({ w: innerWidth, h: innerHeight, dpr: devicePixelRatio, url: location.href, title: document.title, zoom: visualViewport?.scale })').catch(() => null);
    checkStarting();
    const v = (env?.ok ? env.value : null) as { w: number; h: number; dpr?: number; url: string; title: string; zoom?: number } | null;
    // On an emulated device: its screen. A page without a viewport tag is laid out wider than that.
    const device = this.#engine.emulatedView(tabId);
    const viewport = device ? { w: device.w, h: device.h } : { w: v?.w || 1280, h: v?.h || 800 };
    const scale = captureScale(viewport, Math.max(v?.dpr ?? 1, device?.screenDpr ?? 1));
    const live = o.live ?? true;
    const id = `${stamp()}-${Math.random().toString(36).slice(2, 6).padEnd(4, '0')}`;
    const dir = join(this.root, id);
    const minutes = Math.min(Math.max(o.maxMinutes ?? 5, 0.1), 15);
    try {
      await mkdir(join(dir, 'frames'), { recursive: true, mode: 0o700 });
      checkStarting();
      r = {
        id, tabId, dir, live, startedAt: Date.now(), frames: [], actions: [], bytes: 0, lastWritten: 0, pending: null, flushTimer: null, writing: Promise.resolve(),
        limitTimer: setTimeout(() => void this.#finish(tabId, `the ${minutes}-minute limit`).catch(() => {}), minutes * 60_000),
        url: v && /^https?:/.test(v.url) ? redactUrl(v.url) : undefined, title: v?.title || undefined, viewport, scale, zoom: v?.zoom ?? 1, reduced: false, smooth: o.smoothScroll ?? true, motionUntil: 0, view: [], moved: [], frameNavs: [], skipped: null, keepUntil: 0, control: 'AGENT_CONTROL', stopping: null,
      };
      this.#active.set(tabId, r);
      await this.#engine.recordState(tabId, live ? 'live' : 'clean', r.startedAt);
      checkStarting();
      // The page has painted without the effects, but the screencast starts with what the browser
      // shows, and that can still be the picture from before. Without an answer, start anyway.
      await this.#engine.pictureNow(tabId, SHOWN_MS).catch(() => {});
      checkStarting();
      await this.#screencast(r, scale);
      checkStarting();
      // Chrome sends frames only when the page paints: a still page needs a first one.
      const started = r;
      setTimeout(() => void this.#firstFrame(started), 400);
    } catch (e) {
      if (r) clearTimeout(r.limitTimer);
      if (!r?.stopping) {
        const ownsRecording = r && this.#active.get(tabId) === r;
        if (ownsRecording) this.#active.delete(tabId);
        if (ownsRecording && generation === this.#disconnectGeneration) await this.#engine.recordState(tabId, null).catch(() => {});
        await rm(dir, { recursive: true, force: true }).catch(() => {});
      }
      throw e;
    }
    return {
      recording: id, live, maxMinutes: minutes,
      note: live ? 'Your cursor is in the recording; the Overtake dock and effects are hidden while recording.' : 'The Overtake overlay is hidden while recording; export draws the cursor and clicks.',
      next: this.#reports.timeline(tabId)
        ? 'Call browser_report step before each step, do it, then browser_record stop.'
        : 'No browser_report on this tab yet. For a recording that a person will watch, call browser_report start now and browser_report step before each step: the steps are what explains the video. Without them it only lists your actions. Then browser_record stop.',
    };
  }

  #screencast(r: Rec, scale: number) {
    // A square: the view can turn from a wide window to a tall phone while recording.
    const side = Math.round(Math.max(r.viewport.w, r.viewport.h, 1280) * scale);
    return this.#engine.startScreencast(r.tabId, { format: 'jpeg', quality: 75, maxWidth: side, maxHeight: side });
  }

  status(tabId: number) {
    const r = this.#active.get(tabId);
    if (!r) return { recording: false };
    return { recording: r.id, live: r.live, seconds: Math.round((Date.now() - r.startedAt) / 1000), frames: r.frames.length, megabytes: +(r.bytes / 1048576).toFixed(1), actions: r.actions.length };
  }

  #stopped = new Map<number, Timeline>(); // the latest finished recording per tab

  async stop(tabId: number, by = 'the agent') {
    if (!this.#active.has(tabId)) {
      const last = this.#stopped.get(tabId);
      // The user may have stopped it from the side panel: report that recording.
      if (last && last.stoppedBy !== 'the agent' && Date.now() - (last.startedAt + last.durationMs) < 30 * 60_000) return { ...this.#result(last), note: `Already stopped by ${last.stoppedBy}.` };
      throw new OvertakeError(ErrorCode.BAD_REQUEST, `Tab ${tabId} is not being recorded. Start with browser_record action "start".`);
    }
    const tl = await this.#finish(tabId, by);
    return this.#result(tl);
  }

  #result(tl: Timeline) {
    const hints = viewerHints(tl);
    return {
      recording: tl.id, dir: join(this.root, tl.id), seconds: Math.round(tl.durationMs / 1000), frames: tl.frames.length, actions: tl.actions.length, steps: tl.steps.length, highlights: tl.steps.reduce((n, s) => n + (s.marks?.length ?? 0), 0), width: Math.round(tl.viewport.w * (tl.scale ?? 1)), stoppedBy: tl.stoppedBy,
      ...(hints.length ? { hints } : {}),
      next: 'browser_record export (format html: a player page, no extra software; mp4 or gif need ffmpeg).',
    };
  }

  #frame(f: ScreencastFrame) {
    const r = this.#active.get(f.tabId);
    if (!r || r.stopping || r.control === 'USER_CONTROL') return;
    // Prefer the browser's timestamp (same wall clock, no transport delay) when it is sane.
    const ts = f.metadata.timestamp ? f.metadata.timestamp * 1000 : 0;
    const at = ts && Math.abs(ts - f.receivedAt) < 2000 ? ts : f.receivedAt;
    const m = f.metadata, view = [m.scrollOffsetX, m.scrollOffsetY, m.deviceWidth, m.deviceHeight, m.pageScaleFactor * 100];
    const hidden = r.live && this.#engine.overlayHiddenAt(f.tabId, at);
    if (view.some((v, i) => Math.abs(v - r.view[i]) > 1)) {
      r.moved.push(at - r.startedAt);
      if (hidden) r.keepUntil = at + KEEP_MOVED_MS;
    }
    r.view = view;
    r.skipped = hidden && at >= r.keepUntil ? f : null;
    if (r.skipped) {
      this.#afterHidden(r, r.skipped, at);
      return;
    }
    const frame = { ...f, receivedAt: at };
    const gap = 1000 / (at < r.motionUntil ? MOTION_FPS : MAX_FPS);
    if (at - r.lastWritten >= gap && !r.pending) {
      this.#write(r, frame);
      return;
    }
    // Too soon: keep the latest and write it when its turn comes, so the last state of a burst
    // of changes is never lost.
    r.pending = frame;
    if (!r.flushTimer) {
      r.flushTimer = setTimeout(() => {
        r.flushTimer = null;
        const p = r.pending;
        r.pending = null;
        if (p) this.#write(r, p);
      }, Math.max(0, r.lastWritten + gap - Date.now()));
    }
  }

  /** The last frame skipped around a screenshot has the overlay back, and any change of the page
   *  meanwhile: a page that then stays still sends no other. */
  #afterHidden(r: Rec, f: ScreencastFrame, at: number) {
    setTimeout(() => {
      if (r.skipped !== f || r.stopping || this.#active.get(r.tabId) !== r) return;
      if (this.#engine.overlayHiddenAt(r.tabId, Date.now())) return this.#afterHidden(r, f, at);
      r.skipped = null;
      this.#write(r, { ...f, receivedAt: at });
    }, AFTER_HIDDEN_MS).unref();
  }

  /** A frame of the page as it is, when the screencast has sent none yet. */
  async #firstFrame(r: Rec, finishing = false) {
    const wanted = () => (!r.stopping || finishing) && this.#active.has(r.tabId) && !r.frames.length && !r.pending && !this.#engine.holdsFrame(r.tabId);
    if (!wanted()) return;
    const f = await this.#capture(r, r.zoom);
    if (f && wanted()) this.#write(r, f);
  }

  async #capture(r: Rec, zoom: number): Promise<ScreencastFrame | null> {
    const take = () => this.#engine.cdp<{ data: string }>(r.tabId, 'Page.captureScreenshot', { format: 'jpeg', quality: 70 });
    // Once more when the page was replaced meanwhile.
    const shot = await take().catch((e) => (e instanceof OvertakeError && e.code === ErrorCode.PAGE_NAVIGATED ? take() : null)).catch(() => null);
    const view = this.#engine.emulatedView(r.tabId) ?? r.viewport;
    return shot?.data ? { tabId: r.tabId, data: shot.data, receivedAt: Date.now(), metadata: { offsetTop: 0, pageScaleFactor: zoom, deviceWidth: view.w, deviceHeight: view.h, scrollOffsetX: 0, scrollOffsetY: 0 } } : null;
  }

  #write(r: Rec, f: ScreencastFrame) {
    const buf = Buffer.from(f.data, 'base64');
    const file = `frames/${String(r.frames.length + 1).padStart(6, '0')}.jpg`;
    r.lastWritten = f.receivedAt;
    r.bytes += buf.length;
    const zoom = f.metadata.pageScaleFactor ?? 1;
    r.frames.push({ file, t: Math.max(r.frames.at(-1)?.t ?? 0, f.receivedAt - r.startedAt), w: f.metadata.deviceWidth, h: f.metadata.deviceHeight, ...(zoom !== 1 ? { zoom } : {}), ...(f.misfit ? { misfit: true } : {}) });
    r.writing = r.writing.then(() => writeFile(join(r.dir, file), buf, { mode: 0o600 })).catch(() => {});
    // A page that never stops moving: go on with smaller frames rather than stop early.
    if (r.scale > 1 && !r.reduced && !r.stopping && r.bytes > MAX_BYTES / 2) {
      r.reduced = true;
      this.#reduce(r);
    }
    if (r.bytes > MAX_BYTES) void this.#finish(r.tabId, `the ${MAX_BYTES / 1048576} MB limit`).catch(() => {});
  }

  /** Smaller frames from now on. While that is refused (the person has control, a dialog is open)
   *  it is tried again. */
  #reduce(r: Rec) {
    if (r.stopping || this.#active.get(r.tabId) !== r) return;
    this.#screencast(r, 1).catch(() => { setTimeout(() => this.#reduce(r), REDUCE_RETRY_MS).unref(); });
  }

  /** `lost`: the agent no longer has the tab, so nothing is asked of the browser. */
  #finish(tabId: number, by: string, lost = false): Promise<Timeline> {
    const r = this.#active.get(tabId);
    if (!r) return Promise.reject(new OvertakeError(ErrorCode.BAD_REQUEST, `Tab ${tabId} is not being recorded.`));
    if (r.stopping) return r.stopping;
    r.stopping = (async () => {
      clearTimeout(r.limitTimer);
      let last: ScreencastFrame | null = null;
      if (!lost) {
        // The end of the recording is in a frame of the wrong size: take one of the right size. Not
        // during a pause: the capture would wait for its end, and the recording with it.
        const misfit = this.#engine.takeMisfit(tabId);
        const paused = r.control === 'AGENT_PAUSED';
        if (misfit) last = (paused ? null : await this.#capture(r, misfit.metadata.pageScaleFactor)) ?? misfit;
        else if (!paused && !r.frames.length && !r.pending) await this.#firstFrame(r, true);
        // The extension stops the screencast with this, also while the agent's commands wait or are
        // refused. The engine's own stop is for an older extension.
        await this.#engine.recordState(tabId, null).catch(() => {});
        void this.#engine.stopScreencast(tabId).catch(() => {});
      }
      if (r.flushTimer) clearTimeout(r.flushTimer);
      if (r.pending) {
        // #frame drops frames once stopping is set; this one was already taken.
        const p = r.pending;
        r.pending = null;
        this.#write(r, p);
      }
      if (r.skipped && !last && !this.#engine.overlayHiddenAt(tabId, Date.now(), 0)) this.#write(r, r.skipped);
      if (last) this.#write(r, last);
      await r.writing;
      const endedAt = Date.now();
      const rep = this.#reports.timeline(tabId);
      const steps: TimelineStep[] = (rep?.steps ?? [])
        .filter((s) => (s.endedAt ?? endedAt) >= r.startedAt && s.startedAt <= endedAt)
        .map((s) => ({
          n: s.n, title: s.title, how: s.how, expect: s.expect, notes: s.notes, t: Math.max(0, s.startedAt - r.startedAt), tEnd: s.endedAt ? s.endedAt - r.startedAt : undefined,
          ...(s.marks.length ? { marks: markTimes(s.marks.map((m) => ({ note: m.note, box: m.box, framed: m.framed, t: m.at - r.startedAt })), (s.endedAt ?? endedAt) - r.startedAt, r.moved, r.actions, r.frameNavs) } : {}),
          requests: s.requests.map((q) => ({ request: q.request, status: q.status, purpose: q.purpose, t: q.startedAt - r.startedAt, ms: q.ms, failed: q.failed })),
        }));
      const tl: Timeline = {
        version: 1, id: r.id, live: r.live, startedAt: r.startedAt, durationMs: endedAt - r.startedAt, stoppedBy: by, url: r.url, title: rep?.title ?? r.title,
        agent: agentIdentity(this.#agent()).label, viewport: r.viewport, scale: r.scale, ...(r.reduced ? { reduced: true } : {}), frames: withoutMisfits(r.frames) as TimelineFrame[], actions: r.actions, steps, ...(rep?.report && steps.length ? { report: rep.report } : {}),
      };
      await writeFile(join(r.dir, 'timeline.json'), JSON.stringify(tl, null, 1), { mode: 0o600 });
      this.#active.delete(tabId);
      this.#stopped.set(tabId, tl);
      if (!lost) void this.#engine.panelData(tabId, { recording: { id: tl.id, dir: r.dir, seconds: Math.round(tl.durationMs / 1000), stoppedBy: by } }).catch(() => {});
      return tl;
    })();
    return r.stopping;
  }

  /** Remove recordings older than KEEP_DAYS. */
  async cleanup() {
    const names = await readdir(this.root).catch(() => [] as string[]);
    const cutoff = Date.now() - KEEP_DAYS * 86_400_000;
    for (const n of names) {
      if (!ID_RE.test(n)) continue;
      const st = await stat(join(this.root, n)).catch(() => null);
      if (st && st.mtimeMs < cutoff) await rm(join(this.root, n), { recursive: true, force: true }).catch(() => {});
    }
  }

  async #load(id: string): Promise<Timeline> {
    if (!ID_RE.test(id)) throw new OvertakeError(ErrorCode.BAD_REQUEST, `Not a recording id: ${id}`);
    const raw = await readFile(join(this.root, id, 'timeline.json'), 'utf8').catch(() => null);
    if (!raw) {
      const live = [...this.#active.values()].some((r) => r.id === id);
      throw new OvertakeError(ErrorCode.BAD_REQUEST, live ? `Recording ${id} is still running; stop it first.` : `No recording ${id} (recordings are kept ${KEEP_DAYS} days).`);
    }
    return JSON.parse(raw) as Timeline;
  }

  /** Write recording.html (a player), or recording.mp4 / recording.gif with ffmpeg. */
  async export(id: string, o: { format?: 'html' | 'mp4' | 'gif'; skipIdle?: boolean; maxIdleMs?: number; sidebar?: boolean; requests?: boolean; credits?: boolean } = {}) {
    const tl = await this.#load(id);
    // Left out of the data, not only of the picture.
    if (o.requests === false) for (const s of tl.steps) s.requests = [];
    if (!tl.frames.length) throw new OvertakeError(ErrorCode.BAD_REQUEST, `Recording ${id} has no frames (the page never painted while recording).`);
    const dir = join(this.root, id);
    const format = o.format ?? 'html';
    const trim = { skipIdle: o.skipIdle ?? true, maxIdleMs: Math.min(Math.max(o.maxIdleMs ?? 1500, 300), 10_000) };
    const template = await readFile(new URL('./recording-player.html', import.meta.url), 'utf8');
    const canvas = frameSize(tl.frames, tl.viewport);
    // Drawn at the resolution of the frames, up to what common video players take.
    const list = tl.steps.length ? [] : actionList(tl.actions);
    const layout = (o.sidebar ?? true) && (tl.steps.length || list.length) ? columnLayout(canvas, format) : { col: 0, ui: 1 };
    const picture = { w: canvas.w + layout.col, h: canvas.h };
    const scale = Math.max(1, Math.min(tl.scale ?? 1, MAX_VIDEO_WIDTH / picture.w));
    // Without the column the page is left alone: no boxes, and no time for them.
    const steps = layout.col ? tl.steps : tl.steps.map(({ marks: _m, ...s }) => s);
    const base = { ...tl, steps, scale, canvas, layout, list, credits: o.credits ?? true, ...(o.requests === false ? { noRequests: true } : {}), moments: moments({ ...tl, steps }), trim };
    if (format === 'html') {
      const sizes = await Promise.all(tl.frames.map((f) => stat(join(dir, f.file)).then((s) => s.size, () => 0)));
      const total = sizes.reduce((a, b) => a + b, 0);
      const embed = total <= EMBED_LIMIT;
      const frames = embed
        ? await Promise.all(tl.frames.map(async (f) => ({ ...f, src: `data:image/jpeg;base64,${(await readFile(join(dir, f.file))).toString('base64')}` })))
        : tl.frames.map((f) => ({ ...f, src: f.file }));
      const file = join(dir, 'recording.html');
      const html = playerHtml(template, { ...base, frames });
      await writeFile(file, html, { mode: 0o600 });
      const mb = (n: number) => Math.max(0.1, +(n / 1048576).toFixed(1));
      return {
        file, megabytes: mb(Buffer.byteLength(html)), selfContained: embed,
        ...(embed ? {} : {
          framesMegabytes: mb(total),
          note: `The frames (${mb(total)} MB) are over the ${EMBED_LIMIT / 1048576} MB embed limit, so recording.html reads the frames/ folder next to it: share ${o.requests === false ? `only recording.html and frames/ of ${dir} (timeline.json there still has the requests)` : `the whole folder ${dir}`}.`,
        }),
      };
    }
    const ffmpeg = findFfmpeg();
    if (!ffmpeg) {
      throw new OvertakeError(ErrorCode.FFMPEG_MISSING, `Exporting ${format.toUpperCase()} needs ffmpeg, which is not installed (Overtake never installs software). Export format "html" instead (a player page, no extra software), or ask the user whether to install ffmpeg (macOS: brew install ffmpeg; Debian/Ubuntu: sudo apt install ffmpeg), then export again. OVERTAKE_FFMPEG can point to an ffmpeg binary.`);
    }
    const chrome = findChrome();
    if (!chrome) throw new OvertakeError(ErrorCode.UNSUPPORTED, 'Rendering a video needs Google Chrome or Chromium installed in the usual place (or CHROME_PATH). Export format "html" instead.');
    const out = join(dir, `recording.${format}`);
    const fps = format === 'gif' ? 10 : 25;
    const page = join(dir, '.render.html');
    await writeFile(page, playerHtml(template, { ...base, frames: tl.frames.map((f) => ({ ...f, src: f.file })), render: true }), { mode: 0o600 });
    try {
      const n = await renderVideo(chrome, ffmpeg, page, picture, scale, fps, ffmpegArgs(format, fps, out));
      await chmod(out, 0o600);
      const size = (await stat(out)).size;
      return { file: out, megabytes: +(size / 1048576).toFixed(1), seconds: +(n / fps).toFixed(1), frames: n };
    } finally {
      await rm(page, { force: true }).catch(() => {});
    }
  }
}

// ---------------------------------------------------------------------------
// Video rendering: the player in a headless Chrome (temporary profile, controlled over a pipe,
// no network port), each output frame captured and piped to ffmpeg.

async function renderVideo(chromePath: string, ffmpegPath: string, page: string, viewport: { w: number; h: number }, scale: number, fps: number, args: string[]): Promise<number> {
  const profile = await mkdtemp(join(tmpdir(), 'overtake-render-'));
  const chrome = spawn(chromePath, [
    '--headless=new', `--user-data-dir=${profile}`, '--remote-debugging-pipe', '--no-first-run', '--no-default-browser-check', '--disable-extensions',
    '--allow-file-access-from-files', '--hide-scrollbars', '--mute-audio', 'about:blank',
  ], { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] });
  const toChrome = chrome.stdio[3] as NodeJS.WritableStream;
  const fromChrome = chrome.stdio[4] as NodeJS.ReadableStream;
  let nextId = 0;
  const waiting = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void }>();
  let buf = '';
  fromChrome.setEncoding('utf8');
  fromChrome.on('data', (d: string) => {
    buf += d;
    const parts = buf.split('\0');
    buf = parts.pop()!;
    for (const p of parts) {
      const m = JSON.parse(p) as { id?: number; result?: Record<string, unknown>; error?: { message: string } };
      const w = m.id !== undefined ? waiting.get(m.id) : undefined;
      if (!w) continue;
      waiting.delete(m.id!);
      if (m.error) w.reject(new Error(m.error.message));
      else w.resolve(m.result ?? {});
    }
  });
  const exited = new Promise<void>((resolve) => chrome.once('exit', () => resolve()));
  chrome.once('exit', () => {
    for (const w of waiting.values()) w.reject(new Error('Chrome exited while rendering'));
    waiting.clear();
  });
  const send = <T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> => new Promise((resolve, reject) => {
    const id = ++nextId;
    waiting.set(id, { resolve: resolve as (v: Record<string, unknown>) => void, reject });
    toChrome.write(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }) + '\0');
  });
  let ff: ReturnType<typeof spawn> | null = null;
  try {
    const { targetId } = await send<{ targetId: string }>('Target.createTarget', { url: 'about:blank' });
    const { sessionId } = await send<{ sessionId: string }>('Target.attachToTarget', { targetId, flatten: true });
    const s = (m: string, p: Record<string, unknown> = {}) => send<Record<string, unknown>>(m, p, sessionId);
    await s('Emulation.setDeviceMetricsOverride', { width: viewport.w, height: viewport.h, deviceScaleFactor: scale, mobile: false });
    await s('Page.enable');
    await s('Page.navigate', { url: `file://${page}#render` });
    const ev = async (expression: string) => {
      const r = await s('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }) as { result?: { value?: unknown }; exceptionDetails?: { text?: string; exception?: { description?: string } } };
      if (r.exceptionDetails) throw new Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text || 'render error');
      return r.result?.value;
    };
    let ready = false;
    for (let i = 0; i < 100 && !ready; i++) {
      ready = (await ev('!!(window.__overtake && window.__overtake.ready)').catch(() => false)) === true;
      if (!ready) await new Promise((r) => setTimeout(r, 100));
    }
    if (!ready) throw new Error('the player page did not load');
    await ev('window.__overtake.preload()');
    const duration = (await ev('window.__overtake.duration')) as number;
    const count = Math.max(1, Math.ceil((duration / 1000) * fps));
    ff = spawn(ffmpegPath, args, { stdio: ['pipe', 'ignore', 'pipe'] });
    let err = '';
    ff.stderr!.on('data', (d) => { err += d; });
    const ffDone = new Promise<void>((resolve, reject) => {
      ff!.once('error', reject);
      ff!.once('exit', (code) => (code === 0 ? resolve() : reject(new Error(`ffmpeg failed (${code}): ${err.trim().slice(-400)}`))));
    });
    const sink = ff.stdin!;
    let last: Buffer | null = null;
    for (let i = 0; i < count; i++) {
      // The player draws synchronously; it says whether the picture changed since the last call.
      const changed = await ev(`window.__overtake.seek(${(i * 1000) / fps})`);
      if (changed || !last) {
        const shot = await s('Page.captureScreenshot', { format: 'jpeg', quality: 92, captureBeyondViewport: false }) as { data: string };
        last = Buffer.from(shot.data, 'base64');
      }
      if (!sink.write(last)) await new Promise((r) => sink.once('drain', r));
    }
    sink.end();
    await ffDone;
    return count;
  } finally {
    if (ff && ff.exitCode === null) ff.kill();
    await send('Browser.close').catch(() => {});
    await Promise.race([exited, new Promise((r) => setTimeout(r, 3000))]);
    if (chrome.exitCode === null) chrome.kill();
    await rm(profile, { recursive: true, force: true }).catch(() => {});
  }
}

// Downloads: which one an action started, and copying a finished one to where the agent wants it.
//
// Chrome reports a download twice, and neither report names the other: the tab's debugger session
// says that one began (Page.downloadWillBegin: a URL and a name, no chrome.downloads id), and
// chrome.downloads lists the file (an id and a path, no tab). DownloadLog keeps the first kind and
// ties it to the second by URL and time. Where that leaves a choice, nothing is tied: the callers
// say so instead of guessing.
import { constants } from 'node:fs';
import { copyFile, lstat, mkdir, stat, unlink } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';
import { OvertakeError, ErrorCode } from '../shared/protocol.ts';
import { checkHostPath, checkHostWrite } from './path-guard.ts';

/** A download as the extension lists it for a Space. */
export interface DownloadItem {
  downloadId: number;
  url: string;
  /** The address asked for, when a redirect led to url (older extensions do not say). */
  requestedUrl?: string;
  filename: string;
  state: string;
  startTime: string;
  endTime?: string;
  error?: string;
  danger?: string;
  bytesReceived: number;
  totalBytes: number;
}

/** A download that began in a tab; or a new tab the page opened, which may become one (Chrome
 *  closes such a tab before its own debugger session could tell). */
export interface Started {
  tabId: number;
  spaceId: number;
  url: string;
  at: number;
  popup?: boolean;
  /** The debugger session that told of it: '' for the page, an id for an iframe of another site. */
  frame?: string;
  name?: string;
  guid?: string;
  /** When the navigation that became this download was requested. */
  requestedAt?: number;
  /** It began while the person had the page. */
  byPerson?: boolean;
  /** The person had the page until then, shortly before: a slow answer to their click can begin
   *  only now. Gone once an action of the agent since then is known to have started it. */
  personUntil?: number;
  /** The chrome.downloads id, once tied. */
  item?: number;
}

/** What is known of an action when it ran: the link it clicked, and when. */
export interface Mark {
  at: number;
  href?: string;
  /** Where the clicked element is, as in Started. */
  frame?: string;
}

/** Chrome's two reports of one download are this close, a busy machine included. */
const SAME_MOMENT_MS = 10_000;
/** A new tab can wait this long for the server before it becomes a download. */
const POPUP_MS = 600_000;
/** An earlier action counts as one whose download may still come for this long. */
const EARLIER_MS = 60_000;
/** A download the person started may still come for this long after they gave the page back. */
export const PERSON_MS = 600_000;
/** A download that a page's script starts this soon after an action is taken for the action's. */
const PROMPT_MS = 1500;

/** An action that may start a download, maybe much later. */
interface Act { tabId: number; at: number; href?: string; gaveUp?: boolean }
/** A request of the tab, as far as it matters here. */
export interface Work { type?: string; startedAt: number; respondedAt?: number; endedAt?: number }

/** Whether the download came from this link, also through a redirect. */
function from(s: Started, href: string, items: DownloadItem[]) {
  const bare = (url?: string) => url?.split('#')[0];
  return [s.url, items.find((i) => i.downloadId === s.item)?.requestedUrl].some((u) => bare(u) === bare(href));
}

export class DownloadLog {
  #started: Started[] = [];
  #acts: Act[] = [];

  add(s: Started) {
    if (s.guid && this.#started.some((x) => x.guid === s.guid)) return;
    this.#started = [...this.#started.slice(-199), s];
  }

  /** An action in the tab; href: of the link it clicked. */
  acted(tabId: number, at: number, href?: string) {
    this.#acts = [...this.#acts.filter((a) => at - a.at < PERSON_MS).slice(-199), { tabId, at, href }];
  }

  /** The action at that time was to start a download, and none was seen in the time given: it may
   *  still come. */
  gaveUp(tabId: number, at: number) {
    for (const a of this.#acts) if (a.tabId === tabId && a.at === at) a.gaveUp = true;
  }

  clear() {
    this.#started = [];
    this.#acts = [];
  }

  /** Tie what began in the Space to its items. */
  tie(spaceId: number, items: DownloadItem[]) {
    const open = this.#started.filter((s) => s.spaceId === spaceId && s.item === undefined);
    const taken = new Set(this.#started.map((s) => s.item));
    const free = () => items.filter((i) => !taken.has(i.downloadId)).sort((a, b) => a.downloadId - b.downloadId);
    const fits = (s: Started, i: DownloadItem) => {
      const late = Date.parse(i.startTime) - s.at;
      return s.popup ? (i.url === s.url || i.requestedUrl === s.url) && late > -1000 && late < POPUP_MS : i.url === s.url && Math.abs(late) < SAME_MOMENT_MS;
    };
    const bind = (s: Started, i: DownloadItem) => { s.item = i.downloadId; taken.add(i.downloadId); };
    for (const s of open.filter((x) => !x.popup)) {
      if (s.item !== undefined) continue;
      const mine = free().filter((i) => fits(s, i));
      // The same address several times: both reports come in the order the downloads began.
      const same = open.filter((x) => !x.popup && x.item === undefined && mine.some((i) => fits(x, i))).sort((a, b) => a.at - b.at);
      if (mine.length && mine.length === same.length && same.every((x, n) => fits(x, mine[n]!))) same.forEach((x, n) => bind(x, mine[n]!));
    }
    // A new tab's download begins when its server answers, so the order says nothing here.
    for (const s of open.filter((x) => x.popup)) {
      const mine = free().filter((i) => fits(s, i));
      if (mine.length === 1 && !open.some((x) => x !== s && x.item === undefined && fits(x, mine[0]!))) bind(s, mine[0]!);
    }
    // Begun soon after the person had the page: the agent's only with a sign that it is.
    for (const s of this.#started) {
      if (s.spaceId !== spaceId || s.personUntil === undefined) continue;
      const since = this.#acts.filter((a) => a.tabId === s.tabId && a.at > s.personUntil! && a.at <= s.at);
      const linked = (x: Started) => since.some((a) => a.href !== undefined && from(x, a.href, items));
      // One link clicked by both: as many downloads as clicks of the agent, or it is not known whose.
      const clicks = since.filter((a) => a.href !== undefined && from(s, a.href, items)).length;
      if (s.requestedAt !== undefined ? s.requestedAt > s.personUntil && since.length
        : s.popup ? since.some((a) => s.at - a.at < 5000)
          : clicks && this.#started.filter((x) => x.tabId === s.tabId && !x.popup && x.at > s.personUntil! && linked(x)).length <= clicks) delete s.personUntil;
    }
  }

  /** Something began in the tab since then, or a tab opened that may become a download. */
  any(tabId: number, since: number) {
    return this.#started.some((s) => s.tabId === tabId && s.at >= since);
  }

  /** What the action started in this tab, as far as it is known now (see tie). unsure: it can as
   *  well be the late download of an earlier action, or of the person. net: the tab's requests. */
  by(tabId: number, mark: Mark, items: DownloadItem[], net: Iterable<Work> = []): { started: Started[]; unsure: boolean; linked: boolean } {
    const mine = this.#started.filter((s) => s.tabId === tabId && s.at >= mark.at && !s.byPerson && (s.popup ? s.item !== undefined : !(s.requestedAt! < mark.at)));
    const navigated = (s: Started) => s.popup || s.requestedAt !== undefined;
    const earlier = this.#acts.filter((a) => a.tabId === tabId && a.at < mark.at && mark.at - a.at < EARLIER_MS);
    const sure = mine.filter((s) => navigated(s) || (mark.href !== undefined && from(s, mark.href, items)));
    const started = sure.length ? sure : mine.filter((s) => !earlier.some((a) => a.href !== undefined && from(s, a.href, items)));
    const first = started[0];
    if (started.length !== 1 || !first) return { started, unsure: false, linked: false };
    // Actions whose own download has not been seen.
    const open = earlier.filter((a) => !this.#started.some((s) => s.tabId === tabId && s.at >= a.at && s.at < mark.at && (a.href === undefined || from(s, a.href, items))));
    const linked = !!sure.length;
    // An iframe of another site can start one of its own just then.
    let unsure = first.personUntil !== undefined || (mark.frame !== undefined && first.frame !== undefined && first.frame !== mark.frame && !(mark.href !== undefined && from(first, mark.href, items)));
    // A link with the download attribute makes no request the tab can see. Clicked twice, its
    // first download can begin after the second click.
    if (linked) unsure ||= !navigated(first) && open.some((a) => a.href !== undefined && from(first, a.href, items));
    // Started by the page's script, which names no action. An earlier one is as likely when it was
    // to start a download, when a request it made was still open at this action and answered before
    // the download, or when the download comes late and this action made no request it could be from.
    else if (open.some((a) => a.href === undefined)) {
      const work = [...net].filter((e) => (e.type === 'Fetch' || e.type === 'XHR') && e.startedAt <= first.at);
      const done = (e: Work) => e.endedAt ?? e.respondedAt ?? Infinity;
      unsure ||= open.some((a) => a.gaveUp || work.some((e) => e.startedAt >= a.at && e.startedAt < mark.at && done(e) >= mark.at && done(e) <= first.at))
        || (first.at - mark.at > PROMPT_MS && !work.some((e) => e.startedAt >= mark.at));
    }
    return { started, unsure, linked };
  }

  /** Whether a tab this agent drove is known to have started it, and not the person. */
  agentStarted(downloadId: number) {
    return this.#started.some((s) => s.item === downloadId && !s.byPerson && s.personUntil === undefined);
  }
}

/** The file name of a download, safe to use in a folder the agent chose: a name only, with no
 *  control or text direction characters, and not hidden. */
export function safeName(filename: string): string {
  const name = filename.split(/[\\/]/).pop()!.replace(/[\u0000-\u001f\u007f-\u009f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '').replace(/^[.\s]+/, '').trim();
  return name || 'download';
}

/** Checks where a download is to be saved, before anything is done. A folder that exists, or a
 *  path that ends in "/", takes the download's own name. */
export async function checkSavePath(path: unknown, overwrite = false): Promise<{ folder: boolean }> {
  if (typeof path !== 'string' || !path) throw new OvertakeError(ErrorCode.BAD_REQUEST, 'The path to save to must be a non-empty string.');
  checkHostPath(path, 'write');
  const st = await stat(path).catch((e: NodeJS.ErrnoException) => {
    if (e.code === 'ENOENT') return null;
    if (e.code === 'ENOTDIR') throw new OvertakeError(ErrorCode.BAD_REQUEST, `${path} cannot be written: a folder on its way is a file.`);
    throw e;
  });
  if (st ? st.isDirectory() : path.endsWith('/')) return { folder: true };
  checkHostWrite(path, overwrite);
  return { folder: false };
}

export interface Saved {
  saved: string;
  from?: string;
  bytes: number;
  removedOriginal?: true;
  originalKept?: string;
}

/** Copy a finished download to a file or folder the agent chose. remove: then delete the file in
 *  the download folder; `mine` is asked right before that, and says why not, if so. */
export async function saveDownload(d: DownloadItem, path: string, opts: { overwrite?: boolean; remove?: boolean; mine?: () => Promise<string | null> }): Promise<Saved> {
  if (d.state !== 'complete') throw new OvertakeError(ErrorCode.BAD_REQUEST, `Download ${d.downloadId} is ${d.state}; wait for it first.`);
  const { folder } = await checkSavePath(path, opts.overwrite);
  const to = folder ? join(path, safeName(d.filename)) : path;
  // In a folder the server names the file: it must not choose what is replaced.
  if (folder && opts.overwrite && await lstat(to).then(() => true, () => false)) throw new OvertakeError(ErrorCode.BAD_REQUEST, `${to} already exists; to replace it, give the path of the file, not the folder.`);
  const overwrite = !folder && opts.overwrite;
  checkHostWrite(to, overwrite);
  const source = await lstat(d.filename, { bigint: true }).catch((e: NodeJS.ErrnoException) => {
    throw e.code === 'ENOENT' ? new OvertakeError(ErrorCode.BAD_REQUEST, `The file of download ${d.downloadId} is no longer at ${d.filename} (moved or deleted).`) : e;
  });
  const there = await stat(to, { bigint: true }).catch(() => null);
  const same = !!there && there.dev === source.dev && there.ino === source.ino;
  if (!same) {
    await mkdir(dirname(to), { recursive: true });
    await copyFile(d.filename, to, overwrite ? 0 : constants.COPYFILE_EXCL).catch((e: NodeJS.ErrnoException) => {
      if (e.code === 'EEXIST') throw new OvertakeError(ErrorCode.BAD_REQUEST, `${to} already exists; pass overwrite: true to replace it.`);
      throw e;
    });
  }
  const copy = await stat(to, { bigint: true });
  const r: Saved = { saved: to, bytes: Number(copy.size) };
  if (!opts.remove) return { ...r, from: d.filename };
  const kept = same ? 'it is the saved file' : await removeOriginal(d, source, copy, opts.mine).catch((e: Error) => e.message);
  return kept ? { ...r, from: d.filename, originalKept: kept } : { ...r, removedOriginal: true };
}

type Stat = Awaited<ReturnType<typeof bigStat>>;
const bigStat = (p: string) => lstat(p, { bigint: true });

/** Deletes the downloaded file, or answers why it stays. Only the very file that was downloaded and
 *  copied: a regular file, with the size Chrome wrote, not touched since. */
async function removeOriginal(d: DownloadItem, source: Stat, copy: { size: bigint; dev: bigint; ino: bigint }, mine?: () => Promise<string | null>): Promise<string | null> {
  if (!source.isFile()) return 'it is not a regular file';
  if (copy.size !== source.size || source.size !== BigInt(d.bytesReceived)) return 'the sizes of the download, the file and the copy differ';
  // Chrome's last write can be a little after the end it reports.
  if (!d.endTime || !(Number(source.mtimeMs) <= Date.parse(d.endTime) + 5000)) return 'it was changed after the download';
  checkHostPath(d.filename, 'write');
  const no = mine ? await mine() : 'it is not known to be this Space\'s';
  if (no) return no;
  const now = await bigStat(d.filename);
  if (!now.isFile() || now.dev !== source.dev || now.ino !== source.ino || now.size !== source.size || now.mtimeNs !== source.mtimeNs) return 'it changed while it was copied';
  if (now.dev === copy.dev && now.ino === copy.ino) return 'it is the saved file';
  await unlink(d.filename);
  return null;
}

/** A download in a few words, for a result. */
export const brief = (d: DownloadItem) => ({ downloadId: d.downloadId, file: basename(d.filename), ...(d.state === 'complete' ? {} : { state: d.state }) });

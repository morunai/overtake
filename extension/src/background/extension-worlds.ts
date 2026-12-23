// The script worlds of extensions in a tab: this extension's overlay, and the content scripts of
// the user's other extensions. An agent's raw CDP commands may not run code in them. From the
// overlay's world a script can send what the user's own clicks on the dock send.

import { OvertakeError, ErrorCode } from '../../../shared/protocol.ts';

type Params = Record<string, unknown>;
interface World { id: number; uniqueId: string; name: string; extension: boolean }
/** scripts: the IDs of those that run in an extension's world. */
interface SessionState { worlds: Map<string, World>; scripts: Set<string>; pausedIn?: number }

const EXTENSION_URL = /^chrome-extension:/i;
const MAX_ID = 0x7fffffff;
const MAX_URLS = 500;
/** Of a longer URL its start counts, so that a rewritten breakpoint stays small. */
const MAX_URL_CHARS = 200;

/** Commands that take a context by number, and the parameter it is in. */
const BY_NUMBER: Record<string, string> = {
  'Runtime.evaluate': 'contextId',
  'Runtime.callFunctionOn': 'executionContextId',
  'Runtime.compileScript': 'executionContextId',
  'Runtime.runScript': 'executionContextId',
  'Runtime.globalLexicalScopeNames': 'executionContextId',
  'Runtime.addBinding': 'executionContextId',
  'DOM.resolveNode': 'executionContextId',
};
/** Of those, the ones that also take a uniqueContextId. A number can mean another context once the
 *  tab has gone to a new process; the unique ID cannot, so these are sent with it. */
const BY_UNIQUE_ID = new Set(['Runtime.evaluate', 'Runtime.callFunctionOn']);

const refuse = (method: string, why: string) => new OvertakeError(ErrorCode.CDP_METHOD_DENIED, `${method} is not allowed here: ${why}.`);
const IN_EXTENSION = 'it would act in the script world of a browser extension, which is not part of the page';

/** A regular expression for exactly this text. */
const literal = (s: string) => s.replace(/[^\w/:]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);

/** Where a session's Runtime.addBinding without a context can go: 'page' in the page's own world alone,
 *  'every' in every world (a Chrome that cannot do the first), 'worker' where no extension has one. */
export type BindingReach = 'page' | 'every' | 'worker';

/** Whether a binding can go over a global in an extension's world, now or in a later page. */
export const reachesOthers = (params: Params, reach: BindingReach) => reach !== 'worker' && params.executionContextId === undefined && (!!params.executionContextName || reach === 'every');

/** The context a V8 object or call frame ID ("isolate.context.number") belongs to. */
export function contextOfId(id: unknown): number | null {
  const m = typeof id === 'string' ? /^-?\d{1,20}\.(\d{1,10})\.\d{1,10}$/.exec(id) : null;
  const n = m ? Number(m[1]) : NaN;
  return n <= MAX_ID ? n : null;
}

/** Every object and call frame ID in the parameters; values passed to the page are not looked into. */
function remoteIds(v: unknown, out: unknown[] = []): unknown[] {
  if (Array.isArray(v)) for (const x of v) remoteIds(x, out);
  else if (v && typeof v === 'object') {
    for (const [k, x] of Object.entries(v)) {
      if (/objectId$|^callFrameId$/i.test(k)) out.push(x);
      else if (k !== 'value') remoteIds(x, out);
    }
  }
  return out;
}

/** Names no binding of an agent may have in worlds that can be an extension's: an extension's API, and what the overlay
 *  keeps on its window. */
export const RESERVED_BINDING = /^(__overtake.*|chrome|browser)$/s;

export class ExtensionWorlds {
  /** The world names of extensions seen in any tab, and this one's. */
  #names: Set<string>;
  /** What the scripts of extensions call themselves (sourceURL), where that is not an extension URL. */
  #urls = new Set<string>();
  constructor(ownName?: string) { this.#names = new Set(ownName ? [ownName] : []); }

  #tabs = new Map<number, Map<string, SessionState>>();
  #state(tabId: number, sessionId: string | undefined): SessionState {
    let tab = this.#tabs.get(tabId);
    if (!tab) this.#tabs.set(tabId, (tab = new Map()));
    let s = tab.get(sessionId ?? '');
    if (!s) tab.set(sessionId ?? '', (s = { worlds: new Map(), scripts: new Set() }));
    return s;
  }

  forget(tabId: number, sessionId?: string) {
    if (sessionId === undefined) this.#tabs.delete(tabId);
    else this.#tabs.get(tabId)?.delete(sessionId);
  }

  onEvent(tabId: number, sessionId: string | undefined, method: string, params: unknown) {
    const p = (params ?? {}) as Record<string, any>;
    switch (method) {
      case 'Runtime.executionContextCreated': {
        const c = p.context;
        const w: World = { id: c.id, uniqueId: c.uniqueId, name: String(c.name ?? ''), extension: EXTENSION_URL.test(String(c.origin ?? '')) };
        this.#state(tabId, sessionId).worlds.set(w.uniqueId, w);
        if (w.extension && w.name) this.#names.add(w.name);
        break;
      }
      case 'Runtime.executionContextDestroyed': {
        const { worlds } = this.#state(tabId, sessionId);
        for (const [key, w] of worlds) if (p.executionContextUniqueId ? key === p.executionContextUniqueId : w.id === p.executionContextId) worlds.delete(key);
        break;
      }
      case 'Runtime.executionContextsCleared': {
        const s = this.#state(tabId, sessionId);
        s.worlds.clear();
        s.scripts.clear();
        break;
      }
      case 'Debugger.scriptParsed': {
        const s = this.#state(tabId, sessionId);
        const url = String(p.url ?? '');
        if (EXTENSION_URL.test(url) || this.#byNumber(s, p.executionContextId)?.extension) {
          s.scripts.add(String(p.scriptId));
          if (url && !EXTENSION_URL.test(url)) {
            const start = url.slice(0, MAX_URL_CHARS);
            this.#urls.delete(start);
            this.#urls.add(start);
            if (this.#urls.size > MAX_URLS) this.#urls.delete(this.#urls.values().next().value!);
          }
        } else s.scripts.delete(String(p.scriptId));
        break;
      }
      case 'Debugger.paused':
        this.#state(tabId, sessionId).pausedIn = contextOfId(p.callFrames?.[0]?.callFrameId) ?? undefined;
        break;
      case 'Debugger.resumed':
        this.#state(tabId, sessionId).pausedIn = undefined;
        break;
      case 'Target.detachedFromTarget':
        this.forget(tabId, String(p.sessionId));
        break;
    }
  }

  #byNumber(s: SessionState, id: unknown): World | undefined {
    // The newest wins: numbers start again in a new process.
    return [...s.worlds.values()].findLast((w) => w.id === id);
  }

  #pageWorld(method: string, world: World | undefined): asserts world is World {
    // Chrome's own words for one that is gone: agents know them.
    if (!world) throw new OvertakeError(ErrorCode.CDP_ERROR, `${method}: Cannot find context with specified id`);
    if (world.extension) throw refuse(method, IN_EXTENSION);
  }

  /** Whether the check needs to know the tab's contexts (Runtime.enable tells them). */
  static concerns(method: string, params: Params): boolean {
    return method === 'DOMDebugger.getEventListeners' || method === 'Runtime.addBinding' || Object.hasOwn(BY_NUMBER, method) && (params[BY_NUMBER[method]] !== undefined || params.uniqueContextId !== undefined || params.executionContextName !== undefined)
      || method.startsWith('Debugger.') || remoteIds(params).length > 0;
  }

  /** Refuses an agent's command that would run code in an extension's world, or gives the
   *  parameters to send. Runtime must be on in the session. */
  check(tabId: number, sessionId: string | undefined, method: string, params: Params, reach: BindingReach = 'page'): Params {
    const s = this.#state(tabId, sessionId);
    for (const id of remoteIds(params)) {
      const ctx = contextOfId(id);
      if (ctx === null) throw new OvertakeError(ErrorCode.BAD_REQUEST, `${method}: invalid object or call frame id.`);
      this.#pageWorld(method, this.#byNumber(s, ctx));
    }
    // With pierce Chrome lists the listeners of every world, and gives their functions as if they
    // were the page's: the check above would not know them.
    if (method === 'DOMDebugger.getEventListeners' && params.pierce !== undefined && params.pierce !== false) throw refuse(method, 'with pierce it also returns the functions of browser extensions; leave it out');
    if (Object.hasOwn(BY_NUMBER, method)) {
      if (params.uniqueContextId !== undefined) this.#pageWorld(method, s.worlds.get(String(params.uniqueContextId)));
      if (params.executionContextName !== undefined && this.#names.has(String(params.executionContextName))) throw refuse(method, IN_EXTENSION);
      if (method === 'Runtime.addBinding') {
        if (reachesOthers(params, reach) && RESERVED_BINDING.test(String(params.name))) throw refuse(method, 'browser extensions use that name. Use another one');
        // Without a name Chrome puts it in every world, over a global of that name, and in those of
        // later pages too. With an empty one, in the page's own: extensions' have a name.
        if (reach === 'page' && params.executionContextId === undefined && !params.executionContextName) return { ...params, executionContextName: '' };
      }
      const key = BY_NUMBER[method];
      if (params[key] !== undefined) {
        const world = this.#byNumber(s, params[key]);
        this.#pageWorld(method, world);
        if (BY_UNIQUE_ID.has(method) && params.uniqueContextId === undefined) {
          const { [key]: _number, ...rest } = params;
          return { ...rest, uniqueContextId: world.uniqueId };
        }
      }
    }
    const scriptId = method === 'Debugger.setBreakpoint' ? (params.location as Params | undefined)?.scriptId : method === 'Debugger.setScriptSource' ? params.scriptId : undefined;
    if (scriptId !== undefined && s.scripts.has(String(scriptId))) throw refuse(method, IN_EXTENSION);
    if (method === 'Debugger.setReturnValue' && this.#byNumber(s, s.pausedIn)?.extension) throw refuse(method, IN_EXTENSION);
    // A breakpoint's condition runs in every script the breakpoint is in.
    if (method === 'Debugger.setBreakpointByUrl' && params.condition) return this.#withCondition(method, params);
    return params;
  }

  #withCondition(method: string, p: Params): Params {
    if (typeof p.url === 'string' && p.url && p.urlRegex === undefined && p.scriptHash === undefined) {
      if (EXTENSION_URL.test(p.url) || this.#urls.has(p.url.slice(0, MAX_URL_CHARS))) throw refuse(method, IN_EXTENSION);
      return p;
    }
    if (typeof p.urlRegex !== 'string' || p.scriptHash !== undefined || p.url !== undefined) throw refuse(method, 'a condition needs the script\'s url or urlRegex');
    // Only compiled: run here, one that takes forever would stop the whole extension.
    try { new RegExp(p.urlRegex); } catch { throw new OvertakeError(ErrorCode.BAD_REQUEST, `${method}: urlRegex is not a valid expression.`); }
    // The agent's expression, but never for an extension's script or one with no URL (an extension
    // can add those). Chrome keeps it for scripts that load later, so it must say so itself.
    // An extension's script that names itself otherwise is known once it was seen in a tab.
    const known = [...this.#urls].map((u) => `|${literal(u)}${u.length === MAX_URL_CHARS ? '' : '$'}`).join('');
    return { ...p, urlRegex: `^(?!$|[cC][hH][rR][oO][mM][eE]-[eE][xX][tT][eE][nN][sS][iI][oO][nN]:${known})(?=[\\s\\S]*?(?:${p.urlRegex}))` };
  }
}

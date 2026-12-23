// The script worlds of extensions in a tab: this extension's overlay, and the content scripts of
// the user's other extensions. An agent's raw CDP commands may not run code in them. From the
// overlay's world a script can send what the user's own clicks on the dock send.

import { OvertakeError, ErrorCode } from '../../../shared/protocol.ts';

type Params = Record<string, unknown>;
interface World { id: number; uniqueId: string; name: string; extension: boolean }
interface SessionState { worlds: Map<string, World>; scripts: Map<string, string>; pausedIn?: number }

const EXTENSION_URL = /^chrome-extension:/i;
const MAX_ID = 0x7fffffff;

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

export class ExtensionWorlds {
  #tabs = new Map<number, Map<string, SessionState>>();
  #ownScript: string;

  constructor(ownScript: string) { this.#ownScript = ownScript; }

  #state(tabId: number, sessionId: string | undefined): SessionState {
    let tab = this.#tabs.get(tabId);
    if (!tab) this.#tabs.set(tabId, (tab = new Map()));
    let s = tab.get(sessionId ?? '');
    if (!s) tab.set(sessionId ?? '', (s = { worlds: new Map(), scripts: new Map() }));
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
        this.#state(tabId, sessionId).worlds.set(c.uniqueId, { id: c.id, uniqueId: c.uniqueId, name: String(c.name ?? ''), extension: EXTENSION_URL.test(String(c.origin ?? '')) });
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
        if (EXTENSION_URL.test(url) || this.#byNumber(s, p.executionContextId)?.extension) s.scripts.set(String(p.scriptId), url);
        else s.scripts.delete(String(p.scriptId));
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

  /** Whether the check needs to know the tab's contexts (Runtime.enable tells them). */
  static concerns(method: string, params: Params): boolean {
    return Object.hasOwn(BY_NUMBER, method) && (params[BY_NUMBER[method]] !== undefined || params.uniqueContextId !== undefined || params.executionContextName !== undefined)
      || method.startsWith('Debugger.') || remoteIds(params).length > 0;
  }

  /** Refuses an agent's command that would run code in an extension's world, or gives the
   *  parameters to send. Runtime must be on in the session. */
  check(tabId: number, sessionId: string | undefined, method: string, params: Params): Params {
    const s = this.#state(tabId, sessionId);
    for (const id of remoteIds(params)) {
      const ctx = contextOfId(id);
      if (ctx === null) throw new OvertakeError(ErrorCode.BAD_REQUEST, `${method}: invalid object or call frame id.`);
      if (this.#byNumber(s, ctx)?.extension) throw refuse(method, IN_EXTENSION);
    }
    if (Object.hasOwn(BY_NUMBER, method)) {
      if (typeof params.uniqueContextId === 'string' && s.worlds.get(params.uniqueContextId)?.extension) throw refuse(method, IN_EXTENSION);
      if (params.executionContextName !== undefined && [...s.worlds.values()].some((w) => w.extension && w.name === params.executionContextName)) throw refuse(method, IN_EXTENSION);
      const key = BY_NUMBER[method];
      if (params[key] !== undefined) {
        const world = this.#byNumber(s, params[key]);
        if (!world) throw new OvertakeError(ErrorCode.CDP_ERROR, `${method}: Cannot find context with specified id`);
        if (world.extension) throw refuse(method, IN_EXTENSION);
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
    if (method === 'Debugger.setBreakpointByUrl' && params.condition) this.#checkCondition(s, method, params);
    return params;
  }

  #checkCondition(s: SessionState, method: string, p: Params) {
    if (typeof p.url === 'string' && p.url && p.urlRegex === undefined && p.scriptHash === undefined) {
      if (EXTENSION_URL.test(p.url)) throw refuse(method, IN_EXTENSION);
      return;
    }
    if (typeof p.urlRegex !== 'string' || p.scriptHash !== undefined) throw refuse(method, 'a condition needs the script\'s url or urlRegex');
    let re: RegExp;
    try { re = new RegExp(p.urlRegex); } catch { throw new OvertakeError(ErrorCode.BAD_REQUEST, `${method}: urlRegex is not a valid expression.`); }
    // '' is a script with no URL, which an extension can also add.
    if (['', this.#ownScript, ...s.scripts.values()].some((url) => re.test(url))) throw refuse(method, 'with a condition, urlRegex must not also match the scripts of browser extensions; give the script\'s url or a narrower urlRegex');
  }
}

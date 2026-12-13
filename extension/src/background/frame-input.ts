import { ErrorCode, OvertakeError } from '../../../shared/protocol.ts';
import type { DebuggerManager, OverlayContext } from './debugger.ts';
import { askFrame, askFrameOnce, sendTopAcked, withFrameTimeout, type InputLocation, type OverlayMessage, type Permit, type Point, type PointerKind, type RouteReply } from './overlay-link.ts';

type Target = { frameId: number } | { documentId: string };
export interface FrameRoute {
  target: Target;
  owners: string[];
  /** Coordinates at the root of the captured renderer's input session. */
  dispatch?: { sessionId: string; point: Point };
}
type FrameDebugger = Pick<DebuggerManager, 'send' | 'childSessions' | 'overlayContexts'>;
const TOP = { frameId: 0 };
const PERMIT_MS = 1500;
/** How long a step waits for its destination to acknowledge the permit. Chrome can stall for
 *  over a second (seen in the first seconds after it starts on a busy machine) while the frame
 *  is fine. */
const ACK_WAIT_MS = 3000;

function unavailable(): OvertakeError {
  return new OvertakeError(ErrorCode.ELEMENT_NOT_ACTIONABLE, 'Could not acknowledge input in the destination document. The frame may be unavailable or changing.');
}

export class FrameInput {
  #tabId: number;
  #burstId: string;
  #debugger: FrameDebugger;
  #topFrameId: string | undefined;
  #owners = new Map<string, string>();
  #documents = new Map<string, string>();
  #pending: { target: Target; until: number } | undefined;
  #dragStartPending: { target: Target; until: number } | undefined;
  /** The top document that holds this burst's pass. */
  #topDocument: string | undefined;

  constructor(tabId: number, dbg: FrameDebugger, burstId: string) {
    this.#tabId = tabId;
    this.#burstId = burstId;
    this.#debugger = dbg;
  }

  /**
   * Ask a frame to install a permit, and wait up to ACK_WAIT_MS (and never past the deadline)
   * for its answer. A request not answered in time is sent again with a fresh lifetime, after
   * `check` (the step's control check, which throws when the agent may no longer act). Requests
   * reach a frame in order, so a late one installs its permit before the next replaces it, and
   * the burst revokes the permit at the end of the step whatever answered. Undefined when the
   * frame answered nothing, is gone, or never answered within the bound. Nothing is dispatched
   * meanwhile: the caller sends the step only after an answer.
   */
  async #askRoute<T>(target: Target, message: (until: number) => OverlayMessage, deadline: number | undefined, check: (() => void) | undefined,
    track: (pending: { target: Target; until: number }) => void): Promise<T | undefined> {
    const end = Math.min(deadline ?? Infinity, Date.now() + ACK_WAIT_MS);
    for (let first = true; ; first = false) {
      if (!first) check?.();
      const until = Math.min(deadline ?? Infinity, Date.now() + PERMIT_MS);
      track({ target, until });
      const reply = await askFrameOnce<T>(this.#tabId, target, message(until));
      if (reply !== 'late') return reply;
      if (Date.now() >= end) return undefined;
    }
  }

  async #currentTop(): Promise<string | undefined> {
    const frame = await chrome.webNavigation.getFrame({ tabId: this.#tabId, frameId: 0 }).catch(() => null);
    return frame?.documentId;
  }

  /** Lowers the top document's blocker for this burst and remembers which document that was. */
  async begin(paint: boolean): Promise<void> {
    await sendTopAcked(this.#tabId, { type: 'overtake:pass', pass: true, burstId: this.#burstId, paint });
    this.#topDocument = await this.#currentTop();
  }

  /**
   * The page's own handler may replace the top document mid-burst (Enter that submits, a
   * mousedown that navigates). The new document has not seen this burst's pass, so it refuses
   * permits. Pass it once and say so; the caller retries. Its blocker keeps human input out:
   * the pass only lets the document consult the permits this burst installs.
   */
  async #rearmTop(): Promise<boolean> {
    if (!this.#topDocument) return false;
    const current = await this.#currentTop();
    if (!current || current === this.#topDocument) return false;
    this.#topDocument = current;
    return await sendTopAcked(this.#tabId, { type: 'overtake:pass', pass: true, burstId: this.#burstId });
  }

  async #send<T = unknown>(method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const result = await withFrameTimeout(this.#debugger.send<T>(this.#tabId, method, params, sessionId));
    if (result === undefined) throw unavailable();
    return result;
  }

  async #context(frameId: string, parentSession?: string): Promise<OverlayContext> {
    const session = () => this.#debugger.childSessions(this.#tabId).find((c) => c.type === 'iframe' && c.targetId === frameId)?.sessionId ?? parentSession;
    const find = () => {
      const sessionId = session();
      return this.#debugger.overlayContexts(this.#tabId).findLast((c) => c.frameId === frameId && c.sessionId === sessionId);
    };
    const known = find();
    if (known) return known;
    await withFrameTimeout(this.#debugger.send(this.#tabId, 'Runtime.enable', {}, session()));
    const discovered = find();
    if (!discovered) throw unavailable();
    return discovered;
  }

  async #child(ownerKey: string, parent?: OverlayContext): Promise<OverlayContext> {
    if (!parent) {
      if (!this.#topFrameId) {
        const { frameTree } = await this.#send<{ frameTree: { frame: { id: string } } }>('Page.getFrameTree');
        this.#topFrameId = frameTree.frame.id;
      }
      parent = await this.#context(this.#topFrameId);
    }
    const cacheKey = `${parent.uniqueId}:${ownerKey}`;
    let frameId = this.#owners.get(cacheKey);
    if (!frameId) {
      const { result } = await this.#send<{ result: { objectId?: string } }>('Runtime.evaluate', {
        uniqueContextId: parent.uniqueId, expression: `globalThis.__overtakeInputFrameOwner(${JSON.stringify(ownerKey)})`,
      }, parent.sessionId);
      if (!result.objectId) throw unavailable();
      try {
        const { node } = await this.#send<{ node: { frameId?: string } }>('DOM.describeNode', { objectId: result.objectId }, parent.sessionId);
        frameId = node.frameId;
        if (!frameId) throw unavailable();
        this.#owners.set(cacheKey, frameId);
      } finally {
        void this.#debugger.send(this.#tabId, 'Runtime.releaseObject', { objectId: result.objectId }, parent.sessionId).catch(() => {});
      }
    }
    return this.#context(frameId, parent.sessionId);
  }

  async #target(context: OverlayContext): Promise<Target> {
    // Chrome attaches its document ID to the content script's own message. Cache only
    // for this execution context, so a navigation gets a fresh document target.
    let documentId = this.#documents.get(context.uniqueId);
    if (!documentId) {
      const { result } = await this.#send<{ result: { value?: string } }>('Runtime.evaluate', {
        uniqueContextId: context.uniqueId, expression: "chrome.runtime.sendMessage({ type: 'overtake:document-id' })",
        awaitPromise: true, returnByValue: true,
      }, context.sessionId);
      documentId = result.value;
      if (!documentId) throw unavailable();
      this.#documents.set(context.uniqueId, documentId);
    }
    return { documentId };
  }

  async mouseCapture(route: FrameRoute, pointerType: PointerKind): Promise<FrameRoute | undefined> {
    return await askFrame<boolean>(this.#tabId, route.target, { type: 'overtake:mouse-capture', pointerType }) === true ? route : undefined;
  }

  /** Wait until the destination saw input that its permit admitted since `since`, or painted
   *  twice when no time is given. The frame answers within the frame timeout either way. */
  async afterPaint(route: FrameRoute, since?: number): Promise<void> {
    await askFrame(this.#tabId, route.target, { type: 'overtake:paint', since });
  }

  /** Dragstart fires in the press document, even when the triggering move leaves it. */
  async armDragStart(source: FrameRoute, destination: FrameRoute, deadline: number, check?: () => void): Promise<void> {
    const sameDocument = 'documentId' in source.target
      ? 'documentId' in destination.target && source.target.documentId === destination.target.documentId
      : 'frameId' in destination.target && source.target.frameId === destination.target.frameId;
    if (sameDocument) return; // The move permit already admits dragstart here.
    const reply = await this.#askRoute(source.target, (until) => ({
      type: 'overtake:route-input', location: { focus: true }, captured: true, permit: { types: ['dragstart'] }, burstId: this.#burstId, until,
    }), deadline, check, (pending) => { this.#dragStartPending = pending; });
    if (reply !== 'ack') throw unavailable();
  }

  /** Each ancestor only hit-tests. The final document installs and acknowledges the permit. */
  async arm(location: InputLocation, permit: Permit, options: { sessionId?: string; captured?: FrameRoute; deadline?: number; check?: () => void } = {}): Promise<FrameRoute> {
    const { sessionId, captured, deadline, check } = options;
    const owners: string[] = [];
    let dispatch: FrameRoute['dispatch'];
    let context: OverlayContext | undefined;
    if (sessionId) {
      const child = this.#debugger.childSessions(this.#tabId).find((c) => c.sessionId === sessionId && c.type === 'iframe');
      if (!child) throw unavailable();
      context = await this.#context(child.targetId, sessionId);
    }
    let rearmed = false;
    for (let depth = 0; depth < 32; depth++) {
      const target = context ? await this.#target(context) : TOP;
      // CDP hit-tests target widgets before Blink applies pointer capture. A release
      // outside an OOPIF needs its own session to reach the captured document.
      if (captured && context?.sessionId && context.sessionId !== sessionId &&
          context.sessionId !== dispatch?.sessionId && 'points' in location) {
        dispatch = { sessionId: context.sessionId, point: location.points[0] };
      }
      if (captured && depth === captured.owners.length && 'documentId' in captured.target &&
          (!('documentId' in target) || target.documentId !== captured.target.documentId)) throw unavailable();
      const reply = await this.#askRoute<RouteReply>(target, (until) => ({
        type: 'overtake:route-input', location, root: depth === 0, permit, burstId: this.#burstId, until,
        ...(captured ? { captured: captured.owners[depth] ?? true } : {}),
      }), deadline, check, (pending) => { this.#pending = pending; });
      if (reply === 'ack') return { target, owners, dispatch };
      if (!reply || reply === 'unavailable') {
        // No answer may still mean a permit was installed: keep it pending, so clear() revokes it.
        if (reply === 'unavailable') this.#pending = undefined;
        if (depth === 0 && !context && !rearmed && await this.#rearmTop()) {
          rearmed = true;
          depth--;
          continue;
        }
        throw unavailable();
      }
      this.#pending = undefined;
      owners.push(reply.ownerKey);
      context = await this.#child(reply.ownerKey, context);
      location = reply.location;
    }
    throw unavailable();
  }

  /** A long CDP gesture retains its original scope, renewing only while it is still live. */
  renewUntil(deadline: number, stillRunning: () => boolean): () => void {
    const pending = this.#pending;
    let stopped = false;
    const renew = async () => {
      if (stopped || !pending || !stillRunning() || Date.now() >= deadline) return;
      pending.until = Math.min(deadline, Date.now() + PERMIT_MS);
      const ack = await askFrame(this.#tabId, pending.target, { type: 'overtake:renew-permit', burstId: this.#burstId, until: pending.until });
      if (!stopped && ack === 'ack') timer = setTimeout(renew, 500);
    };
    let timer = setTimeout(renew, 500);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }

  async clear(): Promise<void> {
    const pending = [this.#pending, this.#dragStartPending];
    this.#pending = undefined;
    this.#dragStartPending = undefined;
    await Promise.all(pending.map((p) => this.#clear(p)));
  }

  async #clear(pending: { target: Target; until: number } | undefined): Promise<void> {
    if (!pending || await askFrame(this.#tabId, pending.target, { type: 'overtake:permit', permit: null, burstId: this.#burstId }) === 'ack') return;
    const doc = 'documentId' in pending.target
      ? await chrome.webNavigation.getFrame({ tabId: this.#tabId, documentId: pending.target.documentId }).catch(() => undefined) : undefined;
    if (doc === null || (doc && doc.documentLifecycle !== 'active')) return;
    // Keep Chrome's gate closed until a permit we could not revoke expires.
    const remaining = pending.until - Date.now();
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
  }
}

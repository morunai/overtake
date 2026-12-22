import { ErrorCode, OvertakeError } from '../../../shared/protocol.ts';
import type { DebuggerManager, OverlayContext } from './debugger.ts';
import { anyFrameSawInput, anyFrameSawMove, askFrame, askFrameOnce, sendTopAcked, withFrameTimeout, type InputLocation, type OverlayMessage, type Permit, type Point, type PointerKind, type RouteReply, type TypingEvidence, type TypingStep } from './overlay-link.ts';

type Target = { frameId: number } | { documentId: string };
/** A document a permit request went to. `late`: a request was not answered in time, so whether
 *  it installed its permit is not known. */
interface Armed { target: Target; until: number; late: boolean }
const targetKey = (target: Target) => ('documentId' in target ? `d:${target.documentId}` : `f:${target.frameId}`);
/** See FrameInput.clear. */
export type ClickOutcome = 'blocked' | 'lost' | 'unclear' | 'unknown' | undefined;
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
/** Time a permit must still have left when the step is dispatched. */
const DISPATCH_MARGIN_MS = 100;
/** How long a wheel step waits for the page to handle it (see afterWheel). */
const WHEEL_WAIT_MS = 500;
/** The lifetime the overlay gives a cleanup permit (see overlay.ts, 'overtake:route-input'). */
const CLEANUP_PERMIT_MS = 500;
/** How long the lookups for a cleanup release may take: a held button is let go soon or not at all. */
const CLEANUP_LOOKUP_MS = 400;
/** How long a pointer move may go without Chrome's reply before the page is asked (see moveAnswered). */
const MOVE_REPLY_MS = 3000;
/** How long a pointer move may take to reach the document a press is for (see pointerReached). */
const REACH_WAIT_MS = 1000;
/** How long the clearing key waits for the page to draw a frame, which its handlers for the
 *  selection run with (see settleSelection). */
const SELECTION_WAIT_MS = 1000;
/** How long an editor that handles the clearing key itself may take to show the result. */
const CLEARED_WAIT_MS = 500;

/** `why`: what exactly failed, so that a report of it can be told from the other ways to get here. */
function unavailable(why?: string): OvertakeError {
  return new OvertakeError(ErrorCode.ELEMENT_NOT_ACTIONABLE, `Could not acknowledge input in the destination document${why ? ` (${why})` : ''}. The frame may be unavailable or changing.`);
}

/** The focus is not where the text of a typing step belongs; the step did not go out, or was
 *  turned away before the page got it. */
export function focusMoved(): OvertakeError {
  return new OvertakeError(ErrorCode.ELEMENT_NOT_ACTIONABLE, 'The page moved the focus off the target before the input went out.', { focusMoved: true });
}

export function pageReplaced(): OvertakeError {
  return new OvertakeError(ErrorCode.PAGE_NAVIGATED, 'Another document replaced the page, so input meant for the one before was not sent to it. Check the page before you go on.');
}

export class FrameInput {
  #tabId: number;
  #burstId: string;
  #debugger: FrameDebugger;
  #topFrameId: string | undefined;
  #owners = new Map<string, string>();
  #documents = new Map<string, string>();
  /** Every document of this step that may hold one of its permits, until clear() revokes them. */
  #armed = new Map<string, Armed>();
  /** The step's destination permit, renewed during a long synthetic gesture. */
  #pending: Armed | undefined;
  /** The press document's dragstart permit, when a held-button move leaves it. */
  #dragStart: Armed | undefined;
  /** The step being made ready or dispatched is a typing step, and what the last one led to. */
  #typing: TypingStep | undefined;
  typed: TypingEvidence | undefined;
  /** Whether the burst still owns the tab's input gate: a superseded burst asks nothing more. */
  #owns: () => boolean;
  /** The top document that holds this burst's pass. */
  #topDocument: string | undefined;
  /** The top document this burst began in. */
  #firstDocument: string | undefined;

  constructor(tabId: number, dbg: FrameDebugger, burstId: string, owns: () => boolean = () => true) {
    this.#tabId = tabId;
    this.#burstId = burstId;
    this.#debugger = dbg;
    this.#owns = owns;
  }

  /** Asked right before the step is dispatched, with the gate already open: false when a permit
   *  the step needs has less than DISPATCH_MARGIN_MS left. Input is never sent to a document that
   *  would no longer admit it: the caller closes the gate and makes the step ready again. */
  live(): boolean {
    return [this.#pending, this.#dragStart].every((p) => !p || p.until - Date.now() >= DISPATCH_MARGIN_MS);
  }

  assertLive(): void {
    if (!this.live()) {
      throw new OvertakeError(ErrorCode.ELEMENT_NOT_ACTIONABLE, 'Could not acknowledge input in the destination document in time: Chrome took too long to open its input gate, so this step was not sent. The browser or the computer may be very busy.');
    }
  }

  /** Before the clearing key: the engine selected the field's text, and the page's handlers for that
   *  (a 'select' handler that moves the focus, say) run with the next frame Chrome draws, not at
   *  once. Waits for one from here, with `check` (the step's control check) between the questions,
   *  so the wait ends when the person takes over and cannot be held up by the page. A page that
   *  draws none (hidden, or very slow) is not waited for any longer: the document that gets the key
   *  checks the focus once more. */
  async settleSelection(route: FrameRoute, check: () => void): Promise<void> {
    const end = Date.now() + SELECTION_WAIT_MS;
    while (Date.now() < end && await askFrame<boolean>(this.#tabId, route.target, { type: 'overtake:frame' }) !== true) check();
    check();
  }

  /** After the clearing key: whether the old text is gone, asked again for a moment. */
  async cleared(route: FrameRoute, check: () => void): Promise<boolean> {
    for (const end = Date.now() + CLEARED_WAIT_MS; ;) {
      if (await askFrame<boolean>(this.#tabId, route.target, { type: 'overtake:cleared', burstId: this.#burstId }) === true) return true;
      check();
      if (Date.now() >= end) return false;
      await new Promise((r) => setTimeout(r, 50));
    }
  }

  /** Revoke a permit a late request may have installed, now, before the step goes elsewhere. If
   *  the document does not confirm, the step fails before the gate opens (and the permit is still
   *  revoked, or waited out, with the others when the step ends). */
  async #revokeNow(armed: Armed): Promise<void> {
    const reply = await askFrame<string>(this.#tabId, armed.target, { type: 'overtake:permit', permit: null, burstId: this.#burstId });
    // A click report also confirms the revocation.
    if (reply !== 'ack' && reply !== 'click-lost' && reply !== 'click-unclear') throw unavailable('a parent document did not take back its permit');
    this.#armed.delete(targetKey(armed.target));
  }

  /**
   * Ask a frame to install a permit, and wait up to ACK_WAIT_MS for its answer, never past the
   * deadline nor past `limit`. A request not answered in time is sent again with a fresh
   * lifetime, after `check` (the step's control check, which throws when the agent may no longer
   * act). Each wait gets only the time left, so no answer is taken after the bound. Requests
   * reach a frame in order, so a late one installs its permit before the next replaces it.
   * Every document asked is remembered for clear() to revoke, unless all its answers say it
   * installed nothing (a child route, or 'unavailable'). Undefined when the frame answered
   * nothing, is gone, or never answered within the bound. Nothing is dispatched meanwhile: the
   * caller sends the step only after an answer.
   */
  async #askRoute<T>(target: Target, message: (until: number) => OverlayMessage, deadline: number | undefined, check: (() => void) | undefined,
    limit = Infinity, lifetime = PERMIT_MS): Promise<{ reply: T | undefined; armed: Armed }> {
    const end = Math.min(deadline ?? Infinity, limit, Date.now() + ACK_WAIT_MS);
    const key = targetKey(target);
    const armed = this.#armed.get(key) ?? { target, until: 0, late: false };
    this.#armed.set(key, armed);
    for (let first = true; ; first = false) {
      const left = end - Date.now();
      // Too late for any permit to outlive the dispatch, or another burst owns the gate now.
      if (left <= 0 || (deadline ?? Infinity) - Date.now() < DISPATCH_MARGIN_MS || !this.#owns()) return { reply: undefined, armed };
      if (!first) check?.();
      const until = Math.min(deadline ?? Infinity, Date.now() + lifetime);
      armed.until = Math.max(armed.until, until);
      const reply = await askFrameOnce<T>(this.#tabId, target, message(until), left);
      // The worker itself can stall, and then an answer wins the race after the bound, or after
      // the permit it acknowledges ran out. Such an answer counts as none.
      const now = Date.now();
      if (reply === 'late' || now > end || (reply === 'ack' && until - now < DISPATCH_MARGIN_MS)) {
        armed.late = true;
        continue;
      }
      // This request installed nothing, and no earlier one may have: nothing to revoke there.
      if (!armed.late && reply !== undefined && (reply === 'unavailable' || typeof reply === 'object')) this.#armed.delete(key);
      return { reply, armed };
    }
  }

  async #currentTop(): Promise<string | undefined> {
    const frame = await chrome.webNavigation.getFrame({ tabId: this.#tabId, frameId: 0 }).catch(() => null);
    return frame?.documentId;
  }

  /** Lowers the top document's blocker for this burst and remembers which document that was.
   *  `loaderId`: the document the sender aimed at (its CDP loader), if it said; fails when that is
   *  not the page any more. */
  async begin(paint: boolean, loaderId?: string): Promise<void> {
    await sendTopAcked(this.#tabId, { type: 'overtake:pass', pass: true, burstId: this.#burstId, paint });
    this.#firstDocument = this.#topDocument = await this.#currentTop();
    if (loaderId === undefined) return;
    const { frameTree } = await this.#lookup<{ frameTree: { frame: { id: string; loaderId: string } } }>(Date.now() + ACK_WAIT_MS, 'top document', 'Page.getFrameTree');
    this.#topFrameId = frameTree.frame.id;
    if (frameTree.frame.loaderId !== loaderId) throw pageReplaced();
  }

  /** Asked right before a step that may act goes out: fails when the page is not the document the
   *  burst began in. */
  async sameDocument(): Promise<void> {
    const current = this.#firstDocument && await this.#currentTop();
    if (current && current !== this.#firstDocument) throw pageReplaced();
  }

  /**
   * The page's own handler may replace the top document mid-burst (Enter that submits, a
   * mousedown that navigates). The new document has not seen this burst's pass, so it refuses
   * permits. Pass it once and say so; the caller retries. Its blocker keeps human input out:
   * the pass only lets the document consult the permits this burst installs.
   */
  async #rearmTop(): Promise<boolean> {
    if (!this.#topDocument || !this.#owns()) return false;
    const current = await this.#currentTop();
    if (!current || current === this.#topDocument) return false;
    this.#topDocument = current;
    return await sendTopAcked(this.#tabId, { type: 'overtake:pass', pass: true, burstId: this.#burstId });
  }

  /** One of the reads that find the way into a child frame. They change nothing in the page, and
   *  Chrome can stall for over a second here as anywhere (see ACK_WAIT_MS), so each may take until
   *  `end`, which all lookups for one frame share. `what` names the read in the error. */
  async #lookup<T = unknown>(end: number, what: string, method: string, params: Record<string, unknown> = {}, sessionId?: string): Promise<T> {
    const result = await withFrameTimeout(this.#debugger.send<T>(this.#tabId, method, params, sessionId), Math.max(0, end - Date.now()));
    if (result === undefined) throw unavailable(`Chrome did not tell the ${what} in time`);
    return result;
  }

  async #context(end: number, frameId: string, parentSession?: string): Promise<OverlayContext>;
  async #context(end: number, frameId: string, parentSession: string | undefined, maybe: true | undefined): Promise<OverlayContext | undefined>;
  async #context(end: number, frameId: string, parentSession?: string, maybe?: true): Promise<OverlayContext | undefined> {
    const session = () => this.#debugger.childSessions(this.#tabId).find((c) => c.type === 'iframe' && c.targetId === frameId)?.sessionId ?? parentSession;
    const find = () => {
      const sessionId = session();
      return this.#debugger.overlayContexts(this.#tabId).findLast((c) => c.frameId === frameId && c.sessionId === sessionId);
    };
    const known = find();
    if (known) return known;
    const enabled = await withFrameTimeout(this.#debugger.send(this.#tabId, 'Runtime.enable', {}, session()).then(() => true), Math.max(0, end - Date.now()));
    const discovered = find();
    if (!discovered && enabled && maybe) return undefined;
    if (!discovered) throw unavailable(enabled ? 'its extension context was not found' : 'Chrome did not tell the extension contexts in time');
    return discovered;
  }

  /** The document in a frame element. Undefined when `maybe` (see childAt) and it holds none that
   *  this extension runs in. */
  async #child(end: number, ownerKey: string, parent?: OverlayContext, maybe?: true): Promise<OverlayContext | undefined> {
    if (!parent) {
      if (!this.#topFrameId) {
        const { frameTree } = await this.#lookup<{ frameTree: { frame: { id: string } } }>(end, 'top frame', 'Page.getFrameTree');
        this.#topFrameId = frameTree.frame.id;
      }
      parent = await this.#context(end, this.#topFrameId);
    }
    const cacheKey = `${parent.uniqueId}:${ownerKey}`;
    let frameId = this.#owners.get(cacheKey);
    if (!frameId) {
      const { result } = await this.#lookup<{ result: { objectId?: string } }>(end, 'frame owner', 'Runtime.evaluate', {
        uniqueContextId: parent.uniqueId, expression: `globalThis.__overtakeInputFrameOwner(${JSON.stringify(ownerKey)})`,
      }, parent.sessionId);
      if (!result.objectId) throw unavailable('its frame element is gone');
      try {
        const { node } = await this.#lookup<{ node: { frameId?: string } }>(end, 'frame ID', 'DOM.describeNode', { objectId: result.objectId }, parent.sessionId);
        frameId = node.frameId;
        if (!frameId && maybe) return undefined;
        if (!frameId) throw unavailable('its frame element holds no frame');
        this.#owners.set(cacheKey, frameId);
      } finally {
        void this.#debugger.send(this.#tabId, 'Runtime.releaseObject', { objectId: result.objectId }, parent.sessionId).catch(() => {});
      }
    }
    return this.#context(end, frameId, parent.sessionId, maybe);
  }

  async #target(end: number, context: OverlayContext): Promise<Target> {
    // Chrome attaches its document ID to the content script's own message. Cache only
    // for this execution context, so a navigation gets a fresh document target.
    let documentId = this.#documents.get(context.uniqueId);
    if (!documentId) {
      const { result } = await this.#lookup<{ result: { value?: string } }>(end, 'document ID', 'Runtime.evaluate', {
        uniqueContextId: context.uniqueId, expression: "chrome.runtime.sendMessage({ type: 'overtake:document-id' })",
        awaitPromise: true, returnByValue: true,
      }, context.sessionId);
      documentId = result.value;
      if (!documentId) throw unavailable('it has no document ID');
      this.#documents.set(context.uniqueId, documentId);
    }
    return { documentId };
  }

  async mouseCapture(route: FrameRoute, pointerType: PointerKind): Promise<FrameRoute | undefined> {
    return await askFrame<boolean>(this.#tabId, route.target, { type: 'overtake:mouse-capture', pointerType }) === true ? route : undefined;
  }

  /**
   * Waits for Chrome's `reply` to a pointer move with no button held, when more of the burst
   * follows. Chrome never replies when the frame it sent the move to went away, or moved to another
   * process, before that frame answered; later input works. So when the reply takes long, ask the
   * destination document whether the element the move was aimed at is still under the pointer.
   * While it does not answer, it is busy and the reply may still come. When it says yes, the reply
   * is taken for lost, and the burst goes on: the move is not sent again, and nothing depends on
   * it. When the element or the whole document is not there any more (a PDF viewer or a
   * picture in an <embed> or <object> has no route of its own: its parent document is the destination), the press could hit something
   * else: the burst fails, unless the move only passed over it on the way to another element of the
   * top document that is still there (see `ahead` in arm). `check` is the step's control check: a
   * takeover is told as such.
   */
  async moveAnswered(route: FrameRoute, reply: Promise<unknown>, deadline: number, check?: () => void): Promise<void> {
    const got: { answered: boolean; error?: unknown } = { answered: false };
    const settled = reply.then(() => { got.answered = true; }, (error: unknown) => { got.answered = true; got.error = error; });
    // Once the time is up or another burst has the gate, the caller's own check ends the burst.
    while (!got.answered && this.#owns() && Date.now() < deadline) {
      await withFrameTimeout(settled, Math.min(MOVE_REPLY_MS, deadline - Date.now()));
      if (got.answered) break;
      const same = await askFrameOnce<boolean>(this.#tabId, route.target, { type: 'overtake:same-target', burstId: this.#burstId });
      if (got.answered) break;
      check?.();
      if (same === true) return;
      if (same === 'late') continue;
      const passed = await askFrameOnce<boolean>(this.#tabId, TOP, { type: 'overtake:same-ahead', burstId: this.#burstId });
      if (got.answered) break;
      check?.();
      if (passed === true) return;
      if (passed === 'late') continue;
      if (same === false) throw unavailable('what was under the pointer changed while it moved there');
      throw unavailable('it was replaced while the pointer moved over it');
    }
    if (got.error) throw got.error;
  }

  /**
   * Before a press into a child frame, with the gate open: waits until the pointer move that went
   * out just before it (at `since`) has come to the document the press is for. Chrome finds the
   * frame for mouse input by what it last drew. For a frame that has just loaded, appeared or moved
   * that is still the page around it: the press would go there and be lost, while Chrome says it was
   * dispatched. `again` sends the move once more. Fails when only other documents get the moves. When
   * none does, a browser dialog may cover the tab: the press goes out and is judged as ever (see
   * clear).
   */
  async pointerReached(route: FrameRoute, since: number, deadline: number, again: () => Promise<unknown>, check: () => void): Promise<void> {
    if (!route.owners.length) return;
    const end = Math.min(Date.now() + REACH_WAIT_MS, deadline);
    const ask = (anywhere?: true) => askFrameOnce<boolean>(this.#tabId, route.target, { type: 'overtake:pointer-here', burstId: this.#burstId, since, ...(anywhere ? { anywhere } : {}) });
    for (;;) {
      const here = await ask();
      check();
      // Without an answer the document is busy or gone, which shows in what follows.
      if (here !== false) return;
      if (Date.now() >= end || !this.#owns()) break;
      await withFrameTimeout(again(), Math.max(0, end - Date.now()));
      check();
    }
    if (await ask(true) === false && await anyFrameSawMove(this.#tabId, this.#burstId, since)) throw unavailable('the pointer does not reach it');
    check();
  }

  /** Wait until the destination saw input that its permit admitted since `since`, or painted
   *  twice when no time is given. The frame answers within the frame timeout either way. */
  async afterPaint(route: FrameRoute, since?: number): Promise<void> {
    await askFrame(this.#tabId, route.target, { type: 'overtake:paint', since });
  }

  /** After a wheel step: wait until the destination admitted the wheel (sent since `since`), then
   *  until the top document painted. Chrome can answer Input.dispatchMouseEvent for a wheel before
   *  the wheel reached the page (on the acknowledgment of the previous wheel's end). It scrolls
   *  only when the page has handled the wheel, and drops that scroll when it ignores input again by
   *  then. And the next step's route, found by hit-testing its point, must see the page where this
   *  wheel scrolled it: the wheel would otherwise land in a document the permit is not in, which
   *  cancels it. Bounded: a wheel Chrome merged with the one before never arrives on its own. */
  async afterWheel(route: FrameRoute, since: number, deadline: number): Promise<void> {
    const end = Math.min(Date.now() + WHEEL_WAIT_MS, deadline - DISPATCH_MARGIN_MS);
    const ask = (target: Target, msg: OverlayMessage) => {
      const left = end - Date.now();
      return left > 0 ? withFrameTimeout(chrome.tabs.sendMessage(this.#tabId, msg, target).catch(() => undefined), left) : undefined;
    };
    await ask(route.target, { type: 'overtake:paint', since, timeoutMs: Math.max(0, end - Date.now()) });
    await ask(TOP, { type: 'overtake:paint' });
  }

  /** Dragstart fires in the press document, even when the triggering move leaves it. */
  async armDragStart(source: FrameRoute, destination: FrameRoute, deadline: number, check?: () => void): Promise<void> {
    const sameDocument = 'documentId' in source.target
      ? 'documentId' in destination.target && source.target.documentId === destination.target.documentId
      : 'frameId' in destination.target && source.target.frameId === destination.target.frameId;
    if (sameDocument) return; // The move permit already admits dragstart here.
    // The destination's permit is already running: an answer that comes after it expired would
    // send the move to a document that no longer admits it. Fail before dispatch instead.
    const destinationUntil = this.#armed.get(targetKey(destination.target))?.until ?? deadline;
    const { reply, armed } = await this.#askRoute(source.target, (until) => ({
      type: 'overtake:route-input', location: { focus: true }, captured: true, permit: { types: ['dragstart'] }, burstId: this.#burstId, until,
    }), deadline, check, destinationUntil - DISPATCH_MARGIN_MS);
    if (reply !== 'ack') throw unavailable('the document of the press did not answer for the drag');
    this.#dragStart = armed;
  }

  /** Each ancestor only hit-tests. The final document installs and acknowledges the permit.
   *  `ahead`: for a move in the top page, the point the rest of the action is for (see moveAnswered). */
  async arm(location: InputLocation, permit: Permit, options: { sessionId?: string; captured?: FrameRoute; ahead?: Point; deadline?: number; check?: () => void; typing?: TypingStep } = {}): Promise<FrameRoute> {
    const { sessionId, captured, ahead, deadline, check, typing } = options;
    this.#typing = typing;
    this.typed = undefined;
    const owners: string[] = [];
    let dispatch: FrameRoute['dispatch'];
    let context: OverlayContext | undefined;
    const lookupEnd = () => Math.min((deadline ?? Infinity) - DISPATCH_MARGIN_MS, Date.now() + (permit.cleanup ? CLEANUP_LOOKUP_MS : ACK_WAIT_MS));
    let end = lookupEnd();
    if (sessionId) {
      const child = this.#debugger.childSessions(this.#tabId).find((c) => c.sessionId === sessionId && c.type === 'iframe');
      if (!child) throw unavailable('its frame session is gone');
      context = await this.#context(end, child.targetId, sessionId);
    }
    let rearmed = false;
    let leaf = false;
    for (let depth = 0; depth < 32; depth++) {
      const target = context ? await this.#target(end, context) : TOP;
      // The person may have taken over during the lookups: no permit is asked for then.
      if (context) check?.();
      // CDP hit-tests target widgets before Blink applies pointer capture. A release
      // outside an OOPIF needs its own session to reach the captured document.
      if (captured && context?.sessionId && context.sessionId !== sessionId &&
          context.sessionId !== dispatch?.sessionId && 'points' in location) {
        dispatch = { sessionId: context.sessionId, point: location.points[0] };
      }
      if (captured && depth === captured.owners.length && 'documentId' in captured.target &&
          (!('documentId' in target) || target.documentId !== captured.target.documentId)) throw unavailable('the document of the press was replaced');
      const { reply, armed } = await this.#askRoute<RouteReply>(target, (until) => ({
        type: 'overtake:route-input', location, root: depth === 0, permit, burstId: this.#burstId, until,
        ...(captured ? { captured: captured.owners[depth] ?? true } : {}),
        ...(leaf ? { leaf: true as const } : {}),
        ...(ahead && target === TOP ? { ahead } : {}),
        ...(typing ? { typing } : {}),
      }), deadline, check, Infinity, permit.cleanup ? CLEANUP_PERMIT_MS : PERMIT_MS);
      if (reply === 'ack') {
        this.#pending = armed;
        return { target, owners, dispatch };
      }
      if (reply === 'focus-moved') throw focusMoved();
      if (!reply || reply === 'unavailable') {
        if (depth === 0 && !context && !rearmed && await this.#rearmTop()) {
          rearmed = true;
          leaf = false;
          depth--;
          continue;
        }
        throw unavailable(reply ? 'it refused the step' : armed.late ? 'no answer in time' : 'no answer');
      }
      // A late request may have installed a permit here before this one routed on: revoke it now,
      // while native input is still ignored, not only when the step ends.
      if (armed.late) await this.#revokeNow(armed);
      end = lookupEnd();
      const child = await this.#child(end, reply.ownerKey, context, reply.maybe);
      if (!child) {
        // The press went to a document in there, and it is gone.
        if (captured) throw unavailable('the document of the press was replaced');
        leaf = true;
        depth--;
        continue;
      }
      owners.push(reply.ownerKey);
      context = child;
      location = reply.location;
    }
    throw unavailable('too many nested frames');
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

  /** Revokes this step's permits in every document that may hold one. After a release, the
   *  document also says when a human button event got between the agent's press and release and
   *  the page saw no click: 'lost' when both hit the same element, 'unclear' when they did not;
   *  'unknown' when a document that is still live did not answer. `expect`: the step was
   *  dispatched and must have produced an event in its destination (see mustReachPage). The
   *  destination says 'blocked' when no input reached it during its permit; the step is then
   *  'blocked' only when no document of the tab saw any input since `since` either, which is
   *  how Chrome holding back all input to the tab looks (a browser dialog over it). Input that
   *  went to another document than the one armed (the page moved an iframe under the point, say)
   *  is not that. */
  async clear(expect?: { since: number }): Promise<ClickOutcome> {
    const armed = [...this.#armed.values()];
    const destination = this.#pending;
    this.#armed.clear();
    this.#pending = undefined;
    this.#dragStart = undefined;
    const typing = this.#typing;
    this.#typing = undefined;
    const outcomes = await Promise.all(armed.map((p) => this.#clear(p, !!expect && p === destination, !!typing && p === destination)));
    if (outcomes.includes('blocked') && expect && await anyFrameSawInput(this.#tabId, expect.since)) {
      outcomes.splice(outcomes.indexOf('blocked'), 1, undefined);
    }
    for (const o of ['blocked', 'unclear', 'lost', 'unknown'] as const) if (outcomes.includes(o)) return o;
    return undefined;
  }

  async #clear(pending: Armed, expect: boolean, typing: boolean): Promise<ClickOutcome> {
    const answer = await askFrame<string | { reply: string; typing?: TypingEvidence }>(this.#tabId, pending.target,
      { type: 'overtake:permit', permit: null, burstId: this.#burstId, ...(expect ? { expect } : {}), ...(typing ? { typing } : {}) });
    const reply = typeof answer === 'object' ? answer?.reply : answer;
    if (typeof answer === 'object') this.typed = answer?.typing;
    if (reply === 'blocked') return 'blocked';
    if (reply === 'click-lost') return 'lost';
    if (reply === 'click-unclear') return 'unclear';
    if (reply === 'ack') return undefined;
    const doc = 'documentId' in pending.target
      ? await chrome.webNavigation.getFrame({ tabId: this.#tabId, documentId: pending.target.documentId }).catch(() => undefined) : undefined;
    if (doc === null || (doc && doc.documentLifecycle !== 'active')) return undefined;
    // The top frame is addressed by frame id: a new document there means the old one is gone.
    const replaced = 'frameId' in pending.target && this.#topDocument !== undefined && (await this.#currentTop()) !== this.#topDocument;
    // Keep Chrome's gate closed until a permit we could not revoke expires.
    const remaining = pending.until - Date.now();
    if (remaining > 0) await new Promise((resolve) => setTimeout(resolve, remaining));
    return replaced ? undefined : 'unknown';
  }
}

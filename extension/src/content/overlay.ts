// Overtake in-page overlay. Runs in every frame at document_start.
//
// Top frame: closed Shadow DOM in the top layer (popover) with
//   - red glowing frame around the controlled page
//   - agent cursor + click ripples, positioned from real CDP input coordinates
//   - floating dock: status + Take over / Pause / Resume / Stop / Give back
//   - an input blocker (hit-test layer) while the agent is in control
// Every frame: capture-phase listeners that cancel trusted human input while the
// shield is up. During an agent burst the service worker sets `pass`, the host
// becomes `inert` (excluded from hit-testing) so CDP clicks reach the page; Chrome
// covers the gaps between steps with Input.setIgnoreInputEvents.
//
// Fail-open: if the extension disappears or stops answering, the shield removes itself.

interface OverlayState {
  shield: boolean;
  control: string;
  spaceId: number | null;
  spaceName: string;
  ownerName: string | null;
  ownerConnected: boolean;
  statusText: string;
  actionRequired: string | null;
  userReason: string | null;
  inSpace: boolean;
  error: string | null;
  suppressForeignFrames: boolean;
  recording?: 'live' | 'clean' | null;
  remote?: boolean;
  cursor?: { x: number; y: number };
}

import { childAt, innerTargetAt, installFrameOwnerLookup, nearPath, pressLands, targetAt } from './frame-input.ts';
import type { OverlayMessage, Permit, PointerKind } from '../background/overlay-link.ts';
import { EMBEDDED, TypingGuard } from './typing-guard.ts';
import { AgentField } from './agent-field.ts';
import { agentIdentity, AGENT_LOGO } from '../ui/identity.ts';

(() => {
  const w = window as unknown as { __overtakeOverlay?: boolean; __overtakeLate?: boolean };
  if (w.__overtakeOverlay) return;
  w.__overtakeOverlay = true;
  // Run into a document that was already loaded (after an extension reload or update, see
  // reinjectOverlay in the worker, which marks it first), not at document_start before any page
  // script. The page's own capture listeners on window may then come first and stop an event
  // (stopImmediatePropagation), so input can reach the page without this document seeing it:
  // what it saw is then checked against Chrome's own count (see 'missed').
  const injected = !!w.__overtakeLate;
  // A document that the page rewrote is late too (see restore).
  let late = injected;
  installFrameOwnerLookup();

  const isTop = window === window.top;
  let state: OverlayState | null = null;
  let pass = false;
  let passBurst: string | undefined;
  let hidden = false;
  let busy = false;
  let alive = true;

  // ---------------------------------------------------------------------------
  // Input blocking (all frames)

  const BLOCKED = [
    'pointerdown', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu',
    'touchstart', 'touchend', 'touchmove', 'keydown', 'keyup', 'keypress', 'wheel', 'dragstart', 'drop', 'beforeinput', 'paste', 'cut',
  ];
  let host: HTMLElement | null = null;

  // Every document filters trusted input against its own current step.
  // `aimed`: the element at the step's point when the permit came (see 'overtake:same-target').
  let permit: (Permit & { until: number; burstId: string; aimed?: Element | null }) | null = null;
  // What was at the point the rest of the action is for when a move was routed, unless the move was
  // at that element itself (see 'overtake:same-ahead').
  let ahead: { point: { x: number; y: number }; element: Element; burstId: string } | null = null;
  // Trusted input reaching this document, whether it was let through or not: tells a press or
  // key that reached the tab from one Chrome held back (see 'overtake:permit').
  // `reachedDuring`: the permit current when input last arrived; `reachedAt`: when.
  let reachedDuring: object | null = null;
  let reachedAt = 0;
  // When the last mouse press that came with the shield down was made. One from before the shield
  // went down can still be the agent's, handled late.
  let ownPressAt = 0;
  // Native drag events reach the page even while Chrome ignores input: they prove nothing.
  const DRAG_EVENTS = ['dragstart', 'drop'];
  const capturedPointers = new Set<PointerKind>();

  const onMouseCapture = (event: PointerEvent) => {
    if (!event.isTrusted || (event.pointerType !== 'mouse' && event.pointerType !== 'pen')) return;
    if (event.type === 'gotpointercapture') capturedPointers.add(event.pointerType);
    else capturedPointers.delete(event.pointerType);
  };

  function matchesPoint(e: Event, scope: Permit): boolean {
    // Native drops still carry top-level coordinates. Every ordinary permit uses local points.
    const { points, paths } = scope;
    if (points && (isTop || e.type !== 'drop')) {
      const followsPath = paths && (e.type === 'touchmove' || e.type === 'touchend' || e.type === 'pointerup');
      const near = (x: number, y: number) => followsPath ? paths.some((path) => nearPath(x, y, path))
        : points.some((p) => Math.abs(x - p.x) <= 2 && Math.abs(y - p.y) <= 2);
      if (e instanceof TouchEvent && !Array.from(e.changedTouches).every((t) => near(t.clientX, t.clientY))) return false;
      if ('clientX' in e && !near((e as MouseEvent).clientX, (e as MouseEvent).clientY)) return false;
    }
    return true;
  }

  function permitted(e: Event): boolean {
    if (!permit || Date.now() > permit.until) return false;
    if (permit.loose?.includes(e.type)) return true;
    // Enter or Space on a button, link or checkbox, and Enter in a form field (implicit
    // submission), make Chrome fire a click of its own: trusted, with no pointer (detail 0).
    // Blocking it would leave a key that the page saw but that did nothing.
    if (e.type === 'click' && (permit.key === 'Enter' || permit.key === ' ') && (e as MouseEvent).detail === 0) return true;
    if (!permit.types.includes(e.type)) return false;
    if (permit.touch && e instanceof PointerEvent && e.pointerType !== 'touch') return false;
    if (permit.touch && e instanceof MouseEvent && !(e instanceof PointerEvent)) {
      const source = (e as MouseEvent & { sourceCapabilities?: { firesTouchEvents: boolean } }).sourceCapabilities;
      if (!source?.firesTouchEvents) return false;
    }
    if (!matchesPoint(e, permit)) return false;
    if (permit.wheel && e instanceof WheelEvent && (Math.sign(e.deltaX) !== permit.wheel.x || Math.sign(e.deltaY) !== permit.wheel.y)) return false;
    if (permit.key !== undefined && e instanceof KeyboardEvent && e.key !== permit.key && e.key.toLowerCase() !== permit.key.toLowerCase()) return false;
    if (e.type === 'drop') {
      // Native drag events reach the page even while Chrome ignores input: a drop passes
      // only when it carries the agent's own drag data.
      const dt = (e as DragEvent).dataTransfer;
      if (!permit.drop || !dt) return false;
      for (const item of permit.drop) {
        if (!dt.types.includes(item.mimeType)) return false;
        if (item.data !== undefined && dt.getData(item.mimeType) !== item.data) return false;
      }
      permit = { ...permit, types: permit.types.filter((t) => t !== 'drop'), drop: undefined }; // one drop per permit
    }
    // In place: the permit stays the same one for what it tells about input that reached here.
    if (permit.once) permit.types = permit.types.filter((t) => t !== e.type);
    return true;
  }

  // Cancelling a mouse pointerdown has no default action to stop: it only makes Chrome hold back
  // every mouse event until the pointer moves with no button down, whoever sends them. A blocked
  // press of the human would then take the mousedown out of the agent's next press. The
  // mousedown that follows is cancelled instead, which is what keeps focus where it is.
  function cancel(e: Event) {
    if (e.type === 'pointerdown' && (e as PointerEvent).pointerType !== 'touch') return;
    e.preventDefault();
  }

  // Chrome makes a click out of the last press and the release after it, whoever sent them. While
  // a step is dispatched the human's button events get as far as this listener, so one between
  // the agent's press and release ends the agent's click, although both were let through. Follow
  // the agent's left button from press to click, to tell the worker what the page saw.
  // `burst`: the burst whose permit admitted the release; only its revocation reads the outcome.
  // A page may cancel the agent's pointerdown, which makes Chrome drop the compatibility mousedown
  // and mouseup of that press. The press is therefore followed through the pointer events too (mouse
  // and pen, left button); the mouse events of the same press add nothing to it: `pointer` marks a
  // press begun by its pointerdown, `mouse` one begun by its mousedown.
  let agentPress: { down: EventTarget; up?: EventTarget; downIn: EventTarget; upIn?: EventTarget; burst?: string; disturbed: boolean; clicked: boolean; pointer?: boolean; mouse?: boolean } | null = null;

  /** The element a press or release hit, going into shadow roots, closed ones too, as far as the
   *  element at the event's point surely is below the event's own target. Only the outcome uses it
   *  (same host, different elements inside: not sure the page lost the click); what Chrome pairs
   *  stays on the event's target, which a page cannot move by changing what is inside a host. */
  function innerTarget(e: Event, target: EventTarget): EventTarget {
    if (!(target instanceof Element) || !(e instanceof MouseEvent)) return target;
    // Recording the press never depends on the lookup: if it fails, the event's own target stands.
    try {
      return innerTargetAt(target, { x: e.clientX, y: e.clientY });
    } catch {
      return target;
    }
  }

  function followClick(e: Event, admitted: boolean) {
    if (!agentPress && e.type !== 'mousedown' && e.type !== 'pointerdown') return;
    if (e.type === 'dragstart') {
      // The press became a native drag: its release is not a click any more.
      if (admitted) agentPress = null;
      return;
    }
    if (e.type === 'click') {
      // Any click the page saw after the agent's release counts, wherever it went.
      // Not one on the host of a press and release that ended on different elements inside it,
      // after a human button event: Chrome may have made it of the human's press and the agent's
      // release (their common ancestor in there), and it is not known to be the agent's.
      if (admitted && agentPress?.up && !(agentPress.disturbed && agentPress.down === agentPress.up && agentPress.downIn !== agentPress.upIn)) agentPress.clicked = true;
      return;
    }
    const pointerEvent = e.type === 'pointerdown' || e.type === 'pointerup';
    if (!pointerEvent && e.type !== 'mousedown' && e.type !== 'mouseup') return;
    if ((e as MouseEvent).button !== 0) return;
    // A touch press is followed by its compatibility mouse events only.
    if (pointerEvent && (e as PointerEvent).pointerType !== 'mouse' && (e as PointerEvent).pointerType !== 'pen') return;
    const target = e.composedPath()[0];
    // Looked up only for a press or release that is recorded: blocking human input never waits on it.
    const inner = () => innerTarget(e, target);
    if (!admitted) {
      if (agentPress && !agentPress.up && !agentPress.disturbed) {
        agentPress.disturbed = true;
        // Told at once: if this document later cannot answer for the click, the worker knows
        // the human was in the way, and that the click is in doubt.
        void chrome.runtime.sendMessage({ type: 'overtake:click-disturbed' }).catch(() => {});
      }
    } else if (e.type === 'pointerdown') agentPress = { down: target, downIn: inner(), disturbed: false, clicked: false, pointer: true };
    else if (e.type === 'mousedown') {
      if (agentPress?.pointer && !agentPress.mouse && !agentPress.up) agentPress.mouse = true; // the same press
      else agentPress = { down: target, downIn: inner(), disturbed: false, clicked: false, mouse: true };
    } else if (agentPress && !agentPress.up) {
      agentPress.up = target;
      agentPress.upIn = inner();
      agentPress.burst = permit?.burstId;
    }
  }

  /** Once a human button event got between the agent's press and release, Chrome may make a click
   *  of the human's press and the agent's release, on whatever element contains both: it is
   *  nobody's, and the page does not get it, nor the dblclick that may come with it. Only such a
   *  mouse activation, before the agent's own click: a keyboard click (detail 0) and the click a
   *  label passes on to its control after the agent's click are the page's own. */
  function strayClick(e: Event): boolean {
    if (e.type !== 'click' && e.type !== 'dblclick') return false;
    if ((e as MouseEvent).detail === 0 || !agentPress?.disturbed || agentPress.clicked) return false;
    return e.composedPath()[0] !== agentPress.down;
  }

  /** What the page saw of the agent's click, asked when the worker revokes the step's permit:
   *  - 'lost': a human button event got between the agent's press and release, both hit the same
   *    element, and the page saw no click at all after the release.
   *  - 'unclear': the same, but the press and release hit different elements, so whether the page
   *    would have had a click is not known.
   *  - undefined: no agent release yet, a click was seen, or nothing interfered.
   *  Once the release was answered for, the press is over. */
  function clickOutcome(burstId: string): 'lost' | 'unclear' | undefined {
    // Another burst's revocation (a superseded one, say) leaves this press to its own.
    if (!agentPress?.up || agentPress.burst !== burstId) return undefined;
    const p = agentPress;
    agentPress = null;
    return !p.disturbed || p.clicked ? undefined : p.down === p.up && p.downIn === p.upIn ? 'lost' : 'unclear';
  }

  // How many presses, keys and texts came to this document. Chrome counts them whatever a listener
  // stops, so a late document knows too whether the step's input came.
  const COUNTED = ['pointerdown', 'mousedown', 'touchstart', 'keydown', 'beforeinput', 'input'];
  const counted = () => COUNTED.reduce((n, t) => n + (performance.eventCounts.get(t) ?? 0), 0);
  let countedBefore = 0; // when the current permit came
  const missed = () => late && counted() !== countedBefore;
  const typing = new TypingGuard(() => targetAt(), missed);

  const ACTIVATION = ['click', 'dblclick', 'auxclick', 'contextmenu'];
  // When this document last let a permitted event through, for steps that must see it arrive.
  let permittedAt = 0;
  const permittedWaiters = new Set<() => void>();

  // The last pointer move that came to this document. Moves are never blocked: one shows that Chrome
  // routes the pointer here (see 'overtake:pointer-here').
  let moved: { event: PointerEvent; at: number } | null = null;
  const moveWaiters = new Set<() => void>();
  const onMove = (event: PointerEvent) => {
    if (!alive || !event.isTrusted) return;
    moved = { event, at: Date.now() };
    for (const wake of moveWaiters) wake();
  };

  function onInput(e: Event) {
    if (!alive || !e.isTrusted) return;
    if (!DRAG_EVENTS.includes(e.type)) {
      reachedDuring = permit;
      reachedAt = Date.now();
      if (!state?.shield && (e.type === 'mousedown' || (e.type === 'pointerdown' && (e as PointerEvent).pointerType !== 'touch'))) ownPressAt = reachedAt - (performance.now() - e.timeStamp);
    }
    if (host && e.composedPath().includes(host)) {
      // The dock stays usable. A press on the shield between two of the agent's steps still
      // counts: Chrome pairs it with the agent's next release like any other.
      if (state?.shield) followClick(e, false);
      return;
    }
    // Only the top document has a hit-test blocker to lower. A native drop can reach a
    // frame created mid-burst and has its own one-use permit.
    let cleanup = permit?.cleanup && Date.now() <= permit.until ? permit : null;
    if (cleanup && !state?.shield && (e.type === 'pointerdown' || e.type === 'mousedown')) {
      // A cleanup permit only releases a press that is already down. With the shield down, a
      // new press is the person's own, so the interrupted one is over: never eat the click it
      // leads to. While the shield is up the press is blocked anyway, and the agent's release
      // still needs the permit.
      permit = null;
      cleanup = null;
    }
    const abortedClick = !!cleanup && ACTIVATION.includes(e.type) && matchesPoint(e, cleanup);
    if (cleanup && (abortedClick || (e.type === 'mouseup' && matchesPoint(e, cleanup)))) {
      // A cleanup permit releases one interrupted press. Once its release went through (and the
      // click it would cause is aborted), it ends, so a human click at that spot is never eaten,
      // even when the background could not revoke it.
      setTimeout(() => { if (permit === cleanup) permit = null; }, abortedClick ? 0 : 100);
    }
    if (!abortedClick && !state?.shield) return;
    // Last: a key or a text of browser_type is turned away here when the page moved the focus.
    if (!abortedClick && (!isTop || pass || e.type === 'drop') && permitted(e) && !strayClick(e) && typing.admit(e)) {
      followClick(e, true);
      permittedAt = Date.now();
      for (const wake of permittedWaiters) wake();
      return;
    }
    followClick(e, false);
    cancel(e);
    e.stopImmediatePropagation();
  }
  // What the text of the agent's step led to: evidence only, nothing is blocked here.
  const onTextResult = (e: Event) => {
    if (!alive || !e.isTrusted || !permit) return;
    if (e.type === 'input') typing.landed(e);
    else typing.admit(e);
  };

  // document.open() keeps the document and this script, but erases every listener on the window and
  // on all nodes, this script's and the dock's included. A handler property set here goes with them,
  // and the page cannot see it: each script world has its own.
  const mark = () => {};
  function listen() {
    window.oninvalid = mark;
    for (const t of BLOCKED) window.addEventListener(t, onInput, { capture: true, passive: false });
    for (const t of ['input', 'textInput']) window.addEventListener(t, onTextResult, true);
    window.addEventListener('pointermove', onMove, { capture: true, passive: true });
    window.addEventListener('gotpointercapture', onMouseCapture, true);
    window.addEventListener('lostpointercapture', onMouseCapture, true);
    if (!isTop) return;
    document.addEventListener('DOMContentLoaded', redraw);
    // New top-layer content (modal dialogs, fullscreen) would cover the dock: raise again.
    document.addEventListener('fullscreenchange', raise, true);
    document.addEventListener('toggle', onToggle, true);
    window.addEventListener('resize', onResize);
  }
  listen();

  /** Puts the listeners back once the page rewrote the document. The script that did so may have
   *  added its own first, so the document counts as late from then on. */
  function restore() {
    if (!alive || window.oninvalid === mark) return;
    late = true;
    listen();
    bindUi();
  }
  // Runs as soon as the script that rewrote the document is done, before any input or timer. An
  // observer is no listener: it stays.
  new MutationObserver(() => {
    restore();
    if (isTop) redraw();
  }).observe(document, { childList: true });

  // ---------------------------------------------------------------------------
  // Top-frame UI
  //
  // Layers (all inside one closed shadow root in the top layer):
  //   .edge     atmospheric edge light            pointer-events: none
  //   .blocker  input shield (hit-test layer)      the ONLY layer that blocks input
  //   canvas    agent field: dot grid, glow        pointer-events: none
  //   .cursor   arrow + action label               pointer-events: none
  //   .dock     floating control dock              interactive
  // Visuals never take part in input gating; the gate is the blocker + listeners above.

  let root: ShadowRoot | null = null;
  const el: Record<string, HTMLElement> = {};
  let field: AgentField | null = null;
  let lastControl = '';

  const CSS = `
  :host { all: initial; }
  * { box-sizing: border-box; font-family: -apple-system, BlinkMacSystemFont, "SF Pro Text", "Inter", system-ui, sans-serif; -webkit-font-smoothing: antialiased; }
  /* The host already covers 100vw × 100vh. A second fixed layer would use the
     page's scrollbar-gutter-adjusted viewport and leave an unpainted edge. */
  .wrap { position: absolute; inset: 0; pointer-events: none; --red: 255 61 79; --red-text: 255 128 140; --amber: 245 179 66; --tone: var(--red);
    --ease-out: cubic-bezier(0.22, 1, 0.36, 1); --ease-io: cubic-bezier(0.65, 0, 0.35, 1); --fast: 120ms; --base: 180ms; --slow: 280ms; }
  .wrap.paused { --tone: var(--amber); }

  /* Edge light: a faint static base and hairline. The moving halo is drawn by the field shader. */
  .edge { position: absolute; inset: 0; opacity: 0; transition: opacity 420ms var(--ease-out); pointer-events: none;
    background:
      linear-gradient(to top, rgb(var(--tone) / .1), rgb(var(--tone) / 0) 90px),
      linear-gradient(to right, rgb(var(--tone) / .08), rgb(var(--tone) / 0) 60px),
      linear-gradient(to left, rgb(var(--tone) / .08), rgb(var(--tone) / 0) 60px),
      linear-gradient(to bottom, rgb(var(--tone) / .06), rgb(var(--tone) / 0) 40px);
    box-shadow: inset 0 0 0 1px rgb(var(--tone) / .4), inset 0 0 32px rgb(var(--tone) / .08); }
  .edge::after { content: ""; position: absolute; inset: 0; background: radial-gradient(120% 60% at 50% 105%, rgb(var(--tone) / .08), transparent 60%);
    animation: breathe 5.5s var(--ease-io) infinite; }
  .on .edge { opacity: 1; }
  .busy .edge::after { animation-duration: 2.4s; }
  @keyframes breathe { 0%, 100% { opacity: .45 } 50% { opacity: 1 } }

  .blocker { position: absolute; inset: 0; pointer-events: none; }
  .on .blocker { pointer-events: auto; cursor: default; }

  .field { position: absolute; inset: 0; width: 100%; height: 100%; pointer-events: none; }

  /* While the agent records, the dot field, edge light and dock stay out of the frames; the agent
     cursor stays (except in a clean recording, where export draws it). Moving the mouse over the
     page peeks the dock. The blocker keeps working throughout. */
  .rec-hide .edge, .rec-hide .field { visibility: hidden !important; }
  .rec-hide:not(.peek) .dock, .rec-hide:not(.peek) .stash { visibility: hidden !important; }
  .clean .cursor { visibility: hidden !important; }
  .remote, .remote * { visibility: hidden !important; }
  /* The label says what the agent targets (a selector, say): noise in a recording. */
  .rec-hide .label { visibility: hidden !important; }
  /* No idle motion while recording: every repaint becomes a frame. */
  .rec-hide .cursor.idle .arrow, .rec-hide .cursor.idle .label { animation: none !important; }
  .rec { display: none; flex: none; align-items: center; gap: 5px; margin-right: 2px; font-size: 11px; font-weight: 600; letter-spacing: .04em; color: rgb(var(--red-text)); }
  .rec::before { content: ""; width: 7px; height: 7px; border-radius: 50%; background: rgb(var(--red)); animation: breathe 1.6s var(--ease-io) infinite; }
  .recording .rec { display: flex; }

  /* Agent cursor: dark arrow, white outline (legible anywhere), label pill. */
  .cursor { position: absolute; left: 0; top: 0; pointer-events: none; opacity: 0; transition: opacity var(--slow) var(--ease-out); will-change: transform; }
  .cursor.show { opacity: 1; }
  .cursor .arrow { position: absolute; left: -3px; top: -2px; width: 22px; height: 24px; filter: drop-shadow(0 2px 3px rgb(0 0 0 / .35)); transform-origin: 3px 2px; transition: transform var(--fast) var(--ease-out); }
  .cursor.idle .arrow, .cursor.idle .label { animation: bob 2.8s var(--ease-io) infinite; }
  .cursor.press .arrow { transform: scale(.86); }
  @keyframes bob { 0%, 100% { translate: 0 0 } 50% { translate: 0 -2.5px } }
  .label { position: absolute; left: 16px; top: 18px; display: flex; align-items: center; gap: 6px; white-space: nowrap; max-width: 260px;
    padding: 5px 10px 5px 8px; border-radius: 9px; font-size: 12px; font-weight: 550; letter-spacing: -.005em; color: #eef0f6;
    background: rgb(22 23 28 / .92); box-shadow: 0 0 0 1px rgb(255 255 255 / .10), 0 6px 18px rgb(0 0 0 / .28);
    opacity: 0; translate: -4px 0; transition: opacity var(--base) var(--ease-out), translate var(--base) var(--ease-out); }
  .label.show { opacity: 1; translate: 0 0; }
  .label i { width: 6px; height: 6px; border-radius: 50%; background: rgb(var(--tone)); box-shadow: 0 0 8px rgb(var(--tone) / .8); flex: none; }
  .label span { overflow: hidden; text-overflow: ellipsis; }

  /* Dock: a native-feeling floating control panel. Graphite, hairline border, soft shadow. */
  .dock { position: absolute; left: 16px; top: 16px; display: flex; align-items: center; gap: 12px; padding: 12px 12px 12px 8px; min-height: 64px;
    border-radius: 20px; color: #f2f2f4; pointer-events: none; opacity: 0; translate: 0 -8px; scale: .98; transform-origin: top left;
    background: rgb(32 32 35 / .88); backdrop-filter: blur(24px) saturate(1.4); -webkit-backdrop-filter: blur(24px) saturate(1.4);
    box-shadow: inset 0 0 0 1px rgb(255 255 255 / .1), inset 0 1px 0 rgb(255 255 255 / .06), 0 2px 6px rgb(0 0 0 / .18), 0 14px 36px rgb(0 0 0 / .34);
    transition: opacity var(--slow) var(--ease-out), translate var(--slow) var(--ease-out), scale var(--slow) var(--ease-out), width var(--slow) var(--ease-io);
    interpolate-size: allow-keywords; max-width: calc(100vw - 16px); }
  .dock.show { opacity: 1; translate: 0 0; scale: 1; pointer-events: auto; }
  .dock.dragging { transition: none; cursor: grabbing; }
  /* Stashed: dragged against a side, the dock tucks away to a small tab at that edge (like a
     stashed picture-in-picture video). A click brings it back. */
  .stash { all: unset; box-sizing: border-box; position: absolute; top: 16px; width: 22px; height: 64px; display: none; flex-direction: column; align-items: center; justify-content: center; gap: 9px;
    pointer-events: auto; cursor: pointer; color: rgb(255 255 255 / .55); background: rgb(32 32 35 / .88); backdrop-filter: blur(24px) saturate(1.4); -webkit-backdrop-filter: blur(24px) saturate(1.4);
    box-shadow: inset 0 0 0 1px rgb(255 255 255 / .1), 0 8px 24px rgb(0 0 0 / .3); transition: width var(--fast) var(--ease-out), color var(--fast); }
  .stash.left { left: 0; border-radius: 0 14px 14px 0; }
  .stash.right { right: 0; border-radius: 14px 0 0 14px; }
  .stash:hover { width: 28px; color: #fff; }
  .stash:focus-visible { outline: 2px solid rgb(var(--red)); outline-offset: 2px; }
  .stash i { width: 7px; height: 7px; border-radius: 50%; background: #9a9aa2; flex: none; }
  .agent .stash i, .paused .stash i, .recording .stash i { background: rgb(var(--tone)); box-shadow: 0 0 8px rgb(var(--tone) / .8); }
  .agent .stash i { animation: breathe 1.6s var(--ease-io) infinite; }
  .stash svg { width: 7px; height: 12px; flex: none; }
  .stash.right svg { rotate: 180deg; }
  .stashed .dock.show + .stash { display: flex; }
  .stashed .dock { opacity: 0 !important; pointer-events: none !important; }
  /* The agent is waiting for the human: never tucked away. */
  .need.stashed .dock.show { opacity: 1 !important; pointer-events: auto !important; }
  .need.stashed .stash { display: none !important; }
  .grip { flex: none; width: 16px; height: 40px; display: grid; place-items: center; border-radius: 6px; color: rgb(255 255 255 / .32); cursor: grab; touch-action: none;
    transition: color var(--fast), background var(--fast); }
  .grip:hover { color: rgb(255 255 255 / .62); }
  .dragging .grip { cursor: grabbing; color: rgb(255 255 255 / .75); }
  .grip svg { width: 6px; height: 12px; }
  .divider { flex: none; width: 1px; height: 28px; margin-right: 2px; background: rgb(255 255 255 / .1); }
  .mark { position: relative; width: 36px; height: 36px; flex: none; display: grid; place-items: center; border-radius: 50%; background: rgb(255 255 255 / .08); }
  .mark svg { width: 18px; height: 18px; color: #ececf0; }
  .mark::after { content: ""; position: absolute; inset: -4px; border-radius: 50%; padding: 3px; opacity: 0; transition: opacity var(--base);
    background: conic-gradient(rgb(var(--tone)) 0 28%, rgb(var(--tone) / 0) 52% 100%);
    -webkit-mask: linear-gradient(#000 0 0) content-box, linear-gradient(#000 0 0); -webkit-mask-composite: xor; mask-composite: exclude; }
  .agent .mark::after { opacity: .95; animation: orbit 2.8s linear infinite; }
  .busy .mark::after { animation-duration: 1.4s; }
  .paused .mark::after { opacity: .9; animation: none; background: rgb(var(--amber) / .9); }
  @keyframes orbit { to { rotate: 360deg } }
  .txt { display: flex; flex-direction: column; gap: 2px; min-width: 0; margin-left: 2px; margin-right: 6px; }
  .t1 { font-size: 14px; font-weight: 600; letter-spacing: -.01em; white-space: nowrap; }
  .t2 { font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 300px; color: #9a9aa2; }
  .agent .t2 { color: rgb(var(--red-text)); }
  .paused .t2 { color: rgb(var(--amber)); }
  .need .t2 { color: #ffb36b; }
  /* Live activity shimmer: a light band sweeping across the status text. */
  .busy .t2 { background: linear-gradient(105deg, rgb(var(--red-text)) 40%, #fff 50%, rgb(var(--red-text)) 60%) 100% 0 / 250% 100% no-repeat;
    -webkit-background-clip: text; background-clip: text; color: transparent; animation: sweep 1.9s linear infinite; }
  @keyframes sweep { 0% { background-position: 100% 0 } 70%, 100% { background-position: 0% 0 } }
  .swap .txt, .swap .btns { animation: swap var(--base) var(--ease-out); }
  @keyframes swap { from { opacity: 0; translate: 0 3px } }
  .btns { display: flex; align-items: center; gap: 8px; }
  button { all: unset; box-sizing: border-box; cursor: pointer; height: 40px; padding: 0 20px; border-radius: 12px; display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    font-size: 13px; font-weight: 600; color: #ececf0; background: rgb(255 255 255 / .07); box-shadow: inset 0 0 0 1px rgb(255 255 255 / .06);
    transition: background var(--fast) var(--ease-out), color var(--fast), scale var(--fast) var(--ease-out); }
  button:hover { background: rgb(255 255 255 / .12); }
  button:active { scale: .97; }
  button:focus-visible { outline: 2px solid rgb(var(--red)); outline-offset: 2px; }
  button.primary { background: #f2f2f4; color: #141416; box-shadow: none; }
  button.primary:hover { background: #fff; }
  button.accent { background: rgb(230 38 58); color: #fff; box-shadow: none; }
  button.accent:hover { background: rgb(245 56 75); }
  button.icon { width: 40px; padding: 0; }
  button.icon svg { width: 14px; height: 14px; }
  button.stop:hover { background: rgb(250 82 82 / .16); color: #ff8f8f; }
  button[hidden] { display: none; }
  @media (prefers-reduced-motion: reduce) { .edge::after, .mark::after, .busy .t2, .cursor.idle .arrow, .cursor.idle .label { animation: none !important; } }
  `;

  const ARROW = `<svg class="arrow" viewBox="0 0 22 24" aria-hidden="true"><path d="M3.2 2.3c-.4-.3-1 0-.9.6l2.3 17.6c.1.6.9.8 1.2.2l3.6-6.2 7.1.2c.6 0 .9-.7.5-1.1Z" fill="#0d0f14" stroke="#fff" stroke-width="2" stroke-linejoin="round"/></svg>`;
  const ICON_PAUSE = `<svg viewBox="0 0 14 14"><rect x="3" y="2.5" width="2.6" height="9" rx="1" fill="currentColor"/><rect x="8.4" y="2.5" width="2.6" height="9" rx="1" fill="currentColor"/></svg>`;
  const ICON_GRIP = `<svg viewBox="0 0 6 12"><g fill="currentColor"><circle cx="1" cy="1.5" r="1"/><circle cx="5" cy="1.5" r="1"/><circle cx="1" cy="6" r="1"/><circle cx="5" cy="6" r="1"/><circle cx="1" cy="10.5" r="1"/><circle cx="5" cy="10.5" r="1"/></g></svg>`;
  const ICON_CHEVRON = `<svg viewBox="0 0 7 12" aria-hidden="true"><path d="M1.5 1.5 6 6l-4.5 4.5" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"/></svg>`;
  const ICON_PANEL = `<svg viewBox="0 0 14 14" aria-hidden="true"><rect x="1.8" y="2.5" width="10.4" height="9" rx="1.8" fill="none" stroke="currentColor" stroke-width="1.4"/><path d="M8.6 2.8v8.4" stroke="currentColor" stroke-width="1.4"/></svg>`;
  const ICON_STOP = `<svg viewBox="0 0 14 14"><rect x="3" y="3" width="8" height="8" rx="1.8" fill="currentColor"/></svg>`;

  let dockActions = new Map<Element, string>();

  function buildUi() {
    if (!isTop || host) return;
    host = document.createElement('overtake-overlay');
    host.setAttribute('popover', 'manual');
    host.style.cssText = 'all:initial!important;position:fixed!important;inset:0!important;width:100vw!important;height:100vh!important;margin:0!important;padding:0!important;border:0!important;background:transparent!important;overflow:visible!important;pointer-events:none!important;z-index:2147483647!important;display:block!important;color-scheme:normal!important;';
    root = host.attachShadow({ mode: 'closed' });
    root.innerHTML = `<style>${CSS}</style>
      <div class="wrap">
        <div class="edge"></div>
        <div class="blocker"></div>
        <div class="cursor">${ARROW}<div class="label"><i></i><span></span></div></div>
        <div class="dock" role="toolbar" aria-label="Agent control">
          <div class="grip" title="Drag to move" aria-hidden="true">${ICON_GRIP}</div>
          <div class="divider" aria-hidden="true"></div>
          <div class="rec" title="The agent is recording this page">REC</div>
          <div class="mark"></div>
          <div class="txt"><span class="t1"></span><span class="t2" aria-live="polite"></span></div>
          <div class="btns">
            <button data-a="takeover" class="primary">Take over</button>
            <button data-a="resume" class="primary">Resume</button>
            <button data-a="giveback" class="accent">Give back</button>
            <button data-a="pause" class="icon" title="Pause the agent" aria-label="Pause">${ICON_PAUSE}</button>
            <button data-a="stop" class="icon stop" title="Stop the agent" aria-label="Stop">${ICON_STOP}</button>
            <button data-a="dismissError">Dismiss</button>
            <button data-a="panel" class="icon" title="Open the side panel: steps, network, console" aria-label="Open the side panel">${ICON_PANEL}</button>
          </div>
        </div>
        <div class="stash left" role="button" tabindex="0" title="Show the agent controls" aria-label="Show the agent controls"><i></i>${ICON_CHEVRON}</div>
      </div>`;
    for (const k of ['wrap', 'edge', 'blocker', 'cursor', 'dock', 'stash', 'mark', 't1', 't2', 'label']) el[k] = root.querySelector('.' + k) as HTMLElement;
    el.labelText = el.label.querySelector('span') as HTMLElement;
    // Read once here: an agent can edit the attribute later, so that a click would do another thing.
    dockActions = new Map([...root.querySelectorAll('button')].map((b) => [b, b.dataset.a!]));
    // The field canvas sits between the blocker and the cursor.
    field = new AgentField(el.wrap);
    el.wrap.insertBefore(field.canvas, el.cursor);
    field.bindCursor(el.cursor);
    bindUi();
    attachHost();
  }

  /** The dock's own listeners, put back like the others when the page rewrote the document with the
   *  dock in it. */
  function bindUi() {
    if (!root || el.wrap.oninvalid === mark) return;
    el.wrap.oninvalid = mark;
    root.querySelector('.btns')!.addEventListener('click', (e) => {
      if (!e.isTrusted) return; // page script cannot press the dock
      const b = (e.target as HTMLElement).closest('button');
      if (!b) return;
      if (dockActions.get(b) === 'panel') {
        void chrome.runtime.sendMessage({ type: 'overtake:panel:open' }).catch(() => {});
        return;
      }
      void chrome.runtime.sendMessage({ type: 'overtake:human', action: dockActions.get(b) }).catch(() => teardown());
    });
    bindDrag(root.querySelector('.grip') as HTMLElement);
    el.stash.addEventListener('click', (e) => {
      if (e.isTrusted) unstash();
    });
    el.stash.addEventListener('keydown', (e) => {
      if (e.isTrusted && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault();
        unstash();
      }
    });
    // Recording hides the dock; the human's mouse near it brings it back for a moment (not
    // anywhere on the page, or every look at the page would put the dock in the recording).
    el.blocker.addEventListener('pointermove', (e) => {
      if (!e.isTrusted || !el.wrap.classList.contains('rec-hide')) return;
      const r = (stashSide ? el.stash : el.dock).getBoundingClientRect();
      const dx = Math.max(r.left - e.clientX, 0, e.clientX - r.right);
      const dy = Math.max(r.top - e.clientY, 0, e.clientY - r.bottom);
      if (Math.hypot(dx, dy) < 72) peek();
    });
    for (const n of [el.dock, el.stash]) {
      n.addEventListener('pointerenter', () => {
        overControls = true;
        peek();
      });
      n.addEventListener('pointerleave', () => {
        overControls = false;
        peek();
      });
    }
    // Swallow everything that reaches the blocker.
    for (const t of ['pointerdown', 'mousedown', 'click', 'wheel', 'contextmenu', 'dblclick']) {
      el.blocker.addEventListener(t, (e) => {
        cancel(e);
        e.stopPropagation();
      }, { passive: false });
    }
  }

  // ---------------------------------------------------------------------------
  // Dock dragging: by the grip only, trusted pointer input only, always kept inside the viewport.
  // The position is kept in extension storage (pages cannot read it) so it survives navigation.

  const DOCK_MARGIN = 8;
  let dockPos: { x: number; y: number } | null = null;
  let stashSide: 'left' | 'right' | null = null;
  let peekTimer: ReturnType<typeof setTimeout> | null = null;
  let overControls = false;

  function saveDock() {
    try {
      if (dockPos) void chrome.runtime.sendMessage({ type: 'overtake:dock', action: 'set', position: { ...dockPos, stash: stashSide } }).catch(() => {});
    } catch {
      /* extension context gone */
    }
  }

  function stash(side: 'left' | 'right') {
    stashSide = side;
    const d = el.dock;
    // Come back at the same height, against the same side.
    placeDock(side === 'left' ? DOCK_MARGIN : innerWidth, dockPos?.y ?? DOCK_MARGIN);
    el.stash.className = `stash ${side}`;
    el.stash.style.top = `${Math.round(Math.min(Math.max(DOCK_MARGIN, (dockPos?.y ?? 0) + (d.offsetHeight - 64) / 2), innerHeight - 64 - DOCK_MARGIN))}px`;
    el.wrap.classList.add('stashed');
  }

  function unstash() {
    stashSide = null;
    el.wrap.classList.remove('stashed');
    saveDock();
  }

  function peek() {
    if (!el.wrap?.classList.contains('rec-hide')) return;
    el.wrap.classList.add('peek');
    if (peekTimer) clearTimeout(peekTimer);
    peekTimer = setTimeout(() => {
      if (!overControls) el.wrap.classList.remove('peek');
    }, 2500);
  }

  function placeDock(x: number, y: number) {
    const d = el.dock;
    if (!d) return;
    const maxX = Math.max(DOCK_MARGIN, innerWidth - d.offsetWidth - DOCK_MARGIN);
    const maxY = Math.max(DOCK_MARGIN, innerHeight - d.offsetHeight - DOCK_MARGIN);
    dockPos = { x: Math.round(Math.min(Math.max(DOCK_MARGIN, x), maxX)), y: Math.round(Math.min(Math.max(DOCK_MARGIN, y), maxY)) };
    d.style.left = `${dockPos.x}px`;
    d.style.top = `${dockPos.y}px`;
  }

  function bindDrag(grip: HTMLElement) {
    try {
      chrome.runtime.sendMessage({ type: 'overtake:dock', action: 'get' }).then((value) => {
        const p = value as { x?: unknown; y?: unknown; stash?: unknown } | null;
        if (p && typeof p.x === 'number' && typeof p.y === 'number') placeDock(p.x, p.y);
        if (p && (p.stash === 'left' || p.stash === 'right')) stash(p.stash);
      }).catch(() => {});
    } catch {
      /* extension context gone (reloaded): keep the default position */
    }
    grip.addEventListener('pointerdown', (e) => {
      if (!e.isTrusted || e.button !== 0) return;
      e.preventDefault();
      const r = el.dock.getBoundingClientRect();
      const ox = e.clientX - r.left;
      const oy = e.clientY - r.top;
      grip.setPointerCapture(e.pointerId);
      el.dock.classList.add('dragging');
      // Past a side edge the dock may hang half off-screen; let go there and it stashes.
      let over: 'left' | 'right' | null = null;
      const move = (ev: PointerEvent) => {
        if (!ev.isTrusted) return;
        const w = el.dock.offsetWidth;
        const x = ev.clientX - ox;
        placeDock(x, ev.clientY - oy);
        const off = Math.max(-x, x + w - innerWidth) / w;
        over = off > 0.25 ? (x < 0 ? 'left' : 'right') : null;
        if (over) el.dock.style.left = `${Math.round(Math.min(Math.max(x, -w * 0.5), innerWidth - w * 0.5))}px`;
      };
      const end = () => {
        grip.removeEventListener('pointermove', move);
        grip.removeEventListener('pointerup', end);
        grip.removeEventListener('pointercancel', end);
        el.dock.classList.remove('dragging');
        if (over) stash(over);
        else if (dockPos) placeDock(dockPos.x, dockPos.y);
        saveDock();
      };
      grip.addEventListener('pointermove', move);
      grip.addEventListener('pointerup', end);
      grip.addEventListener('pointercancel', end);
    });
    el.dock.addEventListener('transitionend', (e) => {
      if (e.propertyName === 'width' && dockPos) placeDock(dockPos.x, dockPos.y);
    });
  }

  // Keep the dock reachable when the window shrinks or the dock grows with longer text.
  function onResize() {
    if (!host) return;
    if (stashSide) stash(stashSide);
    else if (dockPos) placeDock(dockPos.x, dockPos.y);
    field?.resize();
  }

  function attachHost() {
    if (!host) return;
    const parent = document.documentElement;
    if (!parent) return;
    if (host.parentNode !== parent) parent.appendChild(host);
    syncPopover();
  }

  function syncPopover() {
    if (!host || !host.isConnected) return;
    const want = !!state?.inSpace && (state.shield || state.control !== 'NONE');
    try {
      if (want && !host.matches(':popover-open')) host.showPopover();
      if (!want && host.matches(':popover-open')) host.hidePopover();
    } catch {
      /* popover unsupported in this document (e.g. some XML docs) */
    }
  }

  /** Move above page top-layer content (dialogs, fullscreen) by re-showing. */
  function raise() {
    if (!host || !host.matches(':popover-open')) return;
    try {
      host.hidePopover();
      host.showPopover();
    } catch {
      /* ignore */
    }
  }

  let stoppedTimer: ReturnType<typeof setTimeout> | null = null;

  /** Is the page background light? (transparent backgrounds render white). */
  function pageIsLight(): boolean {
    for (const n of [document.body, document.documentElement]) {
      if (!n) continue;
      const m = getComputedStyle(n).backgroundColor.match(/rgba?\(([\d.]+),\s*([\d.]+),\s*([\d.]+)(?:,\s*([\d.]+))?/);
      if (!m || (m[4] !== undefined && Number(m[4]) < 0.5)) continue;
      return 0.2126 * Number(m[1]) + 0.7152 * Number(m[2]) + 0.0722 * Number(m[3]) > 140;
    }
    return true;
  }

  function render() {
    if (!isTop) return;
    if (!state?.inSpace) {
      if (host) {
        el.wrap?.classList.remove('on');
        el.dock?.classList.remove('show');
        field?.setVisible(false);
        el.cursor?.classList.remove('show');
        syncPopover();
      }
      return;
    }
    buildUi();
    attachHost();
    const s = state;
    const wrap = el.wrap;
    const agentDriving = s.control === 'AGENT_CONTROL';
    wrap.classList.toggle('on', s.shield);
    wrap.classList.toggle('agent', agentDriving);
    wrap.classList.toggle('busy', busy && agentDriving);
    wrap.classList.toggle('paused', s.control === 'AGENT_PAUSED');
    wrap.classList.toggle('user', s.control === 'USER_CONTROL' || s.control === 'STOPPED');
    wrap.classList.toggle('need', s.control === 'USER_CONTROL' && s.userReason === 'handoff');
    wrap.classList.toggle('recording', !!s.recording);
    wrap.classList.toggle('remote', !!s.remote);
    wrap.classList.toggle('rec-hide', !!s.recording && s.shield);
    wrap.classList.toggle('clean', s.recording === 'clean' && s.shield);
    if (!(s.recording && s.shield)) wrap.classList.remove('peek');
    host!.inert = pass;
    host!.style.setProperty('visibility', hidden ? 'hidden' : 'visible', 'important');

    const who = agentIdentity(s.ownerName);
    el.mark.innerHTML = AGENT_LOGO[who.kind];
    let t1 = who.label;
    let t2 = '';
    const show: Record<string, boolean> = { panel: true };
    switch (s.control) {
      case 'AGENT_CONTROL':
        t2 = s.statusText && s.statusText !== 'Starting' ? s.statusText : 'Browsing the web';
        show.takeover = show.pause = show.stop = true;
        break;
      case 'AGENT_PAUSED':
        t2 = 'Paused';
        show.resume = show.stop = true;
        break;
      case 'USER_CONTROL':
        if (s.userReason === 'handoff') {
          t1 = 'Your turn';
          t2 = s.actionRequired || `${who.label} needs your help`;
          show.giveback = s.ownerConnected;
        } else if (s.userReason === 'takeover') {
          t1 = "You're in control";
          t2 = s.ownerConnected ? `${who.label} is waiting` : 'Give it back to let agents use it';
          show.giveback = true;
        } else if (s.userReason === 'agent-disconnected') {
          t1 = "You're in control";
          t2 = `${who.label} disconnected`;
        } else {
          t1 = '';
        }
        break;
      case 'STOPPED':
        t1 = 'Agent stopped';
        t2 = 'You have the page back';
        break;
    }
    if (s.error) {
      t1 = 'Task failed';
      t2 = s.error;
      show.dismissError = true;
    }
    const stateKey = `${s.control}|${s.userReason}|${!!s.error}`;
    if (lastControl && stateKey !== lastControl) {
      el.dock.classList.remove('swap');
      void el.dock.offsetWidth;
      el.dock.classList.add('swap');
    }
    lastControl = stateKey;
    el.t1.textContent = t1;
    el.t2.textContent = t2;
    el.t2.title = t2;
    for (const b of root!.querySelectorAll('button')) (b as HTMLButtonElement).hidden = !show[dockActions.get(b) ?? ''];
    // A stop is acknowledged briefly, then the dock gets out of the way.
    if (stoppedTimer) clearTimeout(stoppedTimer);
    el.dock.classList.toggle('show', !!t1);
    if (stashSide) stash(stashSide);
    else if (dockPos) placeDock(dockPos.x, dockPos.y);
    if (s.control === 'STOPPED') stoppedTimer = setTimeout(() => el.dock.classList.remove('show'), 3000);

    field!.setSurface(pageIsLight());
    field!.setVisible(s.shield);
    field!.setTone(s.control === 'AGENT_PAUSED' ? 'paused' : 'agent');
    if (!s.shield) {
      el.cursor.classList.remove('show', 'idle');
      el.label.classList.remove('show');
    } else if (s.recording === 'live' && !el.cursor.classList.contains('show')) showCursor(s.cursor);
    syncPopover();
  }

  // ---------------------------------------------------------------------------
  // Cursor (driven by real CDP input coordinates from the service worker)

  let idleTimer: ReturnType<typeof setTimeout> | null = null;
  let labelTimer: ReturnType<typeof setTimeout> | null = null;

  /** The recording has the cursor from its first frame, and on a new page before the agent acts:
   *  where it was last, or in the middle. Without the fade, which would be in the frames. */
  function showCursor(at?: { x: number; y: number }) {
    const inside = (v: number, max: number) => Math.min(Math.max(v, 0), Math.max(0, max - 24));
    el.cursor.style.transition = 'none';
    field!.pointer(inside(at?.x ?? innerWidth / 2, innerWidth), inside(at?.y ?? innerHeight / 2, innerHeight), 'mouseMoved');
    el.cursor.classList.add('show', 'idle');
    void el.cursor.offsetWidth;
    el.cursor.style.transition = '';
  }

  function moveCursor(x: number, y: number, kind: string, label?: string) {
    if (!isTop || !state?.shield) return;
    buildUi();
    const c = el.cursor;
    c.classList.add('show');
    c.classList.remove('idle');
    field!.pointer(x, y, kind);
    if (kind === 'mousePressed') {
      const press = () => {
        c.classList.add('press');
        setTimeout(() => c.classList.remove('press'), 140);
      };
      // Press the arrow when it arrives, in step with the deferred ripple.
      if (field!.gliding) field!.onArrive = () => { field!.onArrive = null; press(); };
      else press();
    }
    if (label) {
      el.labelText.textContent = label;
      el.label.classList.add('show');
      if (labelTimer) clearTimeout(labelTimer);
      labelTimer = setTimeout(() => el.label.classList.remove('show'), 2600);
    }
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => c.classList.add('idle'), 1200);
  }

  // ---------------------------------------------------------------------------
  // Foreign extension frames
  //
  // Chrome refuses chrome.debugger.attach on a tab containing a frame that belongs
  // to a different extension ("Cannot access a chrome-extension:// URL of different
  // extension"). Password managers and AI sidebars inject such frames into every page.
  // While an agent owns this Space, remove them and keep them out. Only Space tabs are
  // affected; other tabs keep those extensions working.

  const OWN = `chrome-extension://${chrome.runtime.id}/`;
  let frameObserver: MutationObserver | null = null;
  let sweepTimer: ReturnType<typeof setInterval> | null = null;
  const observedRoots = new WeakSet<Node>();

  /** Shadow roots, including closed ones (content-script-only API). */
  function shadowOf(el: Element): ShadowRoot | null {
    try {
      return (chrome.dom?.openOrClosedShadowRoot?.(el as HTMLElement) as ShadowRoot | null) ?? el.shadowRoot;
    } catch {
      return el.shadowRoot;
    }
  }

  function isForeign(n: Node, inShadow: boolean): boolean {
    if (!(n instanceof HTMLElement)) return false;
    const tag = n.localName;
    if (tag !== 'iframe' && tag !== 'frame' && tag !== 'embed' && tag !== 'object') return false;
    if (host && n.getRootNode() === root) return false; // never our own UI
    const src = (n as HTMLIFrameElement).src || n.getAttribute('src') || (n as HTMLObjectElement).data || '';
    if (src.startsWith('chrome-extension://')) return !src.startsWith(OWN);
    // Extensions also hide frames in (closed) shadow roots and navigate them through
    // contentWindow.location, leaving no src. Such a frame without a web src that is
    // cross-origin to the page is an extension frame.
    if (inShadow && (tag === 'iframe' || tag === 'frame') && !/^(https?|blob|data):/i.test(src)) {
      try {
        void (n as HTMLIFrameElement).contentWindow?.location.href;
        return false; // same-origin (about:blank/srcdoc): a normal frame
      } catch {
        return true;
      }
    }
    return false;
  }

  function purgeIn(rootNode: ParentNode, inShadow = false) {
    for (const f of rootNode.querySelectorAll('iframe, frame, embed, object')) if (isForeign(f, inShadow)) f.remove();
    for (const e of rootNode.querySelectorAll('*')) {
      const sr = shadowOf(e);
      if (!sr || sr === root) continue;
      if (frameObserver && !observedRoots.has(sr)) {
        observedRoots.add(sr);
        frameObserver.observe(sr, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data'] });
      }
      purgeIn(sr, true);
    }
  }

  function syncFrameSuppression() {
    const on = alive && !!state?.suppressForeignFrames;
    if (on && !frameObserver) {
      frameObserver = new MutationObserver((records) => {
        for (const r of records) {
          const inShadow = r.target.getRootNode() instanceof ShadowRoot;
          if (r.type === 'attributes' && isForeign(r.target, inShadow)) (r.target as Element).remove();
          for (const n of r.addedNodes) {
            if (isForeign(n, inShadow)) (n as Element).remove();
            else if (n instanceof Element) {
              const sr = shadowOf(n);
              if (n.firstElementChild || sr) purgeIn(n.parentNode || n, inShadow);
            }
          }
        }
      });
      frameObserver.observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ['src', 'data'] });
      purgeIn(document);
      // Shadow roots attached after insertion and location-navigated frames are not
      // observable as mutations: sweep periodically while the agent owns the Space.
      sweepTimer = setInterval(() => purgeIn(document), 400);
    } else if (!on && frameObserver) {
      frameObserver.disconnect();
      frameObserver = null;
      if (sweepTimer) clearInterval(sweepTimer);
      sweepTimer = null;
    }
  }

  // ---------------------------------------------------------------------------
  // Messaging

  function apply(next: OverlayState) {
    const wasShield = !!state?.shield;
    state = next;
    syncFrameSuppression();
    if (!next.shield) {
      pass = false;
      passBurst = undefined;
      agentPress = null;
    }
    if (next.control !== 'AGENT_CONTROL' && !permit?.cleanup) permit = null;
    if (next.shield && !wasShield && isTop) raise();
    render();
  }

  // Controls that open a page popup (the list of a select on Linux and Windows, the date, time
  // and color pickers): while it is open, keys go to the popup and not to this document.
  const POPUP_INPUTS = ['date', 'datetime-local', 'month', 'week', 'time', 'color'];

  /** Whether the event a dispatched press or key down must cause (see mustReachPage in the
   *  worker) is sure to come to this document, given where the permit points or the focus is.
   *  When it is not sure, the step is not judged here. */
  function judgeable(p: Permit): boolean {
    const point = p.points?.[0];
    const el = targetAt(point);
    if (!el) return false;
    if (EMBEDDED.includes(el.localName)) return false;
    if (!point) return el.localName !== 'select' && !(el instanceof HTMLInputElement && (POPUP_INPUTS.includes(el.type) || el.list));
    return pressLands(el, point);
  }

  function ackAfterPermitted(sendResponse: (response: string) => void, since: number, timeout: number): true {
    let done = false;
    const finish = () => {
      if (done) return;
      done = true;
      permittedWaiters.delete(check);
      clearTimeout(timer);
      sendResponse('ack');
    };
    // Answered once the event's dispatch is over: Chrome takes the page's answer for the event
    // (whether it was cancelled) at its end, and acts on it (a scroll for a wheel) then.
    const check = () => { if (permittedAt >= since) setTimeout(finish, 0); };
    const timer = setTimeout(finish, timeout);
    permittedWaiters.add(check);
    check();
    return true;
  }

  function ackAfterPaint(sendResponse: (response: string) => void, timeout: number): true {
    let done = false;
    const finish = () => {
      if (!done) {
        done = true;
        sendResponse('ack');
      }
    };
    requestAnimationFrame(() => requestAnimationFrame(finish));
    setTimeout(finish, timeout);
    return true;
  }

  chrome.runtime.onMessage.addListener((msg: OverlayMessage, sender, sendResponse) => {
    if (sender.id !== chrome.runtime.id || sender.tab) return false;
    if (!msg || typeof msg.type !== 'string') return false;
    // A document rewritten while it was empty tells the observer nothing.
    restore();
    switch (msg.type) {
      case 'overtake:state':
        apply(msg.state);
        if (msg.paint && isTop) return ackAfterPaint(sendResponse, 300);
        sendResponse('ack');
        return false;
      case 'overtake:pass':
        if (!msg.pass && passBurst !== msg.burstId) {
          sendResponse('ack');
          return false;
        }
        pass = !!msg.pass;
        passBurst = pass ? msg.burstId : undefined;
        if (!pass && permit?.burstId === msg.burstId) permit = null;
        if (!pass) ahead = null;
        if (host) host.inert = pass;
        // Chrome routes input to out-of-process iframes by the hit-test data of the last
        // painted frame, so until a frame without the blocker is painted, agent clicks into a
        // cross-site iframe still land on the blocker. Wait for that frame when there are frames.
        if (pass && host && (msg.paint || document.querySelector('iframe, frame, object, embed'))) return ackAfterPaint(sendResponse, 50);
        sendResponse('ack');
        return false;
      case 'overtake:paint':
        if (typeof msg.since === 'number') return ackAfterPermitted(sendResponse, msg.since, typeof msg.timeoutMs === 'number' ? Math.min(Math.max(msg.timeoutMs, 0), 2000) : 350);
        return ackAfterPaint(sendResponse, 50);
      case 'overtake:pointer-here': {
        const here = () => !!moved && moved.at >= msg.since && (!!msg.anywhere || (permit?.burstId === msg.burstId && matchesPoint(moved.event, permit)));
        if (msg.anywhere || here()) {
          sendResponse(here());
          return false;
        }
        const answer = () => {
          moveWaiters.delete(wake);
          clearTimeout(timer);
          sendResponse(here());
        };
        const wake = () => { if (here()) answer(); };
        const timer = setTimeout(answer, 60);
        moveWaiters.add(wake);
        return true;
      }
      case 'overtake:mouse-capture':
        sendResponse(capturedPointers.has(msg.pointerType));
        return false;
      case 'overtake:same-target':
        sendResponse(permit?.burstId === msg.burstId && !!permit.points && targetAt(permit.points[0]) === permit.aimed);
        return false;
      case 'overtake:same-ahead':
        sendResponse(ahead?.burstId === msg.burstId && targetAt(ahead.point) === ahead.element);
        return false;
      case 'overtake:renew-permit':
        if (state?.control === 'AGENT_CONTROL' && permit?.burstId === msg.burstId && Date.now() <= permit.until) {
          permit.until = Math.max(permit.until, msg.until);
          sendResponse('ack');
        }
        return false;
      case 'overtake:route-input': {
        if (msg.until <= Date.now() || (isTop && passBurst !== msg.burstId && !msg.permit.cleanup)) {
          sendResponse('unavailable');
          return false;
        }
        // CDP root coordinates start at the visual viewport; DOM client coordinates start
        // at the layout viewport. Child-frame points already use the layout viewport.
        const viewport = msg.root ? window.visualViewport : null;
        const offset = ({ x, y }: { x: number; y: number }) => ({ x: x + viewport!.offsetLeft, y: y + viewport!.offsetTop });
        const location = viewport && 'points' in msg.location
          ? { points: msg.location.points.map(offset), paths: msg.location.paths?.map((path) => path.map(offset)) }
          : msg.location;
        ahead = null;
        if (viewport && msg.ahead && 'points' in location) {
          const point = offset(msg.ahead);
          const element = targetAt(point);
          if (element && element !== targetAt(location.points[0])) ahead = { point, element, burstId: msg.burstId };
        }
        const child = msg.leaf ? null : childAt(location, msg.captured);
        // The text belongs in a field of this document, and the focus is in a frame now; or it is
        // on another element here, or came here from another document.
        if (msg.typing && (child ? child !== 'unavailable' && typing.holds(msg.burstId) : !typing.arm(msg.burstId, msg.typing, msg.permit.key === undefined))) {
          sendResponse('focus-moved');
          return false;
        }
        if (child) {
          sendResponse(child);
          return false;
        }
        if (!msg.typing) typing.rest(msg.burstId);
        // A cleanup release is dispatched right after it is armed: keep its window short.
        const until = msg.permit.cleanup ? Math.min(msg.until, Date.now() + 500) : msg.until;
        countedBefore = counted();
        permit = { ...msg.permit, ...('points' in location ? { ...location, aimed: targetAt(location.points[0]) } : {}), until, burstId: msg.burstId };
        sendResponse('ack');
        return false;
      }
      case 'overtake:permit': {
        let blocked = false;
        if (msg.permit) {
          countedBefore = counted();
          permit = { ...msg.permit, until: Date.now() + 1500, burstId: msg.burstId };
        } else if (permit?.burstId === msg.burstId) {
          // Chrome answers a dispatched press or key only once the page has handled it, so by now
          // this document has seen its events, unless Chrome held them back (a browser dialog
          // over the tab drops all input for it, and still answers). Any input that arrived
          // counts, let through or not (late, after a long task, say): it shows the tab takes
          // input. The worker then asks every document of the tab (see 'overtake:input-seen').
          blocked = !!msg.expect && !!state?.shield && reachedDuring !== permit && !missed() && judgeable(permit);
          permit = null;
        }
        const outcome = msg.permit ? undefined : clickOutcome(msg.burstId);
        const reply = blocked ? 'blocked' : outcome ? `click-${outcome}` : 'ack';
        sendResponse(msg.typing ? { reply, typing: typing.evidence() } : reply);
        return false;
      }
      case 'overtake:frame': {
        // The page's handlers for a selection run with the next frame. A hidden page draws none, so
        // there is nothing to wait for.
        if (document.visibilityState === 'hidden') {
          sendResponse(true);
          return false;
        }
        const none = setTimeout(() => sendResponse(false), 100);
        requestAnimationFrame(() => setTimeout(() => { clearTimeout(none); sendResponse(true); }));
        return true;
      }
      case 'overtake:cleared':
        sendResponse(typing.cleared());
        return false;
      case 'overtake:input-seen':
        // A document this script came late to cannot tell that nothing reached it. A rewritten one is
        // not left out: many pages have such a frame (an ad, an editor), and none could then say
        // that Chrome held the input back.
        sendResponse(msg.press ? ownPressAt > msg.since : injected || reachedAt >= msg.since);
        return false;
      case 'overtake:hidden':
        hidden = !!msg.hidden;
        if (host) host.style.setProperty('visibility', hidden ? 'hidden' : 'visible', 'important');
        if (!hidden) {
          sendResponse('ack');
          return false;
        }
        // Let the compositor produce a frame without the overlay before capture.
        return ackAfterPaint(sendResponse, 80);
      case 'overtake:cursor':
        moveCursor(msg.x, msg.y, msg.kind, msg.label);
        return false;
      case 'overtake:purge':
        purgeIn(document);
        sendResponse('ack');
        return false;
      case 'overtake:busy':
        // Every broker command signals activity. Only the busy CSS class depends on
        // this message; don't rebuild the dock or read page styles on every command.
        if (busy !== msg.busy) {
          busy = msg.busy;
          el.wrap?.classList.toggle('busy', busy && state?.control === 'AGENT_CONTROL');
        }
        return false;
    }
    return false;
  });

  function teardown() {
    if (!alive) return;
    alive = false;
    state = null;
    frameObserver?.disconnect();
    frameObserver = null;
    if (sweepTimer) clearInterval(sweepTimer);
    for (const t of BLOCKED) window.removeEventListener(t, onInput, { capture: true });
    for (const t of ['input', 'textInput']) window.removeEventListener(t, onTextResult, true);
    window.removeEventListener('gotpointercapture', onMouseCapture, true);
    window.removeEventListener('lostpointercapture', onMouseCapture, true);
    try {
      host?.remove();
    } catch {
      /* ignore */
    }
    host = null;
  }

  function hello() {
    restore();
    try {
      if (!chrome.runtime?.id) return teardown();
      chrome.runtime.sendMessage({ type: 'overtake:hello' }).then(
        (s: OverlayState | undefined) => {
          if (s) apply(s);
          else if (state?.shield) apply({ ...state, shield: false });
        },
        () => teardown(), // extension reloaded/removed: fail open
      );
    } catch {
      teardown();
    }
  }

  hello();
  // A page back from Chrome's back/forward cache still has the state it left with, and one
  // rendered ahead has the state of that time.
  window.addEventListener('pageshow', (e) => { if (alive && e.persisted) hello(); });
  document.addEventListener('prerenderingchange', () => { if (alive) hello(); });
  // Heartbeat: keeps state honest after service-worker restarts and guarantees
  // the shield cannot outlive the extension.
  setInterval(() => {
    if (alive && state?.inSpace) hello();
  }, 2000);

  // Pages that rewrite the document (document.open, framework hydration) can drop the host.
  const mo = new MutationObserver(() => {
    if (host && state?.inSpace && host.parentNode !== document.documentElement) attachHost();
  });
  function redraw() {
    if (document.documentElement) mo.observe(document.documentElement, { childList: true });
    if (state?.inSpace) render();
  }
  if (isTop) redraw();
  function onToggle(e: Event) {
    if (e.target !== host && (e as ToggleEvent).newState === 'open') setTimeout(raise, 0);
  }
})();

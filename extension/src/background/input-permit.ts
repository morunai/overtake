import type { InputStep } from '../../../shared/protocol.ts';
import type { InputLocation, Permit, Point } from './overlay-link.ts';

const MOUSE_TYPES: Record<string, string[]> = {
  mouseMoved: ['pointermove', 'mousemove', 'pointerover', 'pointerout', 'pointerenter', 'pointerleave', 'mouseover', 'mouseout', 'mouseenter', 'mouseleave'],
  mousePressed: ['pointerdown', 'mousedown', 'contextmenu', 'dragstart'],
  mouseReleased: ['pointerup', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu'],
  mouseWheel: ['wheel'],
};

/** The DOM events one input step will cause, so the in-page shield admits exactly those. */
export function permitFor(step: InputStep, held: boolean): Permit {
  const p = step.params as Record<string, unknown>;
  if (step.method === 'Input.dispatchMouseEvent') {
    if (typeof p.x !== 'number' || typeof p.y !== 'number') return { types: [] };
    // A move with the agent's button held can start a native drag: Chrome fires dragstart
    // at the press origin, not at this point.
    const loose = (held || (typeof p.buttons === 'number' && p.buttons > 0)) && p.type === 'mouseMoved' ? ['dragstart'] : undefined;
    return { types: eventTypes(MOUSE_TYPES, p.type), loose };
  }
  if (step.method === 'Input.dispatchDragEvent') {
    // Only drop is blocked by the shield (enter, over, leave and end are not). Native drag
    // events reach the page even while Chrome ignores input, so a drop is admitted once, while
    // this step is dispatched, and only carrying this burst's secret mark (see DRAG_MARK). A
    // step sent to a child frame's session has that frame's coordinates: no point check.
    if (p.type !== 'drop') return { types: [] };
    const mark = (p.data as { items?: { mimeType: string; data: string }[] } | undefined)?.items?.find((i) => i?.mimeType === DRAG_MARK);
    const at = typeof p.x === 'number' && typeof p.y === 'number' && !step.sessionId ? { points: [{ x: p.x, y: p.y }] } : {};
    return { types: mark ? ['drop'] : [], ...at, drop: mark ? [{ mimeType: DRAG_MARK, data: mark.data }] : [] };
  }
  if (step.method === 'Input.dispatchKeyEvent') {
    const key = typeof p.key === 'string' ? p.key : undefined;
    switch (p.type) {
      case 'keyUp': return { types: ['keyup'], key };
      case 'rawKeyDown':
      case 'keyDown': return { types: ['keydown', 'keypress', 'beforeinput', 'input', 'paste', 'cut'], key };
      case 'char': return { types: ['keypress', 'beforeinput', 'input'], key };
      default: return { types: [] };
    }
  }
  if (step.method === 'Input.insertText' || step.method === 'Input.imeSetComposition') return { types: ['beforeinput', 'input'] };
  if (step.method === 'Input.dispatchTouchEvent') {
    const types = {
      touchStart: ['touchstart', 'pointerdown'],
      touchMove: ['touchmove', 'pointermove'],
      touchEnd: ['touchend', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu'],
      touchCancel: ['touchcancel', 'pointercancel'],
    };
    return { types: eventTypes(types, p.type), touch: true };
  }
  if (typeof p.x !== 'number' || typeof p.y !== 'number') return { types: [] };
  switch (p.gestureSourceType) {
    case 'touch': return { types: ['touchstart', 'touchmove', 'touchend', 'pointerdown', 'pointerup'], touch: true };
    case undefined:
    case 'default':
    case 'mouse': return { types: ['wheel'] };
    default: return { types: [] };
  }
}

function eventTypes(types: Record<string, string[]>, type: unknown): string[] {
  return typeof type === 'string' && Object.hasOwn(types, type) ? types[type] : [];
}

export function locationFor(step: InputStep, touchPoints?: Point[], scale = 1): InputLocation {
  const { x, y, type } = step.params;
  if ((step.method === 'Input.dispatchMouseEvent' || step.method === 'Input.synthesizeScrollGesture') && typeof x === 'number' && typeof y === 'number') {
    const anchor = { x, y };
    if (step.method === 'Input.synthesizeScrollGesture' && step.params.gestureSourceType === 'touch') {
      const { xDistance = 0, yDistance = 0, xOverscroll = 0, yOverscroll = 0 } = step.params as Record<string, number>;
      const distance = Math.hypot(xDistance, yDistance);
      // Chromium adds the desktop touch slop (15 DIP) along the first move segment.
      const factor = distance ? 1 + 15 / (distance * scale) : 1;
      const end = { x: x + xDistance * factor, y: y + yDistance * factor };
      const overscroll = { x: end.x - xOverscroll, y: end.y - yOverscroll };
      return { points: [anchor], path: [anchor, end, overscroll] };
    }
    return { points: [anchor] };
  }
  if (step.method === 'Input.dispatchTouchEvent') {
    if (type === 'touchEnd' || type === 'touchCancel') return touchPoints?.length ? { points: touchPoints } : { focus: true };
    const points = step.params.touchPoints as Point[] | undefined;
    if (points?.length) return { points };
  }
  return { focus: true };
}

/** Every agent drag event carries this type with a fresh secret per burst, and the shield
 *  admits a drop only when it carries the current one: payload matching alone cannot tell the
 *  agent's drop from a human's, since native drag events bypass Chrome's input gate. */
const DRAG_MARK = 'application/x-overtake-drag';

export function markDrag(params: Record<string, unknown>, secret: string): Record<string, unknown> {
  const data = params.data as { items?: { mimeType: string; data: string }[] } | undefined;
  if (!data || typeof data !== 'object') return params;
  const items = (Array.isArray(data.items) ? data.items : []).filter((i) => i?.mimeType !== DRAG_MARK);
  return { ...params, data: { ...data, items: [...items, { mimeType: DRAG_MARK, data: secret }] } };
}

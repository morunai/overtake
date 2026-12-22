import { ErrorCode, OvertakeError, type InputStep } from '../../../shared/protocol.ts';
import type { InputLocation, Permit, Point } from './overlay-link.ts';

const MOUSE_TYPES: Record<string, string[]> = {
  mouseMoved: ['pointermove', 'mousemove', 'pointerover', 'pointerout', 'pointerenter', 'pointerleave', 'mouseover', 'mouseout', 'mouseenter', 'mouseleave'],
  mousePressed: ['pointerdown', 'mousedown', 'contextmenu', 'dragstart'],
  mouseReleased: ['pointerup', 'mouseup', 'click', 'dblclick', 'auxclick', 'contextmenu'],
  mouseWheel: ['wheel'],
};

const TOUCH_TYPES: Record<string, string[]> = {
  touchStart: ['touchstart', 'pointerdown'],
  touchMove: ['touchmove', 'pointermove'],
  touchEnd: ['touchend', 'pointerup', 'mousedown', 'mouseup', 'click', 'dblclick', 'contextmenu'],
  touchCancel: ['touchcancel', 'pointercancel'],
};

export function isSyntheticGesture(step: InputStep): boolean {
  return step.method === 'Input.synthesizeScrollGesture'
    || step.method === 'Input.synthesizePinchGesture'
    || step.method === 'Input.synthesizeTapGesture';
}

/** How long a scroll or a pinch may take. */
const GESTURE_MS = 300;
/** The longest hold of a tap: after about this long a touch is a long press. */
const TAP_HOLD_MS = 500;
/** Between the taps of one gesture: close enough for a double tap. */
const TAP_GAP_MS = 60;
const MAX_REPEATS = 100;

/** The steps for one input command. Chrome runs a synthesized gesture to its end by itself, also
 *  when the person has the page by then or the debugger is gone. So none runs for long: a tap is
 *  sent as its press and release, each repeat is a step of its own, with the burst's control check
 *  between them, and a scroll or a pinch goes at least as fast as it needs to end in GESTURE_MS. */
export function gestureSteps(step: InputStep): InputStep[] {
  if (!isSyntheticGesture(step)) return [step];
  const refuse = (why: string) => new OvertakeError(ErrorCode.BAD_REQUEST, `${step.method}: ${why}`);
  const num = (key: string, or: number | undefined, min = -Infinity, max = Infinity): number => {
    const v = step.params[key] ?? or;
    if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max) {
      throw refuse(`${key} must be a number${min > -Infinity ? ` from ${min}` : ''}${max < Infinity ? ` to ${max}` : ''}.`);
    }
    return v;
  };
  const x = num('x', undefined);
  const y = num('y', undefined);
  const base = step.sessionId ? { sessionId: step.sessionId } : {};
  if (step.method === 'Input.synthesizeTapGesture') {
    const hold = num('duration', 50, 0);
    if (hold > TAP_HOLD_MS) throw refuse(`duration must be at most ${TAP_HOLD_MS} ms. For a context menu, click with the right button.`);
    const mouse = step.params.gestureSourceType === 'mouse';
    return Array.from({ length: Math.trunc(num('tapCount', 1, 1, MAX_REPEATS)) }, (_, i): InputStep[] => {
      const delayMs = i ? TAP_GAP_MS : step.delayMs;
      const button = { x, y, button: 'left', clickCount: i + 1 };
      return mouse ? [
        { ...base, method: 'Input.dispatchMouseEvent', params: { type: 'mousePressed', ...button }, delayMs },
        { ...base, method: 'Input.dispatchMouseEvent', params: { type: 'mouseReleased', ...button }, delayMs: hold },
      ] : [
        { ...base, method: 'Input.dispatchTouchEvent', params: { type: 'touchStart', touchPoints: [{ x, y }] }, delayMs },
        { ...base, method: 'Input.dispatchTouchEvent', params: { type: 'touchEnd', touchPoints: [] }, delayMs: hold },
      ];
    }).flat();
  }
  const atLeast = (key: string, pixels: number) => Math.max(num(key, 800, 1), Math.ceil(pixels / (GESTURE_MS / 1000)));
  if (step.method === 'Input.synthesizePinchGesture') {
    const factor = num('scaleFactor', undefined, 0.01, 100);
    // How far Chrome moves the two contacts together (see locationFor).
    const pixels = factor > 1 ? 155 * factor - 125 : 125 / factor - 95;
    return [{ ...step, params: { ...step.params, relativeSpeed: atLeast('relativeSpeed', pixels) } }];
  }
  // A fling goes on after the gesture, for as long as the page has room.
  if (step.params.preventFling === false) throw refuse('preventFling: false is not supported.');
  const { repeatCount: _count, repeatDelayMs: _delay, ...rest } = step.params;
  const pixels = Math.hypot(num('xDistance', 0), num('yDistance', 0)) + Math.hypot(num('xOverscroll', 0), num('yOverscroll', 0));
  const params = { ...rest, speed: atLeast('speed', pixels) };
  const between = num('repeatDelayMs', 250, 0, 2000);
  return Array.from({ length: 1 + Math.trunc(num('repeatCount', 0, 0, MAX_REPEATS)) }, (_, i) => ({ ...step, params, delayMs: i ? between : step.delayMs }));
}

/** The DOM events one input step will cause, so the in-page shield admits exactly those. */
export function permitFor(step: InputStep, held: boolean): Permit {
  const p = step.params as Record<string, unknown>;
  if (step.method === 'Input.dispatchMouseEvent') {
    if (typeof p.x !== 'number' || typeof p.y !== 'number') return { types: [] };
    // A move with the agent's button held can start a native drag: Chrome fires dragstart
    // at the press origin, not at this point.
    const loose = (held || (typeof p.buttons === 'number' && p.buttons > 0)) && p.type === 'mouseMoved' ? ['dragstart'] : undefined;
    const wheel = p.type === 'mouseWheel' ? { once: true, wheel: { x: Math.sign(Number(p.deltaX) || 0), y: Math.sign(Number(p.deltaY) || 0) } } : {};
    return { types: eventTypes(MOUSE_TYPES, p.type), loose, ...wheel };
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
  if (step.method === 'Input.dispatchTouchEvent') return { types: eventTypes(TOUCH_TYPES, p.type), touch: true };
  if (typeof p.x !== 'number' || typeof p.y !== 'number') return { types: [] };
  if (step.method === 'Input.emulateTouchFromMouseEvent') {
    // The legacy command sends mouse-shaped input with Chromium's touch pointer type.
    const touchType = p.type === 'mousePressed' ? 'touchStart' : p.type === 'mouseReleased' ? 'touchEnd' : p.type === 'mouseMoved' ? 'touchMove' : undefined;
    return { types: [...new Set([...eventTypes(MOUSE_TYPES, p.type), ...eventTypes(TOUCH_TYPES, touchType)])] };
  }
  if (p.gestureSourceType === 'touch') {
    if (step.method === 'Input.synthesizeTapGesture') {
      return { types: [...new Set([...TOUCH_TYPES.touchStart, ...TOUCH_TYPES.touchEnd])], touch: true };
    }
    return { types: ['touchstart', 'touchmove', 'touchend', 'pointerdown', 'pointerup'], touch: true };
  }
  if (p.gestureSourceType !== undefined && p.gestureSourceType !== 'default' && p.gestureSourceType !== 'mouse') return { types: [] };
  return step.method === 'Input.synthesizeTapGesture'
    ? { types: [...MOUSE_TYPES.mousePressed, ...MOUSE_TYPES.mouseReleased] } : { types: ['wheel'] };
}

function eventTypes(types: Record<string, string[]>, type: unknown): string[] {
  return typeof type === 'string' && Object.hasOwn(types, type) ? types[type] : [];
}

export function locationFor(step: InputStep, touchPoints?: Point[], scale = 1): InputLocation {
  const { x, y, type } = step.params;
  if (typeof x === 'number' && typeof y === 'number') {
    if (step.method === 'Input.emulateTouchFromMouseEvent') return { points: [{ x: x / scale, y: y / scale }] };
    if (step.method === 'Input.dispatchMouseEvent' || isSyntheticGesture(step)) {
      const anchor = { x, y };
      if (step.method === 'Input.synthesizeScrollGesture' && step.params.gestureSourceType === 'touch') {
        const { xDistance = 0, yDistance = 0, xOverscroll = 0, yOverscroll = 0 } = step.params as Record<string, number>;
        const distance = Math.hypot(xDistance, yDistance);
        // Chromium adds the desktop touch slop (15 DIP) along the first move segment.
        const factor = distance ? 1 + 15 / (distance * scale) : 1;
        const end = { x: x + xDistance * factor, y: y + yDistance * factor };
        const overscroll = { x: end.x - xOverscroll, y: end.y - yOverscroll };
        return { points: [anchor], paths: [[anchor, end, overscroll]] };
      }
      if (step.method === 'Input.synthesizePinchGesture' && step.params.gestureSourceType === 'touch') {
        const factor = step.params.scaleFactor;
        if (typeof factor === 'number' && factor > 0 && factor !== 1) {
          // Chromium's desktop minimum pinch span is 125 DIP with 15 DIP of slop per contact.
          const halfSpan = 125 / (2 * scale);
          const slop = 15 / scale;
          const start = factor > 1 ? halfSpan : halfSpan / factor + slop;
          const end = factor > 1 ? (halfSpan + slop) * factor : halfSpan;
          const paths = [-1, 1].map((sign) => [{ x, y: y + sign * start }, { x, y: y + sign * end }]);
          return { points: paths.map((path) => path[0]), paths };
        }
      }
      return { points: [anchor] };
    }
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

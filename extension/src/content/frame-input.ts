import type { InputLocation, Point } from '../background/overlay-link.ts';

const ownerKeys = new WeakMap<Element, string>();
const owners = new Map<string, WeakRef<Element>>();
let nextOwnerKey = 0;
const collectOwner = new FinalizationRegistry<string>((key) => owners.delete(key));

// Read by CDP in this document's extension world so it can identify the iframe owner
// without sharing identifiers or mutating elements in the page's world.
export function installFrameOwnerLookup(): void {
  Object.defineProperty(globalThis, '__overtakeInputFrameOwner', {
    value: (key: string) => owners.get(key)?.deref(),
  });
}

function ownerKey(element: Element): string {
  let key = ownerKeys.get(element);
  if (!key) {
    key = String(++nextOwnerKey);
    ownerKeys.set(element, key);
    owners.set(key, new WeakRef(element));
    collectOwner.register(element, key);
  }
  return key;
}

function shadowRoot(element: Element): ShadowRoot | null {
  return element instanceof HTMLElement ? chrome.dom.openOrClosedShadowRoot(element) : element.shadowRoot;
}

export function targetAt(point?: Point): Element | null {
  if (!point) {
    let el = document.activeElement;
    while (el) {
      const inner = shadowRoot(el)?.activeElement;
      if (!inner) break;
      el = inner;
    }
    return el;
  }
  let el = document.elementFromPoint(point.x, point.y);
  while (el) {
    const inner = shadowRoot(el)?.elementFromPoint(point.x, point.y);
    if (!inner || inner === el) break;
    el = inner;
  }
  return el;
}

/**
 * Undo the iframe's 2D transform. The bounding rect supplies the translation (including
 * transform origins and scroll), while the linear part supplies the axes of the border box.
 */
export function framePoint(
  point: Point, rect: Pick<DOMRect, 'left' | 'top' | 'width' | 'height'>,
  width: number, height: number, matrix: Pick<DOMMatrixReadOnly, 'a' | 'b' | 'c' | 'd'>, inset: Point,
): Point | null {
  const { a, b, c, d } = matrix;
  const det = a * d - b * c;
  const spanX = Math.abs(a) * width + Math.abs(c) * height;
  const spanY = Math.abs(b) * width + Math.abs(d) * height;
  if (!det || !spanX || !spanY || !rect.width || !rect.height) return null;
  const x = (point.x - rect.left) * spanX / rect.width + Math.min(0, a * width) + Math.min(0, c * height);
  const y = (point.y - rect.top) * spanY / rect.height + Math.min(0, b * width) + Math.min(0, d * height);
  return { x: (d * x - c * y) / det - inset.x, y: (a * y - b * x) / det - inset.y };
}

function frameTransform(el: HTMLElement): DOMMatrixReadOnly | null {
  let matrix = new DOMMatrixReadOnly();
  for (let node: Element | null = el; node;) {
    const css = getComputedStyle(node);
    if (css.perspective !== 'none') return null;
    // Inline ancestors and display:contents have no transformable box.
    if (css.display !== 'contents' && (node === el || css.display !== 'inline')) {
      let current = new DOMMatrixReadOnly(css.transform === 'none' ? undefined : css.transform);
      if (!current.is2D) return null;
      if (css.scale !== 'none') {
        const [x, y = x, z] = css.scale.split(' ').map((part) => parseFloat(part) / (part.endsWith('%') ? 100 : 1));
        if (z !== undefined && z !== 1) return null;
        current = new DOMMatrixReadOnly().scale(x, y).multiply(current);
      }
      if (css.rotate !== 'none') {
        const [angle, rest] = css.rotate.replace(/^z /, '').split(' ');
        if (rest) return null;
        const radians = parseFloat(angle);
        const degrees = angle.endsWith('deg') ? radians : angle.endsWith('rad') ? radians * 180 / Math.PI : angle.endsWith('turn') ? radians * 360 : radians * 0.9;
        current = new DOMMatrixReadOnly().rotate(degrees).multiply(current);
      }
      matrix = current.multiply(matrix);
    }
    const root = node.getRootNode();
    node = node.assignedSlot || node.parentElement || (root instanceof ShadowRoot ? root.host : null);
  }
  return matrix;
}

export function childAt(location: InputLocation, captured?: string | true): { ownerKey: string; location: InputLocation } | 'unavailable' | null {
  if (captured === true) return null; // Chrome will deliver the release in this document.
  const el = captured
    ? owners.get(captured)?.deref()
    : targetAt('points' in location ? location.points[0] : undefined);
  if (captured && !el?.isConnected) return 'unavailable';
  const isFrame = (node: Element | null | undefined) => node instanceof HTMLIFrameElement || node instanceof HTMLFrameElement;
  if (!captured && 'points' in location && location.points.slice(1).some((point) => {
    const other = targetAt(point);
    return other !== el && (isFrame(other) || isFrame(el));
  })) return 'unavailable';
  if (!(el instanceof HTMLIFrameElement || el instanceof HTMLFrameElement)) return null;
  if (!el.contentWindow) return captured ? 'unavailable' : null;
  if ('focus' in location) return { ownerKey: ownerKey(el), location };

  const matrix = frameTransform(el);
  if (!matrix) return 'unavailable';
  const rect = el.getBoundingClientRect();
  const css = getComputedStyle(el);
  const inset = { x: parseFloat(css.borderLeftWidth) + parseFloat(css.paddingLeft), y: parseFloat(css.borderTopWidth) + parseFloat(css.paddingTop) };
  const translate = (point: Point) => framePoint(point, rect, el.offsetWidth, el.offsetHeight, matrix, inset);
  const points: Point[] = [];
  for (const point of location.points) {
    const local = translate(point);
    if (!local) return 'unavailable';
    // A captured pointer can leave the frame's content box. Otherwise borders and padding
    // hit the owner in the parent document, and touch contacts must all take the same route.
    const outside = local.x < 0 || local.y < 0
      || local.x >= el.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight)
      || local.y >= el.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom);
    if (!captured && outside) return location.points.length > 1 ? 'unavailable' : null;
    points.push(local);
  }
  const paths = location.paths?.map((path) => path.map(translate));
  if (paths?.some((path) => path.includes(null))) return 'unavailable';
  return { ownerKey: ownerKey(el), location: { points, paths: paths?.map((path) => path.filter((point) => point !== null)) } };
}

/** Distance to a swept scroll segment, including the rounded ends. */
export function nearPath(x: number, y: number, path: Point[]): boolean {
  return path.some((from, index) => {
    const to = path[index + 1] ?? from;
    const dx = to.x - from.x;
    const dy = to.y - from.y;
    const lengthSquared = dx * dx + dy * dy;
    const progress = lengthSquared ? Math.max(0, Math.min(1, ((x - from.x) * dx + (y - from.y) * dy) / lengthSquared)) : 0;
    return Math.hypot(x - from.x - progress * dx, y - from.y - progress * dy) <= 2;
  });
}

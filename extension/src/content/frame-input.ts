import type { InputLocation, Point } from '../background/overlay-link.ts';

const ownerKeys = new WeakMap<Element, string>();
let lastOwner: { key: string; element: WeakRef<Element> } | undefined;

// Read by CDP in this document's extension world so it can identify the iframe owner
// without sharing identifiers or mutating elements in the page's world.
export function installFrameOwnerLookup(): void {
  Object.defineProperty(globalThis, '__overtakeInputFrameOwner', {
    value: (key: string) => lastOwner?.key === key ? lastOwner.element.deref() : undefined,
  });
}

function ownerKey(element: Element): string {
  let key = ownerKeys.get(element);
  if (!key) {
    key = crypto.randomUUID();
    ownerKeys.set(element, key);
  }
  lastOwner = { key, element: new WeakRef(element) };
  return key;
}

function shadowRoot(element: Element): ShadowRoot | null {
  return element instanceof HTMLElement ? chrome.dom.openOrClosedShadowRoot(element) : element.shadowRoot;
}

function targetAt(point?: Point): Element | null {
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

export function childAt(location: InputLocation): { ownerKey: string; location: InputLocation } | 'unavailable' | null {
  const el = targetAt('points' in location ? location.points[0] : undefined);
  const isFrame = (node: Element | null) => node instanceof HTMLIFrameElement || node instanceof HTMLFrameElement;
  if ('points' in location && location.points.slice(1).some((point) => {
    const other = targetAt(point);
    return other !== el && (isFrame(other) || isFrame(el));
  })) return 'unavailable';
  if (!(el instanceof HTMLIFrameElement || el instanceof HTMLFrameElement)) return null;
  if (!el.contentWindow) return null;
  if ('focus' in location) return { ownerKey: ownerKey(el), location };

  const matrix = frameTransform(el);
  if (!matrix) return 'unavailable';
  const rect = el.getBoundingClientRect();
  const css = getComputedStyle(el);
  const inset = { x: parseFloat(css.borderLeftWidth) + parseFloat(css.paddingLeft), y: parseFloat(css.borderTopWidth) + parseFloat(css.paddingTop) };
  const points: Point[] = [];
  for (const point of location.points) {
    const local = framePoint(point, rect, el.offsetWidth, el.offsetHeight, matrix, inset);
    if (!local) return 'unavailable';
    // Borders and padding hit the owner in the parent document. Touch contacts must all
    // take the same route.
    if (local.x < 0 || local.y < 0 || local.x >= el.clientWidth - parseFloat(css.paddingLeft) - parseFloat(css.paddingRight) ||
        local.y >= el.clientHeight - parseFloat(css.paddingTop) - parseFloat(css.paddingBottom)) return points.length || location.points.length > 1 ? 'unavailable' : null;
    points.push(local);
  }
  return { ownerKey: ownerKey(el), location: { points } };
}

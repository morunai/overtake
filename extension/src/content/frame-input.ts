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

/** Elements that hold a document of their own, always or at times. */
type Owner = HTMLIFrameElement | HTMLFrameElement | HTMLObjectElement | HTMLEmbedElement;

/** An <object> shows a document, a picture or its fallback content, and only the first has a window.
 *  An <embed> does not tell: the worker finds out (see `maybe`). */
function isOwner(node: Element | null | undefined): node is Owner {
  return node instanceof HTMLIFrameElement || node instanceof HTMLFrameElement || node instanceof HTMLEmbedElement
    || (node instanceof HTMLObjectElement && !!node.contentWindow);
}

/** `maybe`: the element may hold no document that takes a permit (a picture or a PDF viewer in an
 *  <embed> or <object>). The input then belongs to this document. */
export function childAt(location: InputLocation, captured?: string | true): { ownerKey: string; location: InputLocation; maybe?: true } | 'unavailable' | null {
  if (captured === true) return null; // Chrome will deliver the release in this document.
  const el = captured
    ? owners.get(captured)?.deref()
    : targetAt('points' in location ? location.points[0] : undefined);
  if (captured && !el?.isConnected) return 'unavailable';
  if (!captured && 'points' in location && location.points.slice(1).some((point) => {
    const other = targetAt(point);
    return other !== el && (isOwner(other) || isOwner(el));
  })) return 'unavailable';
  if (!isOwner(el)) return captured ? 'unavailable' : null;
  // A PDF is a document around a frame of Chrome's viewer.
  const embedded = el instanceof HTMLEmbedElement || el instanceof HTMLObjectElement || document.contentType === 'application/pdf';
  if (!(el instanceof HTMLEmbedElement) && !el.contentWindow) return captured ? 'unavailable' : null;
  const maybe = embedded ? { maybe: true as const } : {};
  if ('focus' in location) return { ownerKey: ownerKey(el), location, ...maybe };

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
  return { ownerKey: ownerKey(el), location: { points, paths: paths?.map((path) => path.filter((point) => point !== null)) }, ...maybe };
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

type Styles = Pick<CSSStyleDeclaration, 'transform' | 'scale' | 'rotate' | 'zoom' | 'borderLeftWidth' | 'borderRightWidth' | 'borderTopWidth' | 'borderBottomWidth'>;

/** Whether a style draws its element at its layout size and the right way up: no transform but a
 *  translation, no scale, rotate or zoom. */
function unscaled(s: Styles): boolean {
  if ((s.scale && s.scale !== 'none') || (s.rotate && s.rotate !== 'none')) return false;
  if (s.zoom && s.zoom !== '1' && s.zoom !== 'normal') return false;
  if (!s.transform || s.transform === 'none') return true;
  const m = /^matrix\(([^)]*)\)$/.exec(s.transform);
  if (!m) return false; // matrix3d: perspective, or a 3D rotation
  const [a, b, c, d] = m[1].split(',').map(Number);
  return a === 1 && b === 0 && c === 0 && d === 1;
}

/**
 * The element at `point` inside `target`'s shadow roots, closed ones included, or `target` itself
 * when the descent from the document does not pass through it (a pointer captured by another
 * element, say). It reads page elements through the platform's own functions only: a form in the
 * page can shadow its own methods and properties (DOM clobbering), and the page's shadow roots
 * and the document are no objects to ask by name either.
 */
export function innerTargetAt(target: Element, point: Point): Element {
  let el: Element | null = Document.prototype.elementFromPoint.call(document, point.x, point.y);
  let found = false;
  let last: Element | null = null;
  for (let i = 0; el && i < 64; i++) {
    last = el;
    if (el === target) found = true;
    const root = el instanceof HTMLElement ? chrome.dom.openOrClosedShadowRoot(el) : null;
    const inner: Element | null = root ? ShadowRoot.prototype.elementFromPoint.call(root, point.x, point.y) : null;
    if (!inner || inner === el) break;
    el = inner;
  }
  return found && last ? last : target;
}

/**
 * Whether a press at `point` (layout viewport coordinates, like the element's rects) is sure to
 * cause a pointerdown on `el`, the element at that point: not when it is on one of its scrollbars,
 * which Chrome may take on the compositor. Its client area is: a border is left out with the
 * scrollbars (a press there does cause a pointerdown, so that is no loss). The client size is in
 * the element's own, untransformed pixels, while its bounding rect is transformed: when the
 * element or an ancestor is scaled, rotated, skewed or zoomed, the two do not line up, and the
 * answer is true only for an element that has no scrollbar.
 */
export function inClientArea(el: Element, point: Point, styleOf: (e: Element) => Styles = (e) => getComputedStyle(e)): boolean {
  let transformed = false;
  for (let n: Element | null = el, i = 0; n && i < 1000 && !transformed; i++) {
    transformed = !unscaled(styleOf(n));
    n = n.assignedSlot ?? n.parentElement ?? ((n.getRootNode() as Partial<ShadowRoot>).host ?? null);
  }
  if (transformed) {
    const box = el as Partial<HTMLElement>;
    if (typeof box.offsetWidth !== 'number' || typeof box.offsetHeight !== 'number') return false;
    const s = styleOf(el);
    const px = (v: string) => parseFloat(v) || 0;
    const scrollbarX = box.offsetWidth - el.clientWidth - px(s.borderLeftWidth) - px(s.borderRightWidth);
    const scrollbarY = box.offsetHeight - el.clientHeight - px(s.borderTopWidth) - px(s.borderBottomWidth);
    return scrollbarX < 0.5 && scrollbarY < 0.5;
  }
  const r = el.getBoundingClientRect();
  const left = r.left + el.clientLeft;
  const top = r.top + el.clientTop;
  return point.x >= left && point.x < left + el.clientWidth && point.y >= top && point.y < top + el.clientHeight;
}

type ViewportDoc = Pick<Document, 'documentElement' | 'body' | 'compatMode' | 'scrollingElement'>;

/**
 * Whether a press at `point` (layout viewport coordinates) on `el`, the element there, is sure to
 * cause a pointerdown on it. Not on a scrollbar, of the viewport or of an element: Chrome may
 * scroll on the compositor without one. Not on a border either, which is no loss.
 */
export function pressLands(el: Element, point: Point, doc: ViewportDoc = document, styleOf?: (e: Element) => Styles): boolean {
  const root = doc.documentElement;
  // In quirks mode the body holds the viewport's size.
  const viewport = doc.compatMode === 'BackCompat' && doc.body ? doc.body : root;
  if (point.x < 0 || point.y < 0 || point.x >= viewport.clientWidth || point.y >= viewport.clientHeight) return false;
  // The element that scrolls the viewport (the root; the body in quirks mode, unless it scrolls
  // on its own) has the viewport's scrollbars, left out above. A body that scrolls on its own (the
  // root does not show its overflow) has scrollbars of its own: checked like any element. An
  // inline box has no scrollbar.
  if (el === root || el === doc.scrollingElement || (!el.clientWidth && !el.clientHeight)) return true;
  return inClientArea(el, point, styleOf);
}

// The mark on a screenshot: a box around one element, the rest dimmed, and a short text beside it
// (a note of a repro report that points at an element). In the colours of the recordings' column.

/** The element's box in CSS pixels of the view, `scale` image pixels per CSS pixel. */
export interface Mark { x: number; y: number; w: number; h: number; scale: number; text: string }

export function readMark(v: unknown): Mark | undefined {
  const m = v as Mark | undefined;
  if (!m || ![m.x, m.y, m.w, m.h, m.scale].every(Number.isFinite) || m.w <= 0 || m.h <= 0 || m.scale <= 0 || typeof m.text !== 'string') return undefined;
  return { x: m.x, y: m.y, w: m.w, h: m.h, scale: m.scale, text: m.text.slice(0, 1000) };
}

type Ctx = Pick<OffscreenCanvasRenderingContext2D, 'font' | 'textBaseline' | 'fillStyle' | 'strokeStyle' | 'lineWidth' | 'beginPath' | 'rect' | 'roundRect' | 'fill' | 'stroke' | 'fillText' | 'measureText'>;
const LINES = 4;
// Words, or single characters of scripts written without spaces.
const PIECES = /[\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]|[^\s\u3000-\u30ff\u3400-\u9fff\uf900-\ufaff\uff00-\uffef]+|\s+/g;

/** The text in lines of at most `max` pixels; what does not fit in LINES of them ends in "...". */
function wrap(ctx: Ctx, text: string, max: number): string[] {
  const wide = (s: string) => ctx.measureText(s).width > max;
  const out: string[] = [];
  let line = '';
  for (let piece of text.replace(/\s+/g, ' ').match(PIECES) ?? []) {
    if (line.trim() && wide(line + piece.trimEnd())) { out.push(line.trimEnd()); line = ''; }
    if (!line) piece = piece.trimStart();
    while (piece.length > 1 && wide(line + piece.trimEnd())) {
      let n = piece.length - 1;
      while (n > 1 && wide(piece.slice(0, n))) n--;
      out.push(piece.slice(0, n));
      piece = piece.slice(n);
    }
    line += piece;
  }
  if (line.trim()) out.push(line.trimEnd());
  if (out.length <= LINES) return out;
  let last = out[LINES - 1];
  while (last && wide(`${last}...`)) last = last.slice(0, -1);
  return [...out.slice(0, LINES - 1), `${last.trimEnd()}...`];
}

/** Draw the mark over an image of `width` x `height` pixels. */
export function drawMark(ctx: Ctx, width: number, height: number, m: Mark) {
  const u = Math.max(m.scale, width / 1440), pad = 6 * u, gap = 10 * u, edge = 8 * u, line = 3 * u;
  // The frame stays inside the picture, also around an element at its edge.
  const x0 = Math.max(line / 2, m.x * m.scale - pad), y0 = Math.max(line / 2, m.y * m.scale - pad);
  const x1 = Math.min(width - line / 2, (m.x + m.w) * m.scale + pad), y1 = Math.min(height - line / 2, (m.y + m.h) * m.scale + pad);
  ctx.beginPath(); ctx.rect(0, 0, width, height); ctx.roundRect(x0, y0, x1 - x0, y1 - y0, 8 * u);
  ctx.fillStyle = 'rgba(11,11,12,.55)'; ctx.fill('evenodd');
  ctx.beginPath(); ctx.roundRect(x0, y0, x1 - x0, y1 - y0, 8 * u);
  ctx.lineWidth = line; ctx.strokeStyle = '#e5243b'; ctx.stroke();

  ctx.font = `600 ${15 * u}px -apple-system, BlinkMacSystemFont, "SF Pro Text", Inter, system-ui, sans-serif`;
  ctx.textBaseline = 'top';
  const lines = wrap(ctx, m.text, Math.min(380 * u, width - 2 * edge - 34 * u));
  if (!lines.length) return;
  const w = Math.max(...lines.map((l) => ctx.measureText(l).width)) + 34 * u, h = lines.length * 21 * u + 17 * u;
  // Under the box, else above it, else (an element as tall as the view) inside it, at its bottom.
  const x = Math.max(edge, Math.min(x0, width - w - edge));
  const y = y1 + gap + h + edge <= height ? y1 + gap : y0 - gap - h >= edge ? y0 - gap - h : Math.max(edge, y1 - h - gap);
  ctx.beginPath(); ctx.roundRect(x, y, w, h, 8 * u);
  ctx.fillStyle = '#0b0b0c'; ctx.fill(); ctx.lineWidth = u; ctx.strokeStyle = '#3f3f46'; ctx.stroke();
  ctx.beginPath(); ctx.roundRect(x + 10 * u, y + 10 * u, 3 * u, h - 20 * u, 1.5 * u);
  ctx.fillStyle = '#e5243b'; ctx.fill();
  ctx.fillStyle = '#f4f4f5';
  lines.forEach((l, i) => ctx.fillText(l, x + 22 * u, y + (11 + i * 21) * u));
}

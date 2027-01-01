// screenshot() and emulate() of a browser_run script: their options, and the images that come back
// with the result of the run.
import { z } from 'zod';
import { OvertakeError, ErrorCode } from '../shared/protocol.ts';
import type { Engine } from './engine.ts';
import { contentBytes, MAX_RESULT_BYTES, type Content, type ToolResult } from './result-size.ts';

/** Options of browser_screenshot, without tabId and target. */
export const screenshotShape = {
  fullPage: z.boolean().default(false), format: z.enum(['png', 'jpeg', 'webp']).default('png'), quality: z.number().int().min(1).max(100).optional(),
  path: z.string().optional().describe('Absolute path to save to; the image is then not returned unless inline is true.'),
  overwrite: z.boolean().optional().describe('Replace an existing file.'),
  inline: z.boolean().optional().describe('Return the image. Default: only without path.'), includeOverlay: z.boolean().default(false),
  hiDpi: z.boolean().default(false).describe('Device pixels (sharper).'),
};
/** Options of browser_emulate, without tabId. */
export const emulateShape = {
  device: z.string().optional(), width: z.number().int().optional(), height: z.number().int().optional(), deviceScaleFactor: z.number().optional(), mobile: z.boolean().optional(), userAgent: z.string().optional(), touch: z.boolean().optional(), colorScheme: z.enum(['light', 'dark']).optional(), offline: z.boolean().optional(), reset: z.boolean().optional(),
};

// Strict: what a script sends is not checked by the SDK, and a misspelled option must not be lost.
const screenshotOptions = z.strictObject({ ...screenshotShape, target: z.string().trim().min(1).optional() });
const emulateOptions = z.strictObject(emulateShape);

function read<T>(op: string, schema: z.ZodType<T>, v: unknown): T {
  const r = schema.safeParse(v);
  if (r.success) return r.data;
  const why = r.error.issues.slice(0, 3).map((i) => `${i.path.length ? `${i.path.join('.')}: ` : ''}${i.message}`).join('; ');
  throw new OvertakeError(ErrorCode.BAD_REQUEST, `${op}() takes the options of browser_${op}. ${why.slice(0, 300)}`);
}

export function readScreenshot(v: unknown) {
  const o = read('screenshot', screenshotOptions, v ?? {});
  return { ...o, inline: o.inline ?? !o.path };
}
export const readEmulation = (v: unknown) => read('emulate', emulateOptions, v);

const MAX_IMAGES = 6;
/** How many of the images left out are named one by one. */
const MAX_NAMED = 10;

type Shot = Awaited<ReturnType<Engine['screenshot']>>;
type Image = { step: number; label: string; data: string; mimeType: string; savedTo?: string };

/** The images a run took for its result, the first ones up to the limits, and why others are not there. */
export class RunImages {
  readonly images: Image[] = [];
  readonly leftOut: string[] = [];
  #chars = 0;

  add(step: number, args: ReturnType<typeof readScreenshot>, r: Shot) {
    const image = r.data ? { data: r.data, mimeType: r.mimeType, scale: r.scale } : r.small;
    if (!image) return this.#skip(step, r.note ?? 'no image', r.savedTo);
    if (this.images.length >= MAX_IMAGES) return this.#skip(step, `a run returns at most ${MAX_IMAGES} images`, r.savedTo);
    // Held in memory until the run ends: no more than could be returned at all.
    if (this.#chars + image.data.length > MAX_RESULT_BYTES) return this.#skip(step, NO_ROOM, r.savedTo);
    this.#chars += image.data.length;
    const of = args.target ? ` of ${args.target.slice(0, 80)}` : args.fullPage ? ' of the full page' : '';
    this.images.push({
      step, data: image.data, mimeType: image.mimeType, savedTo: r.savedTo,
      label: `Step ${step}: screenshot${of}, scale ${image.scale}${r.savedTo ? `, saved to ${r.savedTo}` : ''}.${r.note ? ` ${r.note}` : ''}`,
    });
  }

  skipLast() {
    const i = this.images.pop();
    if (i) this.#skip(i.step, NO_ROOM, i.savedTo);
  }

  #skip(step: number, why: string, savedTo: string | undefined) {
    this.leftOut.push(`step ${step}: ${why}${savedTo ? ` (saved to ${savedTo})` : ' (not saved: pass path)'}`);
  }
}
const NO_ROOM = 'no room left in the result';

/** The result of a run with its images after the receipt and the snapshot. Images that do not fit are
 *  left out, and the receipt says which: capResult would leave out everything but the receipt. */
export function attachImages(result: ToolResult, images: RunImages): ToolResult {
  if (!images.images.length && !images.leftOut.length) return result;
  for (;;) {
    const content: Content[] = [...result.content];
    const out = images.leftOut;
    if (out.length && content[0].type === 'text') {
      const named = [...out.slice(0, MAX_NAMED), ...(out.length > MAX_NAMED ? [`and ${out.length - MAX_NAMED} more`] : [])];
      content[0] = { type: 'text', text: JSON.stringify({ ...JSON.parse(content[0].text), imagesLeftOut: named }, null, 1) };
    }
    for (const i of images.images) content.push({ type: 'text', text: i.label }, { type: 'image', data: i.data, mimeType: i.mimeType });
    if (!images.images.length || contentBytes(content) <= MAX_RESULT_BYTES) return { ...result, content };
    images.skipLast();
  }
}

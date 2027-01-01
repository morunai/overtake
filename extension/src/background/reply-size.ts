// Replies to the broker that are too large for Chrome, and the smaller copy of a large screenshot.
import { ErrorCode, type ExtensionToBroker } from '../../../shared/protocol.ts';

/** The most Chrome passes from an extension to a native host in one message. */
const MAX_MESSAGE = 64 * 1024 * 1024;
/** Room for the message around the images. */
const MARGIN = 100_000;

/** What to answer instead when the reply to request `id` could not be posted. Small and without
 *  anything of the reply, so it can be posted itself. */
export function unsentReply(id: number, why: unknown): ExtensionToBroker {
  const text = why instanceof Error ? why.message : String(why);
  const error = /maximum allowed size/i.test(text)
    ? { code: ErrorCode.RESULT_TOO_LARGE, message: 'The command ran, but its result is over the 64 MB that Chrome passes on. Do not repeat it as it was: ask for less (a slice, fewer fields), or for a screenshot leave out hiDpi, take one element or use format jpeg.' }
    : { code: ErrorCode.INTERNAL, message: `The command ran, but its result could not be passed on: ${text.slice(0, 200)}` };
  return { t: 'res', id, ok: false, error };
}

/** A copy of the image `data` (base64) of at most `maxBytes`: at CSS scale, then a half and a quarter
 *  of it. `scale` is the image's pixels per CSS pixel, `scaled` draws it smaller by a factor. Null
 *  when the image fits as it is, no copy does, or both would not fit in one reply. */
export async function smallerCopy(data: string, maxBytes: number, scale: number, scaled: (factor: number) => Promise<string>): Promise<{ data: string; factor: number } | null> {
  const chars = Math.ceil(maxBytes / 3) * 4;
  if (data.length <= chars || data.length + chars > MAX_MESSAGE - MARGIN) return null;
  const css = Math.min(1, 1 / scale);
  for (const factor of [css, css / 2, css / 4]) {
    const copy = await scaled(factor);
    if (copy.length <= chars) return { data: copy, factor };
  }
  return null;
}

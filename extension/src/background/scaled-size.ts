// The size of a screenshot scaled to CSS pixels.

export interface Size { width: number; height: number }

/** An image of `width` x `height` pixels scaled by `factor`. `view`, the size the page gives its
 *  view in CSS pixels (innerWidth x innerHeight), wins when it is within a pixel: the page rounds
 *  it down, so 719 device pixels at 80% browser zoom (898.75 CSS pixels) make a view of 898. */
export function scaledSize(width: number, height: number, factor: number, view?: Size): Size {
  const fit = (exact: number, wanted: number | undefined) =>
    Math.max(1, wanted !== undefined && Math.abs(wanted - exact) < 1 ? wanted : Math.round(exact));
  return { width: fit(width * factor, view?.width), height: fit(height * factor, view?.height) };
}

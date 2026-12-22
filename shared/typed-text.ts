// Comparing what was typed with what a field shows.

/** Letters and digits only: a field may format the text (spaces, dashes, upper case). */
export const bare = (s: string): string => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

/**
 * Whether a field that was cleared and then typed into holds text that is not the new one: the old
 * text the page put back (`was`), or something else it put there (`back`, "1" in an empty quantity,
 * say), with what went in of the new text in or beside it. Not when the field shows only the new
 * text, or when what the page put there gave way to it (a "0", a mask). A fixed prefix ("+1") looks
 * the same as an old text and counts.
 */
export function putBack(now: string, text: string, was: string, back: string): boolean {
  const [n, t] = [bare(now), bare(text)];
  if (t.startsWith(n)) return false;
  // `o` with the new text in or beside it. Only the start of the text when the field cut it.
  const around = (o: string) => {
    const size = n.length - o.length;
    if (!o || size < 0 || (n.includes(t) && size !== t.length)) return false;
    for (let i = 0; i <= o.length; i++) if (n.startsWith(o.slice(0, i)) && n.endsWith(o.slice(i)) && t.startsWith(n.slice(i, i + size))) return true;
    return false;
  };
  // Nothing typed: the page may show an empty field its own way.
  return around(bare(was)) || (text !== '' && around(bare(back)));
}

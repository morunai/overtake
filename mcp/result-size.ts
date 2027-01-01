// Keeps a tool result small enough for the client to read.

export type Content = { type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string };
export type ToolResult = { content: Content[]; isError?: boolean };

/** The MCP SDK's stdio client reads into a 10 MiB buffer and closes the connection when a message
 *  does not fit. That ends this server, and with it the agent's hold on its Spaces. The rest is
 *  room for the message around the result and for a notice added to it. */
export const MAX_RESULT_BYTES = 8_000_000;
/** How much of an error message that is too large is kept. */
const ERROR_CHARS = 4000;

/** Bytes the content takes in the message: escaped JSON in UTF-8. Past the limit the plain size is
 *  enough (and a very long string could not be serialized at all). */
export function contentBytes(content: Content[]): number {
  const plain = content.reduce((n, c) => n + Buffer.byteLength(c.type === 'text' ? c.text : c.data), 0);
  return plain > MAX_RESULT_BYTES ? plain : Buffer.byteLength(JSON.stringify(content));
}

/** The result, or what can be said instead when it is too large. An error keeps its code and the
 *  start of its message; an action keeps its receipt (the first part) without the snapshot. */
export function capResult(r: ToolResult): ToolResult {
  const bytes = contentBytes(r.content);
  if (bytes <= MAX_RESULT_BYTES) return r;
  const mb = `${(bytes / 1e6).toFixed(1)} MB, the limit is ${MAX_RESULT_BYTES / 1e6} MB`;
  const [first] = r.content;
  if (r.isError) {
    const message = r.content.find((c) => c.type === 'text')?.text ?? '';
    const start = message.length > ERROR_CHARS ? `${message.slice(0, ERROR_CHARS)}...` : message;
    return { isError: true, content: [{ type: 'text', text: `${start} (cut: the error was ${mb})` }] };
  }
  if (r.content.length > 1 && contentBytes([first]) <= MAX_RESULT_BYTES) {
    return { content: [first, { type: 'text', text: `RESULT_TOO_LARGE: the rest of this result was left out (${mb}). The call ran and its receipt is above: do not repeat it to get the rest. To see the page, use browser_snapshot with a root.` }] };
  }
  return { isError: true, content: [{ type: 'text', text: `RESULT_TOO_LARGE: The call ran, but its result is too large to return (${mb}). What it does may already have taken effect: check that before you repeat it, and then ask for less (fewer rows or fields, a slice, one element or frame).` }] };
}

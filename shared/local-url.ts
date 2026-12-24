// Which URLs open a document read from this computer's disk, or a page of an extension. Used by the MCP server (to refuse
// them up front) and by the extension, which also watches what Space tabs actually load.

/** Whether url would show a local file as a page: file:, view-source: of one, and the forms
 *  that wrap a file: origin (filesystem:file:, blob:file:), plus Chrome OS external files and
 *  Android content: URLs. From any such page, script and links reach other files on the
 *  computer (a folder listing links to its parent), so none is safe to hand an agent.
 *  Chrome ignores tabs and newlines in a URL and spaces before it, and schemes are case-blind. */
export function isLocalUrl(url: unknown): boolean {
  return typeof url === 'string' && /^(file|externalfile|content):/.test(innerUrl(url));
}

/** Whether url is a page of an extension (of the one with this id, when given). */
export function isExtensionUrl(url: unknown, id?: string): boolean {
  if (typeof url !== 'string') return false;
  const m = /^chrome-extension:[\\/]*([^\\/?#]*)/.exec(innerUrl(url));
  return !!m && (id === undefined || m[1] === id);
}

/** The URL as Chrome reads its scheme, without what wraps it. */
function innerUrl(url: string): string {
  const trim = (s: string) => s.replace(/^[\x00-\x20]+/, '');
  let s = trim(url.replace(/[\t\n\r]/g, '')).toLowerCase();
  while (s.startsWith('view-source:')) s = trim(s.slice('view-source:'.length));
  for (const wrapper of ['filesystem:', 'blob:']) {
    if (s.startsWith(wrapper)) s = trim(s.slice(wrapper.length));
  }
  return s;
}

/** Whether url opens Chrome's blank page. */
export function isBlankUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  try { return /^about:blank(?=[?#]|$)/.test(new URL(url).href); } catch { return false; }
}

/** Why no navigation of an agent may go to url, or null when it may. A javascript: URL opens no page:
 *  it runs in the one that is there, whenever that gets to it. */
export function refusedPageUrl(url: unknown): string | null {
  if (typeof url !== 'string') return null;
  if (isLocalUrl(url)) return localPageMessage(url);
  if (isExtensionUrl(url)) return `${url.slice(0, 200)} is not allowed: agents do not open pages of extensions.`;
  // Other about: pages are Chrome's own.
  if (innerUrl(url).startsWith('about:') && !isBlankUrl(url)) return `${url.slice(0, 200)} is not allowed: of the about: pages, agents open only about:blank.`;
  return innerUrl(url).startsWith('javascript:') ? 'javascript: URLs are not allowed: they open no page. Use browser_evaluate to run script in the page.' : null;
}

/** Why a local URL is refused, for the agent. */
function localPageMessage(url: string): string {
  return `${url.slice(0, 200)} is not allowed: a local file opened as a page can open any other file on this computer. Serve the folder over http (for example npx serve <folder>) and open that, or use browser_upload to give a file to a page.`;
}

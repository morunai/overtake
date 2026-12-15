// Which URLs open a document read from this computer's disk. Used by the MCP server (to refuse
// them up front) and by the extension, which also watches what Space tabs actually load.

/** Whether url would show a local file as a page: file:, view-source: of one, and the forms
 *  that wrap a file: origin (filesystem:file:, blob:file:), plus Chrome OS external files and
 *  Android content: URLs. From any such page, script and links reach other files on the
 *  computer (a folder listing links to its parent), so none is safe to hand an agent.
 *  Chrome ignores tabs and newlines in a URL and spaces before it, and schemes are case-blind. */
export function isLocalUrl(url: unknown): boolean {
  if (typeof url !== 'string') return false;
  const trim = (s: string) => s.replace(/^[\x00-\x20]+/, '');
  let s = trim(url.replace(/[\t\n\r]/g, '')).toLowerCase();
  while (s.startsWith('view-source:')) s = trim(s.slice('view-source:'.length));
  for (const wrapper of ['filesystem:', 'blob:']) {
    if (s.startsWith(wrapper)) s = trim(s.slice(wrapper.length));
  }
  return /^(file|externalfile|content):/.test(s);
}

/** Why a local URL is refused, for the agent. */
export function localPageMessage(url: string): string {
  return `${url.slice(0, 200)} is not allowed: a local file opened as a page can open any other file on this computer. Serve the folder over http (for example npx serve <folder>) and open that, or use browser_upload to give a file to a page.`;
}

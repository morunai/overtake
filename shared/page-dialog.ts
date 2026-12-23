// The wording for an open JavaScript dialog (alert, confirm, prompt, beforeunload), shared by the
// extension, which refuses and ends commands because of one, and the MCP server.

/** `lost`: the debugger session that saw it open has ended. The dialog stays open, and only the user
 *  can answer it. */
export interface PageDialog { type: string; message: string; lost?: boolean }

/** Names the dialog and what to do about it. The dialog's own text is the page's: quoted, capped. */
export function dialogOpenText(d: PageDialog): string {
  const says = d.message ? `: ${JSON.stringify(d.message.slice(0, 200))}` : '';
  if (d.lost) return `A JavaScript ${d.type} dialog is open${says}. The debugger was detached since it opened, so browser_dialog cannot answer it, only the user can: hand off (space_handoff)${d.type === 'beforeunload' ? '' : ', or leave the page with browser_navigate'}. Until then the page answers nothing.`;
  const how = d.type === 'beforeunload' ? 'accepts it (leaves the page) or dismisses it (stays)' : 'accepts or dismisses it';
  return `A JavaScript ${d.type} dialog is open${says}. The page answers nothing until browser_dialog ${how}.`;
}

// The wording for an open JavaScript dialog (alert, confirm, prompt, beforeunload), shared by the
// extension, which refuses and ends commands because of one, and the MCP server.

export interface PageDialog { type: string; message: string }

/** Names the dialog and what to do about it. The dialog's own text is the page's: quoted, capped. */
export function dialogOpenText(d: PageDialog): string {
  const says = d.message ? `: ${JSON.stringify(d.message.slice(0, 200))}` : '';
  const how = d.type === 'beforeunload' ? 'accepts it (leaves the page) or dismisses it (stays)' : 'accepts or dismisses it';
  return `A JavaScript ${d.type} dialog is open${says}. The page answers nothing until browser_dialog ${how}.`;
}

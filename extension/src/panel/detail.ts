// Detail requests can complete after the panel switches tabs or selects another request.
export function isCurrentDetail(tabId: number | null | undefined, selected: string | null, reply: { tabId: unknown; id: unknown }): boolean {
  return tabId !== null && tabId !== undefined && selected !== null && reply.tabId === tabId && reply.id === selected;
}

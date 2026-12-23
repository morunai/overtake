export type RecentDownload = { url: string; finalUrl: string; at: number };

// Chrome may report the tab closing a little before the download appears.
export function matchesDownload(url: string, closedAt: number, download: RecentDownload): boolean {
  const age = closedAt - download.at;
  return !!url && age >= -3000 && age <= 10_000 && (url === download.url || url === download.finalUrl);
}

export function downloadCloseMessage(tabId: number) {
  return `Tab ${tabId} closed itself after its page started a download (Chrome closes a tab that only opened a download). Use browser_downloads to wait for or save the file.`;
}

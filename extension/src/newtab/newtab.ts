// Shown in place of an empty tab that the person opens in a Space while its agent works
// (noticeNewTab in background/main.ts).
const ask = (action: 'name' | 'move' | 'stay') => chrome.runtime.sendMessage({ type: 'overtake:newtab', action });

void ask('name').then((name) => {
  if (typeof name === 'string') document.getElementById('title')!.textContent = `An agent works in this window: ${name}`;
}).catch(() => {});
for (const id of ['move', 'stay'] as const) document.getElementById(id)!.addEventListener('click', () => void ask(id).catch(() => {}));

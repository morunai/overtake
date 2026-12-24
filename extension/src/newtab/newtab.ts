// Shown in place of an empty tab that the person opens in a Space while its agent works
// (noticeNewTab in background/main.ts).
const ask = (action: 'name' | 'move' | 'stay') => chrome.runtime.sendMessage({ type: 'overtake:newtab', action });
const buttons = (['move', 'stay'] as const).map((id) => document.getElementById(id) as HTMLButtonElement);

/** Without a name the page is not true any more, and the background replaces it. */
async function check() {
  const name: unknown = await ask('name').catch(() => null);
  if (typeof name === 'string') document.getElementById('space')!.textContent = `Space: ${name}`;
}
void check();
const recheck = () => { if (!document.hidden) void check(); };
document.addEventListener('visibilitychange', recheck);
setInterval(recheck, 2000);

for (const b of buttons) b.addEventListener('click', async () => {
  for (const x of buttons) x.disabled = true;
  await ask(b.id as 'move' | 'stay').catch(() => {});
  for (const x of buttons) x.disabled = false; // still here: it did not work
});

// Classic script in <head>: sets the theme before first paint. A copy of the stored choice in
// localStorage applies synchronously. Without one (first run, or cleared site data) the page
// is hidden until chrome.storage.local answers; meanwhile it uses the system theme, which is
// right for everyone on Auto.
import { apply, loadChoice, readMirror, writeMirror } from './theme.ts';

const root = document.documentElement;
const dark = matchMedia('(prefers-color-scheme: dark)');
const mirror = readMirror();
apply(root, mirror ?? 'auto', dark.matches);
if (mirror === null) {
  root.classList.add('theme-pending');
  const done = () => root.classList.remove('theme-pending');
  setTimeout(done, 2000);
  void loadChoice().then((c) => {
    if (c) {
      apply(root, c, dark.matches);
      writeMirror(c);
    }
    done();
  });
}

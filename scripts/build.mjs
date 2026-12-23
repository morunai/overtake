// Builds the MV3 extension into dist/extension, or into the folder given with --out DIR
// (scripts/release-files.mjs builds a release's extension that way).
import { build } from 'esbuild';
import { mkdirSync, copyFileSync, rmSync, existsSync, readdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outArg = process.argv.indexOf('--out');
if (outArg >= 0 && !process.argv[outArg + 1]) throw new Error('--out needs a folder');
const out = outArg >= 0 ? resolve(process.argv[outArg + 1]) : join(root, 'dist', 'extension');
// Only the default build folder is cleared. A folder given with --out must be new or empty:
// this script never deletes a folder it did not create.
if (outArg < 0) rmSync(out, { recursive: true, force: true });
else if (existsSync(out) && readdirSync(out).length) throw new Error(`--out ${out} is not empty; give a new or empty folder.`);
mkdirSync(join(out, 'icons'), { recursive: true });

const common = { absWorkingDir: root, bundle: true, target: 'chrome125', sourcemap: 'linked', logLevel: 'warning', legalComments: 'none' };
await build({ ...common, entryPoints: { background: join(root, 'extension/src/background/main.ts') }, format: 'esm', outdir: out });
await build({ ...common, entryPoints: { overlay: join(root, 'extension/src/content/overlay.ts'), 'theme-init': join(root, 'extension/src/overview/theme-init.ts') }, format: 'iife', outdir: out });
await build({
  ...common,
  entryPoints: { overview: join(root, 'extension/src/overview/overview.ts'), panel: join(root, 'extension/src/panel/panel.ts'), newtab: join(root, 'extension/src/newtab/newtab.ts') },
  format: 'esm',
  outdir: out,
});
for (const [src, dst] of [
  ['extension/manifest.json', 'manifest.json'],
  ['extension/src/overview/overview.html', 'overview.html'],
  ['extension/src/overview/overview.css', 'overview.css'],
  ['extension/src/newtab/newtab.html', 'newtab.html'],
  ['extension/src/panel/panel.html', 'panel.html'],
  ['extension/src/panel/panel.css', 'panel.css'],
]) copyFileSync(join(root, src), join(out, dst));

// Toolbar and extension icons: the Overtake mark, pre-rendered at each size.
for (const s of [16, 32, 48, 128]) copyFileSync(join(root, 'extension/icons', `icon${s}.png`), join(out, 'icons', `icon${s}.png`));
console.log('built', out);

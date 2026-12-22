// Builds the files of a release (docs/auto-update.md) from this checkout:
//
//   broker.mjs              the native host, one self-contained file
//   mcp/server.mjs          what agent clients start: the launcher (mcp/launcher.ts)
//   mcp/server-main.mjs     the MCP server behind it, with mcp/run-worker.mjs and mcp/recording-player.html
//   extension/              the built extension
//   bin/recover.mjs         the launcher's recovery script (the updater refreshes ~/.overtake/bin/recover.mjs from it)
//   manifest.json           version, protocol range, SHA-256 of every other file
//
// Used by scripts/build-release.mjs (the tarball a GitHub release carries) and by
// scripts/install.mjs (installing from a checkout).

import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative, sep } from 'node:path';
import { MIN_SESSION_VERSION, OVERTAKE_VERSION } from '../shared/version.ts';
import { PROTOCOL_VERSION, MIN_PROTOCOL_VERSION } from '../shared/protocol.ts';
import { MANIFEST_NAME, makeManifest } from '../bridge/release.ts';

/** esbuild options for a Node ESM bundle. The sigstore libraries are CommonJS: they need a
 *  real require() for Node's built-in modules. */
export function nodeBundle(root, entry, outfile, label) {
  return {
    absWorkingDir: root, entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', target: 'node24', outfile, logLevel: 'warning',
    legalComments: 'none',
    banner: { js: `// ${label}\nimport { createRequire as __overtakeRequire } from 'node:module';\nconst require = __overtakeRequire(import.meta.url);` },
  };
}

function walk(dir, base = dir, out = new Map()) {
  for (const name of readdirSync(dir).sort()) {
    const p = join(dir, name);
    if (statSync(p).isDirectory()) walk(p, base, out);
    else out.set(relative(base, p).split(sep).join('/'), readFileSync(p));
  }
  return out;
}

/** The release's files, by path, including manifest.json. */
export async function releaseFiles(root) {
  const pkg = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
  const ext = JSON.parse(readFileSync(join(root, 'extension', 'manifest.json'), 'utf8'));
  if (pkg.version !== OVERTAKE_VERSION || ext.version !== OVERTAKE_VERSION) {
    throw new Error(`versions differ: package.json ${pkg.version}, extension/manifest.json ${ext.version}, shared/version.ts ${OVERTAKE_VERSION}`);
  }
  const dir = mkdtempSync(join(tmpdir(), 'overtake-release-'));
  try {
    const gen = `Overtake ${OVERTAKE_VERSION}`;
    await build(nodeBundle(root, join(root, 'bridge', 'broker.ts'), join(dir, 'broker.mjs'), `${gen} broker`));
    // Clients are registered with mcp/server.mjs, so that is the launcher's name.
    await build(nodeBundle(root, join(root, 'mcp', 'launcher.ts'), join(dir, 'mcp', 'server.mjs'), `${gen} MCP launcher`));
    await build(nodeBundle(root, join(root, 'mcp', 'server.ts'), join(dir, 'mcp', 'server-main.mjs'), `${gen} MCP server`));
    await build(nodeBundle(root, join(root, 'mcp', 'run-worker.ts'), join(dir, 'mcp', 'run-worker.mjs'), `${gen} browser_run worker`));
    execFileSync(process.execPath, [join(root, 'scripts', 'build.mjs'), '--out', join(dir, 'extension')], { stdio: 'ignore' });
    const files = walk(dir);
    files.set('bin/recover.mjs', readFileSync(join(root, 'bridge', 'recover.mjs')));
    files.set('mcp/recording-player.html', readFileSync(join(root, 'mcp', 'recording-player.html')));
    const manifest = makeManifest(OVERTAKE_VERSION, { min: MIN_PROTOCOL_VERSION, max: PROTOCOL_VERSION }, files, MIN_SESSION_VERSION);
    files.set(MANIFEST_NAME, Buffer.from(JSON.stringify(manifest, null, 1) + '\n'));
    return { version: OVERTAKE_VERSION, files };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

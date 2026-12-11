#!/usr/bin/env node
// Builds the landing page's copy of the agent field (the dot field drawn while an agent drives),
// straight from the extension source, so the page shows the same effect as a real Space.
//   node scripts/build-site.mjs
import { build } from 'esbuild';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
await build({
  stdin: { contents: "import { AgentField } from './extension/src/content/agent-field.ts'; window.OvertakeField = AgentField;", resolveDir: root, loader: 'ts' },
  bundle: true, minify: true, format: 'iife', target: 'es2022', legalComments: 'none',
  outfile: join(root, 'site', 'assets', 'field.js'),
  banner: { js: '/* Overtake agent field, built from extension/src/content/agent-field.ts by scripts/build-site.mjs. MIT. */' },
  logLevel: 'info',
});

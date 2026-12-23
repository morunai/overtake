#!/usr/bin/env node
// Builds the release tarball for the version in package.json (docs/auto-update.md):
//
//   node scripts/build-release.mjs [--out DIR]     default DIR: dist/release
//
// Writes DIR/overtake-<version>.tar.gz and prints its path and SHA-256. The release workflow
// (.github/workflows/release.yml) attests that file and uploads it with the attestation's
// Sigstore bundle, overtake-<version>.tar.gz.sigstore.json.

import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { releaseFiles } from './release-files.mjs';
import { writeTarGz } from '../bridge/tar.ts';
import { checkRelease, sha256, tarballName } from '../bridge/release.ts';
import { readTarGz } from '../bridge/tar.ts';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const outArg = process.argv.indexOf('--out');
const out = outArg >= 0 && process.argv[outArg + 1] ? resolve(process.argv[outArg + 1]) : join(root, 'dist', 'release');

const { version, files } = await releaseFiles(root);
const tarball = writeTarGz(files);
// The updater's own checks, run on what is about to be published.
checkRelease(readTarGz(tarball), version);
mkdirSync(out, { recursive: true });
const path = join(out, tarballName(version));
writeFileSync(path, tarball);
console.log(`${path}\nsha256 ${sha256(tarball)}\nversion ${version}`);

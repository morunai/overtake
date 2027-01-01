#!/usr/bin/env node
// Splits the e2e files (tests/e2e/*.test.ts) into CI shards of about the same running time.
//
//   node scripts/e2e-shard.mjs <shard> <total>    print the files of shard <shard> (1-based)
//
// Files in WEIGHTS are placed by their measured duration: longest first, each on the shard
// with the least time so far. A file not in WEIGHTS goes to a shard picked by a hash of its
// name, so it always runs somewhere and adding it does not move the other files. Every file
// lands in exactly one shard (tests/unit/e2e-shard.test.ts). After adding or changing a slow
// file, update its weight from a CI log.
import { readdirSync } from 'node:fs';
import { join } from 'node:path';

export const E2E_DIR = join(import.meta.dirname, '..', 'tests', 'e2e');

/**
 * Seconds per file, from the summary of one CI job that ran them all (Linux x86_64 on Xvfb, run
 * 51023127229, 2026-12-22): the first attempt of each.
 */
export const WEIGHTS = {
  'acceptance.test.ts': 174,
  'agent-field.test.ts': 32,
  'cdp-scope.test.ts': 10,
  'close-space.test.ts': 34,
  'covered-targets.test.ts': 34,
  'dialogs.test.ts': 34,
  'dock-persistence.test.ts': 11,
  'download-save.test.ts': 45,
  'emulation-hidpi.test.ts': 23,
  'emulation.test.ts': 56,
  'files.test.ts': 15,
  'focus-guard.test.ts': 7,
  'foreign-extension.test.ts': 11,
  'frame-stalls.test.ts': 75,
  'hand-over.test.ts': 123,
  'handoff-notice.test.ts': 12,
  'human-hold.test.ts': 22,
  'human-input-race.test.ts': 50,
  'iframes.test.ts': 112,
  'input-blocked.test.ts': 32,
  'input-deadline.test.ts': 46,
  'isolation.test.ts': 9,
  'launcher.test.ts': 17,
  'local-files.test.ts': 16,
  'navigate-input.test.ts': 16,
  'overview-theme.test.ts': 16,
  'overview.test.ts': 15,
  'panel.test.ts': 11,
  'preview-capture.test.ts': 37,
  'record-control.test.ts': 43,
  'record-start-restart.test.ts': 8,
  'record.test.ts': 46,
  'release-smoke.test.ts': 63,
  'report.test.ts': 18,
  'restore-spaces.test.ts': 32,
  'results.test.ts': 112,
  'rewritten-document.test.ts': 25,
  'screenshot-settle.test.ts': 10,
  'type-focus.test.ts': 192,
  'type-refused.test.ts': 39,
};

/**
 * The e2e test files, by file name, sorted. A name with anything but letters, digits, dots,
 * dashes and underscores is refused: `node --test` would read glob characters as a pattern
 * (and could run other files or none), and the CI log would print control characters as is.
 */
export function e2eFiles(dir = E2E_DIR) {
  const files = readdirSync(dir).filter((f) => f.endsWith('.test.ts')).sort();
  const bad = files.filter((f) => !/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(f));
  if (bad.length) throw new Error(`e2e file names may use only letters, digits, '.', '-' and '_': ${bad.map((f) => JSON.stringify(f)).join(', ')}`);
  return files;
}

/** 32-bit FNV-1a: a stable hash that does not depend on the Node version. */
function fnv1a(s) {
  let h = 0x811c9dc5;
  for (const b of Buffer.from(s, 'utf8')) h = Math.imul(h ^ b, 0x01000193) >>> 0;
  return h;
}

/** Splits `files` into `total` shards: an array of `total` sorted lists of file names. */
export function assignShards(files, total, weights = WEIGHTS) {
  if (!Number.isInteger(total) || total < 1) throw new Error(`invalid shard total: ${total}`);
  const shards = Array.from({ length: total }, () => []);
  const load = new Array(total).fill(0);
  const known = files.filter((f) => Object.hasOwn(weights, f));
  known.sort((a, b) => weights[b] - weights[a] || (a < b ? -1 : a > b ? 1 : 0));
  for (const f of known) {
    let i = 0;
    for (let j = 1; j < total; j++) if (load[j] < load[i]) i = j;
    shards[i].push(f);
    load[i] += weights[f];
  }
  for (const f of files) if (!Object.hasOwn(weights, f)) shards[fnv1a(f) % total].push(f);
  for (const s of shards) s.sort();
  return shards;
}

/** The file names of shard `shard` (1-based) of `total`. */
export function shardFiles(shard, total, files = e2eFiles()) {
  if (!Number.isInteger(total) || total < 1) throw new Error(`invalid shard total: ${total}`);
  if (!Number.isInteger(shard) || shard < 1 || shard > total) throw new Error(`invalid shard ${shard} of ${total}`);
  return assignShards(files, total)[shard - 1];
}

/** Parses `<shard> <total>` given as strings; throws on anything but whole numbers in range. */
export function parseShard(shardText, totalText) {
  const num = (s) => (/^[1-9][0-9]*$/.test(String(s ?? '')) ? Number(s) : NaN);
  const shard = num(shardText);
  const total = num(totalText);
  if (!Number.isInteger(total) || !Number.isInteger(shard) || shard > total) {
    throw new Error(`expected <shard> <total> with 1 <= shard <= total, got ${JSON.stringify(shardText)} ${JSON.stringify(totalText)}`);
  }
  return { shard, total };
}

if (import.meta.main) {
  try {
    const { shard, total } = parseShard(process.argv[2], process.argv[3]);
    for (const f of shardFiles(shard, total)) console.log(join('tests', 'e2e', f));
  } catch (e) {
    console.error(`e2e-shard: ${e instanceof Error ? e.message : e}`);
    process.exit(2);
  }
}

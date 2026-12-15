#!/usr/bin/env node
// Runs one CI shard of the e2e suite (scripts/e2e-shard.mjs picks its files).
//
//   node scripts/e2e-ci.mjs [<shard> <total>]    default: $E2E_SHARD and $E2E_SHARD_TOTAL, or 1 1
//
// Each file runs in its own `node --test`, one after another, as `npm run test:e2e` runs them.
// A file that fails runs once more, on its own. If that passes, the shard still passes, but the
// file and the tests that failed the first time are reported as flaky: a ::warning:: annotation
// and a section in the job summary. If it fails again, the shard fails. The output of both
// attempts stays in the log.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseShard, shardFiles } from './e2e-shard.mjs';

const ROOT = join(import.meta.dirname, '..');

/**
 * Reads a TAP report: the names of the tests that failed and of those that passed (skipped and
 * TODO tests are in neither), without duplicates, and the number of tests it counted (null when
 * the report has no count, as when the run died before the end).
 */
export function readTap(tap) {
  const failed = [];
  const passed = [];
  let tests = null;
  for (const line of tap.split('\n')) {
    const count = /^# tests (\d+)$/.exec(line);
    if (count) tests = Number(count[1]);
    const m = /^\s*(not ok|ok) \d+ - (.*?)(\s+# (?:SKIP|TODO)\b.*)?$/.exec(line);
    if (!m || m[3]) continue;
    const name = m[2].replace(/\\#/g, '#').replace(/\\\\/g, '\\');
    const list = m[1] === 'ok' ? passed : failed;
    if (!list.includes(name)) list.push(name);
  }
  return { failed, passed, tests };
}

/** Names of the failed tests in a TAP report, outermost first, without duplicates. */
export function failedTests(tap) {
  return readTap(tap).failed;
}

/** Escapes a workflow command's message (::warning:: and ::error::). */
export function escapeCommand(s) {
  return s.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
}

/** Escapes a workflow command's property value (file=, title=). */
function escapeProperty(s) {
  return escapeCommand(s).replace(/:/g, '%3A').replace(/,/g, '%2C');
}

let child = null;
/** The signal that stopped the run: no file starts or runs again after it. */
let stopping = null;

/** Runs one file; resolves to its exit status and the names of its failed tests. */
async function runFile(file, attempt, dir) {
  const tap = join(dir, `${file.replace(/[^\w.-]/g, '_')}.${attempt}.tap`);
  const args = ['--test', '--test-concurrency=1', '--test-reporter=spec', '--test-reporter-destination=stdout', '--test-reporter=tap', `--test-reporter-destination=${tap}`, file];
  const started = Date.now();
  const status = await new Promise((resolve) => {
    // A clean test context: run from inside another `node --test`, the child would otherwise
    // report to that runner instead of to its own reporters.
    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    child = spawn(process.execPath, args, { cwd: ROOT, env, stdio: 'inherit' });
    child.on('error', (e) => { console.error(e); resolve(1); });
    child.on('exit', (code, signal) => resolve(code ?? (signal ? 128 : 1)));
  });
  child = null;
  let report = '';
  try { report = readFileSync(tap, 'utf8'); } catch { /* the run did not get as far as the report */ }
  const { failed, passed, tests } = readTap(report);
  // A run that exits 0 without running a single test (the file matched nothing, or the report is
  // missing) is not a pass.
  const problem = status !== 0 ? null : tests === null ? 'no test report' : tests === 0 ? 'no tests ran' : null;
  return { ok: status === 0 && !problem, status, problem, failed, passed, seconds: Math.round((Date.now() - started) / 1000) };
}

/**
 * Runs `files` (paths relative to the repository, or absolute) one after another, each failed
 * file once more. Prints a summary, appends it to $GITHUB_STEP_SUMMARY when set, and resolves
 * to the exit code: 1 if a file failed twice or the run was stopped, else 0.
 */
export async function runFiles(files, title) {
  const dir = mkdtempSync(join(tmpdir(), 'ot-e2e-ci-'));
  const results = [];
  const startedAll = Date.now();
  try {
    for (const file of files) {
      if (stopping) break;
      console.log(`\n=== ${file} ===`);
      const first = await runFile(file, 1, dir);
      const result = { file, first, retry: null };
      results.push(result);
      if (first.ok || stopping) continue;
      const names = describe(first);
      console.log(`\n=== ${file} failed (${names}). The output above is the first attempt. Running the file once more. ===`);
      result.retry = await runFile(file, 2, dir);
      // The retry counts only if every test that failed the first time ran and passed: a test
      // that is skipped on the retry (a probe that fails, say) does not clear its failure.
      const missing = first.failed.filter((t) => !result.retry.passed.includes(t));
      if (result.retry.ok && missing.length) {
        result.retry.ok = false;
        result.retry.problem = `did not pass on retry (skipped or not run): ${missing.join('; ')}`;
      }
      if (result.retry.ok) {
        console.log(`\n=== ${file} passed on retry: flaky ===`);
        console.log(`::warning file=${escapeProperty(file)},title=${escapeProperty('Flaky e2e file (passed on retry)')}::${escapeCommand(`Flaky (passed on retry): ${file} / ${names}`)}`);
      } else {
        console.log(`::error file=${escapeProperty(file)},title=${escapeProperty('E2E file failed twice')}::${escapeCommand(`Failed twice: ${file} / first: ${names} / retry: ${describe(result.retry)}`)}`);
      }
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }

  const failed = results.filter((r) => !r.first.ok && !r.retry?.ok);
  const flaky = results.filter((r) => !r.first.ok && r.retry?.ok);
  const seconds = Math.round((Date.now() - startedAll) / 1000);
  const passed = !failed.length && !stopping && results.length === files.length;

  const lines = [`### ${title}: ${passed ? 'passed' : 'failed'} in ${seconds} s`, ''];
  if (flaky.length) {
    lines.push('#### Flaky (passed on retry)', '');
    for (const r of flaky) lines.push(`- Flaky (passed on retry): \`${r.file}\` / ${describe(r.first)}`);
    lines.push('');
  }
  if (failed.length) {
    lines.push('#### Failed', '');
    for (const r of failed) lines.push(`- \`${r.file}\` / first: ${describe(r.first)} / retry: ${r.retry ? describe(r.retry) : 'not run'}`);
    lines.push('');
  }
  if (stopping) lines.push(`Stopped by ${stopping} after ${results.length} of ${files.length} files.`, '');
  lines.push('| File | Result | Seconds |', '|---|---|---|');
  for (const r of results) {
    const res = r.first.ok ? 'passed' : r.retry?.ok ? 'flaky, passed on retry' : 'failed';
    lines.push(`| \`${r.file}\` | ${res} | ${r.first.seconds}${r.retry ? ` + ${r.retry.seconds}` : ''} |`);
  }
  const summary = lines.join('\n') + '\n';
  console.log(`\n${summary}`);
  if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary);
  return passed ? 0 : 1;
}

/** The failed tests of one attempt, for the log and the summary. */
function describe(r) {
  const parts = [];
  if (r.failed.length) parts.push(r.failed.join('; '));
  if (r.problem) parts.push(r.problem);
  if (!parts.length) parts.push(`no test reported a failure; exit status ${r.status}`);
  return parts.join('; ');
}

async function main() {
  for (const sig of ['SIGINT', 'SIGTERM']) {
    process.on(sig, () => {
      stopping = sig;
      child?.kill(sig);
    });
  }
  const { shard, total } = parseShard(process.argv[2] ?? process.env.E2E_SHARD ?? '1', process.argv[3] ?? process.env.E2E_SHARD_TOTAL ?? '1');
  const files = shardFiles(shard, total).map((f) => join('tests', 'e2e', f));
  if (files.length === 0) throw new Error(`shard ${shard} of ${total} has no files`);
  console.log(`E2E shard ${shard}/${total}: ${files.length} files\n  ${files.join('\n  ')}`);
  return runFiles(files, `E2E shard ${shard}/${total}`);
}

if (import.meta.main) {
  main().then((code) => { process.exitCode = code; }, (e) => {
    console.error(`e2e-ci: ${e instanceof Error ? e.message : e}`);
    process.exitCode = 2;
  });
}

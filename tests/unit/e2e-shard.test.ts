// CI splits the e2e suite into shards (scripts/e2e-shard.mjs) and runs each shard with one
// retry per failed file (scripts/e2e-ci.mjs). No file may be skipped, and a retry may not hide
// a file that keeps failing.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { WEIGHTS, assignShards, e2eFiles, parseShard, shardFiles } from '../../scripts/e2e-shard.mjs';
import { escapeCommand, failedTests, readTap } from '../../scripts/e2e-ci.mjs';

const root = join(import.meta.dirname, '..', '..');
const dir = mkdtempSync(join(tmpdir(), 'ot-e2e-shard-'));
after(() => rmSync(dir, { recursive: true, force: true }));

test('every e2e file lands in exactly one shard, whatever the number of shards', () => {
  const files = e2eFiles();
  assert.ok(files.length > 10, `only ${files.length} e2e files found`);
  for (let total = 1; total <= 8; total++) {
    const all = Array.from({ length: total }, (_, i) => shardFiles(i + 1, total)).flat();
    assert.deepEqual([...all].sort(), files, `${total} shards`);
    assert.equal(new Set(all).size, all.length, `${total} shards: a file in two shards`);
  }
});

test('a file without a weight still runs, and adding it does not move the other files', () => {
  const files = e2eFiles();
  const before = assignShards(files, 3);
  const added = [...files, 'zz-new-feature.test.ts', 'aa-another.test.ts'].sort();
  const after = assignShards(added, 3);
  assert.deepEqual(after.flat().sort(), added);
  for (let i = 0; i < 3; i++) {
    assert.deepEqual(after[i].filter((f) => files.includes(f)), before[i], `shard ${i + 1}`);
  }
  // The same name always goes to the same shard.
  assert.deepEqual(assignShards(added, 3), after);
});

test('the weights table names only existing e2e files, and the three CI shards are balanced', () => {
  const files = e2eFiles();
  for (const f of Object.keys(WEIGHTS)) assert.ok(files.includes(f), `${f} is in WEIGHTS but not in tests/e2e`);
  const load = assignShards(files, 3).map((s) => s.reduce((n, f) => n + (WEIGHTS[f] ?? 0), 0));
  assert.ok(Math.max(...load) <= 1.1 * Math.min(...load), `unbalanced shards: ${load.join(', ')} s`);
});

test('e2e file names with glob or control characters are refused, not run as patterns', () => {
  for (const name of ['input[12].test.ts', 'a*.test.ts', 'two words.test.ts', 'x\n::warning::y.test.ts', '-flag.test.ts']) {
    const d = mkdtempSync(join(dir, 'names-'));
    writeFileSync(join(d, 'fine-name_1.test.ts'), '');
    writeFileSync(join(d, name), '');
    assert.throws(() => e2eFiles(d), /may use only letters/, JSON.stringify(name));
  }
  const d = mkdtempSync(join(dir, 'names-'));
  writeFileSync(join(d, 'fine-name_1.test.ts'), '');
  writeFileSync(join(d, 'helper.ts'), '');
  mkdirSync(join(d, 'fixtures'));
  assert.deepEqual(e2eFiles(d), ['fine-name_1.test.ts']);
});

test('shard numbers are whole numbers from 1 to the total', () => {
  assert.deepEqual(parseShard('2', '3'), { shard: 2, total: 3 });
  for (const [s, t] of [['0', '3'], ['4', '3'], ['1.5', '3'], ['1x', '3'], ['', '3'], ['1', '0'], [undefined, '3'], ['-1', '3']]) {
    assert.throws(() => parseShard(s, t), /expected <shard> <total>/, `${s} ${t}`);
  }
});

test('ci.yml runs every file of every pass: a sharded pass lists shards 1..N once each, an unsharded pass is one job', () => {
  const yml = readFileSync(join(root, '.github', 'workflows', 'ci.yml'), 'utf8');
  const jobs = yml.split(/^jobs:\n/m)[1].split(/^(?=  [a-z0-9-]+:\n)/m);
  // The jobs that run the e2e steps (defined under `e2e` as &e2e-steps, reused as *e2e-steps).
  const e2eJobs = jobs.filter((j) => /^    steps: [&*]e2e-steps$/m.test(j));
  assert.ok(e2eJobs.length >= 3, 'expected the e2e, e2e-extra and Brave macOS jobs');
  let shardedPasses = 0;
  for (const job of e2eJobs) {
    const name = job.match(/^  ([a-z0-9-]+):/)![1];
    // Each job passes its matrix entry's shard and total (1 of 1 when the entry has none) and
    // names the shard only when there is one.
    assert.match(job, /^      E2E_SHARD: \$\{\{ matrix\.shard \|\| 1 \}\}$/m, name);
    assert.match(job, /^      E2E_SHARD_TOTAL: \$\{\{ matrix\.shards \|\| 1 \}\}$/m, name);
    assert.ok(job.includes("name: E2E ${{ matrix.label }}${{ matrix.shards && format(' ({0}/{1})', matrix.shard, matrix.shards) || '' }}"), `${name}: job name`);
    assert.doesNotMatch(job, /^\s+shard: \[/m, `${name}: shards are listed per include entry`);
    const entries = [...job.matchAll(/^          - \{ (.*) \}$/gm)].map((m) => m[1]);
    assert.ok(entries.length > 0, `${name}: no matrix entries`);
    const passes = new Map<string, { shard?: number; shards?: number }[]>();
    for (const e of entries) {
      const shard = e.match(/\bshard: (\d+)/)?.[1];
      const shards = e.match(/\bshards: (\d+)/)?.[1];
      const key = e.replace(/, shards?: \d+/g, '');
      if (!passes.has(key)) passes.set(key, []);
      passes.get(key)!.push({ shard: shard ? Number(shard) : undefined, shards: shards ? Number(shards) : undefined });
    }
    for (const [pass, list] of passes) {
      const n = list[0].shards;
      if (n === undefined) {
        assert.deepEqual(list, [{ shard: undefined, shards: undefined }], `${name}: ${pass} runs once, with all files`);
        continue;
      }
      shardedPasses++;
      assert.ok(list.every((x) => x.shards === n), `${name}: ${pass}: one shard total`);
      assert.deepEqual(list.map((x) => x.shard).sort(), Array.from({ length: n }, (_, i) => i + 1), `${name}: ${pass}: shards 1..${n}, once each`);
    }
  }
  assert.ok(shardedPasses >= 1, 'no sharded pass');
  // Every e2e job runs the runner with the file-level retry, never the plain suite.
  assert.doesNotMatch(yml, /npm run test:e2e(?!:ci)/);
});

test('failed tests are read from the TAP report, without TODO and skipped ones', () => {
  const tap = [
    'TAP version 13',
    '# Subtest: outer',
    '    # Subtest: inner one',
    '    not ok 1 - inner one',
    '    ok 2 - inner two',
    'not ok 1 - outer',
    'not ok 2 - a todo # TODO later',
    'ok 3 - skipped # SKIP no GNOME',
    'not ok 4 - name with \\# hash',
  ].join('\n');
  assert.deepEqual(failedTests(tap), ['inner one', 'outer', 'name with # hash']);
  assert.deepEqual(readTap(`${tap}\n# tests 6\n`), { failed: ['inner one', 'outer', 'name with # hash'], passed: ['inner two'], tests: 6 });
  assert.equal(readTap(tap).tests, null);
  assert.equal(escapeCommand('50% done\nnext'), '50%25 done%0Anext');
});

/** Runs runFiles on fixture test files in a fresh Node; returns its exit status, output and summary. */
function runShard(files: string[]) {
  const summary = join(dir, `summary-${Math.random().toString(36).slice(2)}.md`);
  const env: NodeJS.ProcessEnv = { ...process.env, GITHUB_STEP_SUMMARY: summary, FLAKY_MARKER: join(dir, 'flaky-marker') };
  delete env.NODE_TEST_CONTEXT;
  const script = `import { runFiles } from ${JSON.stringify(join(root, 'scripts', 'e2e-ci.mjs'))}; process.exitCode = await runFiles(${JSON.stringify(files)}, 'fixture');`;
  const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env, encoding: 'utf8', timeout: 60_000 });
  return { status: r.status, out: r.stdout + r.stderr, summary: existsSync(summary) ? readFileSync(summary, 'utf8') : '' };
}

test('a file that fails once and then passes is reported as flaky; a file that fails twice fails the shard', () => {
  const pass = join(dir, 'pass.test.mjs');
  const flaky = join(dir, 'flaky.test.mjs');
  const broken = join(dir, 'broken.test.mjs');
  writeFileSync(pass, `import { test } from 'node:test';\ntest('always passes', () => {});\n`);
  writeFileSync(flaky, [
    `import { test } from 'node:test';`,
    `import { existsSync, writeFileSync } from 'node:fs';`,
    `test('steady', () => {});`,
    `test('fails the first time only', () => {`,
    `  if (existsSync(process.env.FLAKY_MARKER)) return;`,
    `  writeFileSync(process.env.FLAKY_MARKER, '');`,
    `  throw new Error('first attempt fails');`,
    `});`,
  ].join('\n'));
  writeFileSync(broken, `import { test } from 'node:test';\ntest('always fails', () => { throw new Error('broken'); });\n`);

  const ok = runShard([pass, flaky]);
  assert.equal(ok.status, 0, ok.out);
  assert.match(ok.out, /first attempt fails/, 'the first failure stays in the log');
  assert.match(ok.out, /::warning file=[^\n]*flaky\.test\.mjs[^\n]*::Flaky \(passed on retry\): [^\n]*flaky\.test\.mjs \/ fails the first time only/);
  assert.match(ok.summary, /#### Flaky \(passed on retry\)/);
  assert.match(ok.summary, /Flaky \(passed on retry\): `[^`]*flaky\.test\.mjs` \/ fails the first time only/);
  assert.match(ok.summary, /: passed in /);
  assert.doesNotMatch(ok.summary, /steady/);

  const bad = runShard([broken, pass]);
  assert.equal(bad.status, 1, bad.out);
  assert.equal(bad.out.match(/always fails/g)!.length >= 2, true, 'both attempts are in the log');
  assert.match(bad.out, /::error file=[^\n]*broken\.test\.mjs/);
  assert.match(bad.summary, /: failed in /);
  assert.match(bad.summary, /#### Failed\n\n- `[^`]*broken\.test\.mjs` \/ first: always fails \/ retry: always fails/);
  assert.match(bad.summary, /pass\.test\.mjs` \| passed/, 'the files after a failure still run');
});

test('a retry does not clear a failure by skipping the test, and a file that runs no tests fails', () => {
  const skipsOnRetry = join(dir, 'skips-on-retry.test.mjs');
  writeFileSync(skipsOnRetry, [
    `import { test } from 'node:test';`,
    `import { existsSync, writeFileSync } from 'node:fs';`,
    `const marker = process.env.FLAKY_MARKER + '-skip';`,
    `const retry = existsSync(marker);`,
    `writeFileSync(marker, '');`,
    `test('steady', () => {});`,
    `test('probe-dependent', { skip: retry && 'probe failed' }, () => { throw new Error('real failure'); });`,
  ].join('\n'));
  const r = runShard([skipsOnRetry]);
  assert.equal(r.status, 1, r.out);
  assert.match(r.summary, /#### Failed\n\n- `[^`]*skips-on-retry\.test\.mjs` \/ first: probe-dependent \/ retry: did not pass on retry \(skipped or not run\): probe-dependent/);
  assert.doesNotMatch(r.summary, /Flaky/);

  // A path Node reads as a pattern that matches nothing: it exits 0 having run no tests.
  const e = runShard([join(dir, 'nothing[12].test.mjs')]);
  assert.equal(e.status, 1, e.out);
  assert.match(e.summary, /nothing\[12\]\.test\.mjs` \/ first: no tests ran \/ retry: no tests ran/);

  const allSkipped = join(dir, 'all-skipped.test.mjs');
  writeFileSync(allSkipped, `import { test } from 'node:test';\ntest('needs GNOME', { skip: 'not GNOME' }, () => {});\n`);
  const s = runShard([allSkipped]);
  assert.equal(s.status, 0, s.out);
});

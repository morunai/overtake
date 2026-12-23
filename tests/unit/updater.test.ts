// The broker's updater (bridge/updater.ts) in a temporary home, with GitHub replaced by a local
// fetch function and attestations from the miniature Sigstore: check, download, verify, unpack,
// wait for idle, switch, confirm, roll back. No test touches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { writeSync, chmodSync, existsSync, lstatSync, symlinkSync, mkdirSync, renameSync, utimesSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Updater, runWatchdog, loadState, saveState, fetchChecked, parseLatest, FetchRefused, spawnWatchdog, supersedeForInstall, unconfirmForInstall, markStarted, nodeSupportsUpdater, setAutoUpdateInSettings, RELEASE_COOLDOWN_MS } from '../../bridge/updater.ts';
import { activate, currentVersion, layout, writeVersion, pruneVersions, markVersionInUse, versionsInUse, installedLayout, assertManagedLayout, withUpdateLock, restoreExtensionFolder, refreshRecoverScript, RecoverDurabilityError, RELEASE_MARKER } from '../../bridge/layout.ts';
import { tarballName, bundleName } from '../../bridge/release.ts';
import { FakeSigstore, OVERTAKE_IDENTITY } from './fake-sigstore.ts';
import { releaseFiles, signedRelease } from './release-fixture.ts';
import type { UpdateState } from '../../shared/protocol.ts';

const sigstore = new FakeSigstore();
const trustedRoot = sigstore.trustedRoot();
const OLD = '0.2.0';
const NEW = '0.3.0';

interface Req { url: string; headers: Record<string, string> }

/** GitHub as the updater sees it: the latest release, and asset downloads that redirect to the
 *  asset host. */
function fakeGitHub(release: { tarball: Buffer; bundle: unknown }, latest: Record<string, unknown> = {}) {
  const requests: Req[] = [];
  const asset = (name: string) => `https://release-assets.githubusercontent.com/github-production-release-asset/1/${name}?sig=x`;
  const fetchFn = (async (input: URL | string, init?: RequestInit) => {
    const url = String(input);
    requests.push({ url, headers: Object.fromEntries(new Headers(init?.headers).entries()) });
    assert.equal(init?.redirect, 'manual');
    if (url === 'https://api.github.com/repos/morunai/overtake/releases/latest') {
      return Response.json({
        tag_name: `v${NEW}`, draft: false, prerelease: false, published_at: '2026-01-01T00:00:00Z',
        assets: [{ name: tarballName(NEW) }, { name: bundleName(NEW) }], ...latest,
      });
    }
    const m = /^https:\/\/github\.com\/morunai\/overtake\/releases\/download\/v[\d.]+\/(.+)$/.exec(url);
    if (m) return new Response(null, { status: 302, headers: { location: asset(m[1]) } });
    if (url === asset(tarballName(NEW))) return new Response(new Uint8Array(release.tarball));
    if (url === asset(bundleName(NEW))) return new Response(JSON.stringify(release.bundle));
    return new Response('not found', { status: 404 });
  }) as typeof fetch;
  return { fetchFn, requests };
}

/** A home with OLD installed and active, as scripts/install.mjs leaves it. */
function installedHome() {
  const home = mkdtempSync(join(tmpdir(), 'overtake-updater-'));
  writeVersion(home, OLD, releaseFiles(OLD));
  activate(home, OLD);
  return home;
}

function updater(home: string, version: string, o: Partial<ConstructorParameters<typeof Updater>[0]> = {}) {
  const events = { reloads: [] as string[], states: [] as UpdateState[], watchdogs: [] as (string | null)[], ended: 0, prepares: 0 };
  let idle = false;
  const u = new Updater({
    home, version, installed: true, log: () => {}, trustedRoot,
    isIdle: async () => idle,
    prepare: async () => { events.prepares++; return idle ? { ok: true } : { ok: false, reason: 'an agent holds a Space' }; },
    beginSwitch: () => true,
    endSwitch: () => { events.ended++; },
    requestReload: (r) => events.reloads.push(r),
    onState: (s) => events.states.push(s),
    spawnWatchdog: async () => { events.watchdogs.push(currentVersion(home)); },
    ...o,
  });
  return { u, events, setIdle: (v: boolean) => { idle = v; } };
}

const ext = (home: string, file: string) => readFileSync(join(layout(home).extension, file), 'utf8');

test('a newer verified release is unpacked, waits while an agent holds a Space, then switches and reloads', async () => {
  const home = installedHome();
  try {
    const gh = fakeGitHub(signedRelease(sigstore, NEW));
    const { u, events, setIdle } = updater(home, OLD, { fetch: gh.fetchFn });
    await u.onExtensionReady(OLD, true);
    await u.maybeCheck(true);

    // Unpacked, owner-only, nothing else changed yet.
    const dir = layout(home).versionDir(NEW);
    assert.equal(statSync(dir).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, 'mcp')).mode & 0o777, 0o700);
    assert.equal(statSync(join(dir, 'broker.mjs')).mode & 0o777, 0o600);
    assert.equal(readFileSync(join(dir, 'broker.mjs'), 'utf8'), `// broker ${NEW}\n`);
    assert.equal(existsSync(join(home, 'staging')), false, 'nothing is written before verification');
    assert.equal(currentVersion(home), OLD);
    assert.equal(u.state().status, 'waiting');
    assert.equal(u.state().pending, NEW);

    // Only GitHub, no credentials, a fixed User-Agent.
    assert.deepEqual(gh.requests.map((r) => new URL(r.url).hostname),
      ['api.github.com', 'github.com', 'release-assets.githubusercontent.com', 'github.com', 'release-assets.githubusercontent.com']);
    for (const r of gh.requests) {
      assert.equal(r.headers['user-agent'], 'overtake-updater');
      assert.deepEqual(Object.keys(r.headers).sort(), ['accept', 'user-agent']);
    }

    // An agent holds a Space: nothing happens.
    assert.equal(await u.tryApply(), false);
    assert.equal(currentVersion(home), OLD);
    assert.deepEqual(events.reloads, []);

    // A command arrives at the last moment: still nothing.
    const racing = updater(home, OLD, { fetch: gh.fetchFn, beginSwitch: () => false });
    await racing.u.onExtensionReady(OLD, true);
    racing.setIdle(true);
    assert.equal(await racing.u.tryApply(), false);
    assert.equal(currentVersion(home), OLD);

    setIdle(true);
    assert.equal(await u.tryApply(), true);
    assert.equal(currentVersion(home), NEW);
    assert.equal(readlinkSync(layout(home).current), join('versions', NEW));
    assert.equal(ext(home, 'background.js'), `// background ${NEW}\n`);
    assert.deepEqual(JSON.parse(ext(home, RELEASE_MARKER)), { version: NEW });
    assert.equal(statSync(layout(home).extension).mode & 0o777, 0o700);
    assert.deepEqual(events.watchdogs, [OLD], 'the watchdog starts before anything is switched');
    assert.deepEqual(events.reloads, [`update to ${NEW}`]);
    assert.equal(loadState(home).switch?.phase, 'switched');

    // The new broker meets the reloaded extension: the update is confirmed, and the watchdog
    // (started with the switch) stands down.
    const watchdog = runWatchdog(home, { timeoutMs: 5000, pollMs: 10 });
    const next = updater(home, NEW);
    await next.u.onExtensionReady(NEW, true);
    assert.equal(await watchdog, 'confirmed');
    const s = loadState(home);
    assert.equal(s.switch?.phase, 'applied');
    assert.equal(next.u.state().status, 'updated');
    assert.equal(next.u.state().previous, OLD);
    assert.deepEqual(readdirSync(layout(home).versions).filter((n) => !n.startsWith('.')).sort(), [OLD, NEW], 'the previous version stays for rollback');
    assert.equal(await runWatchdog(home, { timeoutMs: 50, pollMs: 10 }), 'nothing');
    assert.equal(currentVersion(home), NEW, 'a confirmed update is not rolled back');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a release that fails verification is never unpacked, and the current version keeps running', async () => {
  const home = installedHome();
  try {
    const bad = signedRelease(sigstore, NEW, { identity: { ...OVERTAKE_IDENTITY(NEW), workflow: '.github/workflows/ci.yml' } });
    const gh = fakeGitHub(bad);
    const { u, setIdle } = updater(home, OLD, { fetch: gh.fetchFn });
    await u.onExtensionReady(OLD, true);
    await u.maybeCheck(true);
    assert.equal(existsSync(layout(home).versionDir(NEW)), false);
    assert.equal(existsSync(join(home, 'staging')), false);
    assert.equal(u.state().status, 'failed');
    assert.match(u.state().message ?? '', /failed verification.*ci\.yml/);
    setIdle(true);
    assert.equal(await u.tryApply(), false);
    assert.equal(currentVersion(home), OLD);
    assert.equal(ext(home, 'background.js'), `// background ${OLD}\n`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the watchdog switches back when the new version does not come up; a version that fails twice is never retried', async () => {
  const home = installedHome();
  try {
    const gh = fakeGitHub(signedRelease(sigstore, NEW));
    const { u, setIdle } = updater(home, OLD, { fetch: gh.fetchFn });
    await u.onExtensionReady(OLD, true);
    await u.maybeCheck(true);
    setIdle(true);
    assert.equal(await u.tryApply(), true);
    assert.equal(currentVersion(home), NEW);

    // Nothing confirms within the time limit.
    assert.equal(await runWatchdog(home, { timeoutMs: 100, pollMs: 10 }), 'rolled-back');
    assert.equal(currentVersion(home), OLD);
    assert.equal(ext(home, 'background.js'), `// background ${OLD}\n`);
    assert.deepEqual(JSON.parse(ext(home, RELEASE_MARKER)), { version: OLD });
    assert.equal(existsSync(layout(home).versionDir(NEW)), false, 'the failed version is removed');
    let s = loadState(home);
    assert.deepEqual(s.failures, { [NEW]: 1 });
    assert.deepEqual(s.bad, [], 'one failure is not enough: a slow machine must not lose a good release');
    assert.equal(s.status, 'rolled-back');
    assert.match(s.message ?? '', /0\.3\.0 did not start.*tried once more/);

    // The restored broker meets the extension still running the new code: one more reload,
    // once no agent holds a Space.
    const back = updater(home, OLD, { fetch: gh.fetchFn });
    await back.u.onExtensionReady(NEW, true);
    assert.deepEqual(back.events.reloads, [], 'not while an agent holds a Space');
    back.setIdle(true);
    await back.u.onExtensionReady(NEW, true);
    assert.deepEqual(back.events.reloads, [`rolled back to ${OLD}`]);
    await back.u.onExtensionReady(NEW, true);
    assert.equal(back.events.reloads.length, 1, 'not again right away');
    await back.u.onExtensionReady(OLD, true);
    assert.equal(back.u.state().status, 'rolled-back');

    // Offered again: one more try, which fails too. Then never again.
    await back.u.maybeCheck(true);
    assert.equal(loadState(home).pending, NEW);
    assert.equal(await back.u.tryApply(), true);
    assert.equal(await runWatchdog(home, { timeoutMs: 50, pollMs: 10 }), 'rolled-back');
    s = loadState(home);
    assert.deepEqual(s.bad, [NEW]);
    assert.match(s.message ?? '', /will not be tried again/);
    const again = updater(home, OLD, { fetch: gh.fetchFn });
    await again.u.onExtensionReady(OLD, true);
    gh.requests.length = 0;
    await again.u.maybeCheck(true);
    assert.deepEqual(gh.requests.map((r) => new URL(r.url).hostname), ['api.github.com'], 'not downloaded again');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
test('a late new broker after a rollback has the extension reload into the restored version', async () => {
  const home = installedHome();
  try {
    const { u, setIdle } = updater(home, OLD, { fetch: fakeGitHub(signedRelease(sigstore, NEW)).fetchFn });
    await u.onExtensionReady(OLD, true);
    await u.maybeCheck(true);
    setIdle(true);
    await u.tryApply();
    await runWatchdog(home, { timeoutMs: 50, pollMs: 10 });
    const late = updater(home, NEW);
    late.setIdle(true);
    await late.u.onExtensionReady(NEW, true);
    assert.deepEqual(late.events.reloads, [`rolled back to ${OLD}`]);
    assert.equal(loadState(home).switch?.phase, 'rolled-back', 'a late start does not undo the rollback');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});
test('no request at all with autoUpdate off, in a development install, or with a development extension', async () => {
  const home = installedHome();
  try {
    const gh = fakeGitHub(signedRelease(sigstore, NEW));
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ autoUpdate: false, gnomeFocusGuard: true }));
    const off = updater(home, OLD, { fetch: gh.fetchFn });
    await off.u.onExtensionReady(OLD, true);
    await off.u.maybeCheck(true);
    assert.equal(off.u.state().mode, 'off');

    rmSync(join(home, 'settings.json'));
    const dev = updater(home, OLD, { fetch: gh.fetchFn, installed: false });
    await dev.u.onExtensionReady(OLD, true);
    await dev.u.maybeCheck(true);
    assert.equal(dev.u.state().mode, 'dev');

    // The extension was loaded from dist/extension: replacing ~/.overtake/extension would not
    // update it, so the updater does not start.
    const unpackedElsewhere = updater(home, OLD, { fetch: gh.fetchFn });
    await unpackedElsewhere.u.onExtensionReady(OLD, false);
    await unpackedElsewhere.u.maybeCheck(true);
    assert.deepEqual(gh.requests, []);

    // On, and the extension is the installed one: one request a day.
    const on = updater(home, OLD, { fetch: gh.fetchFn, now: () => 1_000_000 });
    await on.u.onExtensionReady(OLD, true);
    await on.u.maybeCheck();
    const after = gh.requests.length;
    assert.ok(after > 0);
    await on.u.maybeCheck();
    assert.equal(gh.requests.length, after, 'not again within a day');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('requests go only to GitHub over https, redirects included, with a size limit', async () => {
  const to = (location: string) => (async () => new Response(null, { status: 302, headers: { location } })) as unknown as typeof fetch;
  for (const url of ['http://api.github.com/x', 'https://evil.example/x', 'https://api.github.com:8443/x', 'https://user@github.com/x', 'https://github.com.evil.example/x']) {
    await assert.rejects(fetchChecked((async () => assert.fail('no request')) as unknown as typeof fetch, url, '*/*', 10), FetchRefused, url);
  }
  for (const location of ['https://evil.example/asset', 'http://objects.githubusercontent.com/asset', 'https://objects.githubusercontent.com.evil.example/a', 'file:///etc/passwd']) {
    await assert.rejects(fetchChecked(to(location), 'https://github.com/a', '*/*', 10), FetchRefused, location);
  }
  await assert.rejects(fetchChecked(to('https://github.com/loop'), 'https://github.com/a', '*/*', 10), /too many redirects/);
  const big = (async () => new Response(new Uint8Array(100))) as unknown as typeof fetch;
  await assert.rejects(fetchChecked(big, 'https://github.com/a', '*/*', 10), /more than 10 bytes/);
  const fine = (async () => new Response('ok')) as unknown as typeof fetch;
  assert.equal((await fetchChecked(fine, 'https://objects.githubusercontent.com/a', '*/*', 10)).toString(), 'ok');
});

test('only published, final releases with both assets are offered', () => {
  const ok = { tag_name: 'v0.3.0', draft: false, prerelease: false, published_at: '2026-12-01T10:00:00Z', assets: [{ name: tarballName('0.3.0') }, { name: bundleName('0.3.0') }] };
  assert.deepEqual(parseLatest(ok), { version: '0.3.0', tag: 'v0.3.0', publishedAt: Date.parse('2026-12-01T10:00:00Z') });
  assert.equal(parseLatest({ ...ok, published_at: undefined }), null, 'no publication time, no cool-down: not offered');
  assert.equal(parseLatest({ ...ok, prerelease: true }), null);
  assert.equal(parseLatest({ ...ok, draft: true }), null);
  assert.equal(parseLatest({ ...ok, tag_name: 'v0.3.0-rc.1' }), null);
  assert.equal(parseLatest({ ...ok, tag_name: '0.3.0' }), null);
  assert.equal(parseLatest({ ...ok, assets: [{ name: tarballName('0.3.0') }] }), null, 'no attestation, no update');
  assert.equal(parseLatest(null), null);
});

/** OLD installed, NEW downloaded, verified and pending, and the extension idle. */
async function pendingUpdate(o: Partial<ConstructorParameters<typeof Updater>[0]> = {}) {
  const home = installedHome();
  const gh = fakeGitHub(signedRelease(sigstore, NEW));
  const t = updater(home, OLD, { fetch: gh.fetchFn, ...o });
  await t.u.onExtensionReady(OLD, true);
  await t.u.maybeCheck(true);
  assert.equal(t.u.state().pending, NEW);
  t.setIdle(true);
  return { home, gh, ...t };
}

test('no switch without a rollback: the switch record must be on disk and the watchdog running', async () => {
  // The watchdog cannot start.
  const a = await pendingUpdate({ spawnWatchdog: async () => { throw new Error('spawn EAGAIN'); } });
  try {
    assert.equal(await a.u.tryApply(), false);
    assert.equal(currentVersion(a.home), OLD);
    assert.equal(ext(a.home, 'background.js'), `// background ${OLD}\n`);
    assert.deepEqual(a.events.reloads, []);
    assert.equal(a.events.ended, 1, 'agent requests are taken again');
    assert.equal(loadState(a.home).switch, null);
    assert.equal(a.u.state().status, 'failed');
    assert.equal(a.u.state().pending, NEW, 'tried again later');
  } finally {
    rmSync(a.home, { recursive: true, force: true });
  }
  // The switch record cannot be written (the home is read-only; update.json still reads).
  const b = await pendingUpdate();
  try {
    chmodSync(b.home, 0o500);
    assert.equal(await b.u.tryApply(), false);
    chmodSync(b.home, 0o700);
    assert.equal(currentVersion(b.home), OLD);
    assert.deepEqual(b.events.watchdogs, [], 'no watchdog for a record that is not there');
    assert.deepEqual(b.events.reloads, []);
    assert.equal(b.events.ended, 1);
  } finally {
    chmodSync(b.home, 0o700);
    rmSync(b.home, { recursive: true, force: true });
  }
});

test('the real watchdog process reports that it runs before the switch, and a missing one refuses', async () => {
  const home = installedHome();
  try {
    await assert.rejects(spawnWatchdog(home, join(home, 'nope.mjs')), /missing/);
    // A stand-in watchdog: prints the ready line the way broker.mjs --update-watchdog does.
    const script = join(home, 'watchdog.mjs');
    writeFileSync(script, "if (process.argv[2] === '--update-watchdog') process.stdout.write('overtake-watchdog-ready\\n'); setTimeout(() => {}, 200);");
    await spawnWatchdog(home, script, 5000);
    writeFileSync(script, 'process.exit(3)');
    await assert.rejects(spawnWatchdog(home, script, 5000), /exited \(3\)/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a failed switch whose restore also fails keeps the switch record, so the watchdog restores later', async () => {
  const t = await pendingUpdate({ activate: () => { throw new Error('disk full'); } });
  try {
    assert.equal(await t.u.tryApply(), false);
    assert.deepEqual(t.events.reloads, []);
    assert.equal(t.events.ended, 1);
    const s = loadState(t.home);
    assert.equal(s.switch?.phase, 'switched', 'kept for the watchdog');
    assert.equal(s.switch?.to, NEW);
    // The watchdog (with the real activate) puts OLD back in place.
    assert.equal(await runWatchdog(t.home, { timeoutMs: 50, pollMs: 10 }), 'rolled-back');
    assert.equal(currentVersion(t.home), OLD);
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
  // When the restore works, the record is cleared at once.
  let calls = 0;
  const u = await pendingUpdate({ activate: (home, v) => { if (calls++ === 0) throw new Error('disk full'); activate(home, v); } });
  try {
    assert.equal(await u.u.tryApply(), false);
    assert.equal(loadState(u.home).switch, null);
    assert.equal(currentVersion(u.home), OLD);
  } finally {
    rmSync(u.home, { recursive: true, force: true });
  }
});

test('after a manual install the pending update is dropped: no switch from a version that is not active', async () => {
  for (const manual of [NEW, '0.4.0']) {
    const t = await pendingUpdate();
    try {
      // The person installs from a checkout while this (OLD) broker keeps running.
      writeVersion(t.home, manual, releaseFiles(manual));
      activate(t.home, manual);
      assert.equal(await t.u.tryApply(), false, manual);
      assert.equal(currentVersion(t.home), manual, 'the manual install stays');
      assert.deepEqual(t.events.watchdogs, []);
      assert.deepEqual(t.events.reloads, []);
      assert.equal(loadState(t.home).pending, null);
      assert.ok(existsSync(layout(t.home).versionDir(manual)));
    } finally {
      rmSync(t.home, { recursive: true, force: true });
    }
  }
});

test('nothing changes until the extension agrees, and declines back off', async () => {
  let answer: { ok: boolean; reason?: string } = { ok: false, reason: 'an agent holds a Space' };
  let now = Date.now();
  const t = await pendingUpdate({ prepare: async () => answer, now: () => now });
  try {
    assert.equal(await t.u.tryApply(), false);
    assert.equal(currentVersion(t.home), OLD);
    assert.equal(ext(t.home, 'background.js'), `// background ${OLD}\n`, 'the extension folder is untouched');
    assert.deepEqual(t.events.watchdogs, []);
    assert.equal(t.events.ended, 0, 'nothing was reserved, nothing to lift');
    let s = loadState(t.home);
    assert.equal(s.declines, 1);
    assert.equal(s.retryAt, now + 5 * 60_000);
    // Within the back-off: not even asked.
    answer = { ok: true };
    assert.equal(await t.u.tryApply(), false);
    // Two more declines: then not before the next daily check.
    answer = { ok: false, reason: 'the Space checkpoint could not be saved' };
    now += 5 * 60_000 + 1;
    assert.equal(await t.u.tryApply(), false);
    now += 30 * 60_000 + 1;
    assert.equal(await t.u.tryApply(), false);
    s = loadState(t.home);
    assert.equal(s.declines, 3);
    assert.ok(s.retryAt! >= (s.lastCheck ?? 0) + 24 * 60 * 60_000 - 1);
    // A later agreement switches.
    answer = { ok: true };
    now = s.retryAt! + 1;
    assert.equal(await t.u.tryApply(), true);
    assert.equal(currentVersion(t.home), NEW);
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
});
test('a broker that survives a rollback by another process takes the rolled-back state from disk', async () => {
  const t = await pendingUpdate();
  try {
    assert.equal(await t.u.tryApply(), true);
    // The extension never reloads; the watchdog process rolls back on its own.
    assert.equal(await runWatchdog(t.home, { timeoutMs: 50, pollMs: 10 }), 'rolled-back');
    t.events.states.length = 0;
    await t.u.maybeCheck(true);
    const s = loadState(t.home);
    assert.deepEqual(s.failures, { [NEW]: 1 }, 'not overwritten with a stale copy');
    assert.equal(s.switch?.phase === 'rolled-back' || s.pending === NEW, true);
    assert.ok(t.events.states.some((x) => x.status === 'rolled-back'), 'the extension hears of the rollback');
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
});
test('a scheduled round never rejects, whatever fails inside', async () => {
  const logs: string[] = [];
  const t = await pendingUpdate({ isIdle: async () => { throw new Error('port gone'); }, log: (...a) => logs.push(a.join(' ')) });
  try {
    await t.u.tick();
    assert.ok(logs.some((l) => l.includes('scheduled run failed') && l.includes('port gone')), logs.join('\n'));
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
});

test('pruning keeps the folders of versions that live MCP servers run from', () => {
  const home = installedHome();
  try {
    for (const v of ['0.0.8', '0.0.9']) writeVersion(home, v, releaseFiles(v));
    // This process plays an MCP server started from 0.0.8.
    const unmark = markVersionInUse(home, join(layout(home).versionDir('0.0.8'), 'mcp', 'server.mjs'));
    // A server from 0.0.9 that has exited left its mark behind.
    writeFileSync(join(home, 'run', 'mcp-999999.version'), '0.0.9\n');
    assert.deepEqual([...versionsInUse(home)], ['0.0.8']);
    assert.equal(existsSync(join(home, 'run', 'mcp-999999.version')), false, 'a dead server\'s mark is removed');
    pruneVersions(home, [OLD]);
    assert.ok(existsSync(layout(home).versionDir('0.0.8')));
    assert.equal(existsSync(layout(home).versionDir('0.0.9')), false);
    unmark();
    pruneVersions(home, [OLD]);
    assert.equal(existsSync(layout(home).versionDir('0.0.8')), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the launcher, not a leftover current link, says which layout is installed', () => {
  const home = installedHome();
  try {
    mkdirSync(join(home, 'bin'), { recursive: true });
    assert.equal(installedLayout(home), null);
    writeFileSync(join(home, 'bin', 'overtake-broker'), `#!/bin/sh\nexec node '${join(home, 'bin', 'broker.mjs')}' "$@"\n`);
    assert.equal(installedLayout(home), 'dev', 'current still exists from the release install');
    writeFileSync(join(home, 'bin', 'overtake-broker'), `#!/bin/sh\nexec node '${join(home, 'current', 'broker.mjs')}' "$@"\n`);
    assert.equal(installedLayout(home), 'release');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('state changed by another process while the lock was awaited is honoured', async () => {
  let home = '';
  const t = await pendingUpdate({
    // While this broker waits, another one (or a watchdog) marks the version bad.
    isIdle: async () => {
      const s = loadState(home);
      if (!s.bad.includes(NEW)) saveState(home, { ...s, bad: [NEW], pending: null });
      return true;
    },
  });
  home = t.home;
  try {
    assert.equal(await t.u.tryApply(), false);
    assert.equal(currentVersion(t.home), OLD);
    assert.deepEqual(t.events.watchdogs, []);
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
});

// Review round 2.

test('folders Overtake did not make are never replaced or pruned', () => {
  const home = mkdtempSync(join(tmpdir(), 'overtake-foreign-'));
  try {
    // Say --home pointed at a checkout: its source extension/ folder is not ours.
    mkdirSync(join(home, 'extension'));
    writeFileSync(join(home, 'extension', 'main.ts'), 'source');
    assert.throws(() => assertManagedLayout(home), /Refusing to replace .*extension/);
    assert.throws(() => writeVersion(home, OLD, releaseFiles(OLD)), /Refusing/);
    assert.equal(existsSync(layout(home).versions), false, 'nothing written');
    rmSync(join(home, 'extension'), { recursive: true });
    // A versions/ folder with other things in it.
    mkdirSync(join(home, 'versions', 'notes'), { recursive: true });
    assert.throws(() => writeVersion(home, OLD, releaseFiles(OLD)), /Refusing to replace .*versions/);
    rmSync(join(home, 'versions'), { recursive: true });
    // Ours: written with markers; a foreign entry added later inside versions/ is left alone.
    writeVersion(home, OLD, releaseFiles(OLD));
    activate(home, OLD);
    writeVersion(home, NEW, releaseFiles(NEW));
    mkdirSync(join(home, 'versions', '0.0.1'));
    writeFileSync(join(home, 'versions', '0.0.1', 'keep.txt'), 'not ours');
    pruneVersions(home, [OLD]);
    assert.equal(existsSync(layout(home).versionDir(NEW)), false, 'our unused version is pruned');
    assert.ok(existsSync(join(home, 'versions', '0.0.1', 'keep.txt')), 'a folder without the marker stays');
    // A version folder without the marker is not replaced either.
    assert.throws(() => writeVersion(home, '0.0.1', releaseFiles('0.0.1')), /Refusing/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a download never replaces a version installed by hand meanwhile', async () => {
  const home = installedHome();
  try {
    const gh = fakeGitHub(signedRelease(sigstore, NEW));
    const t = updater(home, OLD, { fetch: gh.fetchFn });
    await t.u.onExtensionReady(OLD, true);
    // The person installs NEW from a checkout while the OLD broker still runs.
    writeVersion(home, NEW, releaseFiles(NEW));
    activate(home, NEW);
    writeFileSync(join(layout(home).versionDir(NEW), 'from-checkout.txt'), 'manual');
    await t.u.maybeCheck(true);
    assert.ok(existsSync(join(layout(home).versionDir(NEW), 'from-checkout.txt')), 'the active folder was not replaced');
    assert.equal(loadState(home).pending, null);
    assert.equal(currentVersion(home), NEW);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('an install by hand during the watchdog window supersedes the switch: the watchdog stands down', async () => {
  const t = await pendingUpdate();
  try {
    assert.equal(await t.u.tryApply(), true);
    const watchdog = runWatchdog(t.home, { timeoutMs: 3000, pollMs: 10 });
    // The installer, under the update lock, activates a version and supersedes the switch.
    writeVersion(t.home, '0.4.0', releaseFiles('0.4.0'));
    await withUpdateLock(t.home, () => {
      activate(t.home, '0.4.0');
      supersedeForInstall(t.home, '0.4.0');
    });
    assert.equal(await watchdog, 'confirmed');
    assert.equal(currentVersion(t.home), '0.4.0', 'not undone');
    assert.deepEqual(loadState(t.home).bad, []);
    assert.equal(loadState(t.home).switch?.phase, 'superseded');
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
});

test('a rollback keeps the bad version\'s folder while a live MCP server runs from it', async () => {
  const t = await pendingUpdate();
  try {
    assert.equal(await t.u.tryApply(), true);
    // An MCP server started through current during the window: it runs from NEW.
    const unmark = markVersionInUse(t.home, join(t.home, 'current', 'mcp', 'server.mjs'));
    assert.equal(await runWatchdog(t.home, { timeoutMs: 50, pollMs: 10 }), 'rolled-back');
    assert.equal(currentVersion(t.home), OLD);
    assert.deepEqual(loadState(t.home).failures, { [NEW]: 1 });
    assert.ok(existsSync(join(layout(t.home).versionDir(NEW), 'mcp', 'server.mjs')), 'kept while in use');
    unmark();
    pruneVersions(t.home, [OLD]);
    assert.equal(existsSync(layout(t.home).versionDir(NEW)), false, 'removed once unused');
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
});

test('a broker still connected when the watchdog rolls it back asks for the reload itself, and again if it was declined', async () => {
  const t = await pendingUpdate();
  try {
    assert.equal(await t.u.tryApply(), true);
    // The NEW broker comes up, but the extension that connects is not NEW: no confirmation.
    let now = Date.now();
    const late = updater(t.home, NEW, { now: () => now });
    late.setIdle(true);
    await late.u.onExtensionReady(OLD, true);
    assert.equal(loadState(t.home).switch?.phase, 'switched');
    assert.equal(await runWatchdog(t.home, { timeoutMs: 50, pollMs: 10 }), 'rolled-back');
    // No reconnect: the next scheduled round notices.
    await late.u.tick();
    assert.deepEqual(late.events.reloads, [`rolled back to ${OLD}`]);
    await late.u.tick();
    assert.equal(late.events.reloads.length, 1, 'not again right away');
    // The extension declined that reload: asked again at the next idle round.
    await late.u.onReloadDeclined('an agent holds a Space');
    await late.u.tick();
    assert.equal(late.events.reloads.length, 2);
    // Without an answer, once more after two minutes; at most three times.
    now += 121_000;
    await late.u.tick();
    now += 121_000;
    await late.u.tick();
    assert.equal(late.events.reloads.length, 3);
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
});
test('the extension declining the reload puts this version back at once and keeps the update pending', async () => {
  const t = await pendingUpdate();
  try {
    assert.equal(await t.u.tryApply(), true);
    assert.equal(t.events.prepares, 1, 'the extension agreed before anything was switched');
    assert.equal(currentVersion(t.home), NEW);
    await t.u.onReloadDeclined('an agent holds a Space');
    assert.equal(currentVersion(t.home), OLD);
    assert.equal(ext(t.home, 'background.js'), `// background ${OLD}\n`);
    const s = loadState(t.home);
    assert.equal(s.switch, null);
    assert.equal(s.pending, NEW);
    assert.equal(s.declines, 1, 'and it backs off');
    assert.match(s.message ?? '', /waits: an agent holds a Space/);
    assert.equal(t.events.ended, 1, 'requests are taken again and the reservation is lifted');
    assert.equal(await runWatchdog(t.home, { timeoutMs: 50, pollMs: 10 }), 'nothing');
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
});
test('every way out after the extension agreed lifts its reservation', async () => {
  // A request arrives with the answer.
  const a = await pendingUpdate({ beginSwitch: () => false });
  // The watchdog cannot start.
  const b = await pendingUpdate({ spawnWatchdog: async () => { throw new Error('EAGAIN'); } });
  // The switch fails (and is undone).
  let calls = 0;
  const c = await pendingUpdate({ activate: (home, v) => { if (calls++ === 0) throw new Error('disk full'); activate(home, v); } });
  try {
    for (const t of [a, b, c]) {
      assert.equal(await t.u.tryApply(), false);
      assert.equal(t.events.ended, 1);
      assert.equal(currentVersion(t.home), OLD);
    }
    // And a switch that goes through keeps it: the reload follows.
    const d = await pendingUpdate();
    assert.equal(await d.u.tryApply(), true);
    assert.equal(d.events.ended, 0);
    rmSync(d.home, { recursive: true, force: true });
  } finally {
    for (const t of [a, b, c]) rmSync(t.home, { recursive: true, force: true });
  }
});
test('a check that fails in an unexpected place still leaves the updater usable', async () => {
  const home = installedHome();
  try {
    const gh = fakeGitHub(signedRelease(sigstore, NEW));
    // Every state report fails for a while: the error escapes check() itself.
    let failing = false;
    const t = updater(home, OLD, { fetch: gh.fetchFn, onState: () => { if (failing) throw new Error('port closed'); } });
    await t.u.onExtensionReady(OLD, true);
    failing = true;
    await assert.rejects(t.u.check(), /port closed/);
    failing = false;
    const before = gh.requests.length;
    await t.u.maybeCheck(true);
    assert.ok(gh.requests.length > before, 'the next check runs');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Security review.

test('the watchdog retries a failed restore with a growing delay, and reports an error when it cannot', async () => {
  const a = await pendingUpdate();
  try {
    assert.equal(await a.u.tryApply(), true);
    let fails = 2;
    const outcome = await runWatchdog(a.home, { timeoutMs: 20, pollMs: 5, retryMs: 10, activate: (h, v) => { if (fails-- > 0) throw new Error('EBUSY'); activate(h, v); } });
    assert.equal(outcome, 'rolled-back');
    assert.equal(currentVersion(a.home), OLD);
  } finally {
    rmSync(a.home, { recursive: true, force: true });
  }
  const b = await pendingUpdate();
  try {
    assert.equal(await b.u.tryApply(), true);
    const outcome = await runWatchdog(b.home, { timeoutMs: 20, pollMs: 5, retries: 3, retryMs: 5, activate: () => { throw new Error('EIO'); } });
    assert.equal(outcome, 'error', 'not 0: the launcher\'s recovery runs it again');
    assert.equal(loadState(b.home).switch?.phase, 'switched', 'the record stays for the next try');
  } finally {
    rmSync(b.home, { recursive: true, force: true });
  }
});

test('a restore whose state write fails is saved again, so the failure is counted', async () => {
  const t = await pendingUpdate();
  try {
    assert.equal(await t.u.tryApply(), true);
    let fails = 1;
    const outcome = await runWatchdog(t.home, { timeoutMs: 20, pollMs: 5, retryMs: 5, saveState: (h, st) => { if (fails-- > 0) throw new Error('ENOSPC'); saveState(h, st); } });
    assert.equal(outcome, 'rolled-back');
    assert.deepEqual(loadState(t.home).failures, { [NEW]: 1 });
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
});

test('an unreadable state file means keep waiting, never confirmed', async () => {
  const t = await pendingUpdate();
  try {
    assert.equal(await t.u.tryApply(), true);
    const watchdog = runWatchdog(t.home, { timeoutMs: 300, pollMs: 10 });
    await new Promise((r) => setTimeout(r, 50));
    writeFileSync(layout(t.home).state, '{"switch": tru');
    // At its deadline it rolls back with the record it read at the start.
    assert.equal(await watchdog, 'rolled-back');
    assert.equal(currentVersion(t.home), OLD);
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
});

test('the switch record is written durably: the file and its folder are synced', () => {
  const home = installedHome();
  try {
    const synced: number[] = [];
    saveState(home, loadState(home), (fd) => synced.push(fd));
    assert.equal(synced.length, 2, 'the file, then the folder after the rename');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the confirmation window counts from the new broker\'s start, so a slow start is not a failure', async () => {
  const t = await pendingUpdate();
  try {
    assert.equal(await t.u.tryApply(), true);
    const at = loadState(t.home).switch!.at;
    const watchdog = runWatchdog(t.home, { timeoutMs: 300, pollMs: 10 });
    // The new broker starts late in the window, then the extension confirms after the window
    // measured from the switch, but within the one measured from that start.
    await new Promise((r) => setTimeout(r, Math.max(0, at + 200 - Date.now())));
    markStarted(t.home, NEW);
    await new Promise((r) => setTimeout(r, Math.max(0, at + 380 - Date.now())));
    const next = updater(t.home, NEW);
    await next.u.onExtensionReady(NEW, true);
    assert.equal(await watchdog, 'confirmed');
    assert.equal(currentVersion(t.home), NEW);
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
});

test('a stale update lock is taken over by one waiter only', async () => {
  const home = installedHome();
  try {
    // A lock left behind by a process that is gone.
    const lock = layout(home).lock;
    mkdirSync(lock, { recursive: true });
    writeFileSync(join(lock, 'owner'), `999999 ${'ab'.repeat(8)} ${Date.now()}\n`);
    let inside = 0;
    let overlap = false;
    const hold = async () => {
      inside++;
      if (inside > 1) overlap = true;
      await new Promise((r) => setTimeout(r, 50));
      inside--;
    };
    // A judges the lock stale, then pauses before taking it over; B takes it over meanwhile.
    let releaseA!: () => void;
    const aPaused = new Promise<void>((r) => { releaseA = r; });
    let bHolds!: () => void;
    const bIn = new Promise<void>((r) => { bHolds = r; });
    const a = withUpdateLock(home, hold, { beforeTakeover: () => aPaused });
    const b = withUpdateLock(home, async () => { bHolds(); await hold(); });
    await bIn;
    releaseA();
    await Promise.all([a, b]);
    assert.equal(overlap, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('updates stay off on a Node that cannot verify releases, and say why', async () => {
  for (const [v, ok] of [['24.14.9', false], ['24.15.0', true], ['22.22.1', false], ['22.22.2', true], ['23.11.0', false], ['26.0.0', true], ['20.19.0', false]] as const) {
    assert.equal(nodeSupportsUpdater(v), ok, v);
  }
  const home = installedHome();
  try {
    const gh = fakeGitHub(signedRelease(sigstore, NEW));
    const t = updater(home, OLD, { fetch: gh.fetchFn, nodeVersion: '24.14.0' });
    await t.u.onExtensionReady(OLD, true);
    await t.u.maybeCheck(true);
    assert.deepEqual(gh.requests, []);
    assert.equal(t.u.state().mode, 'off');
    assert.match(t.u.offReason() ?? '', /Node 24\.14\.0 cannot verify releases/);
    assert.equal(t.u.state().oldNode, '24.14.0', 'the overview can warn about it');
    assert.equal(updater(home, OLD, { fetch: gh.fetchFn, nodeVersion: '24.15.0' }).u.state().oldNode, undefined);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a release younger than the cool-down is not installed yet, and is looked at again when it is over', async () => {
  const home = installedHome();
  try {
    let now = Date.parse('2026-12-10T12:00:00Z');
    const gh = fakeGitHub(signedRelease(sigstore, NEW), { published_at: new Date(now - 60 * 60_000).toISOString() });
    const t = updater(home, OLD, { fetch: gh.fetchFn, now: () => now });
    await t.u.onExtensionReady(OLD, true);
    await t.u.maybeCheck();
    assert.deepEqual(gh.requests.map((r) => new URL(r.url).hostname), ['api.github.com'], 'not downloaded');
    assert.equal(loadState(home).pending, null);
    now += 60 * 60_000;
    await t.u.maybeCheck();
    assert.equal(gh.requests.length, 1, 'not checked again before the cool-down ends');
    now += RELEASE_COOLDOWN_MS - 2 * 60 * 60_000 + 1000;
    await t.u.maybeCheck();
    assert.equal(loadState(home).pending, NEW, 'downloaded once it is old enough');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a "latest" older than a release this install has seen is ignored', async () => {
  const home = installedHome();
  try {
    saveState(home, { ...loadState(home), highestSeen: '0.4.0' });
    const gh = fakeGitHub(signedRelease(sigstore, NEW));
    const t = updater(home, OLD, { fetch: gh.fetchFn });
    await t.u.onExtensionReady(OLD, true);
    await t.u.maybeCheck(true);
    assert.deepEqual(gh.requests.map((r) => new URL(r.url).hostname), ['api.github.com']);
    assert.equal(loadState(home).pending, null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// Pre-release review (fix/updater-hardening).

/** The state a crash between activate()'s two renames leaves: no extension/, its old and new
 *  copies as extension.tmp-*. */
function crashMidSwitch(home: string) {
  writeVersion(home, NEW, releaseFiles(NEW));
  activate(home, NEW); // gives a complete NEW copy to move aside
  renameSync(layout(home).extension, join(home, 'extension.tmp-aaaaaaaaaaaa'));
  activate(home, OLD);
  renameSync(layout(home).extension, join(home, 'extension.tmp-bbbbbbbbbbbb'));
  // The new copy is the newer one: the restore must still choose by current, not by age.
  const later = new Date(Date.now() + 60_000);
  utimesSync(join(home, 'extension.tmp-aaaaaaaaaaaa'), later, later);
  // A half-written copy too (no release.json yet).
  mkdirSync(join(home, 'extension.tmp-cccccccccccc'));
  writeFileSync(join(home, 'extension.tmp-cccccccccccc', 'manifest.json'), '{}');
}

test('of two copies of the current version, the restore takes the complete one, even when the other is newer', () => {
  const home = installedHome();
  try {
    crashMidSwitch(home);
    // A copy of the same version whose removal was cut short: its markers are still there, its
    // background.js is not, and the deletes made it the newest. Named to come first in a listing.
    const partial = join(home, 'extension.tmp-000000000000');
    mkdirSync(partial);
    writeFileSync(join(partial, 'manifest.json'), readFileSync(join(home, 'extension.tmp-bbbbbbbbbbbb', 'manifest.json')));
    writeFileSync(join(partial, RELEASE_MARKER), JSON.stringify({ version: OLD }) + '\n');
    const later = new Date(Date.now() + 3600_000);
    utimesSync(partial, later, later);
    assert.equal(restoreExtensionFolder(home), OLD);
    assert.equal(ext(home, 'background.js'), `// background ${OLD}\n`);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a missing extension folder is restored from the copy that matches current, and pruning keeps the copies until then', () => {
  const home = installedHome();
  try {
    crashMidSwitch(home);
    assert.equal(currentVersion(home), OLD);
    pruneVersions(home, [OLD, NEW]);
    assert.ok(existsSync(join(home, 'extension.tmp-bbbbbbbbbbbb')), 'not pruned while extension/ is missing');
    assert.equal(restoreExtensionFolder(home), OLD);
    assert.deepEqual(JSON.parse(ext(home, RELEASE_MARKER)), { version: OLD });
    assert.equal(restoreExtensionFolder(home), null, 'nothing to do once it is there');
    pruneVersions(home, [OLD, NEW]);
    assert.equal(existsSync(join(home, 'extension.tmp-aaaaaaaaaaaa')), false, 'pruned once extension/ is back');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// bin/recover.mjs refresh (issue 96): updates replace the recovery script the launcher runs, from
// the confirmed version's verified files only.
const RELEASE_LAUNCHER = (home: string) => `#!/bin/sh\nexec node ${join(home, 'current', 'broker.mjs')} "$@"\n`;

function homeWithRecover(oldRecover: string | null) {
  const home = mkdtempSync(join(tmpdir(), 'overtake-recover-'));
  writeVersion(home, OLD, releaseFiles(OLD));
  activate(home, OLD);
  mkdirSync(join(home, 'bin'), { mode: 0o700 });
  writeFileSync(join(home, 'bin', 'overtake-broker'), RELEASE_LAUNCHER(home), { mode: 0o700 });
  if (oldRecover !== null) writeFileSync(join(home, 'bin', 'recover.mjs'), oldRecover, { mode: 0o600 });
  return home;
}

const recoverPath = (home: string) => join(home, 'bin', 'recover.mjs');

test('bin/recover.mjs is refreshed only once the new version is confirmed, not while it is on trial', async () => {
  const home = homeWithRecover('// recover 0.2.0\n');
  try {
    const gh = fakeGitHub(signedRelease(sigstore, NEW, { recover: '// recover 0.3.0\n' }));
    const { u, setIdle } = updater(home, OLD, { fetch: gh.fetchFn });
    await u.onExtensionReady(OLD, true);
    await u.maybeCheck(true);
    setIdle(true);
    assert.equal(await u.tryApply(), true);
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover 0.2.0\n', 'unpacked and switched, but still on trial');
    assert.equal(readFileSync(join(layout(home).versionDir(NEW), 'bin', 'recover.mjs'), 'utf8'), '// recover 0.3.0\n');

    // The new broker comes up with a mismatched extension: not confirmed, nothing refreshed.
    const wrong = updater(home, NEW);
    await wrong.u.onExtensionReady(OLD, true);
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover 0.2.0\n');

    const next = updater(home, NEW);
    await next.u.onExtensionReady(NEW, true);
    assert.equal(loadState(home).switch?.phase, 'applied');
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover 0.3.0\n');
    assert.equal(statSync(recoverPath(home)).mode & 0o777, 0o600);
    assert.deepEqual(readdirSync(join(home, 'bin')).sort(), ['overtake-broker', 'recover.mjs'], 'no temporary file is left, the launcher is untouched');
    assert.equal(readFileSync(join(home, 'bin', 'overtake-broker'), 'utf8'), RELEASE_LAUNCHER(home));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a version that was rolled back, and one that is being switched to, never touch bin/recover.mjs', async () => {
  const home = homeWithRecover('// recover old\n');
  try {
    writeVersion(home, NEW, releaseFiles(NEW, { recover: '// recover new\n' }));
    activate(home, NEW);
    const s = loadState(home);
    // The new version runs "on trial" with a matching extension but its switch is unconfirmed.
    s.switch = { from: OLD, to: NEW, at: Date.now(), phase: 'switched' };
    saveState(home, s);
    // onExtensionReady would confirm it: use the pre-confirmation state through a version mismatch instead.
    const trial = updater(home, NEW);
    await trial.u.onExtensionReady('0.0.1', true);
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover old\n');

    // Rolled back to OLD: the old version runs, the record says rolled-back.
    activate(home, OLD);
    const r = loadState(home);
    r.switch = { from: OLD, to: NEW, at: Date.now(), phase: 'rolled-back' };
    saveState(home, r);
    writeVersion(home, OLD, releaseFiles(OLD, { recover: '// recover from old\n' }));
    const back = updater(home, OLD);
    await back.u.onExtensionReady(OLD, true);
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover old\n');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('bin/recover.mjs refresh: skipped for a development install, an old release without the file, and a run from a version that is not current', async () => {
  const logs: string[] = [];
  // Development launcher.
  let home = homeWithRecover('// recover old\n');
  try {
    writeVersion(home, OLD, releaseFiles(OLD, { recover: '// recover new\n' }));
    writeFileSync(join(home, 'bin', 'overtake-broker'), `#!/bin/sh\nexec node ${join(home, 'bin', 'broker.mjs')}\n`);
    await updater(home, OLD).u.onExtensionReady(OLD, true);
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover old\n', 'a development install is not touched');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  // A release without the file (0.2.0, 0.3.0): nothing to refresh, nothing created.
  home = homeWithRecover(null);
  try {
    await updater(home, OLD, { log: (...a) => logs.push(a.join(' ')) }).u.onExtensionReady(OLD, true);
    assert.equal(existsSync(recoverPath(home)), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  // Not the current version.
  home = homeWithRecover('// recover old\n');
  try {
    writeVersion(home, NEW, releaseFiles(NEW, { recover: '// recover new\n' }));
    await updater(home, NEW).u.onExtensionReady(NEW, true);
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover old\n');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('refreshRecoverScript: identical content is not rewritten, a tampered version file and links are refused, failures keep the old file', () => {
  const home = homeWithRecover('// recover old\n');
  try {
    writeVersion(home, NEW, releaseFiles(NEW, { recover: '// recover new\n' }));
    // Different: replaced, owner-only.
    assert.equal(refreshRecoverScript(home, NEW), 'updated');
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover new\n');
    // Identical: not replaced (same inode), a wider mode is narrowed.
    chmodSync(recoverPath(home), 0o644);
    const ino = statSync(recoverPath(home)).ino;
    assert.equal(refreshRecoverScript(home, NEW), 'same');
    assert.equal(statSync(recoverPath(home)).ino, ino);
    assert.equal(statSync(recoverPath(home)).mode & 0o777, 0o600);

    // The version's file no longer matches its manifest: refused, the old file stays.
    writeFileSync(join(layout(home).versionDir(NEW), 'bin', 'recover.mjs'), '// tampered\n');
    writeFileSync(recoverPath(home), '// recover old\n');
    assert.throws(() => refreshRecoverScript(home, NEW), /does not match its manifest/);
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover old\n');
    writeVersion(home, NEW, releaseFiles(NEW, { recover: '// recover new\n' }));

    // A failing fsync: the old file stays working and no temporary file is left.
    assert.throws(() => refreshRecoverScript(home, NEW, { fsync: () => { throw new Error('disk full'); } }), /disk full/);
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover old\n');
    assert.deepEqual(readdirSync(join(home, 'bin')).sort(), ['overtake-broker', 'recover.mjs']);

    // A symlink at the destination is not followed or replaced.
    const target = join(home, 'elsewhere.txt');
    writeFileSync(target, 'keep');
    rmSync(recoverPath(home));
    symlinkSync(target, recoverPath(home));
    assert.throws(() => refreshRecoverScript(home, NEW), /not a plain file/);
    assert.equal(readFileSync(target, 'utf8'), 'keep');
    assert.equal(lstatSync(recoverPath(home)).isSymbolicLink(), true);
    rmSync(recoverPath(home));

    // A symlinked source in the version folder is not followed either.
    const src = join(layout(home).versionDir(NEW), 'bin', 'recover.mjs');
    rmSync(src);
    symlinkSync(target, src);
    assert.throws(() => refreshRecoverScript(home, NEW));
    assert.equal(existsSync(recoverPath(home)), false);
    writeVersion(home, NEW, releaseFiles(NEW, { recover: '// recover new\n' }));

    // bin/ itself a link: refused.
    const real = join(home, 'real-bin');
    renameSync(join(home, 'bin'), real);
    symlinkSync(real, join(home, 'bin'));
    assert.throws(() => refreshRecoverScript(home, NEW), /not a plain folder/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const REAL_RECOVER = readFileSync(join(process.cwd(), 'bridge', 'recover.mjs'), 'utf8');

test('refreshRecoverScript: a crash between writing and renaming leaves the old file, and the next refresh cleans up and succeeds', () => {
  const home = homeWithRecover('// recover old\n');
  try {
    writeVersion(home, NEW, releaseFiles(NEW, { recover: REAL_RECOVER }));
    assert.throws(() => refreshRecoverScript(home, NEW, { beforeRename: () => { throw new Error('killed'); } }), /killed/);
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover old\n');
    // A real crash does not run the catch: simulate its leftover, and an unrelated file.
    writeFileSync(join(home, 'bin', 'recover.mjs.tmp-0123456789ab'), '// half');
    writeFileSync(join(home, 'bin', 'recover.mjs.tmp-backup'), 'mine');
    assert.equal(refreshRecoverScript(home, NEW), 'updated');
    assert.equal(readFileSync(recoverPath(home), 'utf8'), REAL_RECOVER);
    assert.deepEqual(readdirSync(join(home, 'bin')).sort(), ['overtake-broker', 'recover.mjs', 'recover.mjs.tmp-backup'], 'only the generated name is cleaned');
    // What the crash scenario leaves is the refreshed file itself: it parses.
    assert.equal(spawnSync(process.execPath, ['--check', recoverPath(home)]).status, 0);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('refreshRecoverScript: a short write is completed, a write that stops is refused and the old file stays', () => {
  const home = homeWithRecover('// recover old\n');
  try {
    writeVersion(home, NEW, releaseFiles(NEW, { recover: REAL_RECOVER }));
    const chunky = (fd: number, b: Buffer, off: number, len: number) => writeSync(fd, b, off, Math.min(len, 1000));
    assert.equal(refreshRecoverScript(home, NEW, { write: chunky }), 'updated');
    assert.equal(readFileSync(recoverPath(home), 'utf8'), REAL_RECOVER, 'every byte arrived');
    writeFileSync(recoverPath(home), '// recover old\n');
    assert.throws(() => refreshRecoverScript(home, NEW, { write: () => 0 }), /short write/);
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover old\n');
    // A write that reports success without writing everything is caught by the hash check.
    assert.throws(() => refreshRecoverScript(home, NEW, { write: (_f, b) => b.length }), /does not match the manifest/);
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover old\n');
    assert.deepEqual(readdirSync(join(home, 'bin')).sort(), ['overtake-broker', 'recover.mjs']);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('refreshRecoverScript: an oversized or non-regular source is refused without reading it', () => {
  const home = homeWithRecover('// recover old\n');
  try {
    const big = '//' + 'x'.repeat(300 * 1024);
    writeVersion(home, NEW, releaseFiles(NEW, { recover: big }));
    assert.throws(() => refreshRecoverScript(home, NEW), /larger than/);
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover old\n');
    // A FIFO in its place must not block the open.
    writeVersion(home, NEW, releaseFiles(NEW, { recover: '// x\n' }));
    const src = join(layout(home).versionDir(NEW), 'bin', 'recover.mjs');
    rmSync(src);
    assert.equal(spawnSync('mkfifo', [src]).status, 0);
    assert.throws(() => refreshRecoverScript(home, NEW), /not a regular file/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a failing directory sync after the rename is reported as installed, a failing one before as not installed', async () => {
  const home = homeWithRecover('// recover old\n');
  try {
    writeVersion(home, NEW, releaseFiles(NEW, { recover: '// recover new\n' }));
    let calls = 0;
    // The first fsync is the file's, the second the folder's.
    assert.throws(() => refreshRecoverScript(home, NEW, { fsync: () => { if (++calls === 2) throw new Error('EIO'); } }), (e) => e instanceof RecoverDurabilityError && /EIO/.test(String(e)));
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover new\n', 'the new script is in place');
    writeFileSync(recoverPath(home), '// recover old\n');
    assert.throws(() => refreshRecoverScript(home, NEW, { fsync: () => { throw new Error('EIO'); } }), (e) => !(e instanceof RecoverDurabilityError));
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover old\n');

    // Through the updater: a failing sync of bin/ after the rename says so and keeps the new file.
    writeFileSync(recoverPath(home), '// recover old\n');
    const logs: string[] = [];
    activate(home, NEW);
    const st = loadState(home);
    st.switch = { from: OLD, to: NEW, at: Date.now(), phase: 'applied' };
    saveState(home, st);
    let n = 0;
    await updater(home, NEW, { log: (...a) => logs.push(a.join(' ')), recoverHooks: { fsync: () => { if (++n === 2) throw new Error('EIO'); } } }).u.onExtensionReady(NEW, true);
    assert.ok(logs.some((l) => /was replaced with 0\.3\.0's, but .*EIO/.test(l)), logs.join('\n'));
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover new\n');
    // And a failure before the rename says the old one stays.
    writeFileSync(recoverPath(home), '// recover old\n');
    logs.length = 0;
    await updater(home, NEW, { log: (...a) => logs.push(a.join(' ')), recoverHooks: { fsync: () => { throw new Error('EIO'); } } }).u.onExtensionReady(NEW, true);
    assert.ok(logs.some((l) => /could not refresh bin\/recover\.mjs; the old one stays/.test(l)), logs.join('\n'));
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover old\n');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a corrupt update.json is not a confirmation: nothing is refreshed', async () => {
  const home = homeWithRecover('// recover old\n');
  try {
    writeVersion(home, NEW, releaseFiles(NEW, { recover: '// recover new\n' }));
    activate(home, NEW);
    writeFileSync(layout(home).state, '{ not json');
    await updater(home, NEW).u.onExtensionReady(NEW, true);
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover old\n');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the refreshed bin/recover.mjs restores a missing extension folder after a rollback, from a state written the old way', () => {
  const home = homeWithRecover('// recover 0.2.0\n');
  try {
    // Refresh the real script into place through the updater's own function.
    writeVersion(home, NEW, releaseFiles(NEW, { recover: REAL_RECOVER }));
    assert.equal(refreshRecoverScript(home, NEW), 'updated');
    // OLD is current (rolled back); its extension folder is gone, a complete copy is left.
    const copy = join(home, 'extension.tmp-0123456789ab');
    mkdirSync(copy, { mode: 0o700 });
    for (const f of ['manifest.json', 'background.js']) writeFileSync(join(copy, f), readFileSync(join(layout(home).versionDir(OLD), 'extension', f)));
    writeFileSync(join(copy, RELEASE_MARKER), JSON.stringify({ version: OLD }));
    rmSync(layout(home).extension, { recursive: true, force: true });
    // A watchdog that records its call; the state is the literal JSON an old updater wrote.
    writeFileSync(join(layout(home).versionDir(OLD), 'broker.mjs'), "import { writeFileSync } from 'node:fs'; writeFileSync(process.env.OVERTAKE_HOME + '/watchdog-ran', process.argv.slice(2).join(' '));\n");
    writeFileSync(layout(home).state, JSON.stringify({ lastCheck: null, bad: [], failures: {}, highestSeen: NEW, declines: 0, retryAt: null, pending: null, switch: { from: OLD, to: NEW, at: Date.now() - 300_000, phase: 'switched' }, status: 'switching', message: null }));
    const r = spawnSync(process.execPath, [recoverPath(home)], { env: { ...process.env, OVERTAKE_HOME: home }, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(readFileSync(join(home, 'watchdog-ran'), 'utf8'), '--update-watchdog');
    assert.equal(readFileSync(join(layout(home).extension, 'background.js'), 'utf8'), `// background ${OLD}\n`, 'the extension folder is back');
    assert.equal(existsSync(copy), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a switch record that is present but malformed is not a confirmation, and a manifest of another version is refused', async () => {
  const home = homeWithRecover('// recover old\n');
  try {
    writeVersion(home, NEW, releaseFiles(NEW, { recover: '// recover new\n' }));
    activate(home, NEW);
    // Valid JSON, a switch record whose version is invalid: strict loading drops it to null.
    writeFileSync(layout(home).state, JSON.stringify({ status: 'switching', switch: { from: 'x', to: NEW, at: Date.now(), phase: 'switched' } }));
    await updater(home, NEW).u.onExtensionReady(NEW, true);
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover old\n');

    // A version folder whose manifest names another version (a partly restored folder).
    const dir = layout(home).versionDir(NEW);
    const m = JSON.parse(readFileSync(join(dir, 'manifest.json'), 'utf8'));
    writeFileSync(join(dir, 'manifest.json'), JSON.stringify({ ...m, version: '0.2.5' }));
    assert.throws(() => refreshRecoverScript(home, NEW), /holds 0\.2\.5/);
    assert.equal(readFileSync(recoverPath(home), 'utf8'), '// recover old\n');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a version counts as confirmed only when it came up as the active one: after an update, after an install by hand, never on trial or after a rollback', async () => {
  const home = installedHome();
  const confirmed = () => loadState(home).confirmed ?? null;
  try {
    // An install by hand has no switch record: its own extension connecting confirms it.
    await updater(home, OLD).u.onExtensionReady(NEW, true);
    assert.equal(confirmed(), null, 'an extension of another version confirms nothing');
    await updater(home, OLD).u.onExtensionReady(OLD, true);
    assert.equal(confirmed(), OLD);

    // An update: the old version stays the confirmed one until the new one has come up.
    const gh = fakeGitHub(signedRelease(sigstore, NEW));
    const { u, setIdle } = updater(home, OLD, { fetch: gh.fetchFn });
    await u.onExtensionReady(OLD, true);
    await u.maybeCheck(true);
    setIdle(true);
    assert.equal(await u.tryApply(), true);
    assert.equal(currentVersion(home), NEW);
    assert.equal(confirmed(), OLD);
    await updater(home, NEW).u.onExtensionReady(OLD, true);
    assert.equal(confirmed(), OLD, 'still on trial');

    // Rolled back: the late broker of the new version is not the active one any more.
    await runWatchdog(home, { timeoutMs: 1, pollMs: 1 });
    assert.equal(currentVersion(home), OLD);
    await updater(home, NEW).u.onExtensionReady(NEW, true);
    assert.equal(confirmed(), OLD);

    // Tried again, and up this time.
    writeVersion(home, NEW, releaseFiles(NEW));
    saveState(home, { ...loadState(home), switch: { from: OLD, to: NEW, at: Date.now(), phase: 'switched' } });
    activate(home, NEW);
    await updater(home, NEW).u.onExtensionReady(NEW, true);
    assert.equal(confirmed(), NEW);
    assert.equal(loadState(home).switch?.phase, 'applied');
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a state file in doubt is neither a confirmation nor overwritten by one', async () => {
  const home = installedHome();
  try {
    for (const doubt of ['{ not json', JSON.stringify({ bad: [NEW], switch: { from: 'x', to: OLD, at: Date.now(), phase: 'switched' } })]) {
      writeFileSync(layout(home).state, doubt);
      await updater(home, OLD).u.onExtensionReady(OLD, true);
      assert.equal(readFileSync(layout(home).state, 'utf8'), doubt);
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('an install by hand under the confirmed version number takes the confirmation back, and a check that was running does not restore it', async () => {
  const home = mkdtempSync(join(tmpdir(), 'ot-u-'));
  try {
    writeVersion(home, OLD, releaseFiles(OLD));
    activate(home, OLD);
    let installed = () => {};
    const u = new Updater({
      home, version: OLD, installed: true, log: () => {}, isIdle: async () => true, prepare: async () => ({ ok: true }), beginSwitch: () => true, endSwitch: () => {},
      requestReload: () => {}, onState: () => {}, spawnWatchdog: async () => {}, nodeVersion: '24.15.0',
      fetch: (async () => { installed(); throw new Error('offline'); }) as unknown as typeof fetch,
    });
    await u.onExtensionReady(OLD, true);
    assert.equal(loadState(home).confirmed, OLD);
    unconfirmForInstall(home, NEW);
    assert.equal(loadState(home).confirmed, OLD, 'another version: nothing to take back');
    installed = () => unconfirmForInstall(home, OLD);
    await u.check();
    assert.match(loadState(home).message ?? '', /Last check failed: offline/);
    assert.equal(loadState(home).confirmed ?? null, null);
    // The broker and extension that come up with the new files confirm them.
    await u.onExtensionReady(OLD, true);
    assert.equal(loadState(home).confirmed, OLD);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

const settingsOf = (home: string) => JSON.parse(readFileSync(join(home, 'settings.json'), 'utf8'));

test('with updates off the user checks and installs by hand: a check downloads nothing, and only the approved version is switched to', async () => {
  const home = installedHome();
  try {
    const gh = fakeGitHub(signedRelease(sigstore, NEW));
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ autoUpdate: false, gnomeFocusGuard: true }));
    const t = updater(home, OLD, { fetch: gh.fetchFn });
    await t.u.onExtensionReady(OLD, true);
    t.setIdle(true);
    await t.u.tick();
    assert.equal(gh.requests.length, 0, 'nothing by itself');
    assert.equal(t.u.state().controls, true);

    await (await t.u.request({ action: 'check' })).done;
    assert.deepEqual(gh.requests.map((r) => new URL(r.url).hostname), ['api.github.com'], 'asked, not downloaded');
    assert.deepEqual([t.u.state().available, t.u.state().pending, currentVersion(home)], [NEW, null, OLD]);
    await t.u.tick();
    assert.equal(gh.requests.length, 1);

    // Only what the overview showed.
    await assert.rejects(t.u.request({ action: 'install', version: '0.9.9' }), /no longer the one on offer/);

    // Another broker (after a restart) knows of it; an agent holds a Space, so the install waits, approved.
    const again = updater(home, OLD, { fetch: gh.fetchFn });
    await again.u.onExtensionReady(OLD, true);
    await (await again.u.request({ action: 'install', version: NEW })).done;
    assert.deepEqual([again.u.state().status, again.u.state().pending, again.u.state().approved, currentVersion(home)], ['waiting', NEW, true, OLD]);
    again.setIdle(true);
    await again.u.tick();
    assert.equal(currentVersion(home), NEW);
    assert.deepEqual(again.events.reloads, [`update to ${NEW}`]);
    const next = updater(home, NEW);
    await next.u.onExtensionReady(NEW, true);
    assert.deepEqual([loadState(home).approved, loadState(home).available], [null, null], 'the approval was for this install');
    assert.deepEqual(settingsOf(home), { autoUpdate: false, gnomeFocusGuard: true });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the switch: turned off, a downloaded update stays where it is until the user installs it or turns updates on', async () => {
  const home = installedHome();
  try {
    const gh = fakeGitHub(signedRelease(sigstore, NEW));
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ gnomeFocusGuard: false }));
    const { u, setIdle } = updater(home, OLD, { fetch: gh.fetchFn });
    await u.onExtensionReady(OLD, true);
    await u.maybeCheck();
    assert.equal(u.state().pending, NEW);
    await assert.rejects(u.request({ action: 'install', version: NEW }), /Updates are on/);

    setIdle(true);
    await (await u.request({ action: 'auto', on: false })).done;
    assert.deepEqual(settingsOf(home), { gnomeFocusGuard: false, autoUpdate: false });
    await u.tick();
    assert.deepEqual([u.state().mode, u.state().approved, currentVersion(home)], ['off', false, OLD]);

    // Asked for and then turned off again: the approval is gone.
    setIdle(false);
    const before = gh.requests.length;
    await (await u.request({ action: 'install', version: NEW })).done;
    assert.equal(gh.requests.length, before, 'already here and verified');
    assert.equal(u.state().approved, true);
    await (await u.request({ action: 'auto', on: false })).done;
    setIdle(true);
    await u.tick();
    assert.equal(currentVersion(home), OLD);

    await (await u.request({ action: 'auto', on: true })).done;
    assert.equal(settingsOf(home).autoUpdate, true);
    assert.equal(currentVersion(home), NEW);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('updates turned off while the extension gets ready: nothing is switched, and the reservation is lifted', async () => {
  const home = installedHome();
  try {
    const gh = fakeGitHub(signedRelease(sigstore, NEW));
    const { u, events, setIdle } = updater(home, OLD, { fetch: gh.fetchFn, prepare: async () => { setAutoUpdateInSettings(home, false); return { ok: true }; } });
    await u.onExtensionReady(OLD, true);
    await u.maybeCheck();
    setIdle(true);
    assert.equal(await u.tryApply(), false);
    assert.deepEqual([currentVersion(home), events.ended, events.reloads.length], [OLD, 1, 0]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a check by hand keeps the cool-down and the bad versions, and reports both', async () => {
  const home = installedHome();
  try {
    let now = Date.parse('2026-12-10T12:00:00Z');
    const gh = fakeGitHub(signedRelease(sigstore, NEW), { published_at: new Date(now - 60 * 60_000).toISOString() });
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ autoUpdate: false }));
    const { u } = updater(home, OLD, { fetch: gh.fetchFn, now: () => now });
    await u.onExtensionReady(OLD, true);
    await (await u.request({ action: 'check' })).done;
    assert.deepEqual([u.state().available, u.state().availableFrom, u.state().lastCheck], [NEW, now + RELEASE_COOLDOWN_MS - 60 * 60_000, now]);
    await (await u.request({ action: 'install', version: NEW })).done;
    assert.equal(u.state().pending, null, 'not before the cool-down ends');
    assert.equal(gh.requests.length, 2);
    now += RELEASE_COOLDOWN_MS;
    saveState(home, { ...loadState(home), bad: [NEW] });
    await (await u.request({ action: 'check' })).done;
    assert.deepEqual([u.state().available, u.state().pending], [null, null]);
    assert.match(u.state().message ?? '', /0\.3\.0 did not start/);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a rollback takes the approval back', async () => {
  const home = installedHome();
  try {
    saveState(home, { ...loadState(home), approved: NEW, switch: { from: OLD, to: NEW, at: Date.now(), phase: 'switched' } });
    writeVersion(home, NEW, releaseFiles(NEW));
    activate(home, NEW);
    assert.equal(await runWatchdog(home, { timeoutMs: 20, pollMs: 5 }), 'rolled-back');
    assert.equal(loadState(home).approved, null);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('no requests from the overview where updates cannot work: development install, old Node, another broker in charge', async () => {
  const home = installedHome();
  const noFetch = (async () => { throw new Error('no request may go out'); }) as typeof fetch;
  try {
    for (const o of [{ installed: false }, { nodeVersion: '22.1.0' }, { active: () => false }]) {
      const { u } = updater(home, OLD, { fetch: noFetch, ...o });
      await u.onExtensionReady(OLD, true);
      assert.equal(u.state().controls, false);
      for (const r of [{ action: 'auto', on: false }, { action: 'check' }, { action: 'install', version: NEW }] as const) await assert.rejects(u.request(r), /does not update itself/);
    }
    assert.equal(existsSync(join(home, 'settings.json')), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('the settings switch keeps other settings, a link and a file it cannot read', () => {
  const home = mkdtempSync(join(tmpdir(), 'overtake-settings-'));
  const path = join(home, 'settings.json');
  try {
    setAutoUpdateInSettings(home, false);
    assert.deepEqual(settingsOf(home), { autoUpdate: false });
    assert.equal(statSync(path).mode & 0o777, 0o600);
    writeFileSync(path, '{"autoUpdate": false,}');
    assert.throws(() => setAutoUpdateInSettings(home, true), /fix it by hand/);
    assert.equal(readFileSync(path, 'utf8'), '{"autoUpdate": false,}');
    writeFileSync(path, '[]');
    assert.throws(() => setAutoUpdateInSettings(home, true), /JSON object/);
    rmSync(path);
    writeFileSync(join(home, 'mine.json'), '{"gnomeFocusGuard": false}');
    symlinkSync('mine.json', path);
    setAutoUpdateInSettings(home, false);
    assert.ok(lstatSync(path).isSymbolicLink());
    assert.deepEqual(settingsOf(home), { gnomeFocusGuard: false, autoUpdate: false });
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

/** A fetch that waits before its first answer, to act while a check runs. */
function heldFetch(f: typeof fetch) {
  let release!: () => void;
  const gate = new Promise<void>((r) => { release = r; });
  return { release, fetchFn: (async (...a: Parameters<typeof fetch>) => { await gate; return f(...a); }) as typeof fetch };
}

test('the switch turned while a check runs: off stops the download, on fetches what a check by hand found', async () => {
  const home = installedHome();
  try {
    const gh = fakeGitHub(signedRelease(sigstore, NEW));
    let held = heldFetch(gh.fetchFn);
    const { u } = updater(home, OLD, { fetch: ((...a: Parameters<typeof fetch>) => held.fetchFn(...a)) as typeof fetch });
    await u.onExtensionReady(OLD, true);
    const running = u.maybeCheck();
    const off = await u.request({ action: 'auto', on: false });
    assert.equal(u.state().status, 'checking', 'still shown');
    held.release();
    await Promise.all([running, off.done]);
    assert.equal(gh.requests.length, 1, 'nothing downloaded');
    assert.deepEqual([u.state().available, u.state().pending], [NEW, null]);

    held = heldFetch(gh.fetchFn);
    const check = await u.request({ action: 'check' });
    const on = await u.request({ action: 'auto', on: true });
    held.release();
    await Promise.all([check.done, on.done]);
    assert.equal(u.state().pending, NEW);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('an install asked for before the switch was turned does not come back', async () => {
  const home = installedHome();
  try {
    const gh = fakeGitHub(signedRelease(sigstore, NEW));
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ autoUpdate: false }));
    let held = heldFetch(gh.fetchFn);
    held.release();
    const { u, setIdle } = updater(home, OLD, { fetch: ((...a: Parameters<typeof fetch>) => held.fetchFn(...a)) as typeof fetch });
    await u.onExtensionReady(OLD, true);
    setIdle(true);
    await (await u.request({ action: 'check' })).done;
    held = heldFetch(gh.fetchFn);
    const install = await u.request({ action: 'install', version: NEW });
    const off = await u.request({ action: 'auto', on: false });
    held.release();
    await Promise.all([install.done, off.done]);
    await u.tick();
    assert.equal(currentVersion(home), OLD);
    assert.ok(!loadState(home).approved);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

for (const at of ['prepare', 'watchdog'] as const) test(`updates turned off in the overview during the ${at} step: nothing is switched`, async () => {
  const home = installedHome();
  try {
    const gh = fakeGitHub(signedRelease(sigstore, NEW));
    let off: Promise<unknown> | undefined;
    const turnOff = () => { off = t.u.request({ action: 'auto', on: false }); };
    const t: ReturnType<typeof updater> = updater(home, OLD, {
      fetch: gh.fetchFn,
      prepare: async () => { if (at === 'prepare') turnOff(); return { ok: true }; },
      spawnWatchdog: async () => { if (at === 'watchdog') turnOff(); },
    });
    await t.u.onExtensionReady(OLD, true);
    await t.u.maybeCheck();
    t.setIdle(true);
    assert.equal(await t.u.tryApply(), false);
    await off;
    const s = loadState(home);
    assert.deepEqual([currentVersion(home), s.pending, s.switch, t.events.reloads.length, t.events.ended], [OLD, NEW, null, 0, 1]);
    assert.equal(settingsOf(home).autoUpdate, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a check that ends after a rollback keeps what the watchdog wrote', async () => {
  const home = installedHome();
  try {
    const held = heldFetch((async () => new Response('', { status: 500 })) as typeof fetch);
    const { u } = updater(home, OLD, { fetch: held.fetchFn });
    await u.onExtensionReady(OLD, true);
    const running = u.maybeCheck();
    saveState(home, { ...loadState(home), bad: ['0.2.9'], failures: { '0.2.9': 2 } });
    held.release();
    await running;
    assert.deepEqual([loadState(home).bad, loadState(home).failures], [['0.2.9'], { '0.2.9': 2 }]);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('a settings file that is there but cannot be read counts as off, and a state file in doubt is not overwritten by the switch', async () => {
  const home = installedHome();
  try {
    const { u } = updater(home, OLD, { fetch: (async () => { throw new Error('no request may go out'); }) as typeof fetch });
    await u.onExtensionReady(OLD, true);
    assert.equal(u.mode(), 'auto', 'no file: on');
    for (const bad of ['{"autoUpdate": false,}', 'null', '']) {
      writeFileSync(join(home, 'settings.json'), bad);
      assert.equal(u.mode(), 'off', bad);
    }
    rmSync(join(home, 'settings.json'));
    symlinkSync('nowhere.json', join(home, 'settings.json'));
    assert.equal(u.mode(), 'off', 'a link to nothing');
    assert.throws(() => setAutoUpdateInSettings(home, true), /fix it by hand/);
    rmSync(join(home, 'settings.json'));
    writeFileSync(layout(home).state, '{ broken');
    await u.request({ action: 'auto', on: false });
    assert.equal(readFileSync(layout(home).state, 'utf8'), '{ broken');
    assert.equal(settingsOf(home).autoUpdate, false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test('with updates off, an approved install that keeps being declined is tried again a day later, not every minute', async () => {
  const home = installedHome();
  try {
    let now = Date.parse('2026-12-10T12:00:00Z');
    writeFileSync(join(home, 'settings.json'), JSON.stringify({ autoUpdate: false }));
    writeVersion(home, NEW, releaseFiles(NEW));
    saveState(home, { ...loadState(home), pending: NEW, approved: NEW, declines: 2, lastCheck: now - 9 * 24 * 60 * 60_000 });
    const t = updater(home, OLD, { now: () => now, isIdle: async () => true });
    await t.u.onExtensionReady(OLD, true);
    await t.u.tick();
    assert.equal(t.events.prepares, 1);
    now += 60 * 60_000;
    await t.u.tick();
    assert.equal(t.events.prepares, 1);
    now += 24 * 60 * 60_000;
    await t.u.tick();
    assert.equal(t.events.prepares, 2);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// The broker's updater (bridge/updater.ts) in a temporary home, with GitHub replaced by a local
// fetch function and attestations from the miniature Sigstore: check, download, verify, unpack,
// wait for idle, switch, confirm, roll back. No test touches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Updater, runWatchdog, loadState, saveState, fetchChecked, parseLatest, FetchRefused, spawnWatchdog, supersedeForInstall } from '../../bridge/updater.ts';
import { activate, currentVersion, layout, writeVersion, pruneVersions, markVersionInUse, versionsInUse, installedLayout, assertManagedLayout, withUpdateLock, RELEASE_MARKER } from '../../bridge/layout.ts';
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
        tag_name: `v${NEW}`, draft: false, prerelease: false,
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
  const events = { reloads: [] as string[], states: [] as UpdateState[], watchdogs: [] as (string | null)[], ended: 0 };
  let idle = false;
  const u = new Updater({
    home, version, installed: true, log: () => {}, trustedRoot,
    isIdle: async () => idle,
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
    assert.equal(existsSync(layout(home).staging), false, 'staging is cleared');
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
    assert.equal(existsSync(layout(home).staging), false);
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

test('the watchdog switches back when the new version does not come up, and that version is never retried', async () => {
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
    assert.equal(existsSync(layout(home).versionDir(NEW)), false, 'the bad version is removed');
    const s = loadState(home);
    assert.deepEqual(s.bad, [NEW]);
    assert.equal(s.status, 'rolled-back');
    assert.match(s.message ?? '', /0\.3\.0 did not start/);

    // The restored broker meets the extension still running the new code: one more reload.
    const back = updater(home, OLD, { fetch: gh.fetchFn });
    await back.u.onExtensionReady(NEW, true);
    assert.deepEqual(back.events.reloads, [`rolled back to ${OLD}`]);
    await back.u.onExtensionReady(NEW, true);
    assert.equal(back.events.reloads.length, 1, 'only once');
    await back.u.onExtensionReady(OLD, true);
    assert.equal(back.u.state().status, 'rolled-back');

    // The same release is offered again: not downloaded.
    gh.requests.length = 0;
    await back.u.maybeCheck(true);
    assert.deepEqual(gh.requests.map((r) => new URL(r.url).hostname), ['api.github.com']);
    assert.equal(existsSync(layout(home).versionDir(NEW)), false);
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
  const ok = { tag_name: 'v0.3.0', draft: false, prerelease: false, assets: [{ name: tarballName('0.3.0') }, { name: bundleName('0.3.0') }] };
  assert.deepEqual(parseLatest(ok), { version: '0.3.0', tag: 'v0.3.0' });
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

test('idle is asked again under the update lock: an agent that claimed a Space meanwhile stops the switch', async () => {
  let asked = 0;
  const t = await pendingUpdate({ isIdle: async () => ++asked === 1 });
  try {
    assert.equal(await t.u.tryApply(), false);
    assert.equal(asked, 2);
    assert.equal(currentVersion(t.home), OLD);
    assert.deepEqual(t.events.watchdogs, []);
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
    t.gh.requests.length = 0;
    await t.u.maybeCheck(true);
    const s = loadState(t.home);
    assert.deepEqual(s.bad, [NEW], 'not overwritten with a stale copy');
    assert.equal(s.switch?.phase, 'rolled-back');
    assert.deepEqual(t.gh.requests.map((r) => new URL(r.url).hostname), ['api.github.com'], 'the bad version is not downloaded again');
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
    assert.deepEqual(loadState(t.home).bad, [NEW]);
    assert.ok(existsSync(join(layout(t.home).versionDir(NEW), 'mcp', 'server.mjs')), 'kept while in use');
    unmark();
    pruneVersions(t.home, [OLD]);
    assert.equal(existsSync(layout(t.home).versionDir(NEW)), false, 'removed once unused');
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
});

test('a broker still connected when the watchdog rolls it back asks for the reload itself', async () => {
  const t = await pendingUpdate();
  try {
    assert.equal(await t.u.tryApply(), true);
    // The NEW broker comes up, but the extension that connects is not NEW: no confirmation.
    const late = updater(t.home, NEW);
    await late.u.onExtensionReady(OLD, true);
    assert.equal(loadState(t.home).switch?.phase, 'switched');
    assert.equal(await runWatchdog(t.home, { timeoutMs: 50, pollMs: 10 }), 'rolled-back');
    // No reconnect: the next scheduled round notices.
    await late.u.tick();
    assert.deepEqual(late.events.reloads, [`rolled back to ${OLD}`]);
    await late.u.tick();
    assert.equal(late.events.reloads.length, 1, 'once');
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
});

test('the extension declining the reload puts this version back at once and keeps the update pending', async () => {
  const idleCalls: (boolean | undefined)[] = [];
  const t = await pendingUpdate({ isIdle: async (reserve) => { idleCalls.push(reserve); return true; } });
  try {
    assert.equal(await t.u.tryApply(), true);
    assert.deepEqual(idleCalls, [undefined, true], 'the last idle answer reserves the extension for the switch');
    assert.equal(currentVersion(t.home), NEW);
    await t.u.onReloadDeclined('an agent holds a Space');
    assert.equal(currentVersion(t.home), OLD);
    assert.equal(ext(t.home, 'background.js'), `// background ${OLD}\n`);
    const s = loadState(t.home);
    assert.equal(s.switch, null);
    assert.equal(s.pending, NEW);
    assert.match(s.message ?? '', /waits: an agent holds a Space/);
    assert.equal(t.events.ended, 1, 'requests are taken again and the reservation is lifted');
    assert.equal(await runWatchdog(t.home, { timeoutMs: 50, pollMs: 10 }), 'nothing');
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
});

test('a request that arrives with the reserved idle answer lifts the reservation again', async () => {
  const t = await pendingUpdate({ beginSwitch: () => false });
  try {
    assert.equal(await t.u.tryApply(), false);
    assert.equal(t.events.ended, 1);
    assert.equal(currentVersion(t.home), OLD);
  } finally {
    rmSync(t.home, { recursive: true, force: true });
  }
});

test('a check that cannot clear its staging folder still leaves the updater usable', async () => {
  const home = installedHome();
  let locked = '';
  try {
    const gh = fakeGitHub(signedRelease(sigstore, NEW), { tag_name: 'v0.9.9' });
    // While the check runs, staging gets a folder it cannot remove.
    const fetchFn = (async (u: URL | string, init?: RequestInit) => {
      locked = join(layout(home).staging, 'locked');
      mkdirSync(locked, { recursive: true });
      writeFileSync(join(locked, 'f'), 'x');
      chmodSync(locked, 0o500);
      return gh.fetchFn(u, init);
    }) as typeof fetch;
    const logs: string[] = [];
    const t = updater(home, OLD, { fetch: fetchFn, log: (...a) => logs.push(a.join(' ')) });
    await t.u.onExtensionReady(OLD, true);
    await t.u.maybeCheck(true);
    assert.ok(logs.some((l) => l.includes('cannot clear staging')), logs.join('\n'));
    chmodSync(locked, 0o700);
    const before = gh.requests.length;
    await t.u.maybeCheck(true);
    assert.ok(gh.requests.length > before, 'the next check runs');
  } finally {
    if (locked && existsSync(locked)) chmodSync(locked, 0o700);
    rmSync(home, { recursive: true, force: true });
  }
});

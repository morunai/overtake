// The broker's updater (bridge/updater.ts) in a temporary home, with GitHub replaced by a local
// fetch function and attestations from the miniature Sigstore: check, download, verify, unpack,
// wait for idle, switch, confirm, roll back. No test touches the network.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, readlinkSync, rmSync, statSync, writeFileSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Updater, runWatchdog, loadState, fetchChecked, parseLatest, FetchRefused } from '../../bridge/updater.ts';
import { activate, currentVersion, layout, writeVersion, RELEASE_MARKER } from '../../bridge/layout.ts';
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
    spawnWatchdog: () => events.watchdogs.push(currentVersion(home)),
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
    assert.deepEqual(readdirSync(layout(home).versions).sort(), [OLD, NEW], 'the previous version stays for rollback');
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

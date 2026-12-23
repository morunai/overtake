// One version for the whole release, the protocol window an updated broker accepts, the notice
// an older MCP server gives after an update, and when an update counts as safe to apply.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { MIN_SESSION_VERSION, OVERTAKE_VERSION, compareVersions, parseVersion } from '../../shared/version.ts';
import { MIN_PROTOCOL_VERSION, PROTOCOL_VERSION, protocolSupported } from '../../shared/protocol.ts';
import { agentHolds, initialControl, transition, type ControlSnapshot } from '../../shared/control.ts';
import { checkRelease } from '../../bridge/release.ts';
import { releaseFiles } from './release-fixture.ts';
import { updateNotice } from '../../mcp/update-notice.ts';
import { updateControls, updateSummary, oldNode, versionChip, type UpdateV } from '../../extension/src/overview/ui.ts';

const root = join(import.meta.dirname, '..', '..');

test('package.json, the extension manifest and shared/version.ts carry the same version', () => {
  assert.equal(JSON.parse(readFileSync(join(root, 'package.json'), 'utf8')).version, OVERTAKE_VERSION);
  assert.equal(JSON.parse(readFileSync(join(root, 'extension', 'manifest.json'), 'utf8')).version, OVERTAKE_VERSION);
  assert.ok(parseVersion(OVERTAKE_VERSION));
});

test('versions compare numerically; anything but X.Y.Z is not a release version', () => {
  assert.ok(compareVersions('0.10.0', '0.9.9') > 0);
  assert.ok(compareVersions('1.0.0', '0.99.99') > 0);
  assert.equal(compareVersions('0.2.0', '0.2.0'), 0);
  assert.ok(compareVersions('0.2.0', '0.2.1') < 0);
  for (const v of ['v0.2.0', '0.2', '0.2.0-rc.1', '0.2.0+b', '01.2.3', ' 0.2.0', '', null, 2]) assert.equal(parseVersion(v), null, String(v));
});

test('a broker accepts its protocol and the one before it, nothing else', () => {
  assert.ok(protocolSupported(PROTOCOL_VERSION));
  assert.ok(!protocolSupported(PROTOCOL_VERSION + 1));
  assert.ok(!protocolSupported(0));
  assert.ok(!protocolSupported('1'));
  // Protocol 2 drops protocol 1: a server of 0.2.0 or earlier must restart.
  assert.equal(PROTOCOL_VERSION, 2);
  assert.ok(!protocolSupported(1));
  assert.ok(MIN_PROTOCOL_VERSION <= PROTOCOL_VERSION);
  // The rule for a later protocol: current and previous.
  assert.ok(protocolSupported(3, 4) && protocolSupported(4, 4));
  assert.ok(!protocolSupported(2, 4) && !protocolSupported(5, 4) && !protocolSupported(3.5, 4));
  // A release can drop the previous protocol through its manifest's protocol.min.
  assert.ok(!protocolSupported(3, 4, 4) && protocolSupported(4, 4, 4));
});

test('an MCP server tells its agent once that a newer broker runs, and never otherwise', () => {
  const notice = updateNotice('0.2.0');
  assert.equal(notice(null), null, 'a broker before 0.2.0 sends no version');
  assert.equal(notice('0.2.0'), null);
  assert.equal(notice('0.1.9'), null, 'an older broker (after a rollback) is not news');
  assert.equal(notice('0.3.0'), 'Overtake was updated to 0.3.0; to use the new tools, reconnect the MCP server (in Claude Code: /mcp, then reconnect overtake) or restart the agent session.');
  assert.equal(notice('0.3.0'), null, 'once');
  assert.match(notice('0.3.1') ?? '', /0\.3\.1/);
});

test('an update waits while an agent holds a Space, also during a hand-off or a take-over', () => {
  const a = 'agent_key_1';
  const held: ControlSnapshot = initialControl(a);
  assert.ok(agentHolds(held));
  const step = (s: ControlSnapshot, e: Parameters<typeof transition>[1]) => {
    const r = transition(s, e);
    assert.ok(r.ok);
    return r.state;
  };
  assert.ok(agentHolds(step(held, { type: 'HUMAN_PAUSE' })));
  assert.ok(agentHolds(step(held, { type: 'AGENT_HANDOFF', agent: a })));
  assert.ok(agentHolds(step(held, { type: 'HUMAN_TAKEOVER' })));
  assert.ok(!agentHolds(step(held, { type: 'AGENT_RELEASE', agent: a })));
  assert.ok(!agentHolds(step(held, { type: 'HUMAN_STOP' })));
  assert.ok(!agentHolds(step(held, { type: 'AGENT_DISCONNECTED', agent: a })));
  assert.ok(!agentHolds(initialControl(null)));
});

test('the overview says plainly what the updater does', () => {
  const ago = () => '2h ago';
  const base = { version: '0.2.0', mode: 'auto' as const, status: 'idle', lastCheck: 1, pending: null, previous: null, message: null };
  assert.deepEqual(updateSummary(base, ago), { text: 'up to date, checked 2h ago', release: null });
  assert.equal(updateSummary({ ...base, mode: 'off' }, ago).text, 'off (autoUpdate in ~/.overtake/settings.json)');
  assert.equal(updateSummary({ ...base, mode: 'dev' }, ago).text, 'off: development install');
  assert.equal(updateSummary({ ...base, mode: 'off', offReason: 'Node 24.1.0 is too old for update verification' }, ago).text, 'off (Node 24.1.0 is too old for update verification)');
  assert.equal(oldNode({ ...base, mode: 'off', oldNode: '22.22.0' }), '22.22.0');
  for (const u of [null, base, { ...base, mode: 'off' as const }, { ...base, mode: 'dev' as const, oldNode: '22.22.0' }]) assert.equal(oldNode(u), null, 'no warning');
  assert.deepEqual(updateSummary({ ...base, status: 'waiting', pending: '0.3.0' }, ago),
    { text: '0.3.0 is ready; it installs once no agent holds a Space', release: 'https://github.com/morunai/overtake/releases/tag/v0.3.0' });
  assert.deepEqual(updateSummary({ ...base, version: '0.3.0', status: 'updated', previous: '0.2.0' }, ago),
    { text: "updated to 0.3.0 (from 0.2.0). What's new", release: 'https://github.com/morunai/overtake/releases/tag/v0.3.0' });
  assert.equal(updateSummary({ ...base, status: 'failed', message: 'Update failed verification: x' }, ago).text, 'Update failed verification: x');
  assert.equal(updateSummary(null, ago).text, 'unknown until the bridge connects');
});

test('a release says which sessions need a new one, and only a sensible value is accepted', () => {
  assert.ok(parseVersion(MIN_SESSION_VERSION) && compareVersions(MIN_SESSION_VERSION, OVERTAKE_VERSION) <= 0);
  const check = (session: unknown) => {
    const files = releaseFiles('1.2.0', { minSession: '0.0.0' });
    const { session: _, ...m } = JSON.parse(files.get('manifest.json')!.toString('utf8'));
    files.set('manifest.json', Buffer.from(JSON.stringify({ ...m, ...(session === undefined ? {} : { session }) })));
    return checkRelease(files, '1.2.0').session;
  };
  assert.equal(check(undefined), undefined, 'releases before the launcher have none');
  assert.deepEqual(check({ min: '1.2.0' }), { min: '1.2.0' });
  for (const bad of [null, {}, { min: 'latest' }, { min: '1.2.1' }]) assert.throws(() => check(bad), /session\.min/, JSON.stringify(bad));
});

test('a release with the launcher must contain the server behind it; one from before the launcher has none', () => {
  const files = releaseFiles('1.2.0', { minSession: '0.0.0' });
  files.delete('mcp/server-main.mjs');
  const m = JSON.parse(files.get('manifest.json')!.toString('utf8'));
  delete m.files['mcp/server-main.mjs'];
  files.set('manifest.json', Buffer.from(JSON.stringify(m)));
  assert.throws(() => checkRelease(files, '1.2.0'), /missing file mcp\/server-main\.mjs/);
  assert.equal(checkRelease(releaseFiles('1.2.0'), '1.2.0').version, '1.2.0');
});

test('the update switch and buttons in the overview follow what the broker reports', () => {
  const now = 1_000 * 3_600_000;
  const u = (o: Partial<UpdateV>): UpdateV => ({ version: '0.4.0', mode: 'off', status: 'idle', lastCheck: now, pending: null, previous: null, message: null, controls: true, ...o });
  const both = (o: Partial<UpdateV>) => [updateSummary(u(o), () => 'just now', now).text, updateControls(u(o), now)?.install ?? null];
  assert.equal(updateControls(u({ controls: undefined }), now), null, 'an older broker');
  assert.equal(updateControls(u({ mode: 'dev' }), now), null);
  assert.deepEqual(updateControls(u({ mode: 'auto', status: 'downloading' }), now), { auto: true, busy: true, install: null });
  assert.deepEqual(both({}), ['no newer version found, checked just now', null]);
  assert.deepEqual(both({ lastCheck: null }), ['not checked yet', null]);
  assert.deepEqual(both({ available: '0.4.1', availableFrom: now - 1 }), ['0.4.1 is available', '0.4.1']);
  const [cooling, none] = both({ available: '0.4.1', availableFrom: now + 90 * 60_000 });
  assert.match(cooling!, /^0\.4\.1 is available; .* in about 2 h$/);
  assert.equal(none, null);
  assert.deepEqual(both({ status: 'waiting', pending: '0.4.1' }), ['0.4.1 is downloaded, not installed', '0.4.1']);
  assert.deepEqual(both({ status: 'waiting', pending: '0.4.1', approved: true }), ['0.4.1 is ready; it installs once no agent holds a Space', null]);
  assert.deepEqual(both({ message: 'Last check failed: HTTP 500', available: '0.4.1', availableFrom: 0 }), ['Last check failed: HTTP 500 (checked just now)', '0.4.1']);
  assert.equal(updateControls(u({ mode: 'auto', status: 'waiting', pending: '0.4.1' }), now)?.install, null);
});

test('the version in the header says what there is to do about updates', () => {
  const now = 1_000_000;
  const base: UpdateV = { version: '0.4.1', mode: 'auto', status: 'idle', lastCheck: 1, pending: null, previous: null, message: null, controls: true };
  const chip = (o: Partial<UpdateV>) => { const c = versionChip('0.4.1', { ...base, ...o }, now); return `${c.text}|${c.tone}`; };
  assert.deepEqual(versionChip('0.4.1', null), { text: 'v0.4.1', tone: '' }, 'no bridge');
  assert.equal(chip({}), 'v0.4.1|');
  assert.equal(chip({ status: 'waiting', pending: '0.4.2' }), 'v0.4.1|', 'it installs by itself');
  assert.equal(chip({ mode: 'dev', controls: false }), 'v0.4.1|');
  assert.equal(chip({ mode: 'off' }), 'v0.4.1 · updates off|');
  assert.equal(chip({ mode: 'off', available: '0.4.2', availableFrom: now }), '0.4.2 available|has-update');
  assert.equal(chip({ mode: 'off', available: '0.4.2', availableFrom: now + 1 }), 'v0.4.1 · updates off|', 'not while it cannot be installed yet');
  assert.equal(chip({ mode: 'off', controls: false, oldNode: '22.22.0' }), 'v0.4.1 · updates off|warn');
  assert.equal(chip({ mode: 'off', controls: false, oldNode: '22.22.0', status: 'failed' }), 'v0.4.1 · updates off|warn', 'an old failure nothing clears');
  assert.equal(chip({ mode: 'off', controls: false, status: 'rolled-back' }), 'v0.4.1 · updates off|');
  assert.equal(chip({ status: 'failed', message: 'x' }), 'Update failed|warn');
  assert.equal(chip({ status: 'rolled-back', message: 'x' }), 'Update undone|warn');
});

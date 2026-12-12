// The GNOME focus guard: leases, restoring the user's value, crash recovery, and when it applies.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync, existsSync, readFileSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { FocusGuard, gnomeWayland, guardEnabledInSettings, type GSettings } from '../../bridge/focus-guard.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** An in-memory gsettings for focus-new-windows that records every set. */
function fakeGSettings(initial = 'smart') {
  const state = { value: initial, defaultValue: 'smart', sets: [] as string[], fail: false };
  const gs: GSettings = async (args) => {
    if (state.fail) throw new Error('gsettings failed');
    assert.deepEqual(args.slice(0, 3), [args[0], 'org.gnome.desktop.wm.preferences', 'focus-new-windows']);
    if (args[0] === 'get') return `'${state.value}'\n`;
    if (args[0] === 'set') {
      state.value = args[3];
      state.sets.push(args[3]);
      return '';
    }
    if (args[0] === 'reset') {
      state.value = state.defaultValue;
      state.sets.push('reset');
      return '';
    }
    throw new Error(`unexpected ${args[0]}`);
  };
  return { state, gs };
}

function setup(initial = 'smart') {
  const dir = mkdtempSync(join(tmpdir(), 'overtake-guard-'));
  const stateFile = join(dir, 'focus-guard.json');
  const fake = fakeGSettings(initial);
  const guard = new FocusGuard({ stateFile, gsettings: fake.gs });
  return { dir, stateFile, guard, ...fake };
}

test('a lease holds strict, then puts the user value back and removes its file', async () => {
  const { guard, state, stateFile } = setup('smart');
  assert.equal(await guard.init(true), true);
  assert.equal(await guard.hold(80), true);
  assert.equal(state.value, 'strict');
  assert.ok(existsSync(stateFile), 'the value to restore is on disk during the lease');
  assert.equal(statSync(stateFile).mode & 0o777, 0o600);
  assert.deepEqual(JSON.parse(readFileSync(stateFile, 'utf8')), { restore: 'smart' });
  await sleep(150);
  assert.equal(state.value, 'smart');
  assert.deepEqual(state.sets, ['strict', 'reset']);
  assert.equal(existsSync(stateFile), false);
});

test('overlapping leases extend one hold: one switch, one restore', async () => {
  const { guard, state } = setup('smart');
  await guard.init(true);
  await guard.hold(80);
  await sleep(50);
  await guard.hold(80);
  await sleep(50);
  assert.equal(state.value, 'strict', 'the second lease keeps it past the first one');
  await sleep(80);
  assert.equal(state.value, 'smart');
  assert.deepEqual(state.sets, ['strict', 'reset']);
});

test('concurrent leases switch once', async () => {
  const { guard, state } = setup('smart');
  await guard.init(true);
  assert.deepEqual(await Promise.all([guard.hold(60), guard.hold(60), guard.hold(60)]), [true, true, true]);
  await sleep(120);
  assert.deepEqual(state.sets, ['strict', 'reset']);
});

test('a user who chose strict is left alone', async () => {
  const { guard, state, stateFile } = setup('strict');
  await guard.init(true);
  assert.equal(await guard.hold(30), true);
  await sleep(60);
  assert.deepEqual(state.sets, []);
  assert.equal(existsSync(stateFile), false);
});

test('a change the user makes during the lease is kept', async () => {
  const { guard, state } = setup('smart');
  await guard.init(true);
  await guard.hold(60);
  state.value = 'smart'; // the user set it themselves while the lease held
  await sleep(100);
  assert.equal(state.value, 'smart');
  assert.deepEqual(state.sets, ['strict'], 'no restore over the user\'s own value');
});

test('release ends the lease at once (broker shutdown)', async () => {
  const { guard, state } = setup('smart');
  await guard.init(true);
  await guard.hold(3000);
  await guard.release();
  assert.equal(state.value, 'smart');
});

test('a lease left behind by a dead broker is repaired on start', async () => {
  const { guard, state, stateFile } = setup('strict');
  writeFileSync(stateFile, JSON.stringify({ restore: 'smart' }));
  assert.equal(await guard.init(true), true);
  assert.equal(state.value, 'smart');
  assert.equal(existsSync(stateFile), false);
});

test('recovery also runs where the guard no longer applies, and ignores a bad file', async () => {
  const a = setup('strict');
  writeFileSync(a.stateFile, JSON.stringify({ restore: 'smart' }));
  assert.equal(await a.guard.init(false), false);
  assert.equal(a.state.value, 'smart');
  const b = setup('strict');
  writeFileSync(b.stateFile, '{"restore":"rm -rf"}');
  await b.guard.init(true);
  assert.equal(b.state.value, 'strict', 'only smart or strict are ever written');
  assert.equal(existsSync(b.stateFile), false);
});

test('without readable settings, or where it does not apply, leases do nothing', async () => {
  const off = setup('smart');
  assert.equal(await off.guard.init(false), false);
  assert.equal(await off.guard.hold(50), false);
  assert.deepEqual(off.state.sets, []);
  const broken = setup('smart');
  broken.state.fail = true;
  assert.equal(await broken.guard.init(true), false);
  assert.equal(await broken.guard.hold(50), false);
});

test('a failed switch leaves no file and reports no lease', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'overtake-guard-'));
  const stateFile = join(dir, 'focus-guard.json');
  const guard = new FocusGuard({
    stateFile,
    gsettings: async (args) => {
      if (args[0] === 'set') throw new Error('read-only dconf');
      return "'smart'";
    },
  });
  assert.equal(await guard.init(true), true);
  assert.equal(await guard.hold(50), false);
  assert.equal(existsSync(stateFile), false);
});

test('a restore that fails keeps the record and tries again', async () => {
  const { guard, state, stateFile } = setup('smart');
  await guard.init(true);
  await guard.hold(20);
  state.fail = true; // gsettings stops answering when the lease ends
  await sleep(60);
  assert.equal(state.value, 'strict');
  assert.ok(existsSync(stateFile), 'the value to restore is still on disk');
  state.fail = false;
  await guard.release(); // the retry, or broker shutdown
  assert.equal(state.value, 'smart');
  assert.equal(existsSync(stateFile), false);
});

test('recovery that cannot read or write the setting keeps the record for a later start', async () => {
  const { guard, state, stateFile } = setup('strict');
  writeFileSync(stateFile, JSON.stringify({ restore: 'smart' }));
  state.fail = true;
  await guard.init(true);
  assert.ok(existsSync(stateFile));
  state.fail = false;
  const next = new FocusGuard({ stateFile, gsettings: fakeGSettings('strict').gs });
  await next.init(true);
  assert.equal(existsSync(stateFile), false);
});

test('a lease is measured from the switch, not from the request', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'overtake-guard-'));
  const fake = fakeGSettings('smart');
  const slow: GSettings = async (args) => {
    if (args[0] === 'set' && args[3] === 'strict') await sleep(80);
    return fake.gs(args);
  };
  const guard = new FocusGuard({ stateFile: join(dir, 'focus-guard.json'), gsettings: slow });
  await guard.init(true);
  assert.equal(await guard.hold(60), true);
  await sleep(30);
  assert.equal(fake.state.value, 'strict', 'still held right after the slow switch');
  await sleep(80);
  assert.equal(fake.state.value, 'smart');
});

test('a switch that failed but took effect is still restored', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'overtake-guard-'));
  const stateFile = join(dir, 'focus-guard.json');
  const fake = fakeGSettings('smart');
  const guard = new FocusGuard({
    stateFile,
    gsettings: async (args) => {
      const out = await fake.gs(args);
      if (args[0] === 'set' && args[3] === 'strict') throw new Error('gsettings timed out after writing');
      return out;
    },
  });
  await guard.init(true);
  assert.equal(await guard.hold(1000), false, 'not reported as a lease');
  await sleep(30);
  assert.equal(fake.state.value, 'smart', 'put back at once');
  assert.equal(existsSync(stateFile), false);
});

test('a set that exits 0 without taking effect is a failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'overtake-guard-'));
  const stateFile = join(dir, 'focus-guard.json');
  const guard = new FocusGuard({ stateFile, gsettings: async (args) => (args[0] === 'get' ? "'smart'" : '') });
  await guard.init(true);
  assert.equal(await guard.hold(50), false);
  assert.equal(existsSync(stateFile), false, 'the value never changed, so there is nothing to restore');
});

test('a request the asker stopped waiting for changes nothing', async () => {
  const { guard, state } = setup('smart');
  await guard.init(true);
  assert.equal(await guard.hold(1000, Date.now() - 1), false);
  assert.deepEqual(state.sets, []);
  assert.equal(await guard.hold(30, Date.now() + 1000), true);
});

test('the restore resets an unset value, and sets it only when the default differs', async () => {
  const a = setup('smart');
  await a.guard.init(true);
  await a.guard.hold(20);
  await sleep(50);
  assert.deepEqual(a.state.sets, ['strict', 'reset'], 'reset keeps a value the user never set unset');
  const b = setup('smart');
  b.state.defaultValue = 'strict'; // an administrator default the user overrode with 'smart'
  await b.guard.init(true);
  await b.guard.hold(20);
  await sleep(50);
  assert.equal(b.state.value, 'smart');
  assert.deepEqual(b.state.sets, ['strict', 'reset', 'smart']);
});

test('while a restore is pending or the user changed the value, a lease is not reported', async () => {
  const { guard, state } = setup('smart');
  await guard.init(true);
  await guard.hold(1000);
  state.value = 'smart'; // the user switched it back during the lease
  assert.equal(await guard.hold(1000), false);
  await guard.release();
});

test('applies on GNOME Wayland only', () => {
  assert.equal(gnomeWayland({ XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'ubuntu:GNOME' }, 'linux'), true);
  assert.equal(gnomeWayland({ WAYLAND_DISPLAY: 'wayland-0', XDG_CURRENT_DESKTOP: 'GNOME' }, 'linux'), true);
  assert.equal(gnomeWayland({ XDG_SESSION_TYPE: 'x11', DISPLAY: ':0', XDG_CURRENT_DESKTOP: 'GNOME' }, 'linux'), false);
  assert.equal(gnomeWayland({ XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'KDE' }, 'linux'), false);
  assert.equal(gnomeWayland({ XDG_SESSION_TYPE: 'wayland', XDG_CURRENT_DESKTOP: 'GNOME' }, 'darwin'), false);
});

test('settings.json can turn it off', () => {
  const dir = mkdtempSync(join(tmpdir(), 'overtake-settings-'));
  assert.equal(guardEnabledInSettings(dir), true, 'on without a settings file');
  writeFileSync(join(dir, 'settings.json'), '{"gnomeFocusGuard": false}');
  assert.equal(guardEnabledInSettings(dir), false);
  writeFileSync(join(dir, 'settings.json'), '{"gnomeFocusGuard": true}');
  assert.equal(guardEnabledInSettings(dir), true);
  writeFileSync(join(dir, 'settings.json'), 'not json');
  assert.equal(guardEnabledInSettings(dir), true);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, statSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkHostPath, writeCaptureFile } from '../../mcp/path-guard.ts';

const root = realpathSync(mkdtempSync(join(tmpdir(), 'pg-')));
const home = join(root, 'home');
const oh = join(home, '.overtake');
const mk = (...p: string[]) => { mkdirSync(join(...p), { recursive: true }); return join(...p); };
mk(home, 'Documents'); mk(home, 'Desktop', 'proj', '.playwright-mcp'); mk(home, 'Library', 'Mobile Documents'); mk(home, 'Library', 'LaunchAgents');
mk(home, '.ssh'); mk(home, '.codex', 'worktrees', 'p'); mk(oh, 'reports', 'x'); mk(oh, 'run'); mk(oh, 'captures');
writeFileSync(join(home, '.ssh', 'id_ed25519'), 'k'); writeFileSync(join(oh, 'token'), 't');
const o = { home, overtakeHome: oh, allow: [] as string[] };
const ok = (p: string, m: 'read' | 'write' = 'write', x = o) => assert.doesNotThrow(() => checkHostPath(p, m, x), p);
const no = (p: string, m: 'read' | 'write' = 'write', x = o) => assert.throws(() => checkHostPath(p, m, x), /not allowed|must not contain/, p);
const darwin = process.platform === 'darwin';

test('ordinary project and document locations are allowed', () => {
  ok(join(home, 'Documents', 'a.pdf'));
  ok(join(home, 'Desktop', 'proj', '.playwright-mcp', 's.png'));
  ok(join(home, 'Library', 'Mobile Documents', 'x'));
  ok(join(root, 'elsewhere', 'file.txt'));
  ok(join(oh, 'reports', 'x', 'step-1.png'), 'read');
  ok(join(oh, 'captures', 'shot.png'), 'read');
});

test('dot-folders, Library and the state folder are refused', () => {
  no(join(home, '.bashrc'));
  no(join(home, '.ssh', 'id_ed25519'), 'read');
  no(join(home, 'Library', 'LaunchAgents', 'x.plist'));
  for (const m of ['read', 'write'] as const) no(join(oh, 'token'), m);
  no(join(oh, 'reports', 'x', 'new.txt'), 'write');
  no(join(oh, 'run', 'broker.sock'), 'read');
  assert.throws(() => checkHostPath('relative.txt', 'read', o), /absolute/);
});

test('the allow list lifts home rules but not the state folder', () => {
  const x = { ...o, allow: [join(home, '.codex', 'worktrees')] };
  ok(join(home, '.codex', 'worktrees', 'p', 'a.txt'), 'write', x);
  no(join(home, '.codex', 'auth.json'), 'read', x);
  for (const m of ['read', 'write'] as const) no(join(oh, 'token'), m, { ...o, allow: [oh, home] });
});

test('a symlink into a protected folder is refused, also when the target is missing', () => {
  symlinkSync(join(home, '.ssh', 'id_ed25519'), join(home, 'Documents', 'link'));
  no(join(home, 'Documents', 'link'), 'read');
  symlinkSync(join(home, '.ssh', 'new_key'), join(home, 'Documents', 'dangling'));
  no(join(home, 'Documents', 'dangling'), 'write');
  symlinkSync(home + '/.ssh', join(home, 'Documents', 'dir'));
  no(join(home, 'Documents', 'dir', 'authorized_keys'), 'write');
});

test('a path with ".." is refused, since it would be resolved around a symlink', () => {
  symlinkSync(join(home, '.ssh'), join(home, 'Documents', 'hop'));
  no(`${home}/Documents/hop/../x`, 'read');
  no(`${home}/Documents/../Documents/a.pdf`, 'read');
});

test('case variants are caught on case-insensitive systems', { skip: !darwin && 'case-sensitive file system' }, () => {
  no(join(home, 'LIBRARY', 'LaunchAgents', 'x.plist'));
  no(join(home, '.SSH', 'x'));
});

test('default captures are owner-only, private folder, and never replace a file', () => {
  const h = join(root, 'ovt');
  const f = writeCaptureFile('shot.png', Buffer.from('x'), h);
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.equal(statSync(join(h, 'captures')).mode & 0o777, 0o700);
  assert.throws(() => writeCaptureFile('shot.png', Buffer.from('y'), h), /EEXIST/);
  ok(f, 'read', { home, overtakeHome: h, allow: [] });
});

test('cleanup', () => rmSync(root, { recursive: true, force: true }));

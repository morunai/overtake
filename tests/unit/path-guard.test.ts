import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, statSync, realpathSync, rmSync, existsSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { checkHostPath, checkHostWrite, checkPageUrl, writeCaptureFile, writeHostFile, writeHostFileOrCapture } from '../../mcp/path-guard.ts';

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
  ok(join(home, 'Desktop', 'proj', '.playwright-mcp', 's.png'), 'read');
  ok(join(home, 'Desktop', 'proj', 'shots', 's.png'));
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

test('writes into a "." file or folder at any depth under home are refused; reads are not', () => {
  for (const p of [['Desktop', 'proj', '.git', 'config'], ['Desktop', 'proj', '.git', 'hooks', 'pre-commit'], ['Desktop', 'proj', '.mcp.json'],
    ['Desktop', 'proj', '.envrc'], ['Desktop', 'proj', '.vscode', 'tasks.json'], ['Documents', 'a', 'b', '.npmrc'], ['Desktop', 'proj', '.playwright-mcp', 's.png']]) {
    const f = join(home, ...p);
    assert.throws(() => checkHostPath(f, 'write', o), (e: Error) => /not allowed: files and folders that start with "\."/.test(e.message) && /OVERTAKE_ALLOW_PATHS/.test(e.message), f);
    ok(f, 'read');
  }
  // A link to one is held to the same rule.
  mk(home, 'Desktop', 'proj', '.git');
  symlinkSync(join(home, 'Desktop', 'proj', '.git', 'config'), join(home, 'Documents', 'gitcfg'));
  no(join(home, 'Documents', 'gitcfg'), 'write');
  // Outside the home folder the rule does not apply.
  ok(join(root, 'elsewhere', '.cache', 'x.png'));
  // The allow list lifts it.
  ok(join(home, 'Desktop', 'proj', '.git', 'config'), 'write', { ...o, allow: [join(home, 'Desktop', 'proj')] });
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

test('a dangling symlink whose target goes up through another symlink is resolved physically', () => {
  mk(home, '.ssh', 'deep');
  symlinkSync(join(home, '.ssh', 'deep'), join(home, 'Documents', 'hop2'));
  // The OS reads hop2/.. as the parent of hop2's target (~/.ssh), not as ~/Documents.
  symlinkSync('hop2/../new_key', join(home, 'Documents', 'up'));
  no(join(home, 'Documents', 'up'), 'write');
});

test('a folder that holds the home or the state folder cannot be handed to a page', () => {
  no(home, 'read');
  no(root, 'read');
  no('/', 'read');
  ok(join(home, 'Documents'), 'read');
  ok(join(home, 'Desktop', 'proj'), 'read');
  ok(join(oh, 'reports'), 'read');
  // The state folder outside the home: its parents are refused too, even with an allow list.
  const state = mk(root, 'elsewhere-state');
  const x = { home, overtakeHome: state, allow: [root] };
  no(root, 'read', x);
  no(home, 'read', { ...x, allow: [] });
  ok(join(home, 'Documents'), 'read', x);
  // The allow list can hand over the home folder itself when the state folder is not in it.
  ok(home, 'read', x);
});

const dataAlias = (p: string) => '/System/Volumes/Data' + p;
test('the same folder under its macOS data-volume name is held to the same rules', { skip: !(darwin && existsSync(dataAlias(home))) && 'no macOS data volume' }, () => {
  no(dataAlias(join(home, '.ssh', 'id_ed25519')), 'read');
  no(dataAlias(join(home, 'Library', 'LaunchAgents', 'x.plist')), 'write');
  no(dataAlias(join(oh, 'token')), 'read');
  no(dataAlias(join(oh, 'reports', 'x', 'new.txt')), 'write');
  ok(dataAlias(join(oh, 'reports', 'x')), 'read');
  ok(dataAlias(join(home, 'Documents', 'a.pdf')), 'write');
  no('/System/Volumes/Data', 'read');
  no(dataAlias(home), 'read');
});

// A path the guard cannot place: refused, either by rule or because it cannot be resolved.
const unplaced = (p: string, m: 'read' | 'write') => assert.throws(() => checkHostPath(p, m, o), /not allowed|Cannot resolve/, p);
const volPath = (p: string) => { const s = statSync(p); return `/.vol/${s.dev}/${s.ino}`; };
test('a macOS /.vol path (a folder named by device and inode) is refused', { skip: !(darwin && existsSync('/.vol')) && 'no /.vol' }, () => {
  // realpath fails on these, and the folders above them by name are /.vol/<device> and /.vol.
  const ssh = volPath(join(home, '.ssh'));
  for (const m of ['read', 'write'] as const) {
    unplaced(`${ssh}/id_ed25519`, m);
    unplaced(`${ssh}/new_key`, m);
    unplaced(ssh, m);
  }
  unplaced(`${volPath(oh)}/token`, 'read');
  // Not only by its name: a link that leads there is refused because the path cannot be placed.
  symlinkSync(ssh, join(home, 'Documents', 'vol'));
  unplaced(join(home, 'Documents', 'vol', 'authorized_keys'), 'write');
  // Even a folder that is not protected: where it is cannot be established.
  unplaced(`${volPath(join(home, 'Documents'))}/a.pdf`, 'write');
});

test('paths that name an open file or a process by number are refused', () => {
  for (const m of ['read', 'write'] as const) {
    unplaced('/dev/fd/1', m);
    unplaced('/dev/stdout', m);
  }
  symlinkSync('/dev/fd/1', join(home, 'Documents', 'out'));
  unplaced(join(home, 'Documents', 'out'), 'write');
  if (process.platform === 'linux') {
    unplaced('/proc/self/environ', 'read');
    unplaced('/proc/self/fd/1', 'write');
    symlinkSync('/proc/self/fd/1', join(home, 'Documents', 'pfd'));
    unplaced(join(home, 'Documents', 'pfd'), 'write');
  }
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

test('a chosen screenshot or trace path never replaces a file unless overwrite is set', () => {
  const d = mk(home, 'Documents', 'shots');
  const f = join(d, 'a.png');
  writeHostFile(f, 'one', false, o);
  assert.equal(statSync(f).mode & 0o777, 0o600);
  assert.throws(() => checkHostWrite(f, false, o), /already exists; pass overwrite: true/);
  assert.throws(() => writeHostFile(f, 'two', false, o), /already exists; pass overwrite: true/);
  assert.equal(readFileSync(f, 'utf8'), 'one');
  assert.doesNotThrow(() => checkHostWrite(f, true, o));
  writeHostFile(f, 'three', true, o);
  assert.equal(readFileSync(f, 'utf8'), 'three');
  // A symlink at the path counts as a file there, also when it dangles: it is not written through.
  const target = join(root, 'elsewhere-target.txt');
  symlinkSync(target, join(d, 'link.png'));
  assert.throws(() => checkHostWrite(join(d, 'link.png'), false, o), /already exists/);
  assert.throws(() => writeHostFile(join(d, 'link.png'), 'x', false, o), /already exists/);
  assert.equal(existsSync(target), false);
  // A new file in a new folder is fine; the path rules still apply first.
  writeHostFile(join(d, 'new', 'b.png'), 'b', false, o);
  assert.equal(readFileSync(join(d, 'new', 'b.png'), 'utf8'), 'b');
  assert.throws(() => writeHostFile(join(home, 'Desktop', 'proj', '.git', 'x.png'), 'x', true, o), /not allowed/);
  // A path that cannot hold a file is refused before anything is done with it (a trace keeps running).
  assert.throws(() => checkHostWrite(join(f, 'trace.json'), false, o), /a folder on its way is a file/);
  assert.throws(() => checkHostWrite(join(f, 'trace.json'), true, o), /a folder on its way is a file/);
  assert.throws(() => checkHostWrite(join(d, 'new'), true, o), /is a folder/);
  // A replaced file is owner-only too, not only a new one.
  chmodSync(f, 0o644);
  writeHostFile(f, 'four', true, o);
  assert.equal(statSync(f).mode & 0o777, 0o600);
});

test('a trace that has ended is never lost to a path that fails after its check', () => {
  const caps = join(root, 'ovt-caps');
  const x = { ...o, overtakeHome: caps };
  const f = join(mk(home, 'Documents', 'traces'), 't.json');
  assert.deepEqual(writeHostFileOrCapture(f, '{"a":1}', false, 'trace-1.json', x), { savedTo: f });
  // A file appeared at the path after the check: it is kept, and the trace goes to captures.
  const r = writeHostFileOrCapture(f, '{"a":2}', false, 'trace-2.json', x);
  assert.equal(readFileSync(f, 'utf8'), '{"a":1}');
  assert.equal(r.savedTo, join(caps, 'captures', 'trace-2.json'));
  assert.equal(readFileSync(r.savedTo, 'utf8'), '{"a":2}');
  assert.match(r.warning!, /already exists.*saved to .*trace-2\.json instead/);
});

test('local files cannot be opened as pages, in any spelling Chrome accepts', () => {
  for (const u of ['file:///etc/hosts', `file://${home}/Documents/a.html`, 'FILE:///x', ' \tfile:///x', 'fi\nle:///x', 'file:/x', 'file://localhost/x',
    'view-source:file:///x', 'VIEW-SOURCE: file:///x', 'view-source:view-source:file:///x']) {
    assert.throws(() => checkPageUrl(u), /not allowed/, JSON.stringify(u));
  }
  for (const u of ['https://example.com/file:///x', 'about:blank', 'data:text/html,file:', 'view-source:https://example.com/', 'chrome://newtab/', 'http://file/', undefined]) {
    assert.doesNotThrow(() => checkPageUrl(u), JSON.stringify(u));
  }
});

test('cleanup', () => rmSync(root, { recursive: true, force: true }));

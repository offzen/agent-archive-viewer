import { test as nodeTest } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

// Explicit Dev lane. Skips outside this lane cannot satisfy the pre-dispatch proof.
const test = process.platform === 'linux' && process.geteuid() === 0 ? nodeTest : nodeTest.skip;
const at = rel => fileURLToPath(new URL('../' + rel, import.meta.url));
const write = (p, value = 'data') => fs.writeFileSync(p, value, { mode: 0o600 });
const mkdir = p => fs.mkdirSync(p, { mode: 0o700 });
const snapshot = root => fs.readdirSync(root, { recursive: true }).sort().map(p => {
  const s = fs.lstatSync(path.join(root, p), { bigint: true });
  return [p, s.dev, s.ino, s.mode, s.uid, s.size, s.ctimeNs, s.mtimeNs];
});
function fixture(t, standard = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 's1-'));
  t.after(() => fs.rmSync(home, { force: true, recursive: true }));
  const parent = home + (standard ? '/.cache' : '/base');
  const dir = parent + (standard ? '/agent-archive-viewer' : '/private');
  mkdir(parent);
  mkdir(dir);
  const db = dir + '/index.sqlite';
  function run(op, fields = {}, mutable = false) {
    const before = snapshot(home);
    const args = op === 'cli' ? [at('bin/archive-viewer.mjs'), 'index', 'status', '--json',
      '--no-auto-discover', '--index-db', fields.db, ...(fields.off ? ['--no-local-index'] : [])]
      : [at('test/helpers/rev6-slice1-entry.mjs'), JSON.stringify({
        op, db, config: { sources: {} }, protectedPaths: [], ...fields,
      })];
    const r = spawnSync(process.execPath, ['--require', at('test/helpers/rev6-observe.cjs'), ...args], {
      cwd: home, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      env: { HOME: home, PATH: process.env.PATH, REV6_DIR: dir, REV6_FAULT: fields.fault || '' },
    });
    assert.ifError(r.error);
    assert.equal(r.signal, null);
    if (r.status !== 0) throw new Error('fixture process failed: ' + r.stderr);
    const events = r.output[3].split('\n').filter(Boolean);
    if (!mutable) {
      assert.deepEqual(snapshot(home), before);
      const allowed = ['memory', 'fs-fault', 'uid-fault', ...(fields.marker ? ['marker', 'fault'] : [])];
      assert.deepEqual(events.filter(e => !allowed.includes(e)), []);
      if (fields.marker) assert.ok(events.includes('marker'));
    }
    return { ...JSON.parse(r.stdout), events };
  }
  return { home, parent, dir, db, run };
}

for (const source of ['options', 'env', 'file', 'cli']) test('raw ' + source, t => {
  const { home, run } = fixture(t);
  const raw = '~/base/./alias/../index.sqlite';
  const expanded = home + raw.slice(1);
  if (source === 'cli') {
    const s = run('cli', { db: raw });
    assert.equal(s.dbPath, '<configured-index>');
    assert.match(s.degradedReason, /^Refusing path-has-dotdot/);
    return;
  }
  const options = { disableAutoDiscovery: true };
  const env = {};
  if (source === 'options') options.indexDbPath = raw;
  if (source === 'env') env.ARCHIVE_VIEWER_INDEX_DB = raw;
  if (source === 'file') {
    options.configPath = home + '/config.json';
    write(options.configPath, JSON.stringify({ indexDbPath: raw }));
  }
  assert.equal(run('config', { options, env }).path, expanded);
});
test('off precedes invalid CLI input', t => {
  const s = fixture(t).run('cli', { db: '../bad', off: true });
  assert.equal(s.enabled, false);
  assert.equal(s.dbPath, null);
  assert.equal(s.degradedReason, 'disabled-by-config');
});
test('explicit empty differs from omitted default', t => {
  const { run } = fixture(t);
  assert.ok(run('config', { options: {} }).path);
  assert.equal(run('config', { options: { indexDbPath: '' } }).path, '');
});
test('M4 internal', t => assert.equal(fixture(t).run('exports').exposed, false));

const refusals = {
  T1a: f => fs.chmodSync(f.dir, 0o755),
  T1b: f => fs.chmodSync(f.dir, 0o750),
  T1c: f => fs.chmodSync(f.parent, 0o777),
  T1d: f => fs.chmodSync(f.parent, 0o775),
  T1e: f => { fs.chownSync(f.parent, 0, 0); fs.chmodSync(f.parent, 0o775); },
  T1f: f => fs.chownSync(f.dir, 65534, 65534),
  T1g: (f, a) => { alias(f, a); fs.lchownSync(f.home + '/alias', 65534, 65534); },
  T1h: (f, a) => { alias(f, a); a.db = f.home + '/alias/../index.sqlite'; },
  T1i: (f, a) => { a.db = 'relative'; },
  T1j: (f, a) => { fs.symlinkSync('loop', f.home + '/loop'); a.db = f.home + '/loop/index.sqlite'; },
  T1k: f => { write(f.db); fs.linkSync(f.db, f.home + '/copy'); },
  T1l: f => { write(f.db + '-wal'); fs.chownSync(f.db + '-wal', 65534, 65534); },
  T1m: f => fs.chmodSync(f.dir, 0o2700),
  T1n: f => { fs.chmodSync(f.parent, 0o1777); fs.chownSync(f.dir, 65534, 65534); },
  T1o: (f, a) => { a.faultDir = f.parent; },
  T1p: (f, a) => { a.faultDir = f.dir; a.fault = 'io'; },
  T1q: (f, a) => { alias(f, a); a.faultDir = f.parent; },
  T1r: (f, a) => { a.fault = 'uid'; },
  root1757: f => fs.chmodSync(f.parent, 0o1757),
  dot: (f, a) => { a.db = f.dir + '/./index.sqlite'; },
  trailing: (f, a) => { a.db = f.db + '/'; },
  protected: (f, a) => { alias(f, a); a.protectedPaths = [f.db]; },
  source: (f, a) => { write(f.db); fs.symlinkSync(f.db, f.home + '/source'); a.config = { sources: { t3: { dbPath: f.home + '/source' } } }; },
  sidecar: (f, a) => { write(f.db + '-shm'); a.protectedPaths = [f.db + '-shm']; },
  empty: (f, a) => { a.db = ''; },
  memory: (f, a) => { a.db = ':memory:'; },
  finalLink: f => fs.symlinkSync('absent', f.db),
  targetDot: (f, a) => { fs.symlinkSync('base/./private', f.home + '/alias'); a.db = f.home + '/alias/index.sqlite'; },
  link17: (f, a) => {
    let dest = f.dir;
    for (let i = 0; i < 17; i++) {
      const file = f.home + '/link' + i;
      fs.symlinkSync(dest, file);
      dest = file;
    }
    a.db = dest + '/index.sqlite';
  },
  unknown: (f, a) => { a.protectedPaths = {}; },
  special: f => { write(f.db); fs.chmodSync(f.db, 0o4600); },
  markerOwner: f => { write(f.db + suffix); fs.chownSync(f.db + suffix, 65534, 65534); },
};
function alias(f, a) {
  fs.symlinkSync(f.dir, f.home + '/alias');
  a.db = f.home + '/alias/index.sqlite';
}
const suffix = '.aav-cache-meta';
for (const [id, setup] of Object.entries(refusals)) test('admission ' + id, t => {
  const f = fixture(t), a = {};
  setup(f, a);
  const s = f.run('admit', a);
  assert.equal(s.ok, false, id);
  assert.equal(s.trust, 'unverified');
  assert.ok(s.component && s.fix);
  const code = { T1h: 'path-has-dotdot', T1i: 'path-not-absolute', T1j: 'symlink-loop',
    T1r: 'unmapped-owner', dot: 'path-has-dotdot' }[id];
  if (code) assert.ok(s.reason.includes(code));
  if (a.faultDir) {
    assert.ok(s.events.includes('fs-fault'));
    assert.ok(s.reason.includes('filesystem-not-verified'));
  }
  if (id === 'T1r') assert.ok(s.events.includes('uid-fault'));
});
for (const id of ['T2a', 'T2d', 'T2e', 'T2f']) test('physical ' + id, t => {
  const f = fixture(t, id === 'T2a'), a = {};
  if (id === 'T2d') fs.chmodSync(f.parent, 0o755);
  if (id === 'T2e') fs.chmodSync(f.parent, 0o1777);
  if (id === 'T2f') alias(f, a);
  const s = f.run('admit', a);
  assert.equal(s.ok, true);
  assert.equal(s.trust, 'verified');
  assert.equal(s.path, f.db);
  assert.equal(s.dir, f.dir);
  const init = f.run('init', a, true);
  assert.equal(init.available, true);
  assert.ok(init.events.includes('file'));
  assert.ok(fs.existsSync(f.db));
});

function seed(db, kind) {
  if (kind === 'missing' || kind === 'wide') return;
  if (kind === 'orphan') return write(db + '-wal');
  write(db);
  if (kind === 'partial') return;
  const { dev, ino } = fs.statSync(db, { bigint: true });
  const meta = { magic: 'agent-archive-viewer-derived-index-v4', targetBase: path.basename(db),
    dev: String(dev), ino: String(ino), completed: true };
  if (kind === 'legacy') {
    meta.magic = meta.magic.slice(0, -1) + '3';
    delete meta.completed;
    meta.dev = Number(dev);
    meta.ino = Number(ino);
  }
  if (kind === 'mismatch') meta.ino = String(ino + 1n);
  if (kind === 'number') meta.dev = Number(dev);
  if (kind === 'zero') meta.ino = '0' + ino;
  if (kind === 'wrongBase') meta.targetBase = 'other';
  if (kind === 'magic') meta.magic = 'other';
  if (kind === 'unfinished') meta.completed = false;
  if (kind === 'extra') meta.other = true;
  let json = JSON.stringify(meta);
  if (kind === 'duplicate') json = '{"completed":true,' + json.slice(1);
  write(db + suffix, kind === 'malformed' ? '{' : json);
}
const incomplete = ['number', 'zero', 'wrongBase', 'magic', 'unfinished', 'legacy', 'partial', 'orphan', 'mismatch', 'extra', 'duplicate', 'malformed', 'read'];
for (const kind of ['missing', 'wide', 'complete', ...incomplete]) test('E3 ' + kind, t => {
  const { dir, db, run } = fixture(t);
  seed(db, kind);
  if (kind === 'wide') fs.chmodSync(dir, 0o755);
  const marker = fs.existsSync(db + suffix);
  const s = run('status', { marker, fault: kind });
  assert.ok(s.events.includes('memory'));
  if (kind === 'read') assert.ok(s.events.includes('fault'));
  assert.equal(s.available, false);
  assert.equal(s.mode, 'disabled');
  assert.equal(s.indexedDocs, null);
  assert.equal(s.lastSyncAt, null);
  assert.equal(s.statisticsAvailable, false);
  assert.equal(s.statisticsReason, 'statistics-unavailable-zero-write');
  assert.equal(s.ok, kind !== 'read');
  const unknown = ['wide', 'read'].includes(kind);
  const exists = fs.existsSync(db);
  assert.equal(s.exists, unknown ? null : exists);
  assert.equal(s.dbBytes, unknown ? null : exists ? 4 : 0);
  assert.equal(s.walBytes, unknown ? null : kind === 'orphan' ? 4 : 0);
  assert.equal(s.shmBytes, unknown ? null : 0);
  assert.equal(s.trust, ['missing', 'complete'].includes(kind) ? 'verified' : 'unverified');
  if (kind === 'complete') assert.equal(s.degradedReason, null);
  else if (kind === 'missing') assert.equal(s.degradedReason, 'index-missing');
  else assert.match(s.degradedReason, { read: /^Refusing metadata-error/, legacy: /^Refusing legacy-unverified/,
    wide: /^Refusing .+/ }[kind] || /^Refusing incomplete-publication/);
});
for (const kind of incomplete) test('E9 before tightening ' + kind, t => {
  const { dir, db, run } = fixture(t, true);
  seed(db, kind);
  fs.chmodSync(dir, 0o755);
  const s = run('init', { marker: fs.existsSync(db + suffix), fault: kind });
  assert.equal(s.available, false);
  assert.match(s.reason, { read: /^Refusing metadata-error/, legacy: /^Refusing legacy-unverified/ }[kind]
    || /^Refusing incomplete-publication/);
});
for (const id of ['T2b', 'T2c', 'T1s']) test('E8 ' + id, t => {
  const { parent, dir, db, run } = fixture(t, true);
  if (id === 'T2b') fs.chmodSync(dir, 0o755);
  if (id === 'T2c') fs.rmSync(parent, { recursive: true });
  const s = run('init', { fault: id === 'T1s' ? 'link' : '' }, true);
  const mode = p => fs.lstatSync(p).mode & 0o7777;
  assert.equal(mode(dir), 0o700);
  if (id === 'T1s') {
    assert.ok(s.events.includes('link-fault'));
    assert.equal(s.available, false);
    assert.match(s.reason, /link-unsupported/);
    assert.ok(!s.events.includes('file'));
    assert.ok(s.events.includes('unlink'));
    if (fs.existsSync(db + '.aav-leases')) assert.deepEqual(fs.readdirSync(db + '.aav-leases'), []);
    assert.deepEqual(fs.readdirSync(dir).filter(n => n !== 'index.sqlite.aav-leases'), []);
    return;
  }
  assert.equal(s.available, true);
  assert.ok(s.events.includes('file'));
  assert.ok(fs.existsSync(db));
  if (id === 'T2c') {
    assert.equal(mode(parent), 0o700);
    assert.deepEqual(s.events.filter(e => e.startsWith('mkdir:')).slice(0, 2),
      [parent, dir].map(p => 'mkdir:' + p + ':false'));
  }
});

for (const mode of [0o775, 0o777]) test('unsafe default ' + mode, t => {
  const { dir, run } = fixture(t, true);
  fs.chmodSync(dir, mode);
  assert.equal(run('init').available, false);
});
test('custom never tightened', t => {
  const { dir, run } = fixture(t);
  fs.chmodSync(dir, 0o755);
  const s = run('init');
  assert.equal(s.available, false);
  assert.match(s.reason, /^Refusing.*(0700|private|permission).*chmod 700/i);
});
for (const source of ['options', 'env', 'file']) test('disabled ' + source, t => {
  const { home, run } = fixture(t);
  const options = { indexDbPath: '../bad', disableAutoDiscovery: true };
  const env = {};
  if (source === 'options') options.localIndex = false;
  if (source === 'env') env.ARCHIVE_VIEWER_NO_LOCAL_INDEX = '1';
  if (source === 'file') {
    options.configPath = home + '/config.json';
    write(options.configPath, JSON.stringify({ localIndex: false }));
  }
  assert.equal(run('config', { options, env }).path, '');
});

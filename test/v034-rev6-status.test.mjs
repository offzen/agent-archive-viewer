import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const preload = fileURLToPath(new URL('./helpers/rev6-observe.cjs', import.meta.url));
const cli = fileURLToPath(new URL('../bin/archive-viewer.mjs', import.meta.url));
const magic = 'agent-archive-viewer-derived-index-v';
const linux = { skip: process.platform !== 'linux' && 'requires verified Linux fixture filesystem' };

function fixture(t, kind) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rev6-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const dir = path.join(home, 'private');
  const db = path.join(dir, 'index.sqlite');
  if (!['missing', 'off', 'fts'].includes(kind)) {
    fs.mkdirSync(dir, { mode: 0o700 });
    fs.writeFileSync(db, 'metadata only', { mode: 0o600 });
    const { dev, ino } = fs.statSync(db, { bigint: true });
    const marker = kind === 'legacy'
      ? { magic: magic + '3', dev: Number(dev), ino: Number(ino) }
      : { magic: magic + '4', dev: String(dev), ino: String(ino), completed: true };
    if (kind !== 'partial') fs.writeFileSync(db + '.aav-cache-meta',
      JSON.stringify({ ...marker, targetBase: path.basename(db) }), { mode: 0o600 });
    if (kind === 'wal') fs.writeFileSync(db + '-wal', 'wal', { mode: 0o600 });
    if (kind === 'wide') fs.chmodSync(dir, 0o755);
  }
  function run(args) {
    const r = spawnSync(process.execPath, ['--require', preload, ...args], {
      cwd: home, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe', 'pipe'],
      env: { HOME: home, PATH: process.env.PATH, REV6_DIR: dir, REV6_FAULT: kind },
    });
    assert.ifError(r.error);
    assert.equal(r.signal, null);
    return { exit: r.status, out: r.stdout, events: r.output[3].trim().split('\n') };
  }
  return { home, db, run };
}

test('observer detects memory, permitted file, failed constructor and transient mutation', linux, t => {
  const { db, run } = fixture(t, 'control');
  const r = run(['-e', `
    const { DatabaseSync } = require('node:sqlite'), fs = require('node:fs');
    new DatabaseSync(':memory:').close();
    new DatabaseSync(process.argv[1]).close();
    try { new DatabaseSync(process.argv[1] + '/missing'); } catch {}
    fs.writeFileSync(process.argv[1] + '.tmp', '');
    fs.closeSync(fs.openSync(process.argv[1] + '.tmp', 'r'));
    fs.unlinkSync(process.argv[1] + '.tmp');
  `, db + '.control']);
  assert.equal(r.exit, 0);
  assert.match(r.events.join(' '), /^memory file file writeFile open( open)? unlink$/);
});

for (const kind of ['control', 'read']) test('default marker opens and EIO: ' + kind, linux, t => {
  const { db, run } = fixture(t, kind);
  const r = run(['--input-type=module', '-e', `
    import fs from 'node:fs';
    import assert from 'node:assert/strict';
    const marker = process.argv[1];
    const opens = [
      () => fs.closeSync(fs.openSync(marker)),
      () => fs.closeSync(fs.openSync(marker, 'r')),
      () => fs.closeSync(fs.openSync(marker, 'rs')),
      () => fs.promises.open(marker).then(handle => handle.close()),
      () => new Promise((resolve, reject) => fs.open(marker, (err, fd) => {
        if (err) return reject(err);
        fs.closeSync(fd);
        resolve();
      })),
      async () => { for await (const chunk of fs.createReadStream(marker)) assert.ok(chunk.length); },
    ];
    for (const open of opens) {
      if (process.env.REV6_FAULT === 'read') await assert.rejects(async () => open(), { code: 'EIO' });
      else await open();
    }
  `, db + '.aav-cache-meta']);
  assert.equal(r.exit, 0);
  // A real stream may perform another observed open internally.
  assert.deepEqual(r.events, kind === 'read' ? Array(6).fill(['marker', 'fault']).flat() :
    Array(r.events.length).fill('marker'));
  assert.ok(r.events.length >= 6);
});

function snapshot(home) {
  return fs.readdirSync(home, { recursive: true }).sort().map(p => {
    const s = fs.lstatSync(path.join(home, p), { bigint: true });
    return [p, s.dev, s.ino, s.mode, s.uid, s.size, s.ctimeNs, s.mtimeNs];
  });
}

const rows = [
  ['off', false, 'disabled-by-config'], ['missing', false, 'index-missing'],
  ['fts', false, 'index-missing'], ['complete', true, null], ['wal', true, null],
  ['wide', null, /^Refusing .+/], ['legacy', true, /^Refusing legacy-unverified\b/],
  ['partial', true, /^Refusing incomplete-publication\b/],
  ['read', null, /^Refusing metadata-error\b/], ['stat', null, /^Refusing metadata-error\b/],
];
for (const [kind, exists, reason] of rows) {
  for (const format of ['json', 'text']) test('Rev6 status ' + kind + ' ' + format, linux, t => {
    const { home, db, run } = fixture(t, kind);
    const before = snapshot(home);
    const off = kind === 'off';
    const error = kind === 'read' || kind === 'stat';
    const r = run([cli, 'index', 'status', '--no-auto-discover', '--index-db', db,
      ...(off ? ['--no-local-index'] : []), ...(format === 'json' ? ['--json'] : [])]);
    assert.equal(r.exit, error ? 1 : 0, 'status exit');
    assert.ok(r.events.includes('memory'), 'capability control');
    if (error) assert.ok(r.events.includes('fault'), 'injected I/O fault reached');
    if (['complete', 'wal', 'legacy'].includes(kind)) assert.ok(r.events.includes('marker'));
    const allowed = ['memory', ...(error ? ['fault'] : []),
      ...(['complete', 'wal', 'legacy', 'read'].includes(kind) ? ['marker'] : [])];
    assert.deepEqual(r.events.filter(e => !allowed.includes(e)), [], 'unexpected derived operation');
    assert.deepEqual(snapshot(home), before);
    if (format === 'text') {
      assert.match(r.out, /indexedDocs=statistics unavailable/i);
      assert.match(r.out, /lastSyncAt=statistics unavailable/i);
      if (exists === null) for (const k of ['exists', 'dbBytes', 'walBytes', 'shmBytes'])
        assert.ok(r.out.includes(k + '=unknown'));
      if (reason) assert.match(r.out, reason instanceof RegExp ? new RegExp(reason.source.slice(1)) : new RegExp(reason));
      return;
    }
    const s = JSON.parse(r.out);
    const expected = {
      action: 'status', enabled: !off, dbPath: off ? null : '<configured-index>', ok: !error, exists,
      available: false, mode: 'disabled', trust: off || reason instanceof RegExp ? 'unverified' : 'verified',
      dbBytes: exists === null ? null : exists ? 13 : 0, walBytes: exists === null ? null : kind === 'wal' ? 3 : 0,
      shmBytes: exists === null ? null : 0, indexedDocs: null, lastSyncAt: null, statisticsAvailable: false,
      statisticsReason: 'statistics-unavailable-zero-write', fts5Supported: kind !== 'fts',
    };
    for (const [key, value] of Object.entries(expected)) assert.equal(s[key], value, key);
    if (reason instanceof RegExp) assert.match(s.degradedReason, reason);
    else assert.equal(s.degradedReason, reason);
    if (kind === 'fts') assert.match(s.fts5Error, /.+/);
    else assert.equal(s.fts5Error, null);
    for (const k of ['component', 'fix']) assert.ok(s[k] === null || typeof s[k] === 'string');
    if (kind === 'wide') {
      assert.equal(s.component, '<index-path>');
      assert.doesNotMatch(s.fix, /\/root\/|\/tmp\//);
      assert.match(s.fix, /private index directory/i);
    }
  });
}

for (const kind of ['wide', 'legacy', 'partial']) {
  for (const command of ['drop', 'rebuild', 'reindex', 'vacuum', 'search', 'doctor', 'strict']) {
    test('Rev6 ' + kind + ' ' + command, linux, t => {
      const { home, db, run } = fixture(t, kind);
      const docs = path.join(home, 'docs');
      fs.mkdirSync(docs);
      fs.writeFileSync(path.join(docs, 'hit.md'), '# Rev6\n\nScanSeed34951\n');
      const before = snapshot(home);
      const doctor = ['doctor', 'strict'].includes(command);
      const args = doctor ? ['doctor', ...(command === 'strict' ? ['--strict'] : [])]
        : command === 'search' ? ['search', 'ScanSeed34951'] : ['index', command];
      const r = run([cli, ...args, '--md-dir', docs, '--index-db', db, '--no-auto-discover', '--json']);
      assert.deepEqual(r.events.filter(e => e && e !== 'memory' && !(kind !== 'wide' && e === 'marker')), [],
        'refusal must precede derived access');
      assert.deepEqual(snapshot(home), before);
      assert.equal(r.exit, doctor ? Number(command === 'strict') : command === 'search' ? 0 : 3);
      if (command === 'search') {
        const result = JSON.parse(r.out);
        assert.equal(result.totalHits, 1);
        assert.equal(result.results[0].source, 'markdown');
      }
      if (doctor) {
        const report = JSON.parse(r.out);
        assert.equal(report.sources[0].available, true);
        const s = report.localIndex;
        assert.equal(s.dbPath, '<configured-index>');
        assert.equal(s.enabled, true);
        assert.equal(s.available, false);
        assert.equal(s.mode, 'disabled');
        assert.equal(s.trust, 'unverified');
        assert.equal(s.statisticsAvailable, false);
        assert.equal(s.indexedDocs, 0);
        assert.equal(s.lastSyncAt, null);
        assert.match(s.degradedReason, kind === 'legacy' ? /^Refusing legacy-unverified\b/ : /^Refusing /);
        assert.ok(Object.hasOwn(s, 'component') && Object.hasOwn(s, 'fix'));
      }
    });
  }
}

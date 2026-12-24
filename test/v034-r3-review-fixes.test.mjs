// v0.3.4 round-3 contract.
// The user accepted the residual open-time identity risk on condition that the index
// directory is private, enforced at runtime:
//   R3.1 the index database's directory must be mode 0700 and owned by the current user;
//        otherwise the open is refused with a reason naming the directory policy.
//   R3.2 (R2.1 attribution) a same-schema copy or an empty file swapped in during the open
//        is refused by the identity check itself; its reason contains "connection identity".
//        Uses the AAV_TEST_INDEX_OPEN_BARRIER_DIR hook defined in v034-r2-review-fixes.
//   R3.3 ordinary (non-regex) T3 title search is not capped: a sole hit beyond the
//        10,000th candidate is returned and the result is not truncated.
//   R3.4 /api/health runs no SQLite on the request path: it answers quickly while the T3
//        database is exclusively locked, and never calls stats() on an injected local index.
import test from 'node:test';
const linuxIndexTest = (name, ...args) => test(name, { skip: process.platform !== 'linux' }, ...args);
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

import { createLocalSearchIndex } from '../lib/core/local-index.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';

const LOCAL_INDEX_URL = new URL('../lib/core/local-index.mjs', import.meta.url).href;
const BASE_CONFIG = { disableAutoDiscovery: true, workspaceRoots: [], sources: {} };

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  return dir;
}

async function waitFor(pred, ms, label) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await new Promise(r => setTimeout(r, 5));
  }
}

async function listen(t, opts) {
  const ctx = createArchiveViewerServer({ host: '127.0.0.1', port: 0, disableAutoDiscovery: true, eagerConnect: false, ...opts });
  await new Promise(r => ctx.server.listen(0, '127.0.0.1', r));
  t.after(async () => {
    if (typeof ctx.close === 'function') await ctx.close();
    else await new Promise(r => ctx.server.close(() => r()));
  });
  return `http://127.0.0.1:${ctx.server.address().port}`;
}

linuxIndexTest('R3.1: the index directory must be 0700 and owned by the current user', async t => {
  const dir = tmpDir(t, 'aav-r3-1-');
  const good = path.join(dir, 'good', 'index.db');
  fs.mkdirSync(path.dirname(good), { mode: 0o700 });
  const ok = createLocalSearchIndex({ dbPath: good, config: BASE_CONFIG, protectedPaths: [] });
  t.after(() => ok.close());
  assert.equal(ok.isAvailable(), true, `0700 own directory must open: ${ok.stats().degradedReason}`);

  const open = path.join(dir, 'open', 'index.db');
  fs.mkdirSync(path.dirname(open));
  fs.chmodSync(path.dirname(open), 0o755);
  const refused = createLocalSearchIndex({ dbPath: open, config: BASE_CONFIG, protectedPaths: [] });
  t.after(() => refused.close());
  assert.equal(refused.isAvailable(), false, 'a 0755 index directory must be refused');
  assert.match(String(refused.stats().degradedReason), /^Refusing\b.*\b(0700|permission|private)/i);
  assert.equal(fs.existsSync(open), false, 'nothing is created in a refused directory');

  // An existing, healthy index whose directory was later widened is refused too.
  fs.chmodSync(path.dirname(good), 0o750);
  const widened = createLocalSearchIndex({ dbPath: good, config: BASE_CONFIG, protectedPaths: [] });
  t.after(() => widened.close());
  assert.equal(widened.isAvailable(), false, 'a widened existing directory must be refused');
  fs.chmodSync(path.dirname(good), 0o700);

  if (typeof process.getuid === 'function' && process.getuid() === 0) {
    const foreign = path.join(dir, 'foreign', 'index.db');
    fs.mkdirSync(path.dirname(foreign), { mode: 0o700 });
    fs.chownSync(path.dirname(foreign), 65534, 65534);
    const other = createLocalSearchIndex({ dbPath: foreign, config: BASE_CONFIG, protectedPaths: [] });
    t.after(() => other.close());
    assert.equal(other.isAvailable(), false, 'a directory owned by another user must be refused');
    assert.match(String(other.stats().degradedReason), /^Refusing\b.*\b(owner|owned)/i);
  } else {
    t.diagnostic('owner case needs root to chown; covered on the root gate host');
  }
});

function swapRun(t, { substitute }) {
  const dir = tmpDir(t, 'aav-r3-2-');
  const idxDir = path.join(dir, 'idx');
  fs.mkdirSync(idxDir, { mode: 0o700 });
  const dbPath = path.join(idxDir, 'index.db');
  const built = createLocalSearchIndex({ dbPath, config: BASE_CONFIG, protectedPaths: [] });
  assert.equal(built.isAvailable(), true);
  built.close();

  // A same-schema derived index at another path, or an empty file.
  const subDir = path.join(dir, 'sub');
  fs.mkdirSync(subDir, { mode: 0o700 });
  const subPath = path.join(subDir, 'index.db');
  if (substitute === 'same-schema') {
    const other = createLocalSearchIndex({ dbPath: subPath, config: BASE_CONFIG, protectedPaths: [] });
    assert.equal(other.isAvailable(), true);
    other.close();
  } else {
    fs.writeFileSync(subPath, '');
  }

  const barrier = path.join(dir, 'barrier');
  fs.mkdirSync(barrier);
  const child = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    process.env.AAV_TEST_INDEX_OPEN_BARRIER_DIR = ${JSON.stringify(barrier)};
    const m = await import(${JSON.stringify(LOCAL_INDEX_URL)});
    const a = new DatabaseSync(${JSON.stringify(dbPath)});
    const b = new DatabaseSync(${JSON.stringify(dbPath)});
    a.prepare('SELECT count(*) FROM sqlite_master').get();
    b.prepare('SELECT count(*) FROM sqlite_master').get();
    const idx = m.createLocalSearchIndex({ dbPath: ${JSON.stringify(dbPath)}, config: ${JSON.stringify(BASE_CONFIG)}, protectedPaths: [] });
    const available = idx.isAvailable();
    const reason = idx.stats().degradedReason;
    idx.close(); a.close(); b.close();
    process.stdout.write('RESULT ' + JSON.stringify({ available, reason }) + '\\n');
  `], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  const done = new Promise(resolve => child.on('exit', code => resolve(code)));
  return { dir, idxDir, subDir, barrier, done, out: () => out, err: () => err };
}

for (const substitute of ['same-schema', 'empty']) {
  linuxIndexTest(`R3.2: a ${substitute} substitute swapped in during the open is refused by the identity check`, async t => {
    const run = swapRun(t, { substitute });
    const aside = path.join(run.dir, 'idx.orig');
    await waitFor(() => fs.existsSync(path.join(run.barrier, 'pre-entered')), 20_000, 'pre-entered');
    fs.renameSync(run.idxDir, aside);
    fs.renameSync(run.subDir, run.idxDir);
    fs.writeFileSync(path.join(run.barrier, 'pre-release'), '');
    await waitFor(() => fs.existsSync(path.join(run.barrier, 'post-entered')), 20_000, 'post-entered');
    fs.renameSync(run.idxDir, run.subDir);
    fs.renameSync(aside, run.idxDir);
    fs.writeFileSync(path.join(run.barrier, 'post-release'), '');

    assert.equal(await run.done, 0, run.err());
    const line = run.out().split('\n').find(l => l.startsWith('RESULT '));
    assert.ok(line, run.out() + run.err());
    const { available, reason } = JSON.parse(line.slice(7));
    assert.equal(available, false, `${substitute}: the open must be refused`);
    assert.match(String(reason), /^Refusing\b.*connection identity/i,
      `${substitute}: refusal must come from the identity check, got: ${reason}`);

    const subFile = path.join(run.subDir, 'index.db');
    if (substitute === 'empty') {
      assert.equal(fs.statSync(subFile).size, 0, 'the empty substitute must not be initialized');
    }
  });
}

function buildT3Db(dir, count, titleAt) {
  const dbPath = path.join(dir, 'statev2.sqlite');
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projection_projects (project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, deleted_at TEXT);
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT,
      created_at TEXT, updated_at TEXT, archived_at TEXT, deleted_at TEXT, payload_json TEXT);
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY, thread_id TEXT, role TEXT, created_at TEXT, updated_at TEXT,
      streaming INTEGER DEFAULT 0, payload_json TEXT);
    CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(text, tokenize='trigram');
  `);
  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p1', 'R3Proj', dir);
  const ins = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)');
  db.exec('BEGIN');
  for (let i = 0; i < count; i++) {
    const tid = `c3c3c3c3-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const ts = new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString();
    ins.run(tid, 'p1', titleAt(i), 'codex', ts, ts, '{}');
  }
  db.exec('COMMIT');
  db.close();
  return dbPath;
}

linuxIndexTest('R3.3: ordinary T3 title search returns a sole hit beyond the 10,000th candidate', async t => {
  const dir = tmpDir(t, 'aav-r3-3-');
  // Index 0 is the oldest thread, i.e. the 10,001st candidate in newest-first order.
  const dbPath = buildT3Db(dir, 10_001, i => (i === 0 ? 'R3UniqueTitleHit' : `Ordinary thread ${i}`));
  const base = await listen(t, { t3Db: dbPath });
  const res = await fetch(`${base}/api/sources/t3/sessions?q=R3UniqueTitleHit`, { signal: AbortSignal.timeout(60_000) });
  const text = await res.text();
  assert.equal(res.status, 200, text.slice(0, 300));
  const json = JSON.parse(text);
  assert.equal(json.total, 1, text.slice(0, 300));
  assert.equal(json.items.length, 1);
  assert.match(String(json.items[0].title), /R3UniqueTitleHit/);
  assert.equal(Boolean(json.truncated), false, 'an ordinary search is not truncated by the regex scan cap');
});

linuxIndexTest('R3.4: /api/health runs no SQLite on the request path', async t => {
  const dir = tmpDir(t, 'aav-r3-4-');
  const dbPath = buildT3Db(dir, 3, i => `Health thread ${i}`);
  let statsCalls = 0;
  const fakeIndex = {
    dbPath: ':fake:',
    stats() { statsCalls++; return { ok: true, available: true, indexedDocs: 0, degradedReason: null, sources: {} }; },
    isAvailable() { return true; },
    close() {},
  };
  const base = await listen(t, { t3Db: dbPath, localIndex: fakeIndex });
  const warm = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(30_000) });
  assert.equal(warm.status, 200);
  await warm.arrayBuffer();

  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(dbPath)});
    db.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; UPDATE projection_projects SET title = title; COMMIT;");
    process.stdout.write('LOCKED\\n');
    process.stdin.resume();
    process.stdin.on('end', () => { db.close(); process.exit(0); });
  `], { stdio: ['pipe', 'pipe', 'pipe'] });
  const exited = new Promise(r => holder.on('exit', r));
  t.after(async () => { try { holder.stdin.end(); } catch {} await exited; });
  await new Promise((resolve, reject) => {
    let out = '';
    holder.stdout.on('data', d => { out += d; if (out.includes('LOCKED')) resolve(); });
    holder.on('exit', c => reject(new Error(`holder exited ${c}`)));
  });
  const raw = new DatabaseSync(dbPath);
  try {
    assert.throws(() => raw.exec('PRAGMA busy_timeout = 0; SELECT count(*) FROM orchestration_v2_projection_threads;'), /locked|busy/i,
      'premise: the T3 database is exclusively locked');
  } finally { raw.close(); }

  statsCalls = 0;
  for (let i = 0; i < 3; i++) {
    const started = Date.now();
    const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(30_000) });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    await res.json();
    assert.ok(elapsed < 750, `health call ${i} took ${elapsed} ms while the T3 database was locked`);
  }
  assert.equal(statsCalls, 0, 'health must not call stats() on an index without peekStats()');
});

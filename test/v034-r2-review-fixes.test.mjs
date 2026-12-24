// v0.3.4 round-2 contract for the §3.8 FAIL on a236330 (ledger "v0.3.4 §3.8 review of
// a236330"). Written by the primary model; protected path.
//   R2.1 (P1, AUD-034-04) an index connection opened while the index path briefly named
//        another file is refused, even when other connections already hold descriptors on
//        the verified inode; the other file is never modified.
//        Test hook: AAV_TEST_INDEX_OPEN_BARRIER_DIR. When the directory exists, ensureDb
//        writes `pre-entered` right before the SQLite open and waits (<= 10 s) for
//        `pre-release`, then writes `post-entered` right after the open (before any identity
//        check or statement) and waits for `post-release`.
//   R2.2 (P2, AUD-034-03b) a cancelled inline sync stops at a batch boundary without the
//        worker being terminated, keeps whole batches committed and consistent, and the
//        next search completes the index.
//   R2.3 (P2) /api/health does not wait on SQLite locks on the HTTP thread.
//   R2.4 (P2, A2.5) T3 title-only regex matches use the same 10,000 / 10,001 sentinel.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';

import { createLocalSearchIndex } from '../lib/core/local-index.mjs';
import { createFileSearchWorkerPool } from '../lib/sources/file-search-worker.mjs';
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

function runChild(src) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', src], { stdio: ['ignore', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  child.stdout.on('data', d => { out += d; });
  child.stderr.on('data', d => { err += d; });
  return new Promise(resolve => child.on('exit', code => resolve({ code, out, err })));
}

test('R2.1: a connection opened while the index directory was swapped is refused', { skip: process.platform !== 'linux' }, async t => {
  const dir = tmpDir(t, 'aav-r2-1-');
  const idxDir = path.join(dir, 'idx');
  const dbPath = path.join(idxDir, 'index.db');
  const built = createLocalSearchIndex({ dbPath, config: BASE_CONFIG, protectedPaths: [] });
  assert.equal(built.isAvailable(), true);
  built.close();

  // A different SQLite file in rollback-journal mode, used as the swap-in.
  const foreignSrc = path.join(dir, 'foreign.db');
  const fdb = new DatabaseSync(foreignSrc);
  fdb.exec("PRAGMA journal_mode = DELETE; CREATE TABLE foreign_t(x); INSERT INTO foreign_t VALUES ('keep');");
  fdb.close();

  const barrier = path.join(dir, 'barrier');
  fs.mkdirSync(barrier);
  const child = runChild(`
    import { DatabaseSync } from 'node:sqlite';
    process.env.AAV_TEST_INDEX_OPEN_BARRIER_DIR = ${JSON.stringify(barrier)};
    const m = await import(${JSON.stringify(LOCAL_INDEX_URL)});
    // Two connections already hold descriptors on the verified inode.
    const a = new DatabaseSync(${JSON.stringify(dbPath)});
    const b = new DatabaseSync(${JSON.stringify(dbPath)});
    a.prepare('SELECT count(*) FROM sqlite_master').get();
    b.prepare('SELECT count(*) FROM sqlite_master').get();
    const idx = m.createLocalSearchIndex({ dbPath: ${JSON.stringify(dbPath)}, config: ${JSON.stringify(BASE_CONFIG)}, protectedPaths: [] });
    const available = idx.isAvailable();
    const reason = idx.stats().degradedReason;
    idx.close(); a.close(); b.close();
    process.stdout.write('RESULT ' + JSON.stringify({ available, reason }) + '\\n');
  `);

  const swapped = path.join(dir, 'idx.foreign');
  const aside = path.join(dir, 'idx.orig');
  await waitFor(() => fs.existsSync(path.join(barrier, 'pre-entered')), 20_000, 'pre-entered');
  fs.renameSync(idxDir, aside);
  fs.mkdirSync(idxDir);
  fs.copyFileSync(foreignSrc, dbPath);
  fs.writeFileSync(path.join(barrier, 'pre-release'), '');
  await waitFor(() => fs.existsSync(path.join(barrier, 'post-entered')), 20_000, 'post-entered');
  fs.renameSync(idxDir, swapped);
  fs.renameSync(aside, idxDir);
  fs.writeFileSync(path.join(barrier, 'post-release'), '');

  const res = await child;
  assert.equal(res.code, 0, res.err);
  const line = res.out.split('\n').find(l => l.startsWith('RESULT '));
  assert.ok(line, res.out + res.err);
  const { available, reason } = JSON.parse(line.slice(7));
  assert.equal(available, false, 'the open must be refused: the connection was made on another file');
  // The identity check must refuse it; a later SQLite error on the wrong file does not count.
  assert.match(String(reason), /^Refusing\b/, `refused by the open-time identity check, got: ${reason}`);

  const foreign = new DatabaseSync(path.join(swapped, 'index.db'), { readOnly: true });
  try {
    assert.equal(foreign.prepare('PRAGMA journal_mode').get().journal_mode, 'delete', 'the other file must not be switched to WAL');
    const tables = foreign.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all().map(r => r.name);
    assert.deepEqual(tables, ['foreign_t'], 'the other file must not gain index tables');
  } finally { foreign.close(); }
});

test('R2.2: a cancelled sync stops at a batch boundary and keeps whole batches', { skip: process.platform !== 'linux' }, async t => {
  // Keep this fixture bounded: catalog discovery synchronously inspects files
  // before the first index batch commits. Five small batches still exercise
  // cancellation and completion without spending a minute in pre-batch scanning.
  const DOCS = 500;
  const dir = tmpDir(t, 'aav-r2-2-');
  const md = path.join(dir, 'md');
  fs.mkdirSync(md);
  const filler = 'lorem ipsum dolor sit amet '.repeat(8);
  for (let i = 0; i < DOCS; i++) {
    fs.writeFileSync(path.join(md, `m${i}.md`), `## user\nR2SyncNeedle doc ${i}\n${filler}\n\n## assistant\nok ${i}\n`, 'utf8');
  }
  const config = {
    disableAutoDiscovery: true,
    workspaceRoots: [],
    onlySources: ['markdown'],
    indexDbPath: path.join(dir, 'idx', 'index.db'),
    sources: { markdown: { dirs: [md] } },
  };
  const barrier = path.join(dir, 'barrier');
  fs.mkdirSync(barrier);
  const before = process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR;
  process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR = barrier;
  t.after(() => {
    try { fs.writeFileSync(path.join(barrier, 'release'), ''); } catch {}
    if (before === undefined) delete process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR;
    else process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR = before;
  });
  // A grace far beyond the check below: the slot must come back by cooperation, not termination.
  const pool = createFileSearchWorkerPool({
    getConfig: () => config, maxWorkers: 1, jobTimeoutMs: 120_000, hardTimeoutMs: 120_000, cancelGraceMs: 60_000,
  });
  t.after(() => pool.close());

  const metaCount = () => {
    if (!fs.existsSync(config.indexDbPath)) return 0;
    const db = new DatabaseSync(config.indexDbPath, { readOnly: true });
    try {
      db.exec('PRAGMA busy_timeout = 2000');
      return db.prepare("SELECT count(*) AS n FROM index_meta WHERE source = 'markdown'").get().n;
    } catch { return 0; } finally { db.close(); }
  };

  const ac = new AbortController();
  const first = pool.search('markdown', { q: 'R2SyncNeedle' }, { signal: ac.signal }).then(() => null, err => err);
  await waitFor(() => fs.existsSync(path.join(barrier, 'entered')), 20_000, 'the inline job to start');
  const workerId = Object.keys(pool.stats().workers)[0];
  fs.writeFileSync(path.join(barrier, 'release'), '');
  await waitFor(() => metaCount() > 0, 60_000, 'the first committed batch');
  ac.abort(new Error('cancelled mid-sync'));
  const abortedAt = Date.now();
  assert.ok((await first) instanceof Error);

  const listed = await pool.search('markdown', { q: '' });
  const reclaimMs = Date.now() - abortedAt;
  assert.ok(listed.items.length > 0);
  assert.ok(reclaimMs <= 3000, `cooperative cancel must free the slot within 3000 ms, took ${reclaimMs} ms`);
  assert.ok(Object.keys(pool.stats().workers).includes(workerId) || workerId === undefined,
    'the worker must not have been terminated');

  const partial = metaCount();
  assert.ok(partial > 0 && partial < DOCS, `sync must have stopped part-way: ${partial}/${DOCS}`);
  const db = new DatabaseSync(config.indexDbPath, { readOnly: true });
  try {
    const joined = db.prepare(
      "SELECT count(*) AS n FROM index_meta m JOIN index_fts f ON f.rowid = m.fts_rowid WHERE m.source = 'markdown'",
    ).get().n;
    assert.equal(joined, partial, 'every committed metadata row has its full-text row');
  } finally { db.close(); }

  const full = await pool.search('markdown', { q: 'R2SyncNeedle', limit: 500 });
  assert.equal(full.total, DOCS, 'the next search completes the index');
});

test('R2.3: /api/health answers without waiting on a held index lock', { skip: process.platform !== 'linux' }, async t => {
  const dir = tmpDir(t, 'aav-r2-3-');
  const md = path.join(dir, 'md');
  fs.mkdirSync(md);
  fs.writeFileSync(path.join(md, 'a.md'), '## user\nR2Health\n\n## assistant\nok\n', 'utf8');
  const dbPath = path.join(dir, 'idx', 'index.db');
  const config = {
    host: '127.0.0.1', port: 0, disableAutoDiscovery: true, workspaceRoots: [],
    onlySources: ['markdown'], indexDbPath: dbPath, sources: { markdown: { dirs: [md] } },
  };
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config), 'utf8');
  const built = createLocalSearchIndex({ dbPath, config, protectedPaths: [] });
  assert.equal(built.isAvailable(), true);
  built.close();

  const holder = spawn(process.execPath, ['--input-type=module', '-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(dbPath)});
    db.exec("PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; INSERT OR REPLACE INTO index_state(key, val) VALUES ('r2_lock_probe', '1'); COMMIT;");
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

  const ctx = createArchiveViewerServer({ eagerConnect: false, configPath });
  await new Promise(resolve => ctx.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => ctx.server.close(() => resolve())));
  const base = `http://127.0.0.1:${ctx.server.address().port}`;
  for (let i = 0; i < 3; i++) {
    const started = Date.now();
    const res = await fetch(`${base}/api/health`, { signal: AbortSignal.timeout(30_000) });
    const elapsed = Date.now() - started;
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.ok(elapsed < 750, `health call ${i} took ${elapsed} ms while the index lock was held`);
    assert.equal(body.localIndex.available, false, 'a locked, unopened index is not reported available');
  }
});

function buildTitleOnlyT3Db(dir, count) {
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
  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p1', 'R2Proj', dir);
  const ins = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)');
  db.exec('BEGIN');
  for (let i = 0; i < count; i++) {
    const tid = `b2b2b2b2-0000-4000-8000-${String(i).padStart(12, '0')}`;
    const ts = new Date(Date.UTC(2026, 10, 1) + i * 60_000).toISOString();
    ins.run(tid, 'p1', i === 0 ? 'TitleBoundOldest' : 'TitleBound', 'codex', ts, ts, '{}');
  }
  db.exec('COMMIT');
  db.close();
  return dbPath;
}

test('R2.4: T3 title-only regex matches use the 10,000 / 10,001 sentinel', async t => {
  const tmp = tmpDir(t, 'aav-r2-4-');
  for (const count of [10_000, 10_001]) {
    const dir = path.join(tmp, String(count));
    fs.mkdirSync(dir);
    const dbPath = buildTitleOnlyT3Db(dir, count);
    const ctx = createArchiveViewerServer({
      host: '127.0.0.1', port: 0, disableAutoDiscovery: true, eagerConnect: false, t3Db: dbPath,
      fileSearchPoolOptions: { regexTimeoutMs: 30_000 },
    });
    await new Promise(r => ctx.server.listen(0, '127.0.0.1', r));
    t.after(async () => {
      if (typeof ctx.close === 'function') await ctx.close();
      else await new Promise(r => ctx.server.close(() => r()));
    });
    const base = `http://127.0.0.1:${ctx.server.address().port}`;
    const res = await fetch(`${base}/api/sources/t3/sessions?regex=1&q=TitleBound(?:Oldest)?&limit=1&offset=9999`,
      { signal: AbortSignal.timeout(60_000) });
    const text = await res.text();
    assert.equal(res.status, 200, text.slice(0, 300));
    const json = JSON.parse(text);
    assert.equal(json.total, 10_000, `count ${count}`);
    assert.equal(Boolean(json.truncated), count === 10_001, `count ${count}`);
    assert.equal(json.items.length, 1);
    assert.equal(String(json.items[0].title).includes('Oldest'), count === 10_000, `count ${count}`);
  }
});

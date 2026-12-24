// v0.3.4 A3-2 contract (AUD-034-04 remainder + AUD-034-19). Written by the primary model;
// protected path. Covers what the A3R reload slice left open:
//   A3-2.1 open timeout / PRAGMA order: a lock that clears within the busy timeout does not
//          fail the first open (the busy timeout is in force before any statement that locks).
//   A3-2.2 transient-lock recovery: an open that failed on lock contention is retried on the
//          next call; it never marks the instance permanently unavailable.
//   A3-2.3 cold-start init race: processes opening the same fresh index path concurrently all
//          end up with an available index after at most one retry.
//   A3-2.4 lock preservation (AUD-034-19): opening a second index instance in a process must
//          not release the SQLite file locks held by another connection in that process.
//   A3-2.5 /api/health reports search-worker index degradation and its recovery.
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
const NEEDLE = 'A3TwoNeedleSigma';
const BASE_CONFIG = { disableAutoDiscovery: true, workspaceRoots: [], sources: {} };

function tmpDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  return dir;
}

function buildIndex(dbPath, config = BASE_CONFIG) {
  const idx = createLocalSearchIndex({ dbPath, config, protectedPaths: [] });
  assert.equal(idx.isAvailable(), true, `fixture index must open: ${idx.stats().degradedReason}`);
  idx.close();
}

// Child process holding an exclusive SQLite lock on dbPath. Prints LOCKED once the lock is
// held; releases it after `releaseAfterMs`, or when its stdin closes if releaseAfterMs is 0.
function startLockHolder(t, dbPath, releaseAfterMs = 0) {
  const src = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(dbPath)});
    db.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; INSERT OR REPLACE INTO index_state(key, val) VALUES (\\'a3_2_lock_probe\\', \\'1\\'); COMMIT;');
    process.stdout.write('LOCKED\\n');
    const done = () => { try { db.close(); } finally { process.exit(0); } };
    if (${Number(releaseAfterMs)} > 0) setTimeout(done, ${Number(releaseAfterMs)});
    else { process.stdin.resume(); process.stdin.on('end', done); }
  `;
  const child = spawn(process.execPath, ['--input-type=module', '-e', src], { stdio: ['pipe', 'pipe', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', d => { stderr += d; });
  const exited = new Promise(resolve => child.on('exit', resolve));
  t.after(async () => { try { child.stdin.end(); } catch {} await exited; });
  const locked = new Promise((resolve, reject) => {
    let out = '';
    child.stdout.on('data', d => { out += d; if (out.includes('LOCKED')) resolve(); });
    child.on('exit', code => reject(new Error(`lock holder exited early (${code}): ${stderr}`)));
  });
  return { locked, release: () => { child.stdin.end(); return exited; }, exited };
}

// Separate process tries to take an exclusive lock without waiting.
function probeExclusive(dbPath) {
  const src = `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(dbPath)});
    try {
      db.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; COMMIT;');
      process.stdout.write('ACQUIRED');
    } catch (err) {
      process.stdout.write('BUSY ' + err.message);
    } finally { db.close(); }
  `;
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', src], { stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '';
    let err = '';
    child.stdout.on('data', d => { out += d; });
    child.stderr.on('data', d => { err += d; });
    child.on('exit', code => (code === 0 ? resolve(out) : reject(new Error(`probe failed (${code}): ${err}`))));
  });
}

function assertLockedForReaders(dbPath) {
  const raw = new DatabaseSync(dbPath);
  try {
    assert.throws(() => raw.exec('PRAGMA busy_timeout = 0; SELECT count(*) FROM sqlite_master;'), /locked|busy/i,
      'premise: the holder must block other connections');
  } finally { raw.close(); }
}

linuxIndexTest('A3-2.1: a lock that clears within the busy timeout does not fail the first open', async t => {
  const dir = tmpDir(t, 'aav-a3-2-1-');
  const dbPath = path.join(dir, 'idx', 'index.db');
  buildIndex(dbPath);
  const holder = startLockHolder(t, dbPath, 400);
  await holder.locked;
  assertLockedForReaders(dbPath);

  const idx = createLocalSearchIndex({ dbPath, config: BASE_CONFIG, protectedPaths: [] });
  t.after(() => idx.close());
  assert.equal(idx.isAvailable(), true, `first open must wait out a short lock: ${idx.stats().degradedReason}`);
  await holder.exited;
});

linuxIndexTest('A3-2.2: an open that failed on lock contention is retried after the lock clears', async t => {
  const dir = tmpDir(t, 'aav-a3-2-2-');
  const dbPath = path.join(dir, 'idx', 'index.db');
  buildIndex(dbPath);
  const holder = startLockHolder(t, dbPath);
  await holder.locked;
  assertLockedForReaders(dbPath);

  const idx = createLocalSearchIndex({ dbPath, config: BASE_CONFIG, protectedPaths: [] });
  t.after(() => idx.close());
  const started = Date.now();
  assert.equal(idx.isAvailable(), false, 'open must fail while the lock is held');
  assert.ok(Date.now() - started < 15_000, `a blocked open must be bounded, took ${Date.now() - started} ms`);

  await holder.release();
  assert.equal(idx.isAvailable(), true, `the next call must reopen after the lock clears: ${idx.stats().degradedReason}`);
  assert.equal(idx.stats().available, true);
});

linuxIndexTest('A3-2.3: concurrent cold starts on a fresh path all end with an available index', async t => {
  const dir = tmpDir(t, 'aav-a3-2-3-');
  const ROUNDS = 8;
  const WORKERS = 3;
  for (let round = 0; round < ROUNDS; round++) {
    const dbPath = path.join(dir, `r${round}`, 'index.db');
    const barrier = path.join(dir, `go-${round}`);
    const children = [];
    for (let i = 0; i < WORKERS; i++) {
      const src = `
        const m = await import(${JSON.stringify(LOCAL_INDEX_URL)});
        const sab = new Int32Array(new SharedArrayBuffer(4));
        process.stdout.write('READY\\n');
        const fs = await import('node:fs');
        while (!fs.existsSync(${JSON.stringify(barrier)})) Atomics.wait(sab, 0, 0, 2);
        const idx = m.createLocalSearchIndex({ dbPath: ${JSON.stringify(dbPath)}, config: ${JSON.stringify(BASE_CONFIG)}, protectedPaths: [] });
        const first = idx.isAvailable();
        let second = first;
        if (!first) { Atomics.wait(sab, 0, 0, 100); second = idx.isAvailable(); }
        const reason = idx.stats().degradedReason;
        idx.close();
        process.stdout.write('RESULT ' + JSON.stringify({ first, second, reason }) + '\\n');
      `;
      const child = spawn(process.execPath, ['--input-type=module', '-e', src], { stdio: ['ignore', 'pipe', 'pipe'] });
      let out = '';
      let err = '';
      child.stdout.on('data', d => { out += d; });
      child.stderr.on('data', d => { err += d; });
      const ready = new Promise(resolve => {
        const check = () => (out.includes('READY') ? resolve() : setTimeout(check, 5));
        check();
      });
      const done = new Promise(resolve => child.on('exit', code => resolve({ code, out, err: () => err })));
      children.push({ ready, done, get out() { return out; } });
    }
    await Promise.all(children.map(c => c.ready));
    fs.writeFileSync(barrier, '');
    const results = await Promise.all(children.map(c => c.done));
    for (const [i, r] of results.entries()) {
      assert.equal(r.code, 0, `round ${round} child ${i} crashed: ${r.err()}`);
      const line = r.out.split('\n').find(l => l.startsWith('RESULT '));
      assert.ok(line, `round ${round} child ${i} printed no result: ${r.out}`);
      const res = JSON.parse(line.slice(7));
      assert.equal(res.second, true, `round ${round} child ${i} stayed unavailable: ${res.reason}`);
    }
  }
});

linuxIndexTest('A3-2.4: opening another index instance keeps the locks of open connections (AUD-034-19)', async t => {
  const dir = tmpDir(t, 'aav-a3-2-4-');
  const dbPath = path.join(dir, 'idx', 'index.db');
  buildIndex(dbPath);

  assert.match(await probeExclusive(dbPath), /^ACQUIRED/, 'premise: no holder, probe takes the lock');

  // Another connection in this process holds an open read transaction (database SHARED lock).
  const reader = new DatabaseSync(dbPath);
  t.after(() => { try { reader.exec('ROLLBACK'); } catch {} reader.close(); });
  reader.exec('BEGIN');
  reader.prepare('SELECT count(*) AS n FROM index_meta').get();
  assert.match(await probeExclusive(dbPath), /^BUSY/, 'premise: an open read transaction blocks an exclusive lock');

  const first = createLocalSearchIndex({ dbPath, config: BASE_CONFIG, protectedPaths: [] });
  t.after(() => first.close());
  assert.equal(first.isAvailable(), true);
  assert.match(await probeExclusive(dbPath), /^BUSY/, 'first index open released the read transaction lock');

  for (let i = 0; i < 3; i++) {
    const other = createLocalSearchIndex({ dbPath, config: BASE_CONFIG, protectedPaths: [] });
    assert.equal(other.isAvailable(), true, `peer open ${i}: ${other.stats().degradedReason}`);
    assert.match(await probeExclusive(dbPath), /^BUSY/,
      `peer open ${i} released the read transaction lock`);
    other.close();
    assert.match(await probeExclusive(dbPath), /^BUSY/,
      `closing peer ${i} released the read transaction lock`);
  }
});

linuxIndexTest('A3-2.5: /api/health reports search-worker index degradation and its recovery', async t => {
  const dir = tmpDir(t, 'aav-a3-2-5-');
  const md = path.join(dir, 'md');
  fs.mkdirSync(md);
  for (let i = 0; i < 3; i++) {
    fs.writeFileSync(path.join(md, `m${i}.md`), `## user\n${NEEDLE} ${i}\n\n## assistant\nok\n`, 'utf8');
  }
  const dbPath = path.join(dir, 'idx', 'index.db');
  const config = {
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    workspaceRoots: [],
    onlySources: ['markdown'],
    indexDbPath: dbPath,
    sources: { markdown: { dirs: [md] } },
  };
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify(config), 'utf8');
  buildIndex(dbPath, config);

  const holder = startLockHolder(t, dbPath);
  await holder.locked;

  const ctx = createArchiveViewerServer({ eagerConnect: false, configPath });
  await new Promise(resolve => ctx.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => ctx.server.close(() => resolve())));
  const base = `http://127.0.0.1:${ctx.server.address().port}`;
  const getJson = async p => {
    const res = await fetch(base + p, { signal: AbortSignal.timeout(60_000) });
    const body = await res.text();
    assert.equal(res.status, 200, `${p} -> ${res.status} ${body.slice(0, 300)}`);
    return JSON.parse(body);
  };

  const during = await getJson(`/api/search?q=${NEEDLE}&source=markdown`);
  assert.equal((during.results || during.items || []).length > 0 || during.total > 0, true,
    `search must still answer by scanning: ${JSON.stringify(during).slice(0, 300)}`);
  const degraded = await getJson('/api/health');
  const w1 = degraded.localIndex?.workers;
  assert.ok(w1 && typeof w1 === 'object', `health must report localIndex.workers: ${JSON.stringify(degraded.localIndex)}`);
  assert.ok(w1.reporting >= 1, `a worker served the search: ${JSON.stringify(w1)}`);
  assert.ok(w1.degraded >= 1, `the worker index could not open and must count as degraded: ${JSON.stringify(w1)}`);
  assert.equal(degraded.localIndex.available, false, 'health must not report the index available while a worker is degraded');

  await holder.release();
  await getJson(`/api/search?q=${NEEDLE}&source=markdown`);
  const healthy = await getJson('/api/health');
  const w2 = healthy.localIndex?.workers;
  assert.equal(w2?.degraded, 0, `the worker must reopen once the lock clears: ${JSON.stringify(w2)}`);
  assert.equal(healthy.localIndex.available, true, `index must recover: ${healthy.localIndex.degradedReason}`);
});

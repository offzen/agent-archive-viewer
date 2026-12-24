// v0.3.4 A3R contract (AUD-034-04, reload slice): reloading the server must not degrade
// the search workers' derived index to full scans. A worker keeps its healthy index
// connection across a reload only while the protection inputs are unchanged, the index
// path still names the inode it opened, and a strict recomputation of the protected
// inode set succeeds and excludes it. Every other case reopens with the full open-time
// checks, so a swapped, copied or newly protected index is refused, never reused.
// Out of scope here (slice A3-2): cold-start initialization races, recovery after
// transient lock contention, and /api/health reporting worker degradation.
import test from 'node:test';
const linuxIndexTest = (name, ...args) => test(name, { skip: process.platform !== 'linux' }, ...args);
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createArchiveViewerServer } from '../lib/server.mjs';
import { createLocalSearchIndex } from '../lib/core/local-index.mjs';
import { createFileSearchWorkerPool } from '../lib/sources/file-search-worker.mjs';

const NEEDLE = 'A3RNeedleOmega';
const INDEXED_SOURCES = ['markdown', 'claude'];

function makeFixture(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const md = path.join(dir, 'md');
  const claudeRoot = path.join(dir, 'claude');
  const proj = path.join(claudeRoot, 'proj');
  fs.mkdirSync(md, { recursive: true });
  fs.mkdirSync(proj, { recursive: true });
  for (let i = 0; i < 6; i++) {
    fs.writeFileSync(path.join(md, `m${i}.md`), `---\ntitle: Doc ${i}\n---\n\n## user\n${NEEDLE} markdown ${i}\n\n## assistant\nok\n`, 'utf8');
    fs.writeFileSync(
      path.join(proj, `c${i}.jsonl`),
      `${JSON.stringify({ type: 'user', timestamp: '2026-12-01T10:00:00Z', message: { content: `${NEEDLE} claude ${i}` } })}\n`,
      'utf8',
    );
  }
  const indexDbPath = path.join(dir, 'idx', 'index.db');
  return { dir, md, claudeRoot, indexDbPath };
}

function writeConfig(fx, extraSources = {}) {
  const configPath = path.join(fx.dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    workspaceRoots: [],
    indexDbPath: fx.indexDbPath,
    sources: { markdown: { dirs: [fx.md] }, claude: { dir: fx.claudeRoot }, ...extraSources },
  }), 'utf8');
  return configPath;
}

async function listen(t, configPath) {
  const ctx = createArchiveViewerServer({ eagerConnect: false, configPath });
  await new Promise(resolve => ctx.server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise(resolve => ctx.server.close(() => resolve())));
  return { ctx, base: `http://127.0.0.1:${ctx.server.address().port}` };
}

async function getJson(base, urlPath) {
  const res = await fetch(base + urlPath, { signal: AbortSignal.timeout(30000) });
  const body = await res.text();
  assert.equal(res.status, 200, `${urlPath} -> ${res.status} ${body.slice(0, 300)}`);
  return JSON.parse(body);
}

async function reload(base) {
  const res = await fetch(`${base}/api/admin/reload`, {
    method: 'POST',
    headers: { Origin: base, 'X-Archive-Viewer-CSRF': '1' },
    signal: AbortSignal.timeout(30000),
  });
  assert.equal(res.status, 200, `reload -> ${res.status}`);
  await res.arrayBuffer();
}

function describeEngine(r) {
  return `${r.source || '?'}:${r.engine}${r.indexFallback ? `:FALLBACK(${String(r.degradedReason || '').slice(0, 80)})` : ''}`;
}

// One cross-source search plus one search per indexed source, concurrently, so that
// both pool workers serve index jobs.
async function searchAll(base) {
  const q = encodeURIComponent(NEEDLE);
  const [cross, ...single] = await Promise.all([
    getJson(base, `/api/search?q=${q}`),
    ...INDEXED_SOURCES.map(id => getJson(base, `/api/sources/${id}/sessions?q=${q}`)),
  ]);
  const crossIndexed = (cross.results || []).filter(r => INDEXED_SOURCES.includes(r.source));
  assert.equal(crossIndexed.length, INDEXED_SOURCES.length, `cross-source results: ${JSON.stringify(cross).slice(0, 300)}`);
  return [
    ...crossIndexed,
    ...single.map((body, i) => ({ ...body, source: INDEXED_SOURCES[i] })),
  ];
}

// Cold-start initialization races between workers belong to slice A3-2, so the index
// is created by a single search before any concurrent searches run.
async function warmUp(base) {
  const first = await searchOne(base, 'markdown');
  assert.ok(first.engine === 'local-fts5' && !first.indexFallback, `cold init: ${describeEngine({ ...first, source: 'markdown' })}`);
  assertAllIndexed(await searchAll(base), 'warm-up');
}

function assertAllIndexed(results, label) {
  for (const r of results) {
    assert.ok(
      r.engine === 'local-fts5' && !r.indexFallback,
      `${label}: expected local-fts5 without fallback, got ${results.map(describeEngine).join(' ')}`,
    );
  }
}

async function searchOne(base, sourceId) {
  return getJson(base, `/api/sources/${sourceId}/sessions?q=${encodeURIComponent(NEEDLE)}`);
}

function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function snapshotPoolStats(ctx) {
  assert.equal(typeof ctx.searchPoolStats, 'function', 'server context must expose searchPoolStats()');
  const stats = ctx.searchPoolStats();
  assert.ok(stats && typeof stats.workers === 'object', 'searchPoolStats() must return { workers }');
  return structuredClone(stats.workers);
}

linuxIndexTest('A3R.1: reload keeps the workers on the derived index (no full-scan fallback)', async t => {
  const fx = makeFixture(t, 'aav-a3r1-');
  const { ctx, base } = await listen(t, writeConfig(fx));

  await warmUp(base);
  let prev = typeof ctx.searchPoolStats === 'function' ? structuredClone(ctx.searchPoolStats().workers) : null;

  for (let round = 1; round <= 3; round++) {
    await reload(base);
    assertAllIndexed(await searchAll(base), `after reload ${round}`);

    // Prove the reuse path ran: each pre-existing worker that served this round rebuilt
    // its registry and reused its index instance, without creating or opening another.
    const cur = snapshotPoolStats(ctx);
    assert.ok(prev, 'searchPoolStats() must be available before the first reload');
    const served = Object.keys(cur).filter(id => prev[id] && cur[id].jobs > prev[id].jobs);
    assert.ok(served.length >= 1, `round ${round}: no pre-existing worker served a search (${JSON.stringify(cur)})`);
    for (const id of served) {
      const a = prev[id];
      const b = cur[id];
      assert.ok(b.registryBuilds > a.registryBuilds, `round ${round} worker ${id}: registry was not rebuilt (${JSON.stringify({ a, b })})`);
      assert.ok(b.indexReuses > a.indexReuses, `round ${round} worker ${id}: index instance was not reused (${JSON.stringify({ a, b })})`);
      assert.equal(b.indexCreates, a.indexCreates, `round ${round} worker ${id}: a new index instance was created`);
      assert.equal(b.indexOpens, a.indexOpens, `round ${round} worker ${id}: the index was reopened`);
    }
    prev = cur;
  }
});

// Open fds of this process (server and workers share it) that refer to (dev, ino).
// Returns null where /proc/self/fd is unavailable.
function openFdsForInode(dev, ino) {
  let names;
  try { names = fs.readdirSync('/proc/self/fd'); } catch { return null; }
  let n = 0;
  for (const name of names) {
    try {
      const st = fs.statSync(`/proc/self/fd/${name}`);
      if (st.dev === dev && st.ino === ino) n++;
    } catch {}
  }
  return n;
}

linuxIndexTest('A3R.2: reload after the index path is replaced by a copy (new inode) does not reuse the old handle', async t => {
  const fx = makeFixture(t, 'aav-a3r2-');
  const { ctx, base } = await listen(t, writeConfig(fx));
  await warmUp(base);
  const prev = snapshotPoolStats(ctx);

  // A full copy of the derived index is a valid derived index of its own, so a fresh
  // open may accept it. What must not happen is serving it through the old handle.
  const aside = `${fx.indexDbPath}.aside`;
  fs.renameSync(fx.indexDbPath, aside);
  fs.copyFileSync(aside, fx.indexDbPath);
  const old = fs.statSync(aside);

  await reload(base);
  // Workers rebuild lazily on their next job, so every live worker must serve one
  // before the old inode can be expected to have no open handles.
  await searchAll(base);

  const cur = snapshotPoolStats(ctx);
  const served = Object.keys(cur).filter(id => prev[id] && cur[id].jobs > prev[id].jobs);
  assert.ok(served.length >= 1, `no pre-existing worker served a search (${JSON.stringify(cur)})`);
  assert.deepEqual(served.sort(), Object.keys(cur).sort(), `not every live worker served after the reload (${JSON.stringify({ prev, cur })})`);
  for (const id of served) {
    assert.equal(cur[id].indexReuses, prev[id].indexReuses, `worker ${id} reused its index across an index path replacement`);
    assert.ok(cur[id].indexCreates > prev[id].indexCreates, `worker ${id} did not rebuild its index instance`);
  }
  const fds = openFdsForInode(old.dev, old.ino);
  if (fds !== null) {
    // The main-thread instance is opened lazily and this test never touches it.
    assert.equal(fds, 0, `${fds} open handle(s) still refer to the replaced index inode`);
  }
});

linuxIndexTest('A3R.3: reload after a protected path symlink is repointed at the index refuses the index', async t => {
  const fx = makeFixture(t, 'aav-a3r3-');
  const link = path.join(fx.dir, 't3link.sqlite');
  fs.symlinkSync(path.join(fx.dir, 'missing-t3.sqlite'), link);
  // The protection inputs (sources.t3.dbPath) stay byte-identical across the reload.
  const { base } = await listen(t, writeConfig(fx, { t3: { dbPath: link } }));
  const warm = await searchOne(base, 'markdown');
  assert.ok(warm.engine === 'local-fts5' && !warm.indexFallback, `warm-up: ${describeEngine(warm)}`);

  fs.unlinkSync(link);
  fs.symlinkSync(fx.indexDbPath, link);

  // Closing the worker's old connection may checkpoint its own WAL into the index file;
  // that is not a reuse, so only the refusal of the reused handle is asserted here.
  await reload(base);
  const body = await searchOne(base, 'markdown');
  assert.equal(body.indexFallback, true, `worker reused an index that is now a protected source (${describeEngine(body)})`);
});

linuxIndexTest('A3R.4: reload that makes the index a configured protected path refuses the index', async t => {
  const fx = makeFixture(t, 'aav-a3r4-');
  const configPath = writeConfig(fx);
  const { base } = await listen(t, configPath);
  const warm = await searchOne(base, 'markdown');
  assert.ok(warm.engine === 'local-fts5' && !warm.indexFallback, `warm-up: ${describeEngine(warm)}`);

  writeConfig(fx, { t3: { dbPath: fx.indexDbPath } });

  // Closing the worker's old connection may checkpoint its own WAL into the index file;
  // that is not a reuse, so only the refusal of the reused handle is asserted here.
  await reload(base);
  const body = await searchOne(base, 'markdown');
  assert.equal(body.indexFallback, true, `worker reused an index that is now a protected source (${describeEngine(body)})`);
});

linuxIndexTest('A3R.5: canReuse never opens the index and fails closed', async t => {
  const fx = makeFixture(t, 'aav-a3r5-');
  const config = { sources: {} };

  // A fresh, never-opened instance may be reused; checking does not open it.
  const fresh = createLocalSearchIndex({ dbPath: fx.indexDbPath, config, protectedPaths: [] });
  t.after(() => fresh.close());
  assert.equal(typeof fresh.canReuse, 'function', 'localIndex.canReuse() is required');
  assert.equal(typeof fresh.peekState, 'function', 'localIndex.peekState() is required');
  assert.equal(fresh.canReuse({ dbPath: fx.indexDbPath, config, protectedPaths: [] }), true);
  assert.deepEqual(fresh.peekState(), { opened: false, openAttempts: 0 });
  assert.equal(fs.existsSync(fx.indexDbPath), false, 'canReuse() created or opened the index');
  // A different path or different protection inputs are never reused.
  assert.equal(fresh.canReuse({ dbPath: `${fx.indexDbPath}.other`, config, protectedPaths: [] }), false);
  assert.equal(fresh.canReuse({ dbPath: fx.indexDbPath, config: { sources: { t3: { dbPath: path.join(fx.dir, 'x.sqlite') } } }, protectedPaths: [] }), false);

  // An instance whose open was refused is never reused.
  const foreignPath = path.join(fx.dir, 'foreign', 'index.db');
  fs.mkdirSync(path.dirname(foreignPath), { recursive: true });
  const foreign = new DatabaseSync(foreignPath);
  foreign.exec('CREATE TABLE user_data (id INTEGER PRIMARY KEY, secret TEXT); INSERT INTO user_data (secret) VALUES (\'keep\');');
  foreign.close();
  const foreignHash = sha256File(foreignPath);
  const refused = createLocalSearchIndex({ dbPath: foreignPath, config, protectedPaths: [] });
  t.after(() => refused.close());
  assert.equal(refused.stats().available, false, 'a foreign SQLite file must be refused');
  assert.ok(refused.peekState().openAttempts >= 1);
  assert.equal(refused.canReuse({ dbPath: foreignPath, config, protectedPaths: [] }), false);
  assert.equal(sha256File(foreignPath), foreignHash, 'the foreign file was modified');

  // A protected path that cannot be resolved (symlink loop -> ELOOP, also as root)
  // is "cannot decide": neither reuse nor a fresh open may proceed.
  const loopA = path.join(fx.dir, 'loop-a.sqlite');
  const loopB = path.join(fx.dir, 'loop-b.sqlite');
  fs.symlinkSync(loopB, loopA);
  fs.symlinkSync(loopA, loopB);
  const loopConfig = { sources: { t3: { dbPath: loopA } } };
  const opened = createLocalSearchIndex({ dbPath: fx.indexDbPath, config: loopConfig, protectedPaths: [] });
  t.after(() => opened.close());
  assert.equal(opened.canReuse({ dbPath: fx.indexDbPath, config: loopConfig, protectedPaths: [] }), false,
    'canReuse() must fail closed when the protected set cannot be computed');
  const st = opened.stats();
  assert.equal(st.available, false, 'opening must be refused when the protected set cannot be computed');
});

linuxIndexTest('A3R.6: a lazy worker index survives a reload without being opened', async t => {
  const fx = makeFixture(t, 'aav-a3r6-');
  const cfg = {
    disableAutoDiscovery: true,
    indexDbPath: fx.indexDbPath,
    sources: { markdown: { dirs: [fx.md] } },
  };
  const pool = createFileSearchWorkerPool({ getConfig: () => cfg, maxWorkers: 1 });
  t.after(() => pool.shutdown());
  assert.equal(typeof pool.stats, 'function', 'pool.stats() is required');

  // An unknown source builds the worker registry (and its lazy index) but runs no query.
  const miss = await pool.search('a3r-no-such-source', { q: NEEDLE }).then(() => null, err => err);
  assert.ok(miss, 'unknown source must be rejected');
  const s1 = structuredClone(pool.stats().workers);
  const ids = Object.keys(s1);
  assert.equal(ids.length, 1);
  const id = ids[0];
  assert.equal(s1[id].registryBuilds, 1);
  assert.equal(s1[id].indexCreates, 1);
  assert.equal(s1[id].indexOpens, 0, 'building the registry opened the index');

  pool.invalidate();
  await pool.search('a3r-no-such-source', { q: NEEDLE }).then(() => null, err => err);
  const s2 = structuredClone(pool.stats().workers);
  assert.deepEqual(Object.keys(s2), [id], 'the same worker must serve both jobs');
  assert.equal(s2[id].registryBuilds, 2, 'reload did not rebuild the registry');
  assert.equal(s2[id].indexReuses, 1, 'the lazy index instance was not reused');
  assert.equal(s2[id].indexCreates, 1, 'reload created another index instance');
  assert.equal(s2[id].indexOpens, 0, 'reload opened the lazy index');
  assert.equal(fs.existsSync(fx.indexDbPath), false, 'reload created the index file');

  // The first real query still runs the full open path and uses the index.
  const hit = await pool.search('markdown', { q: NEEDLE });
  assert.equal(hit.engine, 'local-fts5', `first query: ${JSON.stringify(hit).slice(0, 200)}`);
  assert.ok(!hit.indexFallback);
  assert.equal(pool.stats().workers[id].indexOpens, 1);
});

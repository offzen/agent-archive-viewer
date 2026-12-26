// v0.3.4 A3b contract (AUD-034-03b). Written by the primary model; protected path.
//   A3b.1 slot reclaim: once an inline index search is cancelled, its worker slot is usable
//         again within `cancelGraceMs` (pool option) plus a bounded restart margin, not only
//         when the synchronization ends or the hard deadline fires.
//   A3b.2 partial-commit semantics: a synchronization interrupted by cancellation leaves the
//         index consistent; the next search returns every matching document and every
//         metadata row has its full-text row.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createFileSearchWorkerPool } from '../lib/sources/file-search-worker.mjs';

const NEEDLE = 'A3bNeedleKappa';
const RESTART_MARGIN_MS = 4000;

function setup(t, docs) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-a3b-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const md = path.join(dir, 'md');
  fs.mkdirSync(md);
  const filler = 'lorem ipsum dolor sit amet '.repeat(200);
  for (let i = 0; i < docs; i++) {
    fs.writeFileSync(path.join(md, `m${i}.md`), `## user\n${NEEDLE} doc ${i}\n${filler}\n\n## assistant\nok ${i}\n`, 'utf8');
  }
  const config = {
    disableAutoDiscovery: true,
    workspaceRoots: [],
    onlySources: ['markdown'],
    indexDbPath: path.join(dir, 'idx', 'index.db'),
    sources: { markdown: { dirs: [md] } },
  };
  return { dir, config };
}

function withBarrier(t, dir) {
  const barrier = path.join(dir, 'barrier');
  fs.mkdirSync(barrier);
  const before = process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR;
  process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR = barrier;
  t.after(() => {
    try { fs.writeFileSync(path.join(barrier, 'release'), ''); } catch {}
    if (before === undefined) delete process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR;
    else process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR = before;
  });
  return barrier;
}

async function waitFor(pred, ms, label) {
  const end = Date.now() + ms;
  while (!pred()) {
    if (Date.now() > end) throw new Error(`timed out waiting for ${label}`);
    await new Promise(r => setTimeout(r, 10));
  }
}

test('A3b.1: a cancelled inline index search frees its worker slot within the cancel grace', async t => {
  const { dir, config } = setup(t, 3);
  const barrier = withBarrier(t, dir);
  // Workers copy the environment at spawn, so the barrier is armed before the pool starts.
  const pool = createFileSearchWorkerPool({
    getConfig: () => config,
    maxWorkers: 1,
    jobTimeoutMs: 60_000,
    hardTimeoutMs: 60_000,
    cancelGraceMs: 250,
  });
  t.after(() => pool.close());

  const ac = new AbortController();
  const stuck = pool.search('markdown', { q: NEEDLE }, { signal: ac.signal });
  const stuckSettled = stuck.then(() => 'resolved', err => err);
  await waitFor(() => fs.existsSync(path.join(barrier, 'entered')), 20_000, 'the inline job to start');

  ac.abort(new Error('client went away'));
  const abortedAt = Date.now();
  const outcome = await stuckSettled;
  assert.ok(outcome instanceof Error, 'the cancelled search must reject');

  // An empty query lists sessions without touching the barrier; it needs the only slot.
  const listed = await pool.search('markdown', { q: '' });
  const reclaimMs = Date.now() - abortedAt;
  assert.ok(Array.isArray(listed.items) && listed.items.length === 3, `list result: ${JSON.stringify(listed).slice(0, 200)}`);
  assert.ok(reclaimMs <= 250 + RESTART_MARGIN_MS,
    `slot reclaimed ${reclaimMs} ms after cancel; must be within cancelGraceMs + ${RESTART_MARGIN_MS} ms`);
});

test('A3b.2: an interrupted synchronization leaves a consistent index and complete results', { skip: process.platform !== 'linux' }, async t => {
  const DOCS = 600;
  const { dir, config } = setup(t, DOCS);
  const barrier = withBarrier(t, dir);
  const pool = createFileSearchWorkerPool({
    getConfig: () => config,
    maxWorkers: 1,
    jobTimeoutMs: 120_000,
    hardTimeoutMs: 120_000,
    cancelGraceMs: 20,
  });
  t.after(() => pool.close());

  // Cancel shortly after the synchronization starts, so it is cut off part-way.
  const ac = new AbortController();
  const first = pool.search('markdown', { q: NEEDLE }, { signal: ac.signal }).then(() => null, err => err);
  await waitFor(() => fs.existsSync(path.join(barrier, 'entered')), 20_000, 'the inline job to start');
  fs.writeFileSync(path.join(barrier, 'release'), '');
  await new Promise(r => setTimeout(r, 40));
  ac.abort(new Error('cancelled mid-sync'));
  await first;

  const full = await pool.search('markdown', { q: NEEDLE, limit: 500 });
  assert.equal(full.engine, 'local-fts5',
    `expected local-fts5 engine (no scan fallback): engine=${full.engine} indexFallback=${full.indexFallback} degradedReason=${full.degradedReason}`);
  assert.equal(full.total, DOCS, `every matching document must be found after the interrupted sync: total=${full.total}`);
  await pool.close();

  const leftovers = fs.readdirSync(path.dirname(config.indexDbPath))
    .filter(name => name.endsWith('.creating'));
  assert.deepEqual(leftovers, [], 'cold recovery must remove staging files');
  const db = new DatabaseSync(config.indexDbPath, { readOnly: true });
  try {
    const meta = db.prepare("SELECT count(*) AS n FROM index_meta WHERE source = 'markdown'").get().n;
    const joined = db.prepare(
      "SELECT count(*) AS n FROM index_meta m JOIN index_fts f ON f.rowid = m.fts_rowid WHERE m.source = 'markdown'",
    ).get().n;
    assert.equal(meta, DOCS, 'one metadata row per document');
    assert.equal(joined, meta, 'every metadata row must have its full-text row');
  } finally { db.close(); }
});

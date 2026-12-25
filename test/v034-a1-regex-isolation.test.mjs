// v0.3.4 A1 contract (AUD-034-01 / AUD-034-03): user regular expressions must never
// run on the HTTP event loop, and slow regex jobs must not starve ordinary searches.
// Existing regex search behavior is preserved: matching T3 and file-source regexes still
// return their hits over HTTP. Rejecting regex search therefore does not satisfy this
// contract; isolating it off the event loop does.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

import { createArchiveViewerServer } from '../lib/server.mjs';
import { createFileSearchWorkerPool } from '../lib/sources/file-search-worker.mjs';

// `.*` against a long line with no `zzqq` is quadratic in V8 (about 1.3s per 32 KiB
// line on a 2026 x86 host). It passes the v0.3.3 nested-quantifier guard.
const SLOW_PATTERN = '.*zzqq';
const SLOW_LINE = 'a'.repeat(32 * 1024);
const MAX_LOOP_STALL_MS = 250;
const HEALTH_BUDGET_MS = 1000;
const REQUEST_BUDGET_MS = 20000;
// A slow job may finish or hit its worker deadline; it must not be refused outright.
const SLOW_STATUSES = [200, 504];
const NEEDLE_PATTERN = 'A1RegexNeedle-\\d{5}';
const NEEDLE_TEXT = 'Please locate A1RegexNeedle-12345 in this archive.';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildSlowT3Db(dir, threads = 3) {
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
  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p1', 'SlowProj', dir);
  const insThread = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)');
  const insMsg = db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, 0, ?)');
  for (let i = 0; i < threads; i++) {
    const tid = `aaaaaaaa-0000-4000-8000-00000000000${i}`;
    const ts = `2026-12-01T10:0${i}:00Z`;
    insThread.run(tid, 'p1', `Slow thread ${i}`, 'codex', ts, ts, JSON.stringify({}));
    insMsg.run(`m${i}`, tid, 'user', ts, ts, JSON.stringify({ createdBy: 'user', text: SLOW_LINE }));
  }
  const needleTid = 'bbbbbbbb-0000-4000-8000-000000000001';
  insThread.run(needleTid, 'p1', 'Needle thread', 'codex', '2026-11-30T09:00:00Z', '2026-11-30T09:00:00Z', JSON.stringify({}));
  insMsg.run('mneedle', needleTid, 'user', '2026-11-30T09:00:00Z', '2026-11-30T09:00:00Z', JSON.stringify({ createdBy: 'user', text: NEEDLE_TEXT }));
  db.close();
  return dbPath;
}

function writeSlowMarkdown(dir, count) {
  fs.mkdirSync(dir, { recursive: true });
  for (let i = 0; i < count; i++) {
    fs.writeFileSync(
      path.join(dir, `slow-${i}.md`),
      `---\ntitle: Slow ${i}\n---\n\n## user\n${SLOW_LINE}\n\n## assistant\nok\n`,
      'utf8',
    );
  }
  fs.writeFileSync(
    path.join(dir, 'fast.md'),
    `---\ntitle: Fast Needle\n---\n\n## user\nA1FairnessNeedleOmega42 ${NEEDLE_TEXT}\n\n## assistant\nfound\n`,
    'utf8',
  );
}

function writeConfig(dir, cfg) {
  const configPath = path.join(dir, 'config.json');
  fs.writeFileSync(configPath, JSON.stringify({ host: '127.0.0.1', port: 0, disableAutoDiscovery: true, workspaceRoots: [], ...cfg }), 'utf8');
  return configPath;
}

async function listen(opts) {
  const ctx = createArchiveViewerServer(opts);
  await new Promise(resolve => ctx.server.listen(0, '127.0.0.1', resolve));
  return { ...ctx, base: `http://127.0.0.1:${ctx.server.address().port}` };
}

async function closeServer(ctx) {
  if (!ctx) return;
  if (typeof ctx.close === 'function') await ctx.close();
  else await new Promise(resolve => ctx.server.close(() => resolve()));
}

async function timedFetch(url) {
  const start = performance.now();
  const res = await fetch(url, { signal: AbortSignal.timeout(REQUEST_BUDGET_MS + 10000) });
  const body = await res.text();
  return { status: res.status, body, ms: performance.now() - start };
}

// Fires the slow request, probes /api/health while it is in flight, and records the
// worst event-loop stall of this process (the server runs in-process). A plain 10ms
// interval is used instead of perf_hooks.monitorEventLoopDelay, whose second
// histogram in one process was observed to record no samples.
function startStallProbe() {
  let last = performance.now();
  let maxGap = 0;
  const timer = setInterval(() => {
    const now = performance.now();
    maxGap = Math.max(maxGap, now - last);
    last = now;
  }, 10);
  return () => {
    clearInterval(timer);
    maxGap = Math.max(maxGap, performance.now() - last);
    return maxGap;
  };
}

async function measureWhileSlow(base, slowPath) {
  const stopProbe = startStallProbe();
  const slow = timedFetch(base + slowPath);
  await new Promise(resolve => setTimeout(resolve, 150));
  const health = await timedFetch(base + '/api/health');
  const slowRes = await slow;
  const maxStallMs = stopProbe();
  return { health, slowRes, maxStallMs };
}

test('A1.1: T3 regex search does not stall the HTTP event loop', async t => {
  const tmp = makeTempDir('aav-a1-t3-');
  let ctx;
  t.after(async () => {
    await closeServer(ctx);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const dbPath = buildSlowT3Db(tmp);
  ctx = await listen({ host: '127.0.0.1', port: 0, disableAutoDiscovery: true, t3Db: dbPath });

  for (const slowPath of [
    `/api/sources/t3/sessions?regex=1&q=${encodeURIComponent(SLOW_PATTERN)}`,
    `/api/search?regex=1&q=${encodeURIComponent(SLOW_PATTERN)}`,
  ]) {
    const { health, slowRes, maxStallMs } = await measureWhileSlow(ctx.base, slowPath);
    assert.equal(health.status, 200, `health status during ${slowPath}`);
    assert.ok(health.ms < HEALTH_BUDGET_MS, `health took ${health.ms.toFixed(0)}ms during ${slowPath}`);
    assert.ok(maxStallMs < MAX_LOOP_STALL_MS, `event loop stalled ${maxStallMs.toFixed(0)}ms during ${slowPath}`);
    assert.ok(slowRes.ms < REQUEST_BUDGET_MS, `regex request took ${slowRes.ms.toFixed(0)}ms`);
    assert.ok(SLOW_STATUSES.includes(slowRes.status), `unexpected status ${slowRes.status} during ${slowPath}`);
  }

  // Behavior preservation: a matching T3 regex still returns its hit on both endpoints.
  const direct = await timedFetch(`${ctx.base}/api/sources/t3/sessions?regex=1&q=${encodeURIComponent(NEEDLE_PATTERN)}`);
  assert.equal(direct.status, 200, direct.body);
  const directJson = JSON.parse(direct.body);
  assert.equal(directJson.engine, 'regex');
  assert.deepEqual(directJson.items.map(it => it.id), ['bbbbbbbb-0000-4000-8000-000000000001']);
  const cross = await timedFetch(`${ctx.base}/api/search?regex=1&q=${encodeURIComponent(NEEDLE_PATTERN)}`);
  assert.equal(cross.status, 200, cross.body);
  const t3Result = JSON.parse(cross.body).results.find(r => r.source === 't3' || r.id === 't3' || r.sourceId === 't3');
  assert.ok(t3Result, `no t3 result in ${cross.body.slice(0, 400)}`);
  assert.ok(JSON.stringify(t3Result).includes('bbbbbbbb-0000-4000-8000-000000000001'), 'cross-source regex lost the T3 hit');
});

test('A1.2: without a worker pool, file-source regex search still stays off the event loop', async t => {
  const tmp = makeTempDir('aav-a1-nopool-');
  let ctx;
  t.after(async () => {
    await closeServer(ctx);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const mdDir = path.join(tmp, 'md');
  writeSlowMarkdown(mdDir, 2);
  // An injected localIndex (null) means the server does not own an index and builds no pool.
  ctx = await listen({
    configPath: writeConfig(tmp, { sources: { markdown: { dirs: [mdDir] } } }),
    localIndex: null,
  });

  const { health, slowRes, maxStallMs } = await measureWhileSlow(
    ctx.base,
    `/api/sources/markdown/sessions?regex=1&q=${encodeURIComponent(SLOW_PATTERN)}`,
  );
  assert.ok(SLOW_STATUSES.includes(slowRes.status), `unexpected status ${slowRes.status}`);
  assert.equal(health.status, 200);
  assert.ok(health.ms < HEALTH_BUDGET_MS, `health took ${health.ms.toFixed(0)}ms`);
  assert.ok(maxStallMs < MAX_LOOP_STALL_MS, `event loop stalled ${maxStallMs.toFixed(0)}ms`);
  assert.ok(slowRes.ms < REQUEST_BUDGET_MS, `regex request took ${slowRes.ms.toFixed(0)}ms`);

  // Behavior preservation: a matching file-source regex still returns its hit.
  const hit = await timedFetch(`${ctx.base}/api/sources/markdown/sessions?regex=1&q=${encodeURIComponent(NEEDLE_PATTERN)}`);
  assert.equal(hit.status, 200, hit.body);
  const hitJson = JSON.parse(hit.body);
  assert.equal(hitJson.items.length, 1);
  assert.equal(hitJson.items[0].title, 'Fast Needle');
});

test('A1.3: concurrent slow regex jobs leave capacity for an ordinary search', async t => {
  const tmp = makeTempDir('aav-a1-fair-');
  let ctx;
  t.after(async () => {
    await closeServer(ctx);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });
  const mdDir = path.join(tmp, 'md');
  writeSlowMarkdown(mdDir, 2);
  ctx = await listen({
    configPath: writeConfig(tmp, {
      indexDbPath: path.join(tmp, 'index.sqlite'),
      sources: { markdown: { dirs: [mdDir] } },
    }),
  });

  // Warm the catalog and derived index so the ordinary search measures queueing only.
  const warm = await timedFetch(`${ctx.base}/api/sources/markdown/sessions?q=A1FairnessNeedleOmega42`);
  assert.equal(warm.status, 200);

  const slowPath = `/api/sources/markdown/sessions?regex=1&q=${encodeURIComponent(SLOW_PATTERN)}`;
  const slowA = timedFetch(ctx.base + slowPath);
  const slowB = timedFetch(ctx.base + slowPath);
  await new Promise(resolve => setTimeout(resolve, 200));

  const fast = await timedFetch(`${ctx.base}/api/sources/markdown/sessions?q=A1FairnessNeedleOmega42`);
  const [a, b] = await Promise.all([slowA, slowB]);

  assert.equal(fast.status, 200);
  assert.match(fast.body, /Fast Needle/);
  assert.ok(fast.ms < 1500, `ordinary search waited ${fast.ms.toFixed(0)}ms behind regex jobs`);
  for (const r of [a, b]) {
    assert.ok(r.ms < REQUEST_BUDGET_MS, `regex request took ${r.ms.toFixed(0)}ms`);
    assert.ok(SLOW_STATUSES.includes(r.status), `unexpected status ${r.status}`);
  }
});

test('A1.4: saturating the regex queue does not fail ordinary searches with 503 FILE_SEARCH_OVERLOADED', async t => {
  const tmp = makeTempDir('aav-a1-qiso-');
  const mdDir = path.join(tmp, 'md');
  writeSlowMarkdown(mdDir, 2);
  const config = {
    onlySources: ['markdown'],
    indexDbPath: path.join(tmp, 'index.sqlite'),
    sources: { markdown: { dirs: [mdDir] } },
  };
  const pool = createFileSearchWorkerPool({ getConfig: () => config, maxWorkers: 2, regexTimeoutMs: 2500 });
  const flood = [];
  t.after(async () => {
    await pool.close();
    await Promise.allSettled(flood);
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  // Warm the catalog and derived index so the ordinary search checks admission/queueing only.
  const warm = await pool.search('markdown', { q: 'A1FairnessNeedleOmega42' });
  assert.match(JSON.stringify(warm.items), /Fast Needle/);

  // Submit 70 slow regex jobs and the ordinary search in the same synchronous burst:
  // with maxWorkers=2 (1 active regex worker) and MAX_REGEX_QUEUE=16, 53 regex jobs must
  // reject immediately with 503 FILE_SEARCH_OVERLOADED while the ordinary search is admitted.
  for (let i = 0; i < 70; i++) {
    flood.push(pool.search('markdown', { q: SLOW_PATTERN, regex: true }).then(
      () => ({ ok: true }),
      err => ({ ok: false, code: err?.code, statusCode: err?.statusCode }),
    ));
  }
  const start = performance.now();
  const ordinaryPromise = pool.search('markdown', { q: 'A1FairnessNeedleOmega42' });

  // Ordinary search must still be admitted and succeed (never 503 FILE_SEARCH_OVERLOADED).
  const ordinary = await ordinaryPromise;
  const ordinaryMs = performance.now() - start;
  assert.match(JSON.stringify(ordinary.items), /Fast Needle/);
  assert.ok(ordinaryMs < 1500, `ordinary search waited ${ordinaryMs.toFixed(0)}ms behind flooded regex queue`);

  await pool.close();
  const settled = await Promise.all(flood);
  const overloaded = settled.filter(r => r.code === 'FILE_SEARCH_OVERLOADED' && r.statusCode === 503);
  assert.equal(overloaded.length, 53, 'regex flood must allow 1 active + 16 queued regex jobs and reject 53 with FILE_SEARCH_OVERLOADED');
});

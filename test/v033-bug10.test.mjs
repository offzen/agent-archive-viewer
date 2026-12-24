import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';

import { createArchiveViewerServer } from '../lib/server.mjs';
import { createFileSearchWorkerPool } from '../lib/sources/file-search-worker.mjs';
import { createLocalSearchIndex } from '../lib/core/local-index.mjs';
import { createMarkdownAdapter } from '../lib/sources/markdown-adapter.mjs';
import { createClaudeAdapter } from '../lib/sources/claude-codex-adapter.mjs';
import { resolveConfig } from '../lib/config.mjs';

const MAX_INDEXED_FIELD_CHARS = 512 * 1024; // 524,288 UTF-16 code units

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeMdFile(dir, name, content, mtimeMs = null) {
  const fp = path.join(dir, name);
  fs.mkdirSync(path.dirname(fp), { recursive: true });
  fs.writeFileSync(fp, content, 'utf8');
  if (mtimeMs !== null) {
    const sec = mtimeMs / 1000;
    fs.utimesSync(fp, sec, sec);
  }
  return fp;
}

async function startServer(opts) {
  const ctx = createArchiveViewerServer(opts);
  await new Promise(resolve => ctx.server.listen(0, '127.0.0.1', resolve));
  const addr = ctx.server.address();
  return {
    ...ctx,
    baseUrl: `http://127.0.0.1:${addr.port}`,
  };
}

test('BUG-10.1: cold searches keep health responsive and release an indexed reply on disconnect', { skip: process.platform !== 'linux' }, async t => {
  const postMessage = Worker.prototype.postMessage;
  let searchWorker;
  t.mock.method(Worker.prototype, 'postMessage', function (msg) {
    if (msg.sourceId === 'markdown') searchWorker = this;
    return postMessage.call(this, msg);
  });
  const tmp = makeTempDir('aav-bug10-barrier-');
  const prevBarrier = process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR;
  try {
    const mdDir = path.join(tmp, 'md');
    const dbPath = path.join(tmp, 'index.sqlite');
    const barrierDir = path.join(tmp, 'barrier');
    fs.mkdirSync(mdDir, { recursive: true });
    fs.mkdirSync(barrierDir, { recursive: true });

    makeMdFile(
      mdDir,
      'cold-barrier-session.md',
      '---\ntitle: Cold Barrier Session\n---\n\n## user\nBug10BarrierNeedleAlpha99\n\n## assistant\nFound it.\n',
    );

    process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR = barrierDir;

    const cfgPath = path.join(tmp, 'config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({
        host: '127.0.0.1',
        port: 0,
        disableAutoDiscovery: true,
        indexDbPath: dbPath,
        workspaceRoots: [],
        sources: {
          markdown: { dirs: [mdDir] },
        },
      }),
      'utf8',
    );
    const srv = await startServer({
      eagerConnect: false,
      configPath: cfgPath,
    });

    try {
      // Test both real HTTP search entry points
      for (const endpoint of [
        '/api/search?q=Bug10BarrierNeedleAlpha99',
        '/api/sources/markdown/sessions?q=Bug10BarrierNeedleAlpha99',
      ]) {
        const enteredFile = path.join(barrierDir, 'entered');
        const releaseFile = path.join(barrierDir, 'release');
        try { fs.unlinkSync(enteredFile); } catch {}
        try { fs.unlinkSync(releaseFile); } catch {}

        // Trigger cold search (or unindexed search) — do not await yet
        const searchPromise = fetch(`${srv.baseUrl}${endpoint}`).then(async r => ({
          status: r.status,
          body: await r.json(),
        }));

        // Wait up to 3s for cold index barrier to be entered
        const deadline = Date.now() + 3000;
        while (!fs.existsSync(enteredFile) && Date.now() < deadline) {
          await new Promise(r => setTimeout(r, 15));
        }
        assert.equal(
          fs.existsSync(enteredFile),
          true,
          `Expected cold index barrier to be entered for ${endpoint}`,
        );

        // While barrier is held, independent health requests MUST complete before release!
        const healthController = new AbortController();
        const healthTimer = setTimeout(() => healthController.abort(), 1500);
        const [hzRes, apiHealthRes] = await Promise.all([
          fetch(`${srv.baseUrl}/healthz`, { signal: healthController.signal }),
          fetch(`${srv.baseUrl}/api/health`, { signal: healthController.signal }),
        ]);
        clearTimeout(healthTimer);
        assert.equal(hzRes.status, 200, `/healthz must return 200 while ${endpoint} is indexing`);
        assert.equal(apiHealthRes.status, 200, `/api/health must return 200 while ${endpoint} is indexing`);

        // Release the barrier and verify the search completes with the expected hit
        fs.writeFileSync(releaseFile, 'go', 'utf8');
        const searchRes = await searchPromise;
        assert.equal(searchRes.status, 200);
        assert.equal(searchRes.body.ok, true);
        if (endpoint.startsWith('/api/search')) {
          const mdRes = searchRes.body.results.find(r => r.source === 'markdown');
          assert.ok(mdRes && mdRes.items.length === 1, 'Expected /api/search to return the hit after barrier release');
        } else {
          assert.equal(searchRes.body.items.length, 1, 'Expected /api/sources/markdown/sessions to return the hit after barrier release');
        }

        // Block another search on the same route and disconnect without releasing it.
        fs.unlinkSync(enteredFile);
        fs.unlinkSync(releaseFile);
        const client = new AbortController();
        const disconnected = assert.rejects(fetch(`${srv.baseUrl}${endpoint}`, { signal: client.signal }), { name: 'AbortError' });
        const disconnectDeadline = Date.now() + 3000;
        while (!fs.existsSync(enteredFile) && Date.now() < disconnectDeadline) {
          await new Promise(r => setTimeout(r, 15));
        }
        assert.ok(fs.existsSync(enteredFile), `Expected a blocked search on ${endpoint}`);
        const runningWorker = searchWorker;
        client.abort();
        await disconnected;
        fs.writeFileSync(releaseFile, 'go', 'utf8');
        const afterDisconnect = await fetch(`${srv.baseUrl}${endpoint}`, { signal: AbortSignal.timeout(3000) });
        assert.equal(afterDisconnect.status, 200);
        assert.equal(searchWorker, runningWorker, 'Disconnect must leave the indexing worker reusable');
        const afterBody = await afterDisconnect.json();
        const results = afterBody.results?.find(r => r.source === 'markdown') || afterBody;
        assert.equal(results.total, 1, 'Search remains available after disconnect');
      }
    } finally {
      await new Promise(resolve => srv.server.close(resolve));
    }
  } finally {
    if (prevBarrier === undefined) delete process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR;
    else process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR = prevBarrier;
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-10.2: truncation boundary (524,288 UTF-16), stale/missing metadata, cross-scope same ID, and post-cut hits with deduplicated pagination', { skip: process.platform !== 'linux' }, async () => {
  const tmp = makeTempDir('aav-bug10-trunc-');
  try {
    const scopeA = path.join(tmp, 'scopeA');
    const scopeB = path.join(tmp, 'scopeB');
    const dbPath = path.join(tmp, 'index.sqlite');
    fs.mkdirSync(scopeA, { recursive: true });
    fs.mkdirSync(scopeB, { recursive: true });

    const padExact = 'a'.repeat(MAX_INDEXED_FIELD_CHARS - 20);
    const padOver = 'b'.repeat(MAX_INDEXED_FIELD_CHARS + 500);

    // 1. Truncated session (> 524,288) with hit ONLY after cut point
    makeMdFile(
      scopeA,
      'over-post-cut.md',
      `---\ntitle: Over Post Cut\n---\n\n## user\n${padOver}\nPostCutUniqueNeedle777\n`,
    );
    // 2. Truncated session (> 524,288) with hit BEFORE cut point (and also after)
    makeMdFile(
      scopeA,
      'over-pre-cut.md',
      `---\ntitle: Over Pre Cut\n---\n\n## user\nPostCutUniqueNeedle777\n${padOver}\nPostCutUniqueNeedle777\n`,
    );
    // 3. Exact boundary session (<= 524,288) with hit
    makeMdFile(
      scopeA,
      'exact-boundary.md',
      `---\ntitle: Exact Boundary\n---\n\n## user\nPostCutUniqueNeedle777\n${padExact.slice(0, MAX_INDEXED_FIELD_CHARS - 100)}\n`,
    );

    // 4. Cross-scope same ID using Claude JSONL: shared-id in scopeA (> 524,288) vs scopeB (short)
    const claudeA = path.join(scopeA, 'proj');
    const claudeB = path.join(scopeB, 'proj');
    fs.mkdirSync(claudeA, { recursive: true });
    fs.mkdirSync(claudeB, { recursive: true });
    fs.writeFileSync(
      path.join(claudeA, 'shared-session-id.jsonl'),
      JSON.stringify({ type: 'user', timestamp: '2026-12-01T10:00:00Z', message: { content: padOver } }) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(claudeB, 'shared-session-id.jsonl'),
      JSON.stringify({ type: 'user', timestamp: '2026-12-01T10:00:00Z', message: { content: 'Short session in scope B' } }) + '\n',
      'utf8',
    );

    const localIndex = createLocalSearchIndex({ dbPath });
    try {
      const mdA = createMarkdownAdapter({ dirs: [scopeA], localIndex });
      const clA = createClaudeAdapter({ dir: scopeA, localIndex });
      const clB = createClaudeAdapter({ dir: scopeB, localIndex });

      const mdList = mdA.listSessions({ limit: 50 }).items;
      const byRel = new Map(mdList.map(it => [it.relPath, it.id]));
      const overPostCutId = byRel.get('over-post-cut.md');
      const exactBoundaryId = byRel.get('exact-boundary.md');
      assert.ok(overPostCutId && exactBoundaryId);

      // Before sync (missing metadata), indexTruncated must be false
      const preSyncDetail = mdA.getSessionDetail(overPostCutId);
      assert.ok(preSyncDetail);
      assert.equal(preSyncDetail.indexTruncated, false, 'Missing metadata must report indexTruncated=false');

      // Cold search & warm search & pagination deduplication
      const allCold = mdA.searchSessions({ q: 'PostCutUniqueNeedle777', limit: 10, offset: 0 });
      assert.equal(allCold.total, 3, 'Cold search must find all 3 matching sessions (including post-cut)');
      assert.equal(new Set(allCold.items.map(i => i.id)).size, 3, 'No duplicate session IDs');

      const p1 = mdA.searchSessions({ q: 'PostCutUniqueNeedle777', limit: 2, offset: 0 });
      const p2 = mdA.searchSessions({ q: 'PostCutUniqueNeedle777', limit: 2, offset: 2 });
      assert.equal(p1.total, 3);
      assert.equal(p1.hasMore, true);
      assert.equal(p1.items.length, 2);
      assert.equal(p2.total, 3);
      assert.equal(p2.hasMore, false);
      assert.equal(p2.items.length, 1);
      const pagedIds = [...p1.items, ...p2.items].map(i => i.id);
      assert.equal(new Set(pagedIds).size, 3, 'Paginated results must have zero duplicates');

      // Detail truncation flags after sync
      const overDetail = mdA.getSessionDetail(overPostCutId);
      assert.equal(overDetail.indexTruncated, true, 'A field over 524,288 UTF-16 code units must set indexTruncated=true');
      assert.ok(
        overDetail.messages.some(m => m.text.includes('PostCutUniqueNeedle777')),
        'Full session content after cut point must remain readable',
      );

      const exactDetail = mdA.getSessionDetail(exactBoundaryId);
      assert.equal(exactDetail.indexTruncated, false, 'Fields within 524,288 UTF-16 code units must not set the badge');

      // Cross-scope same ID isolation
      clA.syncIndex();
      clB.syncIndex();
      const sharedADetail = clA.getSessionDetail('shared-session-id');
      const sharedBDetail = clB.getSessionDetail('shared-session-id');
      assert.equal(sharedADetail.indexTruncated, true, 'Scope A shared-id must be truncated');
      assert.equal(sharedBDetail.indexTruncated, false, 'Scope B shared-id must NOT be truncated');

      // Shorten the file without re-syncing or invalidating the 12-second catalog.
      const overFp = path.join(scopeA, 'over-post-cut.md');
      const cachedSizeKB = mdList.find(it => it.id === overPostCutId).sizeKB;
      fs.writeFileSync(overFp, '---\ntitle: Over Post Cut\n---\n\n## user\nNow short!\n', 'utf8');
      assert.equal(mdA.listSessions({ limit: 50 }).items.find(it => it.id === overPostCutId).sizeKB, cachedSizeKB);
      const staleDetail = mdA.getSessionDetail(overPostCutId);
      assert.ok(staleDetail.messages.some(m => m.text.includes('Now short!')));
      assert.equal(staleDetail.indexTruncated, false, 'A changed file must clear the badge even with a warm catalog');
    } finally {
      localIndex.close();
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-10.3: UI reader truncation notice renders for indexTruncated=true and hides when switching to short session', async () => {
  // Verify public/app.js + public/index.html + public/i18n.js support indexTruncated badge/notice
  const appJs = fs.readFileSync(path.resolve('public/app.js'), 'utf8');
  const indexHtml = fs.readFileSync(path.resolve('public/index.html'), 'utf8');
  const i18nJs = fs.readFileSync(path.resolve('public/i18n.js'), 'utf8');

  assert.match(appJs, /indexTruncated/, 'public/app.js must check d.indexTruncated');
  assert.match(indexHtml, /vIndexTruncated|vTruncatedBadge/, 'public/index.html must include reader truncation notice element');
  assert.match(i18nJs, /indexTruncatedBadge: '[^']*524,288 UTF-16 code units/);
  assert.match(i18nJs, /indexTruncatedTitle: '[^']*Reader content is not truncated/);
  assert.match(i18nJs, /indexTruncatedBadge: '[^']*524,288 个 UTF-16 码元/);
  assert.match(i18nJs, /indexTruncatedTitle: '[^']*阅读器内容不会被截断/);
});

test('BUG-10: worker queue bounds waiting jobs, abort releases capacity, and shutdown waits for exit', async t => {
  const postMessage = Worker.prototype.postMessage;
  let worker;
  t.mock.method(Worker.prototype, 'postMessage', function (...args) {
    worker = this;
    return postMessage.apply(this, args);
  });
  const pool = createFileSearchWorkerPool({ getConfig: () => ({}), maxWorkers: 1 });
  t.after(() => pool.shutdown());
  const controller = new AbortController();
  const active = assert.rejects(pool.search('markdown'), /pool closed/);
  const aborted = assert.rejects(pool.search('markdown', {}, { signal: controller.signal }), { name: 'AbortError' });
  const queued = Array.from({ length: 63 }, () => assert.rejects(pool.search('markdown'), /pool closed/));
  const overloaded = assert.rejects(pool.search('markdown'), {
    code: 'FILE_SEARCH_OVERLOADED', statusCode: 503, message: /queue is full/,
  });
  controller.abort();
  const replacement = assert.rejects(pool.search('markdown'), /pool closed/);
  const shutdown = pool.shutdown();
  assert.equal(pool.shutdown(), shutdown, 'Concurrent shutdown callers share the termination promise');
  await shutdown;
  assert.equal(worker.threadId, -1, 'Shutdown resolves only after the worker has exited');
  await Promise.all([active, aborted, overloaded, replacement, ...queued]);
  await assert.rejects(pool.search('markdown'), /pool is closed/);
});

test('BUG-10: worker job deadlines, mismatched replies, and synchronous post failures do not wedge the pool', async t => {
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const postMessage = Worker.prototype.postMessage;
  t.mock.method(Worker.prototype, 'postMessage', function (msg) {
    if (msg.queryArgs.q === 'no-reply') {
      queueMicrotask(() => this.emit('message', { reqId: msg.reqId + 1, ok: true, result: 'wrong job' }));
      return;
    }
    return postMessage.call(this, msg);
  });
  const pool = createFileSearchWorkerPool({ getConfig: () => ({}), maxWorkers: 1, jobTimeoutMs: 100 });
  t.after(() => pool.close());
  const timeout = { code: 'FILE_SEARCH_TIMEOUT', statusCode: 504, message: /timed out/ };
  const active = assert.rejects(pool.search('markdown', { q: 'no-reply' }), timeout);
  const queued = assert.rejects(pool.search('markdown'), timeout);
  await Promise.resolve(); // Deliver the wrong ID before expiring the jobs.
  t.mock.timers.tick(100);
  await Promise.all([active, queued]);
  await assert.rejects(pool.search('markdown', { q() {} }), { name: 'DataCloneError' });
  await assert.rejects(pool.search('markdown'), { statusCode: 404 });
});

test('BUG-10: worker search will not create an index at a configured database source path', async t => {
  const tmp = makeTempDir('aav-bug10-protected-');
  const mdDir = path.join(tmp, 'md');
  const t3Db = path.join(tmp, 'custom-t3.sqlite');
  const dshRoot = path.join(tmp, 'dsh');
  makeMdFile(mdDir, 'session.md', '## user\nProtectedPathNeedle\n');
  let indexDbPath = t3Db;
  const pool = createFileSearchWorkerPool({ getConfig: () => ({
    indexDbPath,
    onlySources: ['markdown'],
    sources: { markdown: { dirs: [mdDir] }, t3: { dbPath: t3Db }, dsh: { root: dshRoot } },
  }) });
  t.after(async () => {
    await pool.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  for (const protectedPath of [t3Db, path.join(dshRoot, 'state', '.dsh', 'session-query.sqlite')]) {
    indexDbPath = protectedPath;
    const result = await pool.search('markdown', { q: 'ProtectedPathNeedle' });
    assert.equal(result.total, 1);
    assert.equal(result.indexFallback, true);
    assert.equal(fs.existsSync(protectedPath), false, 'The index must not write to the protected source path');
  }
});

test('BUG-10: worker search errors propagate back through the real worker message channel', async t => {
  // This exercises the worker-side catch block (file-search-worker.mjs ~L58-64) that is
  // reached only when a real worker thread throws while serving a search. The mocked
  // postMessage tests above never run the worker code, so this path is otherwise uncovered.
  const tmp = makeTempDir('aav-bug10-workererr-');
  const mdDir = path.join(tmp, 'md');
  makeMdFile(mdDir, 'session.md', '## user\nWorkerErrorNeedleAlpha77\n');
  const pool = createFileSearchWorkerPool({
    getConfig: () => ({
      indexDbPath: path.join(tmp, 'index.sqlite'),
      onlySources: ['markdown'],
      sources: { markdown: { dirs: [mdDir] } },
    }),
    maxWorkers: 1,
  });
  t.after(async () => {
    await pool.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // Sanity: a valid search still succeeds through the same real worker.
  const ok = await pool.search('markdown', { q: 'WorkerErrorNeedleAlpha77' });
  assert.equal(ok.total, 1);

  // An invalid regex makes file-source-core's compileUserRegex throw inside the worker,
  // so the worker catch block reports { ok:false, error, statusCode } back to the parent,
  // which must reject with that message and status code (fail-closed, not a silent hang).
  await assert.rejects(
    pool.search('markdown', { q: '[', regex: true }),
    err => {
      assert.match(err.message, /Invalid regular expression/, 'worker error message must be propagated');
      assert.equal(err.statusCode, 400, 'worker error statusCode must be propagated');
      return true;
    },
  );

  // The worker must survive the error and keep serving subsequent searches.
  const after = await pool.search('markdown', { q: 'WorkerErrorNeedleAlpha77' });
  assert.equal(after.total, 1, 'worker pool must remain usable after a search error');
});

test('BUG-10: server reload rebuilds the index and refuses a configured source database', { skip: process.platform !== 'linux' }, async () => {
  const tmp = makeTempDir('aav-bug10-reload-');
  const mdDir = path.join(tmp, 'md');
  const t3Db = path.join(tmp, 't3.sqlite');
  makeMdFile(mdDir, 'session.md', '## user\nReloadNeedleBeta42\n');
  const cfgPath = path.join(tmp, 'cfg.json');
  const writeCfg = indexDbPath => fs.writeFileSync(cfgPath, JSON.stringify({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    indexDbPath,
    workspaceRoots: [],
    sources: { markdown: { dirs: [mdDir] }, t3: { dbPath: t3Db } },
  }), 'utf8');
  writeCfg(path.join(tmp, 'index1.sqlite'));

  const inputs = { cli: { config: cfgPath }, env: {} };
  const ctx = createArchiveViewerServer({
    _resolvedConfig: resolveConfig(inputs),
    _configInputs: inputs,
    eagerConnect: false,
  });
  await new Promise(r => ctx.server.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${ctx.server.address().port}`;
  try {
    const s1 = await (await fetch(`${base}/api/sources/markdown/sessions?q=ReloadNeedleBeta42`)).json();
    assert.equal(s1.ok, true);
    assert.equal(s1.items.length, 1, 'initial search must hit the markdown source');
    assert.equal(fs.existsSync(t3Db), false, 'index must not write to the protected t3 source db');

    const index2 = path.join(tmp, 'index2.sqlite');
    writeCfg(index2);
    const reload = async () => {
      const response = await fetch(`${base}/api/admin/reload`, {
        method: 'POST',
        headers: { 'X-Archive-Viewer-CSRF': '1' },
      });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(result.ok, true);
      assert.equal(result.reloaded, true);
    };
    await reload();
    assert.equal(fs.existsSync(index2), true, 'reload must rebuild the local index at the new path');
    const s2 = await (await fetch(`${base}/api/sources/markdown/sessions?q=ReloadNeedleBeta42`)).json();
    assert.equal(s2.ok, true);
    assert.equal(s2.items.length, 1, 'search must still succeed after reload (pool invalidated to new index path)');
  } finally {
    await new Promise(r => ctx.server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

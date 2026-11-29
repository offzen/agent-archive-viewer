import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLocalSearchIndex, probeSqliteFts5 } from '../lib/core/local-index.mjs';
import { createClaudeAdapter, createCodexAdapter } from '../lib/sources/claude-codex-adapter.mjs';
import { createMarkdownAdapter } from '../lib/sources/markdown-adapter.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_BIN = path.join(ROOT, 'bin', 'archive-viewer.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('P0-1: probeSqliteFts5 reports runtime support and degraded localIndex falls back to direct file scan', () => {
  const probe = probeSqliteFts5();
  assert.equal(probe.ok, true);
  assert.equal(probe.sqlite, true);
  assert.equal(probe.fts5, true);
  assert.equal(probe.error, null);

  const tmp = makeTempDir('aav-p01-fallback-');
  const mdDir = path.join(tmp, 'notes');
  const dirAsDb = path.join(tmp, 'unwritable-dir');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.mkdirSync(dirAsDb, { recursive: true });
  fs.writeFileSync(
    path.join(mdDir, 'incident.md'),
    '# Fallback Verification\n\nThis note contains uniqueTokenFallback991 for direct scan testing.\n',
    'utf8',
  );

  // Passing an existing directory as dbPath forces DatabaseSync init failure (same unavailable path as missing FTS5)
  const brokenIdx = createLocalSearchIndex({ dbPath: dirAsDb });
  try {
    assert.equal(brokenIdx.isAvailable(), false);
    const st = brokenIdx.stats();
    assert.equal(st.ok, false);
    assert.equal(st.available, false);
    assert.ok(typeof st.degradedReason === 'string' && st.degradedReason.length > 0);
    assert.equal(brokenIdx.searchSource('markdown', { q: 'uniqueTokenFallback991' }), null);

    const md = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex: brokenIdx });
    const res = md.searchSessions({ q: 'uniqueTokenFallback991' });
    assert.equal(res.engine, 'scan', 'Must genuinely fall back to direct file scan instead of returning silent 0 hits');
    assert.equal(res.items.length, 1);
    assert.match(res.items[0].snippet, /uniqueTokenFallback991/);
  } finally {
    brokenIdx.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-1: simulated missing-FTS5 localIndex object triggers file-source-core scan fallback', () => {
  const tmp = makeTempDir('aav-p01-mockfts-');
  const claudeDir = path.join(tmp, 'claude', 'proj-a');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'sess1.jsonl'),
    [
      JSON.stringify({
        type: 'user',
        sessionId: 'sess-fts-fallback',
        cwd: '/work/demo',
        timestamp: '2026-11-28T10:00:00.000Z',
        message: { role: 'user', content: 'Investigate alphaBravoFallback42 latency' },
      }),
      JSON.stringify({
        type: 'assistant',
        sessionId: 'sess-fts-fallback',
        timestamp: '2026-11-28T10:01:00.000Z',
        message: { role: 'assistant', content: 'Found root cause in pool timeout.' },
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const mockNoFts = {
    isAvailable: () => false,
    syncSource: () => ({ available: false, reason: 'no such module: fts5', synced: 0, skipped: 0, total: 0 }),
    searchSource: () => null,
    stats: () => ({
      ok: false,
      available: false,
      fts5Supported: false,
      indexedDocs: 0,
      lastSyncAt: null,
      degradedReason: 'no such module: fts5',
      sources: {},
    }),
    close() {},
  };

  try {
    const claude = createClaudeAdapter({ dir: path.join(tmp, 'claude'), ttlMs: 0, localIndex: mockNoFts });
    const res = claude.searchSessions({ q: 'alphaBravoFallback42' });
    assert.equal(res.engine, 'scan');
    assert.equal(res.items.length, 1);
    assert.equal(res.items[0].id, 'sess-fts-fallback');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-2: CLI search supports --json (with hits & 0 hits) and reports 0-hit notice on stderr in text mode', () => {
  const tmp = makeTempDir('aav-p02-cli-');
  const mdDir = path.join(tmp, 'docs');
  const idxDb = path.join(tmp, 'idx.sqlite');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.writeFileSync(path.join(mdDir, 'sample.md'), '# Sample\n\nNeedleToken7788 in body.\n', 'utf8');

  try {
    // 1. --json with hits
    const hitRaw = execFileSync(
      process.execPath,
      [CLI_BIN, 'search', 'NeedleToken7788', '--md-dir', mdDir, '--index-db', idxDb, '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    const hitJson = JSON.parse(hitRaw);
    assert.equal(hitJson.ok, true);
    assert.equal(hitJson.query, 'NeedleToken7788');
    assert.equal(hitJson.totalHits, 1);
    assert.equal(hitJson.hasErrors, false);
    assert.equal(hitJson.results.length, 1);
    assert.equal(hitJson.results[0].source, 'markdown');
    assert.equal(hitJson.results[0].count, 1);

    // 2. --json with 0 hits
    const zeroRaw = execFileSync(
      process.execPath,
      [CLI_BIN, 'search', 'NoSuchTokenAnywhere999', '--md-dir', mdDir, '--index-db', idxDb, '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    const zeroJson = JSON.parse(zeroRaw);
    assert.equal(zeroJson.ok, true);
    assert.equal(zeroJson.query, 'NoSuchTokenAnywhere999');
    assert.equal(zeroJson.totalHits, 0);
    assert.equal(zeroJson.hasErrors, false);

    // 3. Text mode with 0 hits: clean stdout, helpful stderr notice, exit 0
    const textZero = spawnSync(
      process.execPath,
      [CLI_BIN, 'search', 'NoSuchTokenAnywhere999', '--md-dir', mdDir, '--index-db', idxDb, '--no-auto-discover'],
      { encoding: 'utf8' },
    );
    assert.equal(textZero.status, 0);
    assert.equal(textZero.stdout.trim(), '');
    assert.match(textZero.stderr, /No matches for "NoSuchTokenAnywhere999"/);

    // 4. doctor explicitly reports sqliteFts5 and localIndex probe fields
    const docRaw = execFileSync(
      process.execPath,
      [CLI_BIN, 'doctor', '--md-dir', mdDir, '--index-db', idxDb, '--no-auto-discover'],
      { encoding: 'utf8' },
    );
    const docJson = JSON.parse(docRaw);
    assert.equal(docJson.sqliteFts5.ok, true);
    assert.equal(docJson.sqliteFts5.fts5, true);
    assert.equal(docJson.localIndex.enabled, true);
    assert.equal(docJson.localIndex.available, true);
    assert.equal(docJson.localIndex.fts5Supported, true);
    assert.equal(docJson.localIndex.degradedReason, null);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('P0-3: malformed/schema-mismatched JSONL files are skipped with diagnostics in health() and /api/health', async () => {
  const tmp = makeTempDir('aav-p03-diag-');
  const claudeDir = path.join(tmp, 'claude', 'proj');
  const codexDir = path.join(tmp, 'codex', '2026');
  const idxDb = path.join(tmp, 'idx.sqlite');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });

  // Valid Claude session + malformed Claude JSONL
  fs.writeFileSync(
    path.join(claudeDir, 'good.jsonl'),
    JSON.stringify({
      type: 'user',
      sessionId: 'claude-good-1',
      cwd: '/work/app',
      timestamp: '2026-11-29T08:00:00.000Z',
      message: { role: 'user', content: 'Hello Claude valid message' },
    }) + '\n',
    'utf8',
  );
  fs.writeFileSync(path.join(claudeDir, 'broken.jsonl'), '{not valid json\n{"unrelated":true}\n', 'utf8');

  // Schema-mismatched Codex JSONL (no response_item messages)
  fs.writeFileSync(
    path.join(codexDir, 'empty-schema.jsonl'),
    JSON.stringify({ type: 'session_meta', payload: { id: 'ghost-codex', cwd: '/work/app' } }) + '\n',
    'utf8',
  );

  const claude = createClaudeAdapter({ dir: path.join(tmp, 'claude'), ttlMs: 0 });
  const codex = createCodexAdapter({ dir: path.join(tmp, 'codex'), ttlMs: 0 });

  assert.equal(claude.listSessions().items.length, 1);
  assert.equal(claude.listSessions().items[0].id, 'claude-good-1');
  const ch = claude.health();
  assert.equal(ch.skippedCount, 1);
  assert.ok(Array.isArray(ch.recentErrors) && ch.recentErrors.length === 1);
  assert.match(ch.recentErrors[0], /broken\.jsonl/);

  assert.equal(codex.listSessions().items.length, 0);
  const xh = codex.health();
  assert.equal(xh.skippedCount, 1);
  assert.match(xh.recentErrors[0], /empty-schema\.jsonl/);

  // Verify /api/health returns rich localIndex + sqliteFts5 + source diagnostics without leaking dbPath
  const { server } = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    noAutoDiscover: true,
    claudeDir: path.join(tmp, 'claude'),
    codexDir: path.join(tmp, 'codex'),
    indexDbPath: idxDb,
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const res = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.equal(body.sqliteFts5.fts5, true);
    assert.equal(body.localIndex.enabled, true);
    assert.equal(body.localIndex.available, true);
    assert.equal('dbPath' in body.localIndex, false, '/api/health must not expose host dbPath');
    const claudeHealth = body.sources.find(s => s.id === 'claude');
    assert.equal(claudeHealth.skippedCount, 1);
    assert.equal(claudeHealth.recentErrors.length, 1);
  } finally {
    await new Promise(resolve => server.close(resolve));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('v0.3.1 review hardening: null/non-string JSONL safety, sidechain silent filter, Unicode root, degraded path masking & CLI JSON validation', async () => {
  const tmp = makeTempDir('aav-v031-hardening-');
  const claudeDir = path.join(tmp, 'claude', 'proj');
  const codexDir = path.join(tmp, 'codex', '2026');
  const unicodeMdDir = path.join(tmp, 'notes-📁');
  const blockerFile = path.join(tmp, 'blocker-file');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.mkdirSync(codexDir, { recursive: true });
  fs.mkdirSync(unicodeMdDir, { recursive: true });
  fs.writeFileSync(blockerFile, 'not-a-directory', 'utf8');

  try {
    // 1. Claude: null JSONL line + non-string cwd + valid sibling + sidechain-only file + secret in cwd
    fs.writeFileSync(
      path.join(claudeDir, 'null-and-bad-cwd.jsonl'),
      [
        'null',
        '42',
        JSON.stringify({
          type: 'user',
          sessionId: 'claude-badcwd',
          cwd: { bad: true },
          timestamp: 12345,
          message: { role: 'user', content: 'Survives null line and non-string cwd' },
        }),
      ].join('\n') + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(claudeDir, 'agent-sidechain.jsonl'),
      JSON.stringify({
        type: 'user',
        isSidechain: true,
        sessionId: 'sub-1',
        cwd: '/work/app',
        message: { role: 'user', content: 'Internal subagent turn' },
      }) + '\n',
      'utf8',
    );
    fs.writeFileSync(
      path.join(claudeDir, 'secret-cwd.jsonl'),
      [
        JSON.stringify({
          type: 'user',
          sessionId: 'claude-secret-cwd',
          cwd: '/work/token=superSecretToken999',
          timestamp: '2026-11-29T08:00:00.000Z',
          message: { role: 'user', content: 'Investigate alphaTokenNeedle latency' },
        }),
        JSON.stringify({
          type: 'assistant',
          sessionId: 'claude-secret-cwd',
          timestamp: '2026-11-29T08:01:00.000Z',
          message: { role: 'assistant', content: 'Resolved betaPoolTimeout in worker.' },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    // 2. Codex: null JSONL line + valid sibling
    fs.writeFileSync(
      path.join(codexDir, 'null-codex.jsonl'),
      [
        'null',
        JSON.stringify({ type: 'session_meta', payload: { id: 'codex-ok-1', cwd: { bad: 1 } } }),
        JSON.stringify({ type: 'response_item', payload: { type: 'message', role: 'user', content: 'Codex null-line resilience' } }),
      ].join('\n') + '\n',
      'utf8',
    );

    const claude = createClaudeAdapter({ dir: path.join(tmp, 'claude'), ttlMs: 0 });
    const codex = createCodexAdapter({ dir: path.join(tmp, 'codex'), ttlMs: 0 });
    assert.equal(claude.listSessions().items.length, 2, 'sidechain-only file filtered; null/non-string cwd files parsed');
    assert.equal(claude.health().skippedCount, undefined, 'sidechain-only file must not trigger skippedCount warning');
    assert.equal(codex.listSessions().items.length, 1, 'Codex null line must not crash source');

    // Multi-token cross-message AND in direct scan fallback
    const multiHit = claude.searchSessions({ q: 'alphaTokenNeedle betaPoolTimeout' });
    assert.equal(multiHit.engine, 'scan');
    assert.equal(multiHit.items.length, 1);

    // 3. Supplementary Unicode root path (notes-📁) with local FTS5 + short LIKE query
    fs.writeFileSync(path.join(unicodeMdDir, 'runbook.md'), '# Runbook\n\nUnicodeScopeNeedle42 and xy\n', 'utf8');
    const idx = createLocalSearchIndex({ dbPath: path.join(tmp, 'unicode-idx.sqlite') });
    const md = createMarkdownAdapter({ dirs: [unicodeMdDir], localIndex: idx });
    const uniFts = md.searchSessions({ q: 'UnicodeScopeNeedle42' });
    assert.equal(uniFts.engine, 'local-fts5', 'Unicode root query must execute via local-fts5');
    assert.equal(uniFts.items.length, 1, 'FTS5 search must match under supplementary Unicode root');
    const uniLike = md.searchSessions({ q: 'xy' });
    assert.equal(uniLike.engine, 'local-like', 'short Unicode root query must execute via local-like');
    assert.equal(uniLike.items.length, 1, 'short-query LIKE must match under supplementary Unicode root');
    idx.close();

    // 4. Degraded /api/health must not leak host indexDbPath
    const badIdxPath = path.join(blockerFile, 'nested', 'idx.sqlite');
    const { server } = createArchiveViewerServer({
      host: '127.0.0.1',
      port: 0,
      noAutoDiscover: true,
      claudeDir: path.join(tmp, 'claude'),
      indexDbPath: badIdxPath,
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    try {
      const port = server.address().port;
      const res = await fetch(`http://127.0.0.1:${port}/api/health`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.localIndex.available, false);
      assert.ok(body.localIndex.degradedReason);
      assert.equal(JSON.stringify(body).includes(tmp), false, 'degraded /api/health payload must not leak host tmp path');
    } finally {
      await new Promise(resolve => server.close(resolve));
    }

    // 5. CLI search --json redacts group/workspace & rejects invalid --source with clean JSON
    const secretSearch = execFileSync(
      process.execPath,
      [CLI_BIN, 'search', 'alphaTokenNeedle', '--claude-dir', path.join(tmp, 'claude'), '--no-local-index', '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    const secretPayload = JSON.parse(secretSearch);
    assert.equal(secretPayload.ok, true);
    assert.equal(secretPayload.totalHits, 1);
    assert.equal(secretSearch.includes('superSecretToken999'), false, 'CLI search --json must redact credentials in group/workspace');

    const badSourceRes = spawnSync(
      process.execPath,
      [CLI_BIN, 'search', 'needle', '--source', 'typo', '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    assert.notEqual(badSourceRes.status, 0, 'invalid --source must exit non-zero');
    const badSourceJson = JSON.parse(badSourceRes.stdout);
    assert.equal(badSourceJson.ok, false);
    assert.match(badSourceJson.error, /Unknown source ID/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

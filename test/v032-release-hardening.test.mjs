import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveConfig } from '../lib/config.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';
import { createDshAdapter, decodeV4Messages } from '../lib/sources/dsh-adapter.mjs';
import { createT3Adapter } from '../lib/sources/t3-adapter.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const CLI_BIN = path.join(ROOT, 'bin', 'archive-viewer.mjs');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanTempDir(dir) {
  if (dir) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
}

function hasZstdBinary() {
  try {
    execFileSync('zstd', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

async function startServer(srv) {
  await new Promise((resolve, reject) => {
    srv.server.once('error', reject);
    srv.server.listen(0, '127.0.0.1', resolve);
  });
  const addr = srv.server.address();
  return `http://127.0.0.1:${addr.port}`;
}

async function closeServer(srv) {
  if (!srv?.server) return;
  await new Promise(resolve => srv.server.close(() => resolve()));
}

test('BUG-06: DSH v4 decodeV4Messages & HTTP detail route guard missing zstd (503), >64 MiB payload (413), and corrupt streams without leaking host paths', async () => {
  const tmp = makeTempDir('aav-bug06-');
  try {
    const sid = '11111111-2222-4333-8444-555555555555';
    const sidDir = `session-${sid}`;
    const sessDir = path.join(tmp, 'state', '.dsh', 'sessions', '--secret-host-ws--', sidDir);
    const pcDir = path.join(tmp, 'state', '.dsh', 'storages', 'session_projcache', 'sessions');
    fs.mkdirSync(sessDir, { recursive: true });
    fs.mkdirSync(pcDir, { recursive: true });

    const zstPath = path.join(sessDir, 'session.v4.jsonl.zstd');
    fs.writeFileSync(zstPath, 'not-a-valid-zstd-frame', 'utf8');
    fs.writeFileSync(
      path.join(pcDir, `${sidDir}.json`),
      JSON.stringify({ title: 'DSH Guard Session', cwd: '/work/demo', createdAt: 1764500000000 }),
      'utf8',
    );

    // 1. Missing zstd binary via hermetic subprocess with empty PATH -> real HTTP 503 + DSH_ZSTD_UNAVAILABLE (using file:// URLs for Windows ESM)
    const emptyBin = path.join(tmp, 'empty-bin');
    fs.mkdirSync(emptyBin, { recursive: true });
    const dshModUrl = pathToFileURL(path.join(ROOT, 'lib', 'sources', 'dsh-adapter.mjs')).href;
    const srvModUrl = pathToFileURL(path.join(ROOT, 'lib', 'server.mjs')).href;
    const subScript = path.join(tmp, 'probe-missing-zstd.mjs');
    fs.writeFileSync(
      subScript,
      `import { decodeV4Messages } from ${JSON.stringify(dshModUrl)};
       import { createArchiveViewerServer } from ${JSON.stringify(srvModUrl)};
       let direct = { threw: false };
       try {
         decodeV4Messages(${JSON.stringify(zstPath)});
       } catch (err) {
         direct = { threw: true, code: err.code, statusCode: err.statusCode, message: err.message };
       }
       const srv = createArchiveViewerServer({
         host: '127.0.0.1',
         port: 0,
         disableAutoDiscovery: true,
         localIndex: false,
         dshRoot: ${JSON.stringify(tmp)},
       });
       await new Promise((resolve, reject) => {
         srv.server.once('error', reject);
         srv.server.listen(0, '127.0.0.1', resolve);
       });
       const port = srv.server.address().port;
       const res = await fetch(\`http://127.0.0.1:\${port}/api/sources/dsh/sessions/${sid}\`);
       const body = await res.json();
       await new Promise(resolve => srv.server.close(() => resolve()));
       console.log(JSON.stringify({ direct, httpStatus: res.status, httpBody: body }));\n`,
      'utf8',
    );
    const sub = spawnSync(process.execPath, [subScript], {
      encoding: 'utf8',
      env: { ...process.env, PATH: emptyBin, Path: emptyBin },
    });
    assert.equal(sub.status, 0, sub.stderr);
    const missOut = JSON.parse(sub.stdout.trim());
    assert.equal(missOut.direct.threw, true);
    assert.equal(missOut.direct.code, 'DSH_ZSTD_UNAVAILABLE');
    assert.equal(missOut.direct.statusCode, 503);
    assert.match(missOut.direct.message, /zstd/i);
    assert.ok(!missOut.direct.message.includes(tmp), 'missing-zstd error must not leak raw host temp directory');
    assert.equal(missOut.httpStatus, 503);
    assert.equal(missOut.httpBody.ok, false);
    assert.ok(!String(missOut.httpBody.error).includes(tmp), 'HTTP 503 error must not leak raw host temp directory');

    // 2. Cross-platform maxBuffer (413) & non-zero exit (500) unit verification even on hosts without zstd installed
    const dshMissing = createDshAdapter({ root: tmp, zstdBin: 'aav-nonexistent-zstd-xyz' });
    assert.throws(
      () => dshMissing.getSessionDetail(sid),
      err => err?.code === 'DSH_ZSTD_UNAVAILABLE' && err?.statusCode === 503 && !String(err.message).includes(tmp),
    );
    assert.throws(
      () => decodeV4Messages(zstPath, {
        zstdBin: process.execPath,
        zstdArgs: ['-e', 'process.stdout.write("x".repeat(4096))'],
        maxBufferBytes: 512,
      }),
      err => err?.code === 'DSH_ARCHIVE_TOO_LARGE' && err?.statusCode === 413 && !String(err.message).includes(tmp),
    );
    assert.throws(
      () => decodeV4Messages(zstPath, {
        zstdBin: process.execPath,
        zstdArgs: ['-e', `console.error("corrupt:" + ${JSON.stringify(zstPath)}); process.exit(1);`],
      }),
      err => err?.code === 'DSH_ZSTD_DECODE_FAILED' && err?.statusCode === 500 && !String(err.message).includes(tmp),
    );

    // 3. Real zstd binary E2E HTTP 500 (corrupt frame) & HTTP 413 (>64 MiB uncompressed frame) when zstd is installed
    if (hasZstdBinary()) {
      const srv = createArchiveViewerServer({
        host: '127.0.0.1',
        port: 0,
        disableAutoDiscovery: true,
        localIndex: false,
        dshRoot: tmp,
      });
      try {
        const base = await startServer(srv);
        const badRes = await fetch(`${base}/api/sources/dsh/sessions/${sid}`);
        assert.equal(badRes.status, 500);
        const badJson = await badRes.json();
        assert.equal(badJson.ok, false);
        assert.ok(!String(badJson.error).includes(tmp), `HTTP error leaked raw path: ${badJson.error}`);

        const bigRaw = Buffer.alloc(65 * 1024 * 1024, 0x61);
        execFileSync('zstd', ['-1', '-q', '-f', '-o', zstPath], { input: bigRaw });
        srv.registry.invalidateAll();

        const bigRes = await fetch(`${base}/api/sources/dsh/sessions/${sid}`);
        assert.equal(bigRes.status, 413);
        const bigJson = await bigRes.json();
        assert.equal(bigJson.ok, false);
        assert.match(bigJson.error, /64\s*MiB|limit/i);
        assert.ok(!String(bigJson.error).includes(tmp), `413 error leaked raw path: ${bigJson.error}`);
      } finally {
        await closeServer(srv);
      }
    }
  } finally {
    cleanTempDir(tmp);
  }
});

test('BUG-07: MCP_ARGS_JSON / MCP_HEADERS_JSON env validation, strict HTTP/CLI since/until validation, and /api/mcp/* bounds/allowlist', async () => {
  const tmp = makeTempDir('aav-bug07-');
  try {
    assert.throws(
      () => resolveConfig({ env: { MCP_ARGS_JSON: '{malformed' }, options: { disableAutoDiscovery: true } }),
      /Invalid MCP_ARGS_JSON/,
    );
    assert.throws(
      () => resolveConfig({ env: { MCP_ARGS_JSON: '{"not":"an-array"}' }, options: { disableAutoDiscovery: true } }),
      /Invalid MCP_ARGS_JSON.*array/i,
    );
    assert.throws(
      () => resolveConfig({ env: { MCP_HEADERS_JSON: '{malformed' }, options: { disableAutoDiscovery: true } }),
      /Invalid MCP_HEADERS_JSON/,
    );
    assert.throws(
      () => resolveConfig({ env: { MCP_HEADERS_JSON: '["not-an-object"]' }, options: { disableAutoDiscovery: true } }),
      /Invalid MCP_HEADERS_JSON.*object/i,
    );
    const wsBlankCfg = resolveConfig({
      env: { MCP_ARGS_JSON: '   ', MCP_HEADERS_JSON: '' },
      options: { disableAutoDiscovery: true },
    });
    assert.deepEqual(wsBlankCfg.mcp.args, []);

    const mdDir = path.join(tmp, 'md');
    fs.mkdirSync(mdDir, { recursive: true });
    fs.writeFileSync(path.join(mdDir, 'note.md'), '# Note\n\nDateValidationToken77\n', 'utf8');

    const badCli = spawnSync(
      process.execPath,
      [CLI_BIN, 'search', 'DateValidationToken77', '--md-dir', mdDir, '--since', '2026-02-30', '--no-auto-discover', '--json'],
      { encoding: 'utf8' },
    );
    assert.equal(badCli.status, 2);

    const recordedCalls = [];
    const mockMcp = {
      ready: true,
      detectedProfile: 'gitea-search-v2.1',
      isConfigured: () => true,
      ensureConnected: async () => {},
      close: () => {},
      health: () => ({
        configured: true,
        ready: true,
        transport: 'stdio',
        profile: 'gitea-search-v2.1',
        capabilities: { hybrid: true, semantic: true, docs: true, code: true, workspace: false },
      }),
      getProfile: () => ({
        id: 'gitea-search-v2.1',
        argMap: { queryParam: 'query', limitParam: 'max_results' },
      }),
      resolveModeCall: mode => ({ toolName: `tool_${mode}` }),
      callToolWithTrace: async (toolName, toolArgs) => {
        recordedCalls.push({ toolName, toolArgs });
        return {
          elapsedMs: 1,
          requestPayload: { name: toolName, arguments: toolArgs },
          result: { content: [{ type: 'text', text: '[]' }] },
        };
      },
    };

    const srv = createArchiveViewerServer({
      host: '127.0.0.1',
      port: 0,
      disableAutoDiscovery: true,
      localIndex: false,
      mdDirs: [mdDir],
      mcpBridge: mockMcp,
    });
    try {
      const base = await startServer(srv);

      for (const badUrl of [
        '/api/search?since=not-a-date',
        '/api/search?until=2026-02-30',
        '/api/sources/markdown/sessions?since=bad-since',
        '/api/sources/markdown/sessions?q=DateValidationToken77&until=2026-13-01',
        '/api/mcp/search?q=tok&scope=invalid_scope',
        '/api/mcp/compare?q=tok&scope=invalid_scope',
        '/api/mcp/search?q=tok&mode=invalid_mode',
        '/api/mcp/search?q=tok&max_results=0',
        '/api/mcp/search?q=tok&max_results=51',
        '/api/mcp/search?q=tok&max_results=abc',
        '/api/mcp/compare?q=tok&max_results=-3',
        '/api/mcp/compare?q=tok&max_results=99',
      ]) {
        const res = await fetch(`${base}${badUrl}`);
        assert.equal(res.status, 400, `Expected HTTP 400 for ${badUrl}, got ${res.status}`);
        const body = await res.json();
        assert.equal(body.ok, false);
      }

      recordedCalls.length = 0;
      const okMcp = await fetch(`${base}/api/mcp/search?q=tok&mode=docs&scope=sessions&max_results=35`);
      assert.equal(okMcp.status, 200);
      assert.equal(recordedCalls.length, 1);
      assert.equal(recordedCalls[0].toolArgs.max_results, 35);
    } finally {
      await closeServer(srv);
    }
  } finally {
    cleanTempDir(tmp);
  }
});

test('BUG-09: T3 search scan-cap distinguishes exact-cap vs truncated results, exposes unscannedMatches on final page, and renders SPA footer notice', async () => {
  const tmp = makeTempDir('aav-bug09-');
  try {
    const dbPath = path.join(tmp, 'statev2.sqlite');
    const db = new DatabaseSync(dbPath);
    db.exec(`
      CREATE TABLE projection_projects (
        project_id TEXT PRIMARY KEY,
        title TEXT,
        workspace_root TEXT,
        deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        project_id TEXT,
        title TEXT,
        default_provider TEXT,
        created_at TEXT,
        updated_at TEXT,
        archived_at TEXT,
        deleted_at TEXT,
        payload_json TEXT
      );
      CREATE TABLE orchestration_v2_projection_messages (
        message_id TEXT PRIMARY KEY,
        thread_id TEXT,
        role TEXT,
        created_at TEXT,
        streaming INTEGER,
        payload_json TEXT
      );
      CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(
        text,
        content='',
        tokenize='trigram'
      );
    `);
    db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p1', 'CapProj', '/work/cap');
    const insT = db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)');
    const insM = db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, 0, ?)');
    const insF = db.prepare('INSERT INTO orchestration_v2_message_search(rowid, text) VALUES (?, ?)');
    for (let i = 1; i <= 5; i++) {
      const ts = `2026-12-01T10:0${i}:00.000Z`;
      const tid = `tid-cap-${i}`;
      const body = `ScanCapToken8844 message body ${i}`;
      insT.run(tid, 'p1', `Thread ${i}`, 'codex', ts, ts, '{}');
      const r = insM.run(`m-${i}`, tid, 'user', ts, JSON.stringify({ createdBy: 'user', text: body }));
      insF.run(Number(r.lastInsertRowid), body);
    }
    db.close();

    const t3Exact = createT3Adapter({ dbPath, scanRowCap: 5 });
    const exactRes = t3Exact.searchSessions({ q: 'ScanCapToken8844', role: 'user', limit: 5, offset: 0 });
    assert.equal(exactRes.total, 5);
    assert.equal(exactRes.truncated, false);
    assert.equal(exactRes.unscannedMatches, false);
    assert.equal(exactRes.hasMore, false);

    const t3Capped = createT3Adapter({ dbPath, scanRowCap: 3 });
    const p1 = t3Capped.searchSessions({ q: 'ScanCapToken8844', role: 'user', limit: 2, offset: 0 });
    assert.equal(p1.items.length, 2);
    assert.equal(p1.total, 3);
    assert.equal(p1.hasMore, true);
    assert.equal(p1.truncated, true);
    assert.equal(p1.totalIsLowerBound, true);
    assert.equal(p1.unscannedMatches, false);

    const p2 = t3Capped.searchSessions({ q: 'ScanCapToken8844', role: 'user', limit: 2, offset: 2 });
    assert.equal(p2.items.length, 1);
    assert.equal(p2.total, 3);
    assert.equal(p2.hasMore, false);
    assert.equal(p2.truncated, true);
    assert.equal(p2.totalIsLowerBound, true);
    assert.equal(p2.unscannedMatches, true);

    const rxExact = t3Exact.searchSessions({ q: 'ScanCapToken8844', role: 'user', regex: true, limit: 5, offset: 0 });
    assert.equal(rxExact.truncated, false);
    const rxCap = t3Capped.searchSessions({ q: 'ScanCapToken8844', role: 'user', regex: true, limit: 5, offset: 0 });
    assert.equal(rxCap.truncated, true);
    assert.equal(rxCap.unscannedMatches, true);

    const appJs = fs.readFileSync(path.join(ROOT, 'public', 'app.js'), 'utf8');
    assert.ok(appJs.includes('aav-scan-cap-note'), 'public/app.js must render .aav-scan-cap-note when final scanned page is truncated');
  } finally {
    cleanTempDir(tmp);
  }
});

test('OPS-05: Dockerfile HEALTHCHECK, systemd sandboxing directives, and .github Issue/PR templates are present and valid', () => {
  const dockerfile = fs.readFileSync(path.join(ROOT, 'Dockerfile'), 'utf8');
  const hcMatch = dockerfile.match(/^HEALTHCHECK\b(?:.*\\\r?\n)*.*$/m);
  assert.ok(hcMatch, 'Dockerfile must declare a HEALTHCHECK instruction');
  assert.match(hcMatch[0], /\/healthz\b/, 'Dockerfile HEALTHCHECK instruction itself must probe /healthz');

  const svc = fs.readFileSync(path.join(ROOT, 'examples', 'archive-viewer.service'), 'utf8');
  for (const directive of [
    /^ProtectSystem=strict$/m,
    /^ProtectHome=read-only$/m,
    /^PrivateTmp=yes$/m,
    /^CacheDirectory=agent-archive-viewer$/m,
    /^Environment=ARCHIVE_VIEWER_INDEX_DB=\/var\/cache\/agent-archive-viewer\/search-index\.sqlite$/m,
  ]) {
    assert.match(svc, directive, `examples/archive-viewer.service missing active directive: ${directive}`);
  }

  const prTpl = path.join(ROOT, '.github', 'PULL_REQUEST_TEMPLATE.md');
  const bugTpl = path.join(ROOT, '.github', 'ISSUE_TEMPLATE', 'bug_report.md');
  assert.ok(fs.existsSync(prTpl), '.github/PULL_REQUEST_TEMPLATE.md must exist');
  assert.ok(fs.existsSync(bugTpl), '.github/ISSUE_TEMPLATE/bug_report.md must exist');
  assert.match(fs.readFileSync(prTpl, 'utf8'), /##\s+Summary/i);
  assert.match(fs.readFileSync(bugTpl, 'utf8'), /Steps to Reproduce/i);
});

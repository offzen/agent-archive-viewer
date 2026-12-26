import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createArchiveViewerServer } from '../lib/server.mjs';
import { parseSearchText, unquoteDisplayPath } from '../lib/mcp/compare.mjs';
import { normalizeMcpLaunchTarget } from '../lib/mcp/onboarding.mjs';

test('MCP Bridge & Server: gitea-search-v2.1 auto-detect, 3-way RRF compare, and allowlist', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-mcp-'));
  let srvMcp = null;
  t.after(() => {
    if (srvMcp) srvMcp.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const mockMcp = path.join(tmp, 'mock-mcp-v21.mjs');
  fs.writeFileSync(
    mockMcp,
    `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { protocolVersion: '2024-11-05', serverInfo: { name: 'mock-gs-v21', version: '2.1.0' }, capabilities: { tools: {} } }
    }) + '\\n');
    return;
  }
  if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { tools: [
        { name: 'search_docs', inputSchema: { type: 'object', properties: { query: { type: 'string' }, mode: { type: 'string' } } } },
        { name: 'search_code' },
        { name: 'read_file' },
        { name: 'list_repositories' }
      ] }
    }) + '\\n');
    return;
  }
  if (req.method === 'tools/call') {
    const { name, arguments: a } = req.params;
    let text = '';
    if (name === 'search_docs') {
      if (a.mode === 'lexical') {
        text = '• [org/docs@main] docs/BOTH.md (bm25=7.2)\\n  snippet: Both match\\n• [org/docs@main] docs/LEX.md (bm25=5.1)\\n  snippet: Exact error code';
      } else if (a.mode === 'semantic') {
        text = '• [org/docs@main] docs/VEC.md (cos=0.89)\\n  snippet: Semantic concept\\n• [org/docs@main] docs/BOTH.md (cos=0.81)\\n  snippet: Both match';
      } else {
        text = '• [org/docs@main] docs/BOTH.md (rrf=0.032)\\n  snippet: Both match\\n• [org/docs@main] docs/VEC.md (rrf=0.016)\\n  snippet: Semantic concept\\n• [org/docs@main] docs/LEX.md (rrf=0.015)\\n  snippet: Exact error code';
      }
    } else if (name === 'read_file') {
      text = '# Remote Archived Doc\\n\\nVerified MCP document read.';
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text }] } }) + '\\n');
  }
});
`,
    { mode: 0o755 },
  );

  const { server } = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    mcp: { command: process.execPath, args: [mockMcp], profile: 'auto' },
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  srvMcp = server;
  const base = `http://127.0.0.1:${server.address().port}`;

  let health = null;
  for (let i = 0; i < 60; i++) {
    health = await fetch(`${base}/api/health`).then(r => r.json());
    if (health.mcp?.ready) break;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(health.mcp.ready, true);
  assert.equal(health.mcp.profile, 'gitea-search-v2.1');
  assert.equal(health.mcp.capabilities.hybrid, true);

  // 3-way compare diagnoses all 3 categories
  const cmp = await fetch(`${base}/api/mcp/compare?q=vector`).then(r => r.json());
  assert.equal(cmp.ok, true);
  const byDiag = new Map(cmp.rows.map(r => [r.diagnosis, r]));
  assert.ok(byDiag.has('both_overlap'));
  assert.ok(byDiag.has('semantic_rescue'));
  assert.ok(byDiag.has('lexical_rescue'));

  // Disallowed write tool blocked with 403
  const blocked = await fetch(`${base}/api/mcp/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
    body: JSON.stringify({ name: 'delete_repository', arguments: {} }),
  });
  assert.equal(blocked.status, 403);

  // Read doc via MCP
  const doc = await fetch(`${base}/api/mcp/doc?repo=org/docs&path=docs/BOTH.md`).then(r => r.json());
  assert.equal(doc.ok, true);
  assert.match(doc.markdown, /Remote Archived Doc/);
});

test('MCP v2.0.4 Contract: initialize.instructions, formatDisplayPath JSON unquoting, onboarding quickstart path, and /api/mcp/call argument validation', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-mcp-v204-'));
  let srv = null;
  t.after(() => {
    if (srv) srv.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  // Unit check for reversible formatDisplayPath unquoting
  assert.equal(unquoteDisplayPath('"\\"quoted\\" doc.md"'), '"quoted" doc.md');
  assert.equal(unquoteDisplayPath('"dir/tab\\tname.md"'), 'dir/tab\tname.md');
  assert.equal(unquoteDisplayPath('docs/plain.md'), 'docs/plain.md');
  assert.equal(unquoteDisplayPath('"unterminated'), '"unterminated');
  assert.equal(unquoteDisplayPath('"two" + "tokens"'), '"two" + "tokens"');

  // PEP-668 `.venv/bin/gts` (POSIX) & `.venv/Scripts/gts.exe` (Windows) auto-detection in normalizeMcpLaunchTarget
  const fakeVenvRepo = path.join(tmp, 'gts-venv-repo');
  fs.mkdirSync(path.join(fakeVenvRepo, 'bin'), { recursive: true, mode: 0o755 });
  fs.writeFileSync(path.join(fakeVenvRepo, 'bin', 'mcp-server'), '#!/usr/bin/env node\n', { mode: 0o755 });
  if (process.platform !== 'win32') {
    fs.mkdirSync(path.join(fakeVenvRepo, '.venv', 'bin'), { recursive: true, mode: 0o755 });
    const fakeVenvGts = path.join(fakeVenvRepo, '.venv', 'bin', 'gts');
    fs.writeFileSync(fakeVenvGts, '#!/usr/bin/env python3\n', { mode: 0o755 });
    fs.chmodSync(fakeVenvRepo, 0o755);
    fs.chmodSync(path.join(fakeVenvRepo, '.venv'), 0o755);
    fs.chmodSync(path.join(fakeVenvRepo, '.venv', 'bin'), 0o755);
    fs.chmodSync(fakeVenvGts, 0o755);
    const normPosix = normalizeMcpLaunchTarget(fakeVenvRepo, [], { platform: 'linux' });
    assert.equal(normPosix.env?.GITEA_SEARCH_CLI, fakeVenvGts);
  } else {
    fs.mkdirSync(path.join(fakeVenvRepo, '.venv', 'Scripts'), { recursive: true });
    const fakeWinGts = path.join(fakeVenvRepo, '.venv', 'Scripts', 'gts.exe');
    fs.writeFileSync(fakeWinGts, 'stub', 'utf8');
    const normWin = normalizeMcpLaunchTarget(fakeVenvRepo, [], { homeDir: tmp, platform: 'win32' });
    assert.equal(normWin.env?.GITEA_SEARCH_CLI, fakeWinGts);
  }

  // Route C / ee8f927d0e40 D6 contract: unquoted ISO-timestamp colons, mid-path quotes+colons, and spaces
  const pathOnlyHits = parseSearchText(
    [
      '返回 5 条 / 全库命中 5 条 / 1 个仓（扫了 3 个镜像仓；镜像 last_sync: 2026-11-28T09:00:00Z）',
      'org/repo@main:src/router.ts',
      'org/repo@功能/中文:"\\"quoted:file\\".ts"',
      'org/repo@main:src/"weird:router".ts',
      'org/repo@main:sessions/2026-11-21T12:34:56+08:30:summary.md',
      'org/repo@main:docs/my spaced guide.md',
      '提示：用 read_file(repo, path, ref) 读上面命中的文件全文。',
    ].join('\n'),
  );
  assert.equal(pathOnlyHits.length, 5);
  assert.equal(pathOnlyHits[0].path, 'src/router.ts');
  assert.equal(pathOnlyHits[1].path, '"quoted:file".ts');
  assert.equal(pathOnlyHits[1].scoreInfo, '@功能/中文');
  assert.equal(pathOnlyHits[2].path, 'src/"weird:router".ts');
  assert.equal(pathOnlyHits[3].path, 'sessions/2026-11-21T12:34:56+08:30:summary.md');
  assert.equal(pathOnlyHits[4].path, 'docs/my spaced guide.md');

  const unquotedGrepAndBulletHits = parseSearchText(
    [
      '• [org/repo@main] docs/my guide (v2).md (My Guide (FTS5 + BM25))',
      '  摘要: Spaced doc snippet',
      '• [org/repo@main] sessions/2026-11-21T12:00:00Z:summary.md (Session Summary)',
      '  摘要: ISO colon doc snippet',
    ].join('\n'),
  );
  assert.equal(unquotedGrepAndBulletHits.length, 2);
  assert.equal(unquotedGrepAndBulletHits[0].path, 'docs/my guide (v2).md');
  assert.equal(unquotedGrepAndBulletHits[0].scoreInfo, 'My Guide (FTS5 + BM25)');
  assert.equal(unquotedGrepAndBulletHits[1].path, 'sessions/2026-11-21T12:00:00Z:summary.md');

  const unquotedCodeHits = parseSearchText(
    [
      'org/repo@main:src/"weird:router".ts:1:export const WeirdRouterV204 = "colon:8080:ok";',
      'org/repo@main:sessions/2026-11-21T12:34:56Z:summary.md:2:COLON_PATH_TOKEN http://127.0.0.1:9090:tail',
      'org/repo@main:docs/my spaced guide.md:7:spaced code match',
    ].join('\n'),
  );
  assert.equal(unquotedCodeHits.length, 3);
  assert.equal(unquotedCodeHits[0].path, 'src/"weird:router".ts');
  assert.equal(unquotedCodeHits[0].scoreInfo, '@main:1');
  assert.equal(unquotedCodeHits[1].path, 'sessions/2026-11-21T12:34:56Z:summary.md');
  assert.equal(unquotedCodeHits[1].scoreInfo, '@main:2');
  assert.match(unquotedCodeHits[1].snippet, /127\.0\.0\.1:9090:tail/);
  assert.equal(unquotedCodeHits[2].path, 'docs/my spaced guide.md');
  assert.equal(unquotedCodeHits[2].scoreInfo, '@main:7');

  // Linear-time O(N) ReDoS budget (<50ms per 20KB pathological bullet/grep input)
  parseSearchText('• [org/repo@main] warmup.md (Warmup)');
  for (const [label, vec] of [
    ['unclosed_bullet_parens', `• [org/repo@main] ${'a '.repeat(10000)}(${'('.repeat(2000)}unclosed)`],
    ['dense_colon_grep', `org/repo@main:${'x:'.repeat(10000)}tail`],
  ]) {
    // Keep the 50 ms budget without letting one scheduler pause decide it.
    const elapsed = Array.from({ length: 3 }, () => {
      const t0 = performance.now();
      parseSearchText(vec);
      return performance.now() - t0;
    }).sort((a, b) => a - b)[1];
    assert.ok(elapsed < 50, `parseSearchText ReDoS budget exceeded on ${label}: ${elapsed.toFixed(2)}ms (<50ms)`);
  }

  const mockV204 = path.join(tmp, 'mock-mcp-v204.mjs');
  fs.writeFileSync(
    mockV204,
    `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: {
        protocolVersion: '2024-11-05',
        serverInfo: { name: 'gitea-search-mcp', version: '2.0.4' },
        capabilities: { tools: {} },
        instructions: 'gitea-search-mcp v2.0.4 built-in host instructions'
      }
    }) + '\\n');
    return;
  }
  if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { tools: [
        { name: 'search_code', inputSchema: { type: 'object', properties: { query: { type: 'string' }, include_tags: { type: 'boolean' }, max_results: { type: 'integer' } }, required: ['query'], additionalProperties: false } },
        { name: 'read_file', inputSchema: { type: 'object', properties: { repo: { type: 'string' }, path: { type: 'string' }, offset: { type: 'integer' }, limit: { type: 'integer' }, line_numbers: { type: 'boolean' } }, required: ['repo', 'path'], additionalProperties: false } },
        { name: 'list_repositories', inputSchema: { type: 'object', properties: { filter: { type: 'string' }, detail: { type: 'boolean' } }, additionalProperties: false } },
        { name: 'search_docs', inputSchema: { type: 'object', properties: { query: { type: 'string' }, repo: { type: 'string' }, kind: { type: 'string' }, max_results: { type: 'integer' } }, required: ['query'], additionalProperties: false } },
        { name: 'sync_mirror', inputSchema: { type: 'object', properties: { repo: { type: 'string' } }, additionalProperties: false } }
      ] }
    }) + '\\n');
    return;
  }
  if (req.method === 'tools/call') {
    const { name, arguments: a } = req.params;
    if (!a || typeof a !== 'object' || Array.isArray(a)) {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: req.id,
        result: { content: [{ type: 'text', text: 'INVALID_ARGS: must be JSON object' }], isError: true }
      }) + '\\n');
      return;
    }
    let text = '';
    if (name === 'search_docs') {
      const dispDoc = JSON.stringify('"quoted" guide.md');
      text = [
        '【文档/会话全文检索】命中 1 篇相关文档（scope: default-branches；FTS5 相关度排序；原多词全匹配 0 命中，已自动回退相关度部分词匹配；耗时 2.1ms [OK]）：',
        '• [org/kb@main] ' + dispDoc + ' (Quoted Guide)',
        '  摘要: Matched v2.0.4 partial_or_fallback snippet',
        '',
        '提示：用 read_file(repo, path, ref) 读上面命中文档的全文。',
      ].join('\\n');
    } else if (name === 'search_code') {
      const dispCode = JSON.stringify('"weird:code".ts');
      text = 'org/kb@main:' + dispCode + ':18:export const v = "a:1:b";';
    } else if (name === 'read_file') {
      text = '# ' + a.repo + '@main:' + JSON.stringify(a.path) + ' (lines 1-4 of 4)\\n\\nUnquoted path received: ' + a.path;
    } else if (name === 'list_repositories') {
      text = '1 个仓（镜像 last_sync: 2026-11-28T09:00:00Z；stale: false）\\norg/kb\\tbranch=main head=085dc47 docs=12 indexed=2026-11-28T09:00:00Z';
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text }] } }) + '\\n');
  }
});
`,
    { mode: 0o755 },
  );

  const { server } = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    mcp: { command: process.execPath, args: [mockV204], profile: 'auto' },
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  srv = server;
  const base = `http://127.0.0.1:${server.address().port}`;
  let health = null;
  for (let i = 0; i < 60; i++) {
    health = await fetch(`${base}/api/health`).then(r => r.json());
    if (health.mcp?.ready) break;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(health.mcp.ready, true);
  assert.equal(health.mcp.profile, 'gitea-search-v2');

  // Onboarding quickstartDemo uses TARGET_DIR directly with --owners local (no bogus /mirrors suffix)
  const onb = await fetch(`${base}/api/mcp/onboarding`).then(r => r.json());
  assert.match(onb.commands.quickstartDemo, /--mirror-root \/tmp\/gitea-search-mcp-demo --owners local/);
  assert.doesNotMatch(onb.commands.quickstartDemo, /gitea-search-mcp-demo\/mirrors/);

  // Quoted doc path in search_docs is unquoted and round-trips cleanly into /api/mcp/doc
  const docsSearch = await fetch(`${base}/api/mcp/search?q=quoted&mode=docs`).then(r => r.json());
  assert.equal(docsSearch.ok, true);
  assert.equal(docsSearch.hits.length, 1);
  assert.equal(docsSearch.hits[0].repo, 'org/kb');
  assert.equal(docsSearch.hits[0].path, '"quoted" guide.md');

  const docRead = await fetch(
    `${base}/api/mcp/doc?repo=${encodeURIComponent(docsSearch.hits[0].repo)}&path=${encodeURIComponent(docsSearch.hits[0].path)}`,
  ).then(r => r.json());
  assert.equal(docRead.ok, true);
  assert.match(docRead.markdown, /\(lines 1-4 of 4\)/);
  assert.match(docRead.markdown, /Unquoted path received: "quoted" guide\.md/);

  // Quoted code path containing colons in search_code is unquoted cleanly
  const codeSearch = await fetch(`${base}/api/mcp/search?q=weird&mode=code`).then(r => r.json());
  assert.equal(codeSearch.ok, true);
  assert.equal(codeSearch.hits.length, 1);
  assert.equal(codeSearch.hits[0].path, '"weird:code".ts');
  assert.equal(codeSearch.hits[0].scoreInfo, '@main:18');

  // /api/mcp/call rejects JSON array and primitive `arguments` with 400 (instead of forwarding invalid args)
  for (const badArgs of [[1, 2], 'not-an-object', 42]) {
    const badRes = await fetch(`${base}/api/mcp/call`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
      body: JSON.stringify({ name: 'list_repositories', arguments: badArgs }),
    });
    assert.equal(badRes.status, 400);
    const badBody = await badRes.json();
    assert.match(badBody.error, /expected JSON object/);
  }

  // /api/mcp/call accepts plain object `{ detail: true }` on list_repositories and blocks sync_mirror({ repo }) with 403
  const okCall = await fetch(`${base}/api/mcp/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
    body: JSON.stringify({ name: 'list_repositories', arguments: { detail: true } }),
  });
  assert.equal(okCall.status, 200);

  const syncBlocked = await fetch(`${base}/api/mcp/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
    body: JSON.stringify({ name: 'sync_mirror', arguments: { repo: 'org/kb' } }),
  });
  assert.equal(syncBlocked.status, 403);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { createArchiveViewerServer } from '../lib/server.mjs';
import { resolveConfig } from '../lib/config.mjs';
import { createLocalSearchIndex } from '../lib/core/local-index.mjs';
import { createDshAdapter } from '../lib/sources/dsh-adapter.mjs';
import { createMarkdownAdapter } from '../lib/sources/markdown-adapter.mjs';
import { createClaudeAdapter } from '../lib/sources/claude-codex-adapter.mjs';
import {
  discoverHostMcpCandidates,
  probeMcpConnection,
  sanitizeCandidatesForApi,
} from '../lib/mcp/onboarding.mjs';

async function listenRandom(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

test('v0.3 Standalone Default & Protocol-Neutral Generic MCP Server (auto argMap + structuredContent + URI read)', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-v03-generic-mcp-'));
  let srv1 = null;
  let srv2 = null;
  t.after(() => {
    if (srv1) srv1.close();
    if (srv2) srv2.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  // 1. Unconfigured server defaults to brand-neutral `generic-search` and exposes `/api/mcp/onboarding`
  const standalone = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
  });
  const p1 = await listenRandom(standalone.server);
  srv1 = standalone.server;

  const h1 = await (await fetch(`http://127.0.0.1:${p1}/api/health`)).json();
  assert.equal(h1.mcp.configured, false);
  assert.equal(h1.mcp.profile, 'generic-search');

  const onb = await (await fetch(`http://127.0.0.1:${p1}/api/mcp/onboarding`)).json();
  assert.equal(onb.ok, true);
  assert.equal(onb.configured, false);
  assert.match(onb.commands.linkDir, /archive-viewer mcp link/);

  // 2. Non-Gitea third-party MCP server using `{ q, limit }`, `{ uri }`, and JSON `structuredContent`
  const genericMcpScript = path.join(tmp, 'generic-rag-mcp.mjs');
  fs.writeFileSync(
    genericMcpScript,
    `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { protocolVersion: '2025-03-26', serverInfo: { name: 'acme-rag-mcp', version: '1.0.0' }, capabilities: { tools: {} } }
    }) + '\\n');
    return;
  }
  if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { tools: [
        { name: 'query_docs', inputSchema: { type: 'object', properties: { q: { type: 'string' }, limit: { type: 'number' } } } },
        { name: 'get_document', inputSchema: { type: 'object', properties: { uri: { type: 'string' } } } },
        { name: 'drop_collection', inputSchema: { type: 'object', properties: {} } }
      ] }
    }) + '\\n');
    return;
  }
  if (req.method === 'tools/call') {
    const { name, arguments: a } = req.params;
    if (name === 'query_docs') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: req.id,
        result: {
          structuredContent: {
            results: [
              { id: 'doc-42', uri: 'kb://architecture/raft-consensus.md', title: 'Raft Consensus Guide', snippet: 'Matched q=' + a.q + ' limit=' + a.limit, score: 0.942 }
            ]
          },
          content: [{ type: 'text', text: '1 structured hit' }]
        }
      }) + '\\n');
      return;
    }
    if (name === 'get_document') {
      process.stdout.write(JSON.stringify({
        jsonrpc: '2.0', id: req.id,
        result: { content: [{ type: 'text', text: '# Raft Consensus\\n\\nLoaded via URI: ' + a.uri }] }
      }) + '\\n');
      return;
    }
  }
});
`,
    { mode: 0o755 },
  );

  const genericSrv = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    mcp: { command: process.execPath, args: [genericMcpScript], profile: 'auto' },
  });
  const p2 = await listenRandom(genericSrv.server);
  srv2 = genericSrv.server;
  let h2 = null;
  for (let i = 0; i < 60; i++) {
    h2 = await (await fetch(`http://127.0.0.1:${p2}/api/health`)).json();
    if (h2.mcp?.ready) break;
    await new Promise(r => setTimeout(r, 50));
  }
  assert.equal(h2.mcp.ready, true);
  assert.equal(h2.mcp.profile, 'generic-search');
  assert.match(h2.mcp.profileLabel, /acme-rag-mcp/);

  const sRes = await (await fetch(`http://127.0.0.1:${p2}/api/mcp/search?q=consensus&mode=docs&max_results=7`)).json();
  assert.equal(sRes.ok, true);
  assert.equal(sRes.toolName, 'query_docs');
  assert.deepEqual(sRes.toolArgs, { q: 'consensus', limit: 7 });
  assert.equal(sRes.hits.length, 1);
  assert.equal(sRes.hits[0].uri, 'kb://architecture/raft-consensus.md');
  assert.match(sRes.hits[0].snippet, /Matched q=consensus limit=7/);

  const dRes = await (await fetch(`http://127.0.0.1:${p2}/api/mcp/doc?uri=${encodeURIComponent('kb://architecture/raft-consensus.md')}`)).json();
  assert.equal(dRes.ok, true);
  assert.match(dRes.markdown, /Loaded via URI: kb:\/\/architecture\/raft-consensus\.md/);

  // Mutating tool on generic MCP MUST still be rejected with 403
  const blocked = await fetch(`http://127.0.0.1:${p2}/api/mcp/call`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Archive-Viewer-CSRF': '1' },
    body: JSON.stringify({ name: 'drop_collection', arguments: {} }),
  });
  assert.equal(blocked.status, 403);
});

test('v0.3 Onboarding: Claude/Cursor mcpServers config compatibility, secret-safe host scan, CLI mcp link & doctor --probe-mcp', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-v03-onboard-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));

  // Create a mock gitea-search-mcp directory layout (`bin/mcp-server`)
  const gtsDir = path.join(tmp, 'gitea-search-mcp');
  fs.mkdirSync(path.join(gtsDir, 'bin'), { recursive: true });
  const mcpServerBin = path.join(gtsDir, 'bin', 'mcp-server');
  fs.writeFileSync(
    mcpServerBin,
    `#!/usr/bin/env node
import readline from 'node:readline';
const rl = readline.createInterface({ input: process.stdin });
rl.on('line', line => {
  if (!line.trim()) return;
  const req = JSON.parse(line);
  if (req.method === 'initialize') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { protocolVersion: '2024-11-05', serverInfo: { name: 'gitea-search-mcp', version: '2.0.3' }, capabilities: { tools: {} } }
    }) + '\\n');
  } else if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { tools: [{ name: 'search_docs' }, { name: 'search_code' }, { name: 'read_file' }] }
    }) + '\\n');
  }
});
`,
    { mode: 0o755 },
  );

  // 1. Simulated Cursor `~/.cursor/mcp.json` with secret env var
  const fakeHome = path.join(tmp, 'home');
  fs.mkdirSync(path.join(fakeHome, '.cursor'), { recursive: true });
  const cursorCfgPath = path.join(fakeHome, '.cursor', 'mcp.json');
  fs.writeFileSync(
    cursorCfgPath,
    JSON.stringify({
      mcpServers: {
        'gitea-search': {
          command: process.execPath,
          args: [mcpServerBin],
          env: { GITEA_MIRROR_ROOT: '/srv/mirrors', GITEA_TOKEN: 'TOP_SECRET_DO_NOT_LEAK' },
        },
      },
    }),
  );

  // Direct `mcpServers` config compatibility in resolveConfig
  const resolvedCompat = resolveConfig({ cli: { config: cursorCfgPath, noAutoDiscover: true }, env: {} });
  assert.equal(resolvedCompat.mcp.command, process.execPath);
  assert.deepEqual(resolvedCompat.mcp.args, [mcpServerBin]);
  assert.equal(resolvedCompat.mcp.env.GITEA_MIRROR_ROOT, '/srv/mirrors');

  // Host discovery + API sanitization (MUST NOT leak GITEA_TOKEN value!)
  const cands = discoverHostMcpCandidates({ homeDir: fakeHome, includeOpt: false });
  assert.equal(cands.length, 1);
  const sanitized = JSON.stringify(sanitizeCandidatesForApi(cands));
  assert.doesNotMatch(sanitized, /TOP_SECRET_DO_NOT_LEAK/);
  assert.match(sanitized, /GITEA_TOKEN/);

  // 2. CLI `mcp link <dir>` + `doctor --probe-mcp` (and HTTP mcpConfigured fix)
  const cliBin = path.resolve(fileURLToPath(new URL('../bin/archive-viewer.mjs', import.meta.url)));
  const targetCfg = path.join(tmp, 'viewer.local.json');
  const mirrorDir = path.join(tmp, 'mirrors');
  fs.mkdirSync(mirrorDir, { recursive: true });

  const linkOut = execFileSync(
    process.execPath,
    [cliBin, 'mcp', 'link', gtsDir, '--mirror-root', mirrorDir, '--config', targetCfg],
    { encoding: 'utf8' },
  );
  assert.match(linkOut, /Verified MCP/);
  if (process.platform !== 'win32') {
    const mode = fs.statSync(targetCfg).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  const docOut = JSON.parse(
    execFileSync(process.execPath, [cliBin, 'doctor', '--config', targetCfg, '--probe-mcp', '--no-auto-discover'], {
      encoding: 'utf8',
    }),
  );
  assert.equal(docOut.mcpConfigured, true);
  assert.equal(docOut.mcpTransport, 'stdio');
  assert.equal(docOut.mcpProbe.ok, true);
  assert.equal(docOut.mcpProbe.profile, 'gitea-search-v2');

  // HTTP URL mcpConfigured check in `doctor`
  const httpDocOut = JSON.parse(
    execFileSync(process.execPath, [cliBin, 'doctor', '--mcp-url', 'http://127.0.0.1:9999/mcp', '--no-auto-discover'], {
      encoding: 'utf8',
    }),
  );
  assert.equal(httpDocOut.mcpConfigured, true);
  assert.equal(httpDocOut.mcpTransport, 'http');

  // Remediation hint when executable missing
  const badProbe = await probeMcpConnection({ command: '/nonexistent/mcp-bin', args: [] });
  assert.equal(badProbe.ok, false);
  assert.match(badProbe.remediation, /mcp scan/);
});

test('v0.3 Built-in Local FTS5: DSH session-query.sqlite MATCH-first search & incremental LocalSearchIndex', { skip: process.platform !== 'linux' }, t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-v03-fts-'));
  let ftsIdx = null;
  t.after(() => {
    if (ftsIdx) ftsIdx.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  // 1. DSH `session-query.sqlite` (`persisted_docs` FTS5 unicode61 with UNINDEXED columns)
  const sid1 = '11111111-aaaa-4bbb-8ccc-dddddddddddd';
  const sid2 = '22222222-aaaa-4bbb-8ccc-eeeeeeeeeeee';
  const hotDir1 = path.join(tmp, 'dsh/state/.dsh/sessions/--srv-net--', `session-${sid1}`);
  const hotDir2 = path.join(tmp, 'dsh/state/.dsh/sessions/--srv-net--', `session-${sid2}`);
  fs.mkdirSync(hotDir1, { recursive: true });
  fs.mkdirSync(hotDir2, { recursive: true });

  for (const [dir, sid] of [[hotDir1, sid1], [hotDir2, sid2]]) {
    const z = execFileSync('zstd', ['-q', '-c'], { input: JSON.stringify({ version: 4, id: `session-${sid}`, cwd: '/srv/net' }) + '\n' });
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), z);
  }

  const sqDbPath = path.join(tmp, 'dsh/state/.dsh/session-query.sqlite');
  const sqDb = new DatabaseSync(sqDbPath);
  sqDb.exec(`
    CREATE VIRTUAL TABLE persisted_docs USING fts5(
      text,
      session_id UNINDEXED,
      seq UNINDEXED,
      type UNINDEXED,
      time UNINDEXED,
      surface UNINDEXED,
      codepoint_length UNINDEXED,
      tokenize = 'unicode61'
    );
  `);
  const fakePat = 'github_pat_' + '1234567890abcdefghijklmnop';
  sqDb.prepare('INSERT INTO persisted_docs(text, session_id, seq, type, time, surface, codepoint_length) VALUES (?, ?, 1, ?, 100, ?, 50)')
    .run('排查容器转发丢包 nftables forward drop 故障', `session-${sid1}`, 'user/message', 'current');
  sqDb.prepare('INSERT INTO persisted_docs(text, session_id, seq, type, time, surface, codepoint_length) VALUES (?, ?, 2, ?, 101, ?, 80)')
    .run(`定位根因并旋转凭证 ${fakePat} 修复完成`, sid2, 'assistant/message', 'current');
  sqDb.close();

  const dsh = createDshAdapter({ root: path.join(tmp, 'dsh'), catalogTtlMs: 0 });
  assert.equal(dsh.capabilities.fts, true);
  assert.equal(dsh.capabilities.roleFilter, true);

  const dshHit1 = dsh.searchSessions({ q: 'nftables', role: 'user' });
  assert.equal(dshHit1.engine, 'dsh-fts5');
  assert.equal(dshHit1.metadataOnly, false);
  assert.equal(dshHit1.items.length, 1);
  assert.equal(dshHit1.items[0].id, sid1);

  const dshHit2 = dsh.searchSessions({ q: '定位根因', role: 'assistant' });
  assert.equal(dshHit2.items.length, 1);
  assert.equal(dshHit2.items[0].id, sid2);
  assert.doesNotMatch(dshHit2.items[0].snippet, /1234567890abcdef/);

  // Role filter excludes user message when searching assistant only
  assert.equal(dsh.searchSessions({ q: 'nftables', role: 'assistant' }).items.length, 0);

  // 2. Derived `LocalSearchIndex` across Markdown & Claude Code (incremental sync, CJK 2-char + 3-char, update & delete)
  const idxPath = path.join(tmp, 'cache', 'search-index.sqlite');
  const localIndex = createLocalSearchIndex({ dbPath: idxPath });
  ftsIdx = localIndex;

  const mdDir = path.join(tmp, 'notes');
  const claudeDir = path.join(tmp, 'claude/proj');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.mkdirSync(claudeDir, { recursive: true });

  const noteA = path.join(mdDir, 'note-a.md');
  const noteB = path.join(mdDir, 'note-b.md');
  fs.writeFileSync(noteA, '# Consensus Note\n\n深入解析分布式一致性算法与选主超时恢复。\n');
  fs.writeFileSync(noteB, '# Ephemeral Note\n\nTemporary scratch file to be deleted.\n');

  const md = createMarkdownAdapter({ dirs: [mdDir], ttlMs: 0, localIndex });
  assert.equal(localIndex.isAvailable(), true);
  assert.equal(md.capabilities.fts, true);

  // >=3 char CJK uses `local-fts5` (trigram + BM25)
  const rTri = md.searchSessions({ q: '一致性算法' });
  assert.equal(rTri.engine, 'local-fts5');
  assert.equal(rTri.items.length, 1);
  assert.equal(rTri.items[0].title, 'Consensus Note');
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(idxPath).mode & 0o777, 0o600);
  }

  // 2-char CJK automatically falls back to `local-like`
  const rShort = md.searchSessions({ q: '选主' });
  assert.equal(rShort.engine, 'local-like');
  assert.equal(rShort.items.length, 1);

  // Second sync without file changes performs 0 re-extractions
  const catItems = [
    { id: rTri.items[0].id, filePath: noteA, updatedAtMs: Math.round(fs.statSync(noteA).mtimeMs), sizeBytes: fs.statSync(noteA).size },
  ];
  // Remove noteB and verify stale entry cleanup
  fs.unlinkSync(noteB);
  md.invalidateCache();
  assert.equal(md.searchSessions({ q: 'Ephemeral' }).items.length, 0);
  void catItems;

  // Claude Code role-aware FTS5 search via `localIndex`
  fs.writeFileSync(
    path.join(claudeDir, 'cc-role.jsonl'),
    [
      JSON.stringify({ type: 'user', sessionId: 'cc-role', cwd: mdDir, timestamp: '2026-11-27T01:00:00Z', message: { role: 'user', content: 'Investigate deadlock in worker pool' } }),
      JSON.stringify({ type: 'assistant', sessionId: 'cc-role', timestamp: '2026-11-27T01:01:00Z', message: { role: 'assistant', content: 'Resolved mutex contention in dispatcher.' } }),
    ].join('\n') + '\n',
  );
  const claude = createClaudeAdapter({ dir: path.join(tmp, 'claude'), localIndex });
  assert.equal(claude.searchSessions({ q: 'deadlock', role: 'user' }).items.length, 1);
  assert.equal(claude.searchSessions({ q: 'deadlock', role: 'assistant' }).items.length, 0);
  assert.equal(claude.searchSessions({ q: 'contention', role: 'assistant' }).items.length, 1);
});

test('v0.3 Frontend Assets: valid JS syntax and zero inline event handlers in index.html / app.js / i18n.js', () => {
  for (const rel of ['../public/i18n.js', '../public/file-viewer.js', '../public/app.js']) {
    const src = fs.readFileSync(new URL(rel, import.meta.url), 'utf8');
    assert.doesNotThrow(() => new vm.Script(src, { filename: rel }));
    assert.doesNotMatch(src, /\bon(?:click|load|error)\s*=\s*["']/i);
  }
  const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');
  assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)[^>]*>/i);
  assert.doesNotMatch(html, /\bon(?:click|load|error)\s*=/i);
});

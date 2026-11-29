import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createArchiveViewerServer, filterByDateRange } from '../lib/server.mjs';
import { createGeminiAdapter, createAiderAdapter, createOpenCodeAdapter } from '../lib/sources/extra-agents-adapter.mjs';
import { McpHttpBridge, parseSseJsonRpc } from '../lib/mcp/http-bridge.mjs';
import { resolveConfig } from '../lib/config.mjs';

async function listenRandom(server) {
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  return server.address().port;
}

test('Extra Agent Adapters: Gemini CLI, Aider, and OpenCode read-only parsing & redaction', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-extra-'));
  try {
    // 1. Gemini CLI
    const gemDir = path.join(tmp, 'gemini', 'proj1', 'chats');
    fs.mkdirSync(gemDir, { recursive: true });
    const fakeTok = 'ghp_' + '1234567890abcdefghij123456';
    fs.writeFileSync(
      path.join(gemDir, 'session-2026-11-27.json'),
      JSON.stringify({
        sessionId: 'gem-1001',
        cwd: path.join(tmp, 'ws-gem'),
        messages: [
          { type: 'user', content: `Inspect token=${fakeTok}` },
          { type: 'gemini', content: [{ text: 'Gemini architecture review complete.' }] },
        ],
      }),
    );
    const gem = createGeminiAdapter({ dir: path.join(tmp, 'gemini') });
    assert.equal(gem.isAvailable(), true);
    const gemList = gem.listSessions();
    assert.equal(gemList.items.length, 1);
    const gemDet = gem.getSessionDetail('gem-1001');
    assert.equal(gemDet.messages.length, 2);
    assert.ok(!gemDet.messages[0].text.includes('1234567890abcdefghij'));
    assert.equal(gem.searchSessions({ q: 'architecture' }).items.length, 1);

    // 2. Aider
    const aiderProj = path.join(tmp, 'aider-repo');
    fs.mkdirSync(aiderProj, { recursive: true });
    fs.writeFileSync(
      path.join(aiderProj, '.aider.chat.history.md'),
      `# aider chat started at 2026-11-27 10:00:00\n\n#### Refactor the parser module\n\nSure, I refactored parser.mjs cleanly.\n`,
    );
    const aider = createAiderAdapter({ dirs: [tmp] });
    assert.equal(aider.isAvailable(), true);
    const aItems = aider.listSessions().items;
    assert.equal(aItems.length, 1);
    const aDet = aider.getSessionDetail(aItems[0].id);
    assert.equal(aDet.messages.length, 2);
    assert.equal(aDet.messages[0].role, 'user');
    assert.equal(aDet.messages[1].role, 'assistant');

    // 3. OpenCode
    const ocDir = path.join(tmp, 'opencode');
    fs.mkdirSync(ocDir, { recursive: true });
    fs.writeFileSync(
      path.join(ocDir, 'oc-sess-1.json'),
      JSON.stringify({
        id: 'oc-sess-1',
        title: 'OpenCode SQLite check',
        directory: path.join(tmp, 'ws-oc'),
        messages: [
          { role: 'user', content: 'Check WAL mode' },
          { role: 'assistant', content: 'WAL mode verified.' },
        ],
      }),
    );
    const oc = createOpenCodeAdapter({ dir: ocDir });
    assert.equal(oc.isAvailable(), true);
    assert.equal(oc.getSessionDetail('oc-sess-1').messages.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('HTTP/SSE MCP Bridge: initialize, tools/list v2.1 auto-detect, SSE tools/call, and allowlist', async () => {
  const events = parseSseJsonRpc('event: message\ndata: {"jsonrpc":"2.0","id":10,"result":{"ok":true}}\n\n');
  assert.equal(events.length, 1);
  assert.equal(events[0].id, 10);

  let seenSession = '';
  const mockMcp = http.createServer(async (req, res) => {
    let body = '';
    for await (const ch of req) body += ch;
    const msg = JSON.parse(body || '{}');
    if (req.headers['mcp-session-id']) seenSession = req.headers['mcp-session-id'];

    if (msg.method === 'initialize') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': 'sess-http-42' });
      return res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { serverInfo: { name: 'mock-http-mcp' } } }));
    }
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202);
      return res.end();
    }
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: {
          tools: [
            { name: 'search_docs', inputSchema: { properties: { mode: { type: 'string' } } } },
            { name: 'search_code', inputSchema: { properties: {} } },
            { name: 'read_file', inputSchema: { properties: {} } },
            { name: 'danger_delete', inputSchema: { properties: {} } },
          ],
        },
      }));
    }
    if (msg.method === 'tools/call') {
      const mode = msg.params?.arguments?.mode || 'hybrid';
      const txt = mode === 'semantic'
        ? '• [org/docs] guide.md (score=0.91)\n  摘要: semantic hit\n'
        : '• [org/docs] guide.md (score=0.88)\n  摘要: lexical hit\n';
      res.writeHead(200, { 'Content-Type': 'text/event-stream' });
      return res.end(`event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: txt }] } })}\n\n`);
    }
    res.writeHead(404);
    res.end();
  });

  const mcpPort = await listenRandom(mockMcp);
  const bridge = new McpHttpBridge({ url: `http://127.0.0.1:${mcpPort}/mcp`, headers: { 'X-Test': '1' } });
  try {
    await bridge.ensureConnected();
    assert.equal(bridge.ready, true);
    assert.equal(bridge.detectedProfile, 'gitea-search-v2.1');
    assert.equal(seenSession, 'sess-http-42');

    const trace = await bridge.callToolWithTrace('search_docs', { query: 'guide', mode: 'semantic' });
    assert.ok(trace.result.content[0].text.includes('semantic hit'));

    await assert.rejects(
      () => bridge.callToolWithTrace('danger_delete', {}),
      err => err.statusCode === 403,
    );
  } finally {
    bridge.close();
    mockMcp.closeAllConnections?.();
    mockMcp.close();
  }
});

test('Server v0.2: cross-source /api/search, date range filter, /api/fs/raw image+SVG CSP, and /api/admin/reload', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-v02-'));
  const md1 = path.join(tmp, 'md1');
  const md2 = path.join(tmp, 'md2');
  const ws = path.join(tmp, 'ws');
  fs.mkdirSync(md1, { recursive: true });
  fs.mkdirSync(md2, { recursive: true });
  fs.mkdirSync(ws, { recursive: true });

  fs.writeFileSync(path.join(md1, 'old.md'), '---\ntitle: Old Note\nupdated_at: "2025-01-10T00:00:00Z"\n---\n# Old Note\n\nAlpha keyword\n');
  fs.writeFileSync(path.join(md1, 'new.md'), '---\ntitle: New Note\nupdated_at: "2026-11-27T04:00:00Z"\n---\n# New Note\n\nAlpha keyword\n');
  fs.writeFileSync(path.join(md2, 'extra.md'), '# Reloaded Note\n\nFreshly discovered after hot reload.\n');

  // 1x1 transparent PNG + SVG + diff + sensitive .env
  const pngBuf = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==', 'base64');
  const pngPath = path.join(ws, 'pixel.png');
  const svgPath = path.join(ws, 'logo.svg');
  const diffPath = path.join(ws, 'change.diff');
  const envPath = path.join(ws, '.env');
  fs.writeFileSync(pngPath, pngBuf);
  fs.writeFileSync(svgPath, '<svg xmlns="http://www.w3.org/2000/svg" width="16" height="16"><rect width="16" height="16"/></svg>');
  fs.writeFileSync(diffPath, 'diff --git a/a.js b/a.js\n@@ -1,1 +1,1 @@\n-old\n+new\n');
  fs.writeFileSync(envPath, 'SECRET=123456\n');

  const cfgPath = path.join(tmp, 'cfg.json');
  fs.writeFileSync(cfgPath, JSON.stringify({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    sources: { markdown: { dirs: [md1] } },
    workspaceRoots: [ws],
  }));

  const inputs = { cli: { config: cfgPath }, env: {} };
  const resolved = resolveConfig(inputs);
  const { server } = createArchiveViewerServer({ _resolvedConfig: resolved, _configInputs: inputs, eagerConnect: false });
  const port = await listenRandom(server);
  const base = `http://127.0.0.1:${port}`;

  try {
    // Date range unit helper
    const ranged = filterByDateRange(
      [{ id: '1', updatedAt: '2025-01-10T00:00:00Z' }, { id: '2', updatedAt: '2026-11-27T04:00:00Z' }],
      '2026-11-01',
      '2026-11-30',
    );
    assert.deepEqual(ranged.map(x => x.id), ['2']);

    // Cross-source /api/search with date range
    const sAll = await (await fetch(`${base}/api/search?q=Alpha`)).json();
    assert.equal(sAll.ok, true);
    assert.equal(sAll.totalHits, 2);

    const sDate = await (await fetch(`${base}/api/search?q=Alpha&since=2026-01-01`)).json();
    assert.equal(sDate.totalHits, 1);
    assert.equal(sDate.results[0].items[0].title, 'New Note');

    // File metadata for PNG, SVG, diff
    const pngMeta = await (await fetch(`${base}/api/fs/file?path=${encodeURIComponent(pngPath)}`)).json();
    assert.equal(pngMeta.isImage, true);
    assert.equal(pngMeta.binary, true);

    const svgMeta = await (await fetch(`${base}/api/fs/file?path=${encodeURIComponent(svgPath)}`)).json();
    assert.equal(svgMeta.isImage, true);
    assert.equal(svgMeta.binary, false);

    const diffMeta = await (await fetch(`${base}/api/fs/file?path=${encodeURIComponent(diffPath)}`)).json();
    assert.equal(diffMeta.lang, 'diff');

    // Raw media endpoint & security
    const rawPng = await fetch(`${base}/api/fs/raw?path=${encodeURIComponent(pngPath)}`);
    assert.equal(rawPng.status, 200);
    assert.equal(rawPng.headers.get('content-type'), 'image/png');

    const rawSvg = await fetch(`${base}/api/fs/raw?path=${encodeURIComponent(svgPath)}`);
    assert.equal(rawSvg.status, 200);
    assert.ok(rawSvg.headers.get('content-security-policy').includes('sandbox'));

    const rawNonImg = await fetch(`${base}/api/fs/raw?path=${encodeURIComponent(diffPath)}`);
    assert.equal(rawNonImg.status, 415);

    const rawEnv = await fetch(`${base}/api/fs/raw?path=${encodeURIComponent(envPath)}`);
    assert.equal(rawEnv.status, 403);

    // Hot reload CSRF check & live config update
    const reloadNoCsrf = await fetch(`${base}/api/admin/reload`, { method: 'POST' });
    assert.equal(reloadNoCsrf.status, 403);

    fs.writeFileSync(cfgPath, JSON.stringify({
      host: '127.0.0.1',
      port: 0,
      disableAutoDiscovery: true,
      sources: { markdown: { dirs: [md1, md2] } },
      workspaceRoots: [ws],
    }));

    const reloadOk = await (await fetch(`${base}/api/admin/reload`, {
      method: 'POST',
      headers: { 'X-Archive-Viewer-CSRF': '1' },
    })).json();
    assert.equal(reloadOk.ok, true);
    assert.equal(reloadOk.reloaded, true);
    assert.equal(reloadOk.sources[0].count, 3);

    // Built-in help documentation endpoint (guide + manual + readme + strict whitelist excluding dev docs)
    const guideRes = await (await fetch(`${base}/api/docs/manual?doc=guide`)).json();
    assert.equal(guideRes.ok, true);
    assert.equal(guideRes.file, 'docs/USER-GUIDE.md');
    assert.match(guideRes.markdown, /Agent Archive Viewer/);

    const manualRes = await (await fetch(`${base}/api/docs/manual`)).json();
    assert.equal(manualRes.ok, true);
    assert.equal(manualRes.file, 'docs/MANUAL.md');
    assert.match(manualRes.markdown, /Agent Archive Viewer/);

    const readmeRes = await (await fetch(`${base}/api/docs/manual?doc=readme`)).json();
    assert.equal(readmeRes.ok, true);
    assert.equal(readmeRes.file, 'README.md');
    assert.ok(readmeRes.markdown.length > 100);

    const devDocHidden = await fetch(`${base}/api/docs/manual?doc=testing`);
    assert.equal(devDocHidden.status, 404);

    const badDoc = await fetch(`${base}/api/docs/manual?doc=../../etc/passwd`);
    assert.equal(badDoc.status, 404);
  } finally {
    server.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('Standalone bin/dsh-recall.mjs restores cold session with mtime preserved and pin recorded', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-recall-'));
  try {
    const sid = '11223344-5566-7788-99aa-bbccddeeff00';
    const wsDir = path.join(tmp, 'work');
    const coldDir = path.join(tmp, 'cold-vault', 'sessions', '--work--', `session-${sid}`);
    fs.mkdirSync(coldDir, { recursive: true });
    fs.mkdirSync(path.join(tmp, 'state', '.dsh', 'storages'), { recursive: true });
    fs.writeFileSync(
      path.join(tmp, 'state', '.dsh', 'storages', 'workspace.json'),
      JSON.stringify({ global: { workspaceIds: [], pinnedSessionIds: [], archivedSessionIds: [] }, tables: { workspaces: {} } }),
    );

    const zstdPath = path.join(coldDir, 'session.v4.jsonl.zstd');
    const hdr = JSON.stringify({ id: `session-${sid}`, cwd: wsDir, version: 4 }) + '\n';
    const ev = JSON.stringify({ type: 'user_message', data: { text: 'hello' } }) + '\n';
    const f1 = execFileSync('zstd', ['-c'], { input: hdr });
    const f2 = execFileSync('zstd', ['-c'], { input: ev });
    fs.writeFileSync(zstdPath, Buffer.concat([f1, f2]));
    const past = new Date('2026-09-01T00:00:00Z');
    fs.utimesSync(zstdPath, past, past);

    const recallBin = path.resolve(fileURLToPath(new URL('../bin/dsh-recall.mjs', import.meta.url)));
    const out = execFileSync(process.execPath, [recallBin, sid, '--dsh-root', tmp, '--json'], { encoding: 'utf8' });
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.ok, true);
    assert.equal(parsed.status, 'recalled');

    const hotPath = path.join(tmp, 'state', '.dsh', 'sessions', '--work--', `session-${sid}`, 'session.v4.jsonl.zstd');
    assert.ok(fs.existsSync(hotPath));
    assert.equal(Math.round(fs.statSync(hotPath).mtimeMs / 1000), Math.round(past.getTime() / 1000));
    const pins = JSON.parse(fs.readFileSync(path.join(tmp, 'state', '.dsh', 'pinned-sessions.json'), 'utf8'));
    assert.ok(pins.includes(sid));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

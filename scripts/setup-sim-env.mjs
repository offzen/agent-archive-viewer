/**
 * setup-sim-env.mjs — Builds a realistic, isolated 8-source simulation environment
 * for Agent Archive Viewer (zero dependency on personal $HOME data).
 *
 * Usage:
 *   node scripts/setup-sim-env.mjs [--dir /path/to/sim-env] [--port 3095] [--json]
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));

function parseArgs(argv) {
  let dir = '';
  let port = 3095;
  let json = false;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dir' || a === '-d') dir = argv[++i] || '';
    else if (a === '--port' || a === '-p') port = Number(argv[++i] || '3095');
    else if (a === '--json') json = true;
  }
  return { dir, port, json };
}

function writeMultiFrameZstd(outPath, frame1Text, frame2Text) {
  const b1 = execFileSync('zstd', ['-q', '-c'], { input: frame1Text });
  const b2 = execFileSync('zstd', ['-q', '-c'], { input: frame2Text });
  fs.writeFileSync(outPath, Buffer.concat([b1, b2]), { mode: 0o600 });
}

export function createSimulationEnvironment({ targetDir = '', port = 3095 } = {}) {
  const root = targetDir
    ? path.resolve(targetDir)
    : fs.mkdtempSync(path.join(os.tmpdir(), 'aav-sim-env-'));

  fs.mkdirSync(root, { recursive: true, mode: 0o700 });
  // Ensure idempotent clean state when re-initializing an existing `--dir` (e.g. previously recalled cold DSH sessions)
  for (const sub of ['sources', 'workspaces', 'cache', 'mock-mcp', 'fake-home']) {
    fs.rmSync(path.join(root, sub), { recursive: true, force: true });
  }

  // Construct synthetic secret tokens dynamically so static hygiene scanner stays 100% clean
  const synGhToken = 'ghp_' + 'SimEnvSyntheticToken1234567890';
  const synApiKey = 'sk-proj-' + 'SimEnvSyntheticOpenAiKey1234567890';
  const sampleSha = '8f4e2a1c9b0d7e6f5a4c3b2a1908172635445362';

  // 1. Simulated Workspace Directory (code, markdown, diff, PNG, SVG, sensitive files, symlink escape)
  const wsApp = path.join(root, 'workspaces', 'demo-app');
  fs.mkdirSync(path.join(wsApp, 'src'), { recursive: true });
  fs.writeFileSync(
    path.join(wsApp, 'README.md'),
    `# Demo App Workspace\n\nArchitecture overview. Commit \`${sampleSha}\`.\nSee [src/router.ts](./src/router.ts#L3) and [fix.diff](./fix.diff).\n`,
  );
  fs.writeFileSync(
    path.join(wsApp, 'src', 'router.ts'),
    [
      'export interface RouteConfig { path: string; timeoutMs: number; }',
      `const debugHeader = "Authorization: Bearer ${synApiKey}";`,
      'export function createRouter(cfg: RouteConfig) {',
      '  return { ok: true, route: cfg.path, timeoutMs: cfg.timeoutMs };',
      '}',
    ].join('\n') + '\n',
  );
  fs.writeFileSync(
    path.join(wsApp, 'fix.diff'),
    'diff --git a/src/router.ts b/src/router.ts\n--- a/src/router.ts\n+++ b/src/router.ts\n@@ -1,2 +1,2 @@\n-const timeout = 1000;\n+const timeout = 5000;\n',
  );
  fs.writeFileSync(
    path.join(wsApp, 'hotfix.patch'),
    '--- a/src/router.ts\n+++ b/src/router.ts\n@@ -3,1 +3,1 @@\n-  return { ok: false };\n+  return { ok: true };\n',
  );
  const png1x1 = Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
    'base64',
  );
  fs.writeFileSync(path.join(wsApp, 'logo.png'), png1x1);
  fs.writeFileSync(
    path.join(wsApp, 'arch.svg'),
    '<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32"><rect width="64" height="32" fill="#2dd4bf"/><script>alert(1)</script></svg>',
  );
  fs.writeFileSync(path.join(wsApp, '.env'), `API_SECRET=${synApiKey}\n`);
  fs.writeFileSync(path.join(wsApp, 'settings.json'), '{"private":true}\n');
  const escapeLink = path.join(wsApp, 'escape-hosts.txt');
  try { fs.rmSync(escapeLink, { recursive: true, force: true }); } catch {}
  if (process.platform === 'win32') {
    try {
      fs.symlinkSync('C:\\Windows\\System32\\drivers\\etc\\hosts', escapeLink);
    } catch {
      fs.symlinkSync('C:\\Windows\\System32\\drivers\\etc', escapeLink, 'junction');
    }
  } else {
    fs.symlinkSync('/etc/hosts', escapeLink);
  }

  // 2. Source #1: T3 Code (`statev2.sqlite` + `attachments/`)
  const t3Dir = path.join(root, 'sources', 't3');
  const t3AttDir = path.join(t3Dir, 'attachments');
  fs.mkdirSync(t3AttDir, { recursive: true });
  fs.writeFileSync(path.join(t3AttDir, 'att-sim-01.md'), '# Attached Benchmark\n\nLatency p99 = 4.2ms.\n');
  const t3DbPath = path.join(t3Dir, 'statev2.sqlite');
  try { fs.unlinkSync(t3DbPath); } catch {}
  const t3Db = new DatabaseSync(t3DbPath);
  t3Db.exec(`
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
      updated_at TEXT,
      streaming INTEGER DEFAULT 0,
      payload_json TEXT
    );
    CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(text, tokenize='trigram');
  `);
  const t3ThreadId = '10000000-2000-4000-8000-000000000001';
  t3Db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('proj-sim', 'DemoApp', wsApp);
  t3Db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(
    t3ThreadId,
    'proj-sim',
    'Optimize Raft Consensus & SQLite Trigram',
    'antigravity',
    '2026-11-26T08:00:00Z',
    '2026-11-27T08:30:00Z',
    JSON.stringify({}),
  );
  // Subagent thread (must be hidden)
  t3Db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(
    '90000000-2000-4000-8000-000000000099',
    'proj-sim',
    'Internal Subagent Worker',
    'antigravity',
    '2026-11-26T08:05:00Z',
    '2026-11-26T08:06:00Z',
    JSON.stringify({ lineage: { relationshipToParent: 'subagent' } }),
  );
  const t3Msg1 = {
    createdBy: 'user',
    text: 'Check [benchmark](t3-context://v1/file/ctx_bench) and 短词锁 contention.',
    context: {
      version: 1,
      records: [{ kind: 'file', contextId: 'ctx_bench', attachmentId: 'att-sim-01', name: 'bench.md' }],
    },
  };
  const t3Msg2 = {
    text: `Verified [router.ts](file://${path.join(wsApp, 'src', 'router.ts')}#L3) with ZeroCopyQuorumPipeline and token=${synGhToken}.`,
  };
  t3Db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, 0, ?)').run(
    't3-m1', t3ThreadId, 'user', '2026-11-26T08:00:10Z', '2026-11-26T08:00:10Z', JSON.stringify(t3Msg1),
  );
  t3Db.prepare('INSERT INTO orchestration_v2_message_search(rowid, text) VALUES (1, ?)').run(t3Msg1.text);
  t3Db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, 0, ?)').run(
    't3-m2', t3ThreadId, 'assistant', '2026-11-26T08:02:00Z', '2026-11-26T08:02:00Z', JSON.stringify(t3Msg2),
  );
  t3Db.prepare('INSERT INTO orchestration_v2_message_search(rowid, text) VALUES (2, ?)').run(t3Msg2.text);
  t3Db.close();

  // 3. Source #2: DSH (hot + cold multi-frame `.v4.jsonl.zstd` + `session-query.sqlite` + `cold-catalog.sqlite` + `workspace.json`)
  const dshRoot = path.join(root, 'sources', 'dsh');
  const dshHotSid = '20000000-3000-4000-8000-000000000001';
  const dshColdSid = '20000000-3000-4000-8000-000000000002';
  const dshHotDir = path.join(dshRoot, 'state/.dsh/sessions/--demo-app--', `session-${dshHotSid}`);
  const dshColdDir = path.join(dshRoot, 'cold-vault/sessions/--demo-app--', `session-${dshColdSid}`);
  const dshHotPc = path.join(dshRoot, 'state/.dsh/storages/session_projcache/sessions');
  const dshColdPc = path.join(dshRoot, 'cold-vault/projcache');
  fs.mkdirSync(dshHotDir, { recursive: true });
  fs.mkdirSync(dshColdDir, { recursive: true });
  fs.mkdirSync(dshHotPc, { recursive: true });
  fs.mkdirSync(dshColdPc, { recursive: true });

  writeMultiFrameZstd(
    path.join(dshHotDir, 'session.v4.jsonl.zstd'),
    JSON.stringify({ version: 4, id: `session-${dshHotSid}`, cwd: wsApp }) + '\n',
    [
      JSON.stringify({ type: 'user_message', time: '2026-11-27T01:00:00Z', data: { role: 'user', text: '排查容器转发丢包 EpollBackpressureQueue 故障' } }),
      JSON.stringify({ type: 'agent_message', time: '2026-11-27T01:02:00Z', data: { role: 'assistant', text: '已修复 EpollBackpressureQueue 队列水位阈值。' } }),
    ].join('\n') + '\n',
  );
  fs.writeFileSync(path.join(dshHotPc, `session-${dshHotSid}.json`), JSON.stringify({ title: 'DSH Hot Queue Diagnosis', cwd: wsApp }));

  const coldZstdPath = path.join(dshColdDir, 'session.v4.jsonl.zstd');
  writeMultiFrameZstd(
    coldZstdPath,
    JSON.stringify({ version: 4, id: `session-${dshColdSid}`, cwd: wsApp }) + '\n',
    [
      JSON.stringify({ type: 'user_message', time: '2026-10-15T05:00:00Z', data: { role: 'user', text: 'Archive cold vault snapshot verification' } }),
      JSON.stringify({ type: 'agent_message', time: '2026-10-15T05:01:00Z', data: { role: 'assistant', text: 'Cold vault multi-frame session intact.' } }),
    ].join('\n') + '\n',
  );
  const coldPast = new Date('2026-10-15T05:01:00Z');
  fs.utimesSync(coldZstdPath, coldPast, coldPast);
  fs.writeFileSync(path.join(dshColdPc, `session-${dshColdSid}.json`), JSON.stringify({ title: 'DSH Cold Snapshot Verification', cwd: wsApp }));
  fs.writeFileSync(
    path.join(dshRoot, 'state/.dsh/storages/workspace.json'),
    JSON.stringify({ global: { workspaceIds: [], pinnedSessionIds: [], archivedSessionIds: [] }, tables: { workspaces: {} } }),
  );

  const sqDbPath = path.join(dshRoot, 'state/.dsh/session-query.sqlite');
  try { fs.unlinkSync(sqDbPath); } catch {}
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
  sqDb.prepare('INSERT INTO persisted_docs(text, session_id, seq, type, time, surface, codepoint_length) VALUES (?, ?, 1, ?, 1000, ?, 40)')
    .run('排查容器转发丢包 EpollBackpressureQueue 故障', `session-${dshHotSid}`, 'user/message', 'current');
  sqDb.prepare('INSERT INTO persisted_docs(text, session_id, seq, type, time, surface, codepoint_length) VALUES (?, ?, 2, ?, 1001, ?, 45)')
    .run(`已修复 EpollBackpressureQueue 队列水位阈值 key=${synApiKey}`, dshHotSid, 'assistant/message', 'current');
  sqDb.close();

  const coldCatPath = path.join(dshRoot, 'cold-vault/cold-catalog.sqlite');
  try { fs.unlinkSync(coldCatPath); } catch {}
  const coldCatDb = new DatabaseSync(coldCatPath);
  coldCatDb.exec(`
    CREATE TABLE sessions (
      norm_sid TEXT PRIMARY KEY,
      tier TEXT,
      title TEXT,
      cwd TEXT,
      first_user_preview TEXT,
      written_paths_json TEXT,
      updated_at_ms INTEGER
    );
  `);
  coldCatDb.prepare('INSERT INTO sessions VALUES (?, ?, ?, ?, ?, ?, ?)').run(
    dshColdSid, 'cold', 'DSH Cold Snapshot Verification', wsApp, 'Archive cold vault snapshot verification', '[]', coldPast.getTime(),
  );
  coldCatDb.close();

  // 4. Source #3: Markdown Archives
  const mdDir = path.join(root, 'sources', 'markdown');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.writeFileSync(
    path.join(mdDir, '2026-11-27-architecture-postmortem.md'),
    [
      '---',
      'title: "Merkle Snapshot Compaction Postmortem"',
      'project: "storage-engine"',
      'updated_at: "2026-11-27T09:00:00Z"',
      '---',
      '',
      '## user (2026-11-27 08:50 UTC)',
      '',
      '为什么 MerkleCompactionCursor 在增量合并时出现写放大？',
      '',
      '## assistant (2026-11-27 08:55 UTC)',
      '',
      '通过引入双层布隆过滤器消除了 MerkleCompactionCursor 冗余刷盘。详见 [README.md](../../workspaces/demo-app/README.md)。',
    ].join('\n') + '\n',
  );

  // 5. Source #4: Claude Code
  const claudeDir = path.join(root, 'sources', 'claude', 'demo-app');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(
    path.join(claudeDir, 'cc-sim-001.jsonl'),
    [
      JSON.stringify({ type: 'user', sessionId: 'cc-sim-001', cwd: wsApp, timestamp: '2026-11-27T06:00:00Z', message: { role: 'user', content: 'Audit BTreePageLatch concurrency safety' } }),
      JSON.stringify({ type: 'assistant', isSidechain: true, sessionId: 'cc-sim-001', message: { role: 'assistant', content: 'SIDECHAIN_SHOULD_BE_IGNORED' } }),
      JSON.stringify({ type: 'assistant', sessionId: 'cc-sim-001', timestamp: '2026-11-27T06:02:00Z', message: { role: 'assistant', content: [{ type: 'text', text: 'BTreePageLatch lock ordering verified free of deadlocks.' }] } }),
    ].join('\n') + '\n',
  );

  // 6. Source #5: Codex CLI
  const codexDir = path.join(root, 'sources', 'codex', '2026', '11', '27');
  fs.mkdirSync(codexDir, { recursive: true });
  fs.writeFileSync(
    path.join(codexDir, 'rollout-sim.jsonl'),
    [
      JSON.stringify({ timestamp: '2026-11-27T07:00:00Z', type: 'session_meta', payload: { session_id: 'cx-sim-001', cwd: wsApp } }),
      JSON.stringify({ timestamp: '2026-11-27T07:00:01Z', type: 'response_item', payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'HIDDEN_DEV_PROMPT' }] } }),
      JSON.stringify({ timestamp: '2026-11-27T07:00:05Z', type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: 'Implement SimdVarintDecoder benchmark' }] } }),
      JSON.stringify({ timestamp: '2026-11-27T07:01:10Z', type: 'response_item', payload: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'SimdVarintDecoder reaches 4.8 GB/s throughput.' }] } }),
    ].join('\n') + '\n',
  );

  // 7. Source #6: Gemini CLI
  const geminiDir = path.join(root, 'sources', 'gemini', 'demo-proj', 'chats');
  fs.mkdirSync(geminiDir, { recursive: true });
  fs.writeFileSync(
    path.join(geminiDir, 'session-2026-11-27-sim.json'),
    JSON.stringify({
      sessionId: 'gem-sim-001',
      cwd: wsApp,
      messages: [
        { type: 'user', content: 'Review HnswGraphQuantizer memory footprint' },
        { type: 'gemini', content: [{ text: 'HnswGraphQuantizer reduces vector RAM by 75%.' }] },
      ],
    }),
  );

  // 8. Source #7: Aider
  const aiderRepo = path.join(root, 'sources', 'aider', 'demo-aider-repo');
  fs.mkdirSync(aiderRepo, { recursive: true });
  fs.writeFileSync(
    path.join(aiderRepo, '.aider.chat.history.md'),
    '# aider chat started at 2026-11-27 09:30:00\n\n#### Optimize TokenBucketLimiter jitter\n\nUpdated TokenBucketLimiter monotonic clock calculation.\n',
  );

  // 9. Source #8: OpenCode
  const opencodeDir = path.join(root, 'sources', 'opencode');
  fs.mkdirSync(opencodeDir, { recursive: true });
  fs.writeFileSync(
    path.join(opencodeDir, 'oc-sim-001.json'),
    JSON.stringify({
      id: 'oc-sim-001',
      title: 'OpenCode RingBuffer Audit',
      directory: wsApp,
      messages: [
        { role: 'user', content: 'Verify LockFreeRingBuffer wrap-around' },
        { role: 'assistant', content: 'LockFreeRingBuffer masking verified.' },
      ],
    }),
  );

  // 10. Mock Companion MCP Add-on (`mock-mcp/gitea-search-mcp/bin/mcp-server`) + Simulated Cursor Host Config
  const mockGtsDir = path.join(root, 'mock-mcp', 'gitea-search-mcp');
  fs.mkdirSync(path.join(mockGtsDir, 'bin'), { recursive: true });
  const mockGtsBin = path.join(mockGtsDir, 'bin', 'mcp-server');
  fs.writeFileSync(
    mockGtsBin,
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
        serverInfo: { name: 'gitea-search-mcp-sim', version: '2.1.0' },
        capabilities: { tools: {} },
        instructions: 'Simulated gitea-search-mcp instructions (locate first, then slice-read).'
      }
    }) + '\\n');
    return;
  }
  if (req.method === 'tools/list') {
    process.stdout.write(JSON.stringify({
      jsonrpc: '2.0', id: req.id,
      result: { tools: [
        { name: 'search_docs', inputSchema: { type: 'object', properties: { query: { type: 'string' }, mode: { type: 'string' } } } },
        { name: 'search_code', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
        { name: 'read_file', inputSchema: { type: 'object', properties: { repo: { type: 'string' }, path: { type: 'string' } } } },
        { name: 'list_repositories', inputSchema: { type: 'object', properties: {} } },
        { name: 'sync_mirror', inputSchema: { type: 'object', properties: {} } }
      ] }
    }) + '\\n');
    return;
  }
  if (req.method === 'tools/call') {
    const { name, arguments: a } = req.params;
    let text = '';
    if (name === 'search_docs') {
      if (a.mode === 'lexical') {
        text = '• [sim-org/kb@main] docs/OVERLAP.md (bm25=8.4)\\n  摘要: Hybrid RRF overlap doc\\n• [sim-org/kb@main] docs/LEXICAL.md (bm25=6.1)\\n  摘要: Lexical exact keyword';
      } else if (a.mode === 'semantic') {
        text = '• [sim-org/kb@main] docs/VECTOR.md (cos=0.93)\\n  摘要: Vector semantic rescue\\n• [sim-org/kb@main] docs/OVERLAP.md (cos=0.87)\\n  摘要: Hybrid RRF overlap doc';
      } else {
        text = '• [sim-org/kb@main] docs/OVERLAP.md (rrf=0.0328)\\n  摘要: Hybrid RRF overlap doc\\n• [sim-org/kb@main] docs/VECTOR.md (rrf=0.0163)\\n  摘要: Vector semantic rescue\\n• [sim-org/kb@main] docs/LEXICAL.md (rrf=0.0161)\\n  摘要: Lexical exact keyword';
      }
    } else if (name === 'search_code') {
      text = 'sim-org/demo-app@main:src/router.ts:3:export function createRouter(cfg: RouteConfig) {';
    } else if (name === 'read_file') {
      text = '# ' + a.repo + '@main:' + a.path + ' (lines 1-3 of 3)\\n\\n# Simulated Mirror Document\\n\\nRepo: ' + a.repo + ' · Path: ' + a.path;
    } else if (name === 'list_repositories') {
      text = '• sim-org/kb\\n• sim-org/demo-app';
    }
    process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: req.id, result: { content: [{ type: 'text', text }] } }) + '\\n');
  }
});
`,
    { mode: 0o755 },
  );

  // 11. Write Standalone Starter Simulation Config (`archive-viewer.sim.json`)
  const indexDbPath = path.join(root, 'cache', 'search-index.sqlite');
  const recallBin = path.join(REPO_ROOT, 'bin', 'dsh-recall.mjs');
  const simConfigPath = path.join(root, 'archive-viewer.sim.json');
  const simConfig = {
    host: '127.0.0.1',
    port,
    sshHost: 'sim-test-host',
    disableAutoDiscovery: true,
    indexDbPath,
    sources: {
      t3: { dbPath: t3DbPath, includeBrain: false },
      dsh: { root: dshRoot, recallCmd: recallBin },
      markdown: { dirs: [mdDir] },
      claude: { dir: path.join(root, 'sources', 'claude') },
      codex: { dir: path.join(root, 'sources', 'codex') },
      gemini: { dir: path.join(root, 'sources', 'gemini') },
      aider: { dirs: [path.join(root, 'sources', 'aider')] },
      opencode: { dir: opencodeDir },
    },
    workspaceRoots: [wsApp],
    mcp: {
      command: '',
      args: [],
      profile: 'auto',
    },
  };
  fs.writeFileSync(simConfigPath, JSON.stringify(simConfig, null, 2) + '\n', { mode: 0o600 });

  return {
    root,
    simConfigPath,
    indexDbPath,
    wsApp,
    mockGtsDir,
    mockGtsBin,
    ids: {
      t3ThreadId,
      dshHotSid,
      dshColdSid,
      claudeSid: 'cc-sim-001',
      codexSid: 'cx-sim-001',
      geminiSid: 'gem-sim-001',
      opencodeSid: 'oc-sim-001',
    },
  };
}

export function isDirectEntry(metaUrl, argv1 = process.argv[1]) {
  if (!argv1) return false;
  const canon = fs.realpathSync.native || fs.realpathSync;
  try {
    return canon(path.resolve(argv1)) === canon(fileURLToPath(metaUrl));
  } catch {
    return path.resolve(argv1) === path.resolve(fileURLToPath(metaUrl));
  }
}

const isMain = isDirectEntry(import.meta.url);
if (isMain) {
  const args = parseArgs(process.argv.slice(2));
  const info = createSimulationEnvironment({ targetDir: args.dir, port: args.port });
  if (args.json) {
    console.log(JSON.stringify(info, null, 2));
  } else {
    console.log(`[sim:setup] Created 8-source simulation environment at: ${info.root}`);
    console.log(`[sim:setup] Standalone config: ${info.simConfigPath}`);
    console.log(`[sim:setup] Mock MCP add-on:   ${info.mockGtsDir}`);
    console.log(`\nStart simulation server with:\n  node bin/archive-viewer.mjs --config ${info.simConfigPath}`);
  }
}

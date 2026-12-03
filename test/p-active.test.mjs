import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';

import { renderSessionMarkdown } from '../lib/core/export.mjs';
import { McpStdioBridge } from '../lib/mcp/bridge.mjs';
import { McpHttpBridge } from '../lib/mcp/http-bridge.mjs';
import * as onboardingMod from '../lib/mcp/onboarding.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';
import { createFileBackedSource } from '../lib/sources/file-source-core.mjs';
import { createT3Adapter } from '../lib/sources/t3-adapter.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('..', import.meta.url)));
const SYN_GH_SECRET = 'ghp_' + 'PActiveContractSecretToken1234567890';
const SYN_OPENAI_SECRET = 'sk-proj-' + 'PActiveContractOpenAiKey1234567890';

function buildFullV2T3Fixture(dir) {
  const dbPath = path.join(dir, 'statev2.sqlite');
  const wsActive = path.join(dir, 'ws-active');
  const wsEmpty = path.join(dir, 'ws-empty');
  fs.mkdirSync(wsActive, { recursive: true });
  fs.mkdirSync(wsEmpty, { recursive: true });

  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      workspace_root TEXT NOT NULL,
      deleted_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      default_provider TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      archived_at TEXT,
      deleted_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_messages (
      message_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      role TEXT NOT NULL,
      streaming INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_runs (
      run_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      ordinal INTEGER NOT NULL,
      provider TEXT NOT NULL,
      status TEXT NOT NULL,
      requested_at TEXT NOT NULL,
      completed_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_turn_items (
      turn_item_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      run_id TEXT,
      ordinal INTEGER NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      payload_json TEXT NOT NULL
    );
    CREATE TABLE orchestration_v2_projection_runtime_requests (
      runtime_request_id TEXT PRIMARY KEY,
      thread_id TEXT NOT NULL,
      node_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      resolved_at TEXT,
      payload_json TEXT NOT NULL
    );
    CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(text, tokenize='trigram');
  `);

  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p-main', 'ActiveProj', wsActive);
  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p-empty', 'ZeroSessionsProj', wsEmpty);
  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p-subonly', 'SubagentOnlyProj', wsEmpty);

  // 1) First-turn running main thread (1 user prompt, 0 committed assistant reply, 1 streaming assistant draft)
  db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(
    'tid-running-main',
    'p-main',
    `Deploy active monitor ${SYN_GH_SECRET}`,
    'antigravity',
    '2026-12-02T07:00:00.000Z',
    '2026-12-02T07:02:00.000Z',
    JSON.stringify({ modelSelection: { model: 'gemini-4-carbon' }, lineage: { parentThreadId: null, relationshipToParent: null } }),
  );
  db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, 0, ?, ?, ?)').run(
    'm-u1',
    'tid-running-main',
    'run-main-1',
    'user',
    '2026-12-02T07:00:01.000Z',
    '2026-12-02T07:00:01.000Z',
    JSON.stringify({ createdBy: 'user', text: 'Implement active tasks panel' }),
  );
  db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, 1, ?, ?, ?)').run(
    'm-s1',
    'tid-running-main',
    'run-main-1',
    'assistant',
    '2026-12-02T07:02:10.000Z',
    '2026-12-02T07:02:20.000Z',
    JSON.stringify({ text: `Drafting UI layout with key ${SYN_OPENAI_SECRET}` }),
  );
  db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, ?, ?, ?, NULL, ?)').run(
    'run-main-1',
    'tid-running-main',
    'antigravity',
    'running',
    '2026-12-02T07:00:01.000Z',
    JSON.stringify({ startedAt: '2026-12-02T07:00:02.000Z', model: 'gemini-4-carbon' }),
  );
  // Queued follow-up run on same thread (should increment queuedCount without duplicating thread card)
  db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 2, ?, ?, ?, NULL, ?)').run(
    'run-main-2',
    'tid-running-main',
    'antigravity',
    'queued',
    '2026-12-02T07:01:00.000Z',
    JSON.stringify({}),
  );
  for (let i = 1; i <= 6; i++) {
    db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, ?, ?, ?, ?, ?)').run(
      `ti-main-${i}`,
      'tid-running-main',
      'run-main-1',
      i,
      i === 6 ? 'command_execution' : 'dynamic_tool',
      i === 6 ? 'running' : 'completed',
      `2026-12-02T07:02:0${i}.000Z`,
      JSON.stringify({
        title: i === 6 ? `Run check with ${SYN_GH_SECRET}` : `Step ${i} Read file`,
        toolName: 'Read',
      }),
    );
  }

  // 2) Delegated subagent thread currently running
  db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(
    'tid-subagent-1',
    'p-subonly',
    'Adversarial Review Pass 1',
    'codex',
    '2026-12-02T07:01:00.000Z',
    '2026-12-02T07:02:30.000Z',
    JSON.stringify({
      lineage: { parentThreadId: 'tid-running-main', relationshipToParent: 'subagent', rootThreadId: 'tid-running-main' },
    }),
  );
  db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, ?, ?, ?, NULL, ?)').run(
    'run-sub-1',
    'tid-subagent-1',
    'codex',
    'running',
    '2026-12-02T07:01:00.000Z',
    JSON.stringify({ startedAt: '2026-12-02T07:01:02.000Z', model: 'gpt-6.2-sol' }),
  );
  db.prepare('INSERT INTO orchestration_v2_projection_turn_items VALUES (?, ?, ?, 1, ?, ?, ?, ?)').run(
    'ti-sub-1',
    'tid-subagent-1',
    'run-sub-1',
    'file_search',
    'completed',
    '2026-12-02T07:02:35.000Z',
    JSON.stringify({ title: 'Searched contract invariants' }),
  );

  // 3) Thread waiting on pending runtime approval / user_input request (even though run.status = 'running')
  db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(
    'tid-waiting-1',
    'p-main',
    'Confirm Schema Migration',
    'antigravity',
    '2026-12-02T06:55:00.000Z',
    '2026-12-02T07:01:30.000Z',
    JSON.stringify({}),
  );
  db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, ?, ?, ?, NULL, ?)').run(
    'run-wait-1',
    'tid-waiting-1',
    'antigravity',
    'running',
    '2026-12-02T06:55:01.000Z',
    JSON.stringify({ startedAt: '2026-12-02T06:55:02.000Z' }),
  );
  db.prepare('INSERT INTO orchestration_v2_projection_runtime_requests VALUES (?, ?, ?, ?, ?, ?, NULL, ?)').run(
    'req-wait-1',
    'tid-waiting-1',
    'node-1',
    'user_input',
    'pending',
    '2026-12-02T07:01:40.000Z',
    JSON.stringify({ kind: 'user_input' }),
  );

  // 4) Stale zombie running thread (> 30m without activity)
  db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(
    'tid-stale-1',
    'p-main',
    'Abandoned Old Run',
    'antigravity',
    '2026-12-02T05:00:00.000Z',
    '2026-12-02T05:10:00.000Z',
    JSON.stringify({}),
  );
  db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, ?, ?, ?, NULL, ?)').run(
    'run-stale-1',
    'tid-stale-1',
    'antigravity',
    'running',
    '2026-12-02T05:00:01.000Z',
    JSON.stringify({ startedAt: '2026-12-02T05:00:02.000Z' }),
  );

  // 5) Completed historical thread (must NOT appear in listActiveTasks, activeRun === null)
  db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(
    'tid-done-1',
    'p-main',
    'Completed Audit Session',
    'antigravity',
    '2026-12-01T10:00:00.000Z',
    '2026-12-01T10:15:00.000Z',
    JSON.stringify({}),
  );
  db.prepare('INSERT INTO orchestration_v2_projection_runs VALUES (?, ?, 1, ?, ?, ?, ?, ?)').run(
    'run-done-1',
    'tid-done-1',
    'antigravity',
    'completed',
    '2026-12-01T10:00:01.000Z',
    '2026-12-01T10:15:00.000Z',
    JSON.stringify({ startedAt: '2026-12-01T10:00:02.000Z' }),
  );
  db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, 0, ?, ?, ?)').run(
    'm-done-1',
    'tid-done-1',
    'run-done-1',
    'assistant',
    '2026-12-01T10:14:55.000Z',
    '2026-12-01T10:14:55.000Z',
    JSON.stringify({ text: 'Audit finished.' }),
  );

  db.close();
  return { dbPath, wsActive, wsEmpty };
}

test('AT-1 + AT-2 + BUG-11 (Backend): T3 listActiveTasks, getSessionDetail activeRun/streamingDraft, /api/active-tasks, and 0-session group filtering', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-p-active-t3-'));
  let srv = null;
  t.after(async () => {
    if (srv) await new Promise(r => srv.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const { dbPath, wsEmpty } = buildFullV2T3Fixture(tmp);
  const adapter = createT3Adapter({ dbPath, includeBrain: false });

  // E1: Capability & active tasks extraction
  assert.equal(adapter.capabilities.activeTasks, true, 't3 adapter must declare capabilities.activeTasks = true');
  assert.equal(typeof adapter.listActiveTasks, 'function', 't3 adapter must expose listActiveTasks()');

  const fixedNowMs = Date.parse('2026-12-02T07:03:00.000Z');
  const tasks = adapter.listActiveTasks({ nowMs: fixedNowMs, staleAfterMs: 30 * 60 * 1000 });
  assert.equal(tasks.length, 4, 'must include running main, running subagent, waiting main, and stale main (deduped by thread_id)');

  // Order: non-stale waiting first -> non-stale running -> stale last
  assert.equal(tasks[0].id, 'tid-waiting-1');
  assert.equal(tasks[0].state, 'waiting');
  assert.equal(tasks[0].pendingKind, 'user_input');
  assert.equal(tasks[0].stale, false);

  const subTask = tasks.find(x => x.id === 'tid-subagent-1');
  assert.ok(subTask, 'subagent running thread must appear in listActiveTasks');
  assert.equal(subTask.isSubagent, true);
  assert.equal(subTask.parentThreadId, 'tid-running-main');
  assert.equal(subTask.state, 'running');
  assert.match(subTask.latestAction, /Searched contract invariants/);

  const mainTask = tasks.find(x => x.id === 'tid-running-main');
  assert.ok(mainTask);
  assert.equal(mainTask.queuedCount, 1, 'queued follow-up run must be counted in queuedCount');
  assert.doesNotMatch(mainTask.title, new RegExp(SYN_GH_SECRET), 'active task title must be redacted');
  assert.doesNotMatch(mainTask.latestAction, new RegExp(SYN_GH_SECRET), 'active task latestAction must be redacted');

  const staleTask = tasks[tasks.length - 1];
  assert.equal(staleTask.id, 'tid-stale-1');
  assert.equal(staleTask.stale, true, 'task idle >30m must be marked stale and sorted last');

  // E6: getSessionDetail includes activeRun (<=5 chronological redacted steps + redacted streamingDraft)
  const liveDetail = adapter.getSessionDetail('tid-running-main');
  assert.ok(liveDetail.activeRun, 'running session detail must include activeRun');
  assert.equal(liveDetail.activeRun.state, 'running');
  assert.equal(liveDetail.activeRun.queuedCount, 1);
  assert.equal(liveDetail.activeRun.steps.length, 5, 'activeRun.steps must cap at latest 5 turn_items');
  assert.match(liveDetail.activeRun.steps[0].summary, /Step 2/);
  assert.match(liveDetail.activeRun.steps[4].summary, /Run check/);
  assert.doesNotMatch(liveDetail.activeRun.steps[4].summary, new RegExp(SYN_GH_SECRET));
  assert.ok(liveDetail.activeRun.streamingDraft, 'must include redacted streaming assistant draft');
  assert.doesNotMatch(liveDetail.activeRun.streamingDraft.text, new RegExp(SYN_OPENAI_SECRET));
  assert.equal(liveDetail.messages.length, 1, 'completed messages array must still exclude streaming=1 drafts');

  const doneDetail = adapter.getSessionDetail('tid-done-1');
  assert.equal(doneDetail.activeRun, null, 'completed session must have activeRun: null');

  // BUG-11: listGroups excludes 0-session and subagent-only projects, while getWorkspaceRoots retains valid workspaces
  const groups = adapter.listGroups();
  assert.deepEqual(
    groups.map(g => g.id),
    ['ActiveProj'],
    'T3 listGroups must exclude 0-thread ZeroSessionsProj and subagent-only SubagentOnlyProj',
  );
  const wsRoots = adapter.getWorkspaceRoots();
  assert.equal(
    wsRoots.some(r => r.path === wsEmpty),
    true,
    'getWorkspaceRoots must still expose valid non-deleted project workspaces',
  );

  // E2: HTTP GET & HEAD /api/active-tasks with auth enforcement
  const created = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    t3Db: dbPath,
    authToken: 'test-tok-123',
  });
  srv = created.server;
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  const unauth = await fetch(`${base}/api/active-tasks`);
  assert.equal(unauth.status, 401);

  const authHeaders = { Authorization: 'Bearer test-tok-123' };
  const headRes = await fetch(`${base}/api/active-tasks`, { method: 'HEAD', headers: authHeaders });
  assert.equal(headRes.status, 200);
  assert.equal(await headRes.text(), '');

  const apiRes = await fetch(`${base}/api/active-tasks`, { headers: authHeaders });
  assert.equal(apiRes.status, 200);
  const body = await apiRes.json();
  assert.equal(body.ok, true);
  assert.equal(body.count, 4);
  assert.equal(body.waitingCount, 1);
  assert.equal(body.items.some(x => x.id === 'tid-subagent-1'), true);
});

test('BUG-11 (File Source): empty and undefined group values normalize to "default" without crashing listGroups', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-p-active-grp-'));
  try {
    const f1 = path.join(tmp, 'a.md');
    const f2 = path.join(tmp, 'b.md');
    fs.writeFileSync(f1, 'hello', 'utf8');
    fs.writeFileSync(f2, 'world', 'utf8');
    const src = createFileBackedSource({
      id: 'custom-md',
      label: 'Custom MD',
      scopeRoots: [tmp],
      scanCatalog() {
        return [
          { id: 'item-undef', title: 'Undef Group', group: undefined, filePath: f1, updatedAt: '2026-12-02T01:00:00Z' },
          { id: 'item-empty', title: 'Empty Group', group: '   ', filePath: f2, updatedAt: '2026-12-02T02:00:00Z' },
        ];
      },
      parseSession(rec) {
        return { ...rec, messages: [{ role: 'user', text: 'content' }] };
      },
    });

    const groups = src.listGroups();
    assert.deepEqual(groups, [{ id: 'default', label: 'default', count: 2 }]);
    const filtered = src.listSessions({ group: 'default' });
    assert.equal(filtered.total, 2);
    assert.equal(filtered.items.length, 2);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('BUG-01: renderSessionMarkdown YAML sanitization + HTTP /export.md & CLI export options passthrough', async t => {
  const injectedDetail = {
    source: 't3"\ninjected_src: "bad',
    id: 'sid-1"\ninjected_id: "bad',
    title: 'Normal Title',
    group: 'grp',
    workspace: '/work/app\\',
    createdAt: `2026-12-02T01:00:00Z"\ninjected_created: "${SYN_GH_SECRET}\\`,
    updatedAt: '2026-12-02T02:00:00Z"\ninjected_updated: "evil\\',
    messages: [{ role: 'user', createdAt: '2026-12-02T01:00:05Z', text: 'Hello export' }],
  };
  const sanitizedMd = renderSessionMarkdown(injectedDetail);
  const fmMatch = sanitizedMd.match(/^---\n([\s\S]*?)\n---\n/);
  assert.ok(fmMatch, 'frontmatter block must remain well-formed');
  const fmLines = fmMatch[1].split('\n');
  assert.equal(fmLines.some(l => l.startsWith('injected_')), false, 'newlines in timestamps/ids must never inject new YAML keys');
  for (const line of fmLines) {
    assert.equal(/\\"$/.test(line), false, `YAML line must not end with escaped quote: ${line}`);
  }
  assert.doesNotMatch(sanitizedMd, new RegExp(SYN_GH_SECRET), 'secrets inside createdAt must be redacted');

  // HTTP + CLI passthrough
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-p-active-exp-'));
  let srv = null;
  t.after(async () => {
    if (srv) await new Promise(r => srv.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
  const mdDir = path.join(tmp, 'md');
  fs.mkdirSync(mdDir, { recursive: true });
  fs.writeFileSync(
    path.join(mdDir, 'note.md'),
    '---\ntitle: Export Wire Test\ncreated_at: 2026-12-01T10:00:00Z\n---\n\n## **user** (2026-12-01 10:00:00 UTC)\n\nCheck export flags.\n',
    'utf8',
  );

  const created = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    mdDirs: [mdDir],
    localIndex: false,
  });
  srv = created.server;
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  const list = await (await fetch(`${base}/api/sources/markdown/sessions`)).json();
  const sid = list.items[0].id;

  const noFmNoTs = await fetch(`${base}/api/sources/markdown/sessions/${sid}/export.md?frontmatter=0&timestamps=0`);
  assert.equal(noFmNoTs.status, 200);
  const exportedHttp = await noFmNoTs.text();
  assert.doesNotMatch(exportedHttp, /^---/, 'HTTP frontmatter=0 must strip YAML frontmatter');
  assert.doesNotMatch(exportedHttp, /> Time:/, 'HTTP timestamps=0 must strip header Time line');

  const badParam = await fetch(`${base}/api/sources/markdown/sessions/${sid}/export.md?frontmatter=maybe`);
  assert.equal(badParam.status, 400, 'invalid boolean export query param must return 400');

  const cliBin = path.join(ROOT, 'bin', 'archive-viewer.mjs');
  const cliOut = spawnSync(
    process.execPath,
    [cliBin, 'export', 'markdown', sid, '--md-dir', mdDir, '--no-local-index', '--no-auto-discover', '--no-frontmatter', '--no-timestamps'],
    { encoding: 'utf8' },
  );
  assert.equal(cliOut.status, 0, `CLI export failed: ${cliOut.stderr}`);
  assert.doesNotMatch(cliOut.stdout, /^---/, 'CLI --no-frontmatter must strip YAML frontmatter');
  assert.doesNotMatch(cliOut.stdout, /> Time:/, 'CLI --no-timestamps must strip Time line');
});

test('BUG-02: McpStdioBridge exponential backoff auto-reconnect + McpHttpBridge session-expired single re-handshake', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-p-active-mcp-'));
  let httpSrv = null;
  let stdioBridge = null;
  let httpBridge = null;
  t.after(async () => {
    if (stdioBridge) stdioBridge.close();
    if (httpBridge) httpBridge.close();
    if (httpSrv) await new Promise(r => httpSrv.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  // 1) Stdio bridge: first spawn connects then crashes after 40ms with code 255; second spawn stays healthy
  const stateFile = path.join(tmp, 'spawn-count.txt');
  const mockStdioScript = path.join(tmp, 'mock-stdio-mcp.mjs');
  fs.writeFileSync(
    mockStdioScript,
    `
    import fs from 'node:fs';
    const stateFile = process.argv[2];
    const n = (fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, 'utf8')) : 0) + 1;
    fs.writeFileSync(stateFile, String(n));
    let buf = '';
    process.stdin.setEncoding('utf8').on('data', chunk => {
      buf += chunk;
      let idx;
      while ((idx = buf.indexOf('\\n')) >= 0) {
        const line = buf.slice(0, idx).trim();
        buf = buf.slice(idx + 1);
        if (!line) continue;
        const msg = JSON.parse(line);
        if (msg.method === 'initialize') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'mock', version: '1.0' } }
          }) + '\\n');
        } else if (msg.method === 'tools/list') {
          process.stdout.write(JSON.stringify({
            jsonrpc: '2.0',
            id: msg.id,
            result: { tools: [{ name: 'search_docs', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }] }
          }) + '\\n');
          if (n === 1) {
            setTimeout(() => {
              process.stderr.write('Timeout, remote peer not responding.\\n');
              process.exit(255);
            }, 35);
          }
        }
      }
    });
    `,
    'utf8',
  );

  stdioBridge = new McpStdioBridge({
    command: process.execPath,
    args: [mockStdioScript, stateFile],
    autoReconnect: true,
    reconnectDelaysMs: [40, 80],
  });
  await stdioBridge.ensureConnected();
  assert.equal(stdioBridge.ready, true);

  // Wait for child #1 exit (at ~35ms) + background reconnect #2 (at +40ms)
  const deadline = Date.now() + 2500;
  while (Date.now() < deadline) {
    const spawns = fs.existsSync(stateFile) ? Number(fs.readFileSync(stateFile, 'utf8')) : 0;
    if (spawns >= 2 && stdioBridge.ready === true && stdioBridge.lastError === null) break;
    await new Promise(r => setTimeout(r, 25));
  }
  assert.equal(Number(fs.readFileSync(stateFile, 'utf8')), 2, 'McpStdioBridge must auto-respawn in background');
  assert.equal(stdioBridge.ready, true, 'McpStdioBridge must restore ready=true after background reconnect');
  assert.equal(stdioBridge.lastError, null, 'McpStdioBridge must clear stale lastError after background reconnect');
  stdioBridge.close();

  // 2) HTTP bridge: server expires session with 400 (and 401), bridge transparently re-handshakes once
  let activeServerSid = 'sess-v1';
  let initCalls = 0;
  let rejectAllAuth = false;
  httpSrv = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const msg = JSON.parse(raw || '{}');
    if (rejectAllAuth) {
      res.writeHead(401, { 'Content-Type': 'text/plain' });
      res.end('Invalid static bearer token');
      return;
    }
    const clientSid = req.headers['mcp-session-id'];
    if (msg.method === 'initialize') {
      initCalls++;
      activeServerSid = `sess-v${initCalls}`;
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': activeServerSid });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { protocolVersion: '2025-03-26', capabilities: { tools: {} }, serverInfo: { name: 'http-mock', version: '1.0' } },
      }));
      return;
    }
    if (msg.method === 'notifications/initialized') {
      res.writeHead(202);
      res.end();
      return;
    }
    if (clientSid !== activeServerSid) {
      res.writeHead(400, { 'Content-Type': 'text/plain' });
      res.end('Bad Request: Mcp-Session-Id expired or unknown');
      return;
    }
    if (msg.method === 'tools/list') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': activeServerSid });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { tools: [{ name: 'search_docs', inputSchema: { type: 'object', properties: { query: { type: 'string' } } } }] },
      }));
      return;
    }
    if (msg.method === 'tools/call') {
      res.writeHead(200, { 'Content-Type': 'application/json', 'Mcp-Session-Id': activeServerSid });
      res.end(JSON.stringify({
        jsonrpc: '2.0',
        id: msg.id,
        result: { content: [{ type: 'text', text: `OK:${activeServerSid}` }] },
      }));
    }
  });
  await new Promise(r => httpSrv.listen(0, '127.0.0.1', r));
  const mcpUrl = `http://127.0.0.1:${httpSrv.address().port}/mcp`;

  httpBridge = new McpHttpBridge({ url: mcpUrl });
  const r1 = await httpBridge.callTool('search_docs', { query: 'ping' });
  assert.equal(r1.content[0].text, 'OK:sess-v1');

  // Rotate server session to simulate server restart / session expiry returning HTTP 400
  activeServerSid = 'rotated-away';
  const r2 = await httpBridge.callTool('search_docs', { query: 'after-expiry' });
  assert.equal(r2.content[0].text, 'OK:sess-v2', 'McpHttpBridge must transparently re-handshake once on HTTP 400 expired session');
  assert.equal(httpBridge.lastError, null);
  assert.equal(initCalls, 2);

  // Permanent 401 on initialize must fail closed without infinite loop
  activeServerSid = 'rotated-again';
  rejectAllAuth = true;
  await assert.rejects(() => httpBridge.callTool('search_docs', { query: 'unauth' }), /MCP HTTP 401/);
});

test('BUG-03: isTrustedLocalVenvCli & normalizeMcpLaunchTarget honor explicit platform parameter', () => {
  assert.equal(typeof onboardingMod.isTrustedLocalVenvCli, 'function', 'isTrustedLocalVenvCli must be exported');
  const baseTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-p-active-venv-'));
  try {
    const fakeHome = path.join(baseTmp, 'home-user');
    const repoDir = path.join(fakeHome, 'gitea-search-mcp');
    const binDir = path.join(repoDir, 'bin');
    const winScripts = path.join(repoDir, '.venv', 'Scripts');
    const posixBin = path.join(repoDir, '.venv', 'bin');
    fs.mkdirSync(binDir, { recursive: true, mode: 0o755 });
    fs.mkdirSync(winScripts, { recursive: true, mode: 0o775 });
    fs.mkdirSync(posixBin, { recursive: true, mode: 0o775 });

    fs.writeFileSync(path.join(binDir, 'mcp-server'), '#!/usr/bin/env node\n', { mode: 0o755 });
    const winCli = path.join(winScripts, 'gts.exe');
    const posixCli = path.join(posixBin, 'gts');
    fs.writeFileSync(winCli, 'stub', { mode: 0o775 });
    fs.writeFileSync(posixCli, 'stub', { mode: 0o775 });
    // Explicitly apply group-write bit (bypassing process umask)
    fs.chmodSync(winScripts, 0o775);
    fs.chmodSync(winCli, 0o775);
    fs.chmodSync(posixBin, 0o775);
    fs.chmodSync(posixCli, 0o775);

    // On POSIX rules (`platform: 'linux'`), 0o775 group-writable venv must be rejected
    assert.equal(onboardingMod.isTrustedLocalVenvCli(repoDir, posixCli, 'linux', fakeHome), false);
    // On Windows rules (`platform: 'win32'`), POSIX mode bits are not enforced and repo under homeDir is trusted
    assert.equal(onboardingMod.isTrustedLocalVenvCli(repoDir, winCli, 'win32', fakeHome), true);

    const winNorm = onboardingMod.normalizeMcpLaunchTarget(repoDir, [], { homeDir: fakeHome, platform: 'win32' });
    assert.equal(winNorm.env?.GITEA_SEARCH_CLI, winCli);
  } finally {
    fs.rmSync(baseTmp, { recursive: true, force: true });
  }
});

test('BUG-04: /api/search non-paginated adapter fallback computes true total and hasMore across offsets', async t => {
  let srv = null;
  t.after(async () => {
    if (srv) await new Promise(r => srv.close(r));
  });

  const created = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
  });
  // Register a legacy/minimal adapter that omits `total` and `hasMore`
  const legacyItems = Array.from({ length: 5 }, (_, i) => ({
    id: `leg-${i + 1}`,
    source: 'legacy',
    title: `Legacy Hit ${i + 1}`,
    updatedAt: `2026-12-01T0${i + 1}:00:00Z`,
  }));
  created.registry.adapters.set('legacy', {
    id: 'legacy',
    label: 'Legacy Adapter',
    capabilities: { fts: false, regex: true, roleFilter: false, groups: false },
    isAvailable: () => true,
    health: () => ({ ok: true, id: 'legacy', label: 'Legacy Adapter', available: true, count: 5 }),
    listGroups: () => [],
    listSessions: async () => ({ engine: 'custom', items: legacyItems }),
    searchSessions: async () => ({ engine: 'custom', items: legacyItems }),
    getSessionDetail: async () => null,
    getWorkspaceRoots: () => [],
  });

  srv = created.server;
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;

  const p1 = await (await fetch(`${base}/api/search?q=Legacy&limit=2&offset=0`)).json();
  const leg1 = p1.results.find(r => r.source === 'legacy');
  assert.equal(leg1.count, 2);
  assert.equal(leg1.total, 5, 'non-paginated adapter fallback must report full filtered total (5), not sliced length (2)');
  assert.equal(leg1.hasMore, true, 'hasMore must be true when offset (0) + count (2) < total (5)');

  const p2 = await (await fetch(`${base}/api/search?q=Legacy&limit=2&offset=2`)).json();
  const leg2 = p2.results.find(r => r.source === 'legacy');
  assert.equal(leg2.count, 2);
  assert.equal(leg2.total, 5, 'total must stay 5 on page 2');
  assert.equal(leg2.hasMore, true, 'hasMore must still be true when offset (2) + count (2) < total (5)');
  assert.deepEqual(leg2.items.map(x => x.id), ['leg-3', 'leg-4']);
});

test('AT-1 + AT-2 + BUG-01 + BUG-05 + BUG-08 (Frontend VM): activeTasksPanel, activeRunBanner, reload open session, export UI opts, and file-viewer seqGuard/retry', async () => {
  const indexHtml = fs.readFileSync(path.join(ROOT, 'public', 'index.html'), 'utf8');
  assert.match(indexHtml, /id="activeTasksPanel"/, 'public/index.html must include #activeTasksPanel');

  const elementsById = new Map();
  const makeClassList = el => {
    const set = new Set((el.className || '').split(/\s+/).filter(Boolean));
    const sync = () => { el.className = [...set].join(' '); };
    return {
      add: (...cs) => { cs.forEach(c => c && set.add(c)); sync(); },
      remove: (...cs) => { cs.forEach(c => set.delete(c)); sync(); },
      toggle: (c, force) => {
        const has = force === undefined ? !set.has(c) : Boolean(force);
        if (has) set.add(c); else set.delete(c);
        sync();
        return has;
      },
      contains: c => set.has(c),
    };
  };

  function createElement(tag = 'div', id = '') {
    const listeners = new Map();
    const children = [];
    let html = '';
    const el = {
      tagName: tag.toUpperCase(),
      id,
      className: '',
      style: { setProperty() {}, removeProperty() {} },
      dataset: {},
      attributes: new Map(),
      value: '',
      checked: true,
      disabled: false,
      textContent: '',
      scrollTop: 0,
      isConnected: true,
      options: Array.from({ length: 6 }, () => ({ textContent: '', value: '', disabled: false })),
      get firstElementChild() { return children[0] || null; },
      get children() { return children; },
      get innerHTML() { return html; },
      set innerHTML(val) {
        html = String(val || '');
        children.length = 0;
        // Materialize interactive child elements for querySelectorAll
        const tagRe = /<(div|button|span|input|article|section|tr)\b([^>]*)>/gi;
        let m;
        while ((m = tagRe.exec(html))) {
          const attrs = m[2] || '';
          const idM = attrs.match(/\bid="([^"]+)"/);
          const clsM = attrs.match(/\bclass="([^"]+)"/);
          const child = createElement(m[1], idM ? idM[1] : '');
          if (clsM) {
            child.className = clsM[1];
            child.classList = makeClassList(child);
          }
          for (const dm of attrs.matchAll(/\bdata-([a-z0-9-]+)="([^"]*)"/gi)) {
            const camel = dm[1].replace(/-([a-z])/g, (_, c) => c.toUpperCase());
            child.dataset[camel] = dm[2];
          }
          if (/\bchecked\b/i.test(attrs)) child.checked = true;
          children.push(child);
        }
      },
      setAttribute(k, v) { el.attributes.set(k, String(v)); },
      getAttribute(k) { return el.attributes.get(k) ?? null; },
      appendChild(ch) { children.push(ch); return ch; },
      remove() { el.isConnected = false; if (el.id) elementsById.delete(el.id); },
      focus() {},
      select() {},
      scrollIntoView() {},
      closest() { return null; },
      addEventListener(ev, fn) {
        if (!listeners.has(ev)) listeners.set(ev, []);
        listeners.get(ev).push(fn);
      },
      dispatchEvent(evName, detail = {}) {
        const evt = { preventDefault() {}, stopPropagation() {}, target: el, button: 0, ...detail };
        if (evName === 'click' && typeof el.onclick === 'function') el.onclick(evt);
        if (evName === 'change' && typeof el.onchange === 'function') el.onchange(evt);
        for (const fn of listeners.get(evName) || []) fn(evt);
      },
      click() { el.dispatchEvent('click'); },
      querySelector(sel) {
        if (sel.startsWith('#')) {
          const targetId = sel.slice(1);
          return children.find(c => c.id === targetId) || elementsById.get(targetId) || createElement('div', targetId);
        }
        if (sel === '.vk-node-ico') return children[0] || createElement('span');
        if (sel.startsWith('option[value=')) return { disabled: false };
        return children[0] || createElement('div');
      },
      querySelectorAll(sel) {
        if (sel === '.src-pill') return children.filter(c => c.dataset.src !== undefined);
        if (sel === '.item' || sel === '#list .item') return (elementsById.get('list')?.children || []).filter(c => c.classList.contains('item'));
        if (sel === '[data-active-task-id]') return children.filter(c => c.dataset.activeTaskId !== undefined);
        if (sel === '.vk-node.active' || sel === '.vk-node') return children.filter(c => c.classList.contains('vk-node'));
        return [];
      },
    };
    el.classList = makeClassList(el);
    if (id) elementsById.set(id, el);
    return el;
  }

  // Extract all IDs declared in public/index.html so our VM DOM reflects index.html faithfully
  for (const m of indexHtml.matchAll(/\bid="([^"]+)"/g)) {
    createElement('div', m[1]);
  }
  elementsById.get('mcpMode').value = 'hybrid';
  elementsById.get('mcpScope').value = 'curated';

  let activeTasksPayload = [
    {
      id: 'tid-live-1',
      threadId: 'tid-live-1',
      runId: 'run-1',
      source: 't3',
      sourceLabel: 'T3 Code',
      title: 'Executing P-Active Build',
      group: 'agent-archive-viewer',
      workspace: '/work/aav',
      provider: 'antigravity',
      model: 'gemini-4-carbon',
      status: 'running',
      state: 'running',
      isSubagent: false,
      parentThreadId: null,
      pendingKind: null,
      queuedCount: 0,
      stale: false,
      startedAt: '2026-12-02T07:00:00.000Z',
      requestedAt: '2026-12-02T07:00:00.000Z',
      updatedAt: '2026-12-02T07:02:00.000Z',
      latestAction: '🔧 Ran check-static-invariants',
    },
  ];
  let sessionMsgCount = 1;
  let treeFailOnce = true;
  let pendingSubdirResolve = null;

  const docListeners = new Map();
  const storage = new Map();
  const timers = [];
  const locationObj = { search: '', pathname: '/', hash: '', href: '' };

  const fetchMock = async url => {
    const u = String(url);
    if (u === '/api/health') {
      return { status: 200, ok: true, json: async () => ({ ok: true, version: '0.3.1', sources: [{ id: 't3', label: 'T3 Code', count: 2 }], mcp: { configured: false } }) };
    }
    if (u === '/api/sources') {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          sources: [{ id: 't3', label: 'T3 Code', capabilities: { fts: true, regex: true, roleFilter: true, groups: true, exportMd: true, activeTasks: true } }],
        }),
      };
    }
    if (u === '/api/active-tasks') {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          count: activeTasksPayload.length,
          activeCount: activeTasksPayload.length,
          waitingCount: 0,
          staleCount: 0,
          polledAt: '2026-12-02T07:03:00.000Z',
          hasErrors: false,
          errors: [],
          items: activeTasksPayload,
        }),
      };
    }
    if (u === '/api/fs/roots') {
      return { status: 200, ok: true, json: async () => ({ ok: true, roots: [{ path: '/work/aav', label: 'aav', kind: 'project' }, { path: '/work/other', label: 'other', kind: 'project' }] }) };
    }
    if (u.startsWith('/api/fs/tree?')) {
      const p = new URL('http://x' + u).searchParams.get('path');
      if (p === '/work/aav' || p === '/work/other') {
        return { status: 200, ok: true, json: async () => ({ ok: true, entries: [{ name: 'sub', path: `${p}/sub`, isDir: true }] }) };
      }
      if (p === '/work/aav/sub') {
        if (treeFailOnce) {
          treeFailOnce = false;
          return { status: 500, ok: false, json: async () => ({ ok: false, error: 'Transient EIO' }) };
        }
        if (pendingSubdirResolve === 'hold') {
          return new Promise(resolve => {
            pendingSubdirResolve = () => resolve({ status: 200, ok: true, json: async () => ({ ok: true, entries: [{ name: 'stale.js', path: '/work/aav/sub/stale.js', isDir: false, size: 10 }] }) });
          });
        }
        return { status: 200, ok: true, json: async () => ({ ok: true, entries: [{ name: 'recovered.js', path: '/work/aav/sub/recovered.js', isDir: false, size: 42 }] }) };
      }
    }
    if (u === '/api/sources/t3/groups') {
      return { status: 200, ok: true, json: async () => ({ ok: true, items: [{ id: 'agent-archive-viewer', label: 'agent-archive-viewer', count: 2 }] }) };
    }
    if (u.startsWith('/api/sources/t3/sessions?')) {
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          mode: 'list',
          engine: 'sqlite',
          offset: 0,
          limit: 150,
          total: 1,
          hasMore: false,
          items: [{ id: 'tid-live-1', source: 't3', title: 'Executing P-Active Build', group: 'agent-archive-viewer', messageCount: sessionMsgCount, updatedAt: '2026-12-02T07:02:00Z' }],
        }),
      };
    }
    if (u === '/api/sources/t3/sessions/tid-live-1') {
      const msgs = [{ id: 'm1', role: 'user', createdAt: '2026-12-02T07:00:01Z', text: 'Run P-Active' }];
      if (sessionMsgCount > 1) {
        msgs.push({ id: 'm2', role: 'assistant', createdAt: '2026-12-02T07:04:00Z', text: 'Freshly reloaded reply!' });
      }
      return {
        status: 200,
        ok: true,
        json: async () => ({
          ok: true,
          id: 'tid-live-1',
          source: 't3',
          group: 'agent-archive-viewer',
          title: 'Executing P-Active Build',
          workspace: '/work/aav',
          createdAt: '2026-12-02T07:00:00Z',
          updatedAt: '2026-12-02T07:04:00Z',
          messages: msgs,
          activeRun: activeTasksPayload.length
            ? {
                runId: 'run-1',
                status: 'running',
                state: 'running',
                provider: 'antigravity',
                model: 'gemini-4-carbon',
                startedAt: '2026-12-02T07:00:00Z',
                requestedAt: '2026-12-02T07:00:00Z',
                updatedAt: '2026-12-02T07:02:00Z',
                stale: false,
                pendingKind: null,
                queuedCount: 0,
                steps: [{ id: 's1', type: 'command_execution', status: 'running', summary: '🔧 Ran check-static-invariants', updatedAt: '2026-12-02T07:02:00Z' }],
                streamingDraft: { id: 'sd1', role: 'assistant', createdAt: '2026-12-02T07:02:10Z', updatedAt: '2026-12-02T07:02:10Z', text: 'Streaming live draft...' },
              }
            : null,
        }),
      };
    }
    if (u === '/api/admin/reload') {
      return { status: 200, ok: true, json: async () => ({ ok: true, reloaded: true, version: '0.3.1', sources: [{ id: 't3', label: 'T3 Code', count: 2 }], mcp: { configured: false } }) };
    }
    throw new Error(`Unhandled VM fetch: ${u}`);
  };

  const ctx = {
    window: null,
    document: {
      hidden: false,
      documentElement: { lang: 'zh-CN', setAttribute() {}, style: { setProperty() {} } },
      body: createElement('body'),
      getElementById: id => elementsById.get(id) || null,
      createElement: tag => createElement(tag),
      querySelectorAll: sel => {
        if (sel === '.side-tab') return [elementsById.get('tabSessions'), elementsById.get('tabFiles')].filter(Boolean);
        if (sel === '#list .item') return (elementsById.get('list')?.children || []).filter(c => c.classList.contains('item'));
        return [];
      },
      addEventListener(ev, fn) {
        if (!docListeners.has(ev)) docListeners.set(ev, []);
        docListeners.get(ev).push(fn);
      },
    },
    localStorage: { getItem: k => storage.get(k) ?? null, setItem: (k, v) => storage.set(k, String(v)) },
    sessionStorage: { getItem: k => storage.get('s:' + k) ?? null, setItem: (k, v) => storage.set('s:' + k, String(v)) },
    navigator: { language: 'zh-CN', clipboard: { writeText() {} } },
    location: locationObj,
    history: { replaceState() {} },
    URL,
    URLSearchParams,
    fetch: fetchMock,
    marked: { parse: s => `<p>${s}</p>` },
    DOMPurify: { sanitize: s => s },
    hljs: { highlightElement() {}, getLanguage: () => null },
    setTimeout: fn => {
      const h = { fn, cleared: false, unref() { return h; } };
      timers.push(h);
      return h;
    },
    clearTimeout: h => { if (h) h.cleared = true; },
    setInterval: fn => {
      const h = { fn, cleared: false, unref() { return h; } };
      timers.push(h);
      return h;
    },
    clearInterval: h => { if (h) h.cleared = true; },
    console,
  };
  ctx.window = ctx;
  ctx.globalThis = ctx;
  ctx.window.addEventListener = () => {};

  for (const rel of ['public/i18n.js', 'public/file-viewer.js', 'public/app.js']) {
    vm.runInNewContext(fs.readFileSync(path.join(ROOT, rel), 'utf8'), ctx, { filename: rel });
  }
  await new Promise(r => setTimeout(r, 30));

  // AT-1: #activeTasksPanel is visible with 1 running task
  const panel = elementsById.get('activeTasksPanel');
  assert.equal(panel.classList.contains('vk-hidden'), false, '#activeTasksPanel must unhide when active tasks exist');
  assert.match(elementsById.get('activeTasksList').innerHTML, /Executing P-Active Build/);
  assert.match(elementsById.get('activeTasksList').innerHTML, /Ran check-static-invariants/);

  // Clicking active task opens session and renders AT-2 #activeRunBanner + streaming draft
  const card = elementsById.get('activeTasksList').querySelectorAll('[data-active-task-id]')[0];
  assert.ok(card, 'active task micro-card must carry data-active-task-id');
  card.click();
  await new Promise(r => setTimeout(r, 30));

  const msgHtml = elementsById.get('messages').innerHTML;
  assert.match(msgHtml, /activeRunBanner|aav-active-run-banner/, 'AT-2 must render live activeRun banner inside #messages');
  assert.match(msgHtml, /Streaming live draft/, 'AT-2 must render redacted streamingDraft inside #messages');

  // BUG-01 (Web UI): unchecking frontmatter & timestamps appends query params on #btnExport click
  const chkFm = elementsById.get('chkExportFm');
  const chkTs = elementsById.get('chkExportTs');
  assert.ok(chkFm && chkTs, 'Web UI must expose #chkExportFm and #chkExportTs export option controls');
  chkFm.checked = false;
  chkFm.dispatchEvent('change');
  chkTs.checked = false;
  chkTs.dispatchEvent('change');
  elementsById.get('btnExport').click();
  assert.match(locationObj.href, /frontmatter=0/);
  assert.match(locationObj.href, /timestamps=0/);

  // BUG-05: clicking #btnReload refreshes currently open session (#messages updates with m2)
  sessionMsgCount = 2;
  activeTasksPayload = [];
  elementsById.get('btnReload').click();
  await new Promise(r => setTimeout(r, 40));
  assert.match(elementsById.get('messages').innerHTML, /Freshly reloaded reply!/, 'BUG-05: Reload must refresh open session detail');
  assert.equal(panel.classList.contains('vk-hidden'), true, 'AT-1: #activeTasksPanel must hide (vk-hidden) when 0 active tasks');

  // BUG-08: file-viewer toggleDir error retry + seqGuard on concurrent refreshTree
  const fbHost = createElement('div', 'fbTestHost');
  const fb = ctx.window.ViewerKit.createFileBrowser({
    container: fbHost,
    onSelectFile() {},
    onToast() {},
  });
  await fb.loadRoots('/work/aav');
  const treeBox = fbHost.querySelector('#vkFsTree');
  const subRow = treeBox.children.find(c => c.classList?.contains('vk-node'));
  const subChildren = treeBox.children.find(c => c.classList?.contains('vk-children'));
  assert.ok(subRow && subChildren);

  // 1st expand fails (Transient EIO) -> dataset.loaded must NOT be '1'
  await subRow.onclick();
  assert.notEqual(subChildren.dataset.loaded, '1', 'BUG-08: failed directory load must not lock dataset.loaded = 1');

  // Collapse and 2nd expand retries and succeeds!
  await subRow.onclick(); // collapse
  await subRow.onclick(); // expand again -> succeeds
  assert.equal(subChildren.dataset.loaded, '1', 'BUG-08: retry expand must succeed and mark loaded = 1');
  assert.equal(subChildren.children.some(c => c.dataset?.path === '/work/aav/sub/recovered.js'), true);

  // Stale seqGuard check: start slow subdir expand, call refreshTree() mid-flight, ensure stale result does not mark loaded
  await fb.refreshTree();
  const subRow2 = treeBox.children.find(c => c.classList?.contains('vk-node'));
  const subChildren2 = treeBox.children.find(c => c.classList?.contains('vk-children'));
  // Collapse first since `expanded` remembered `/work/aav/sub`, then clear loaded and hold fetch
  await subRow2.onclick();
  delete subChildren2.dataset.loaded;
  pendingSubdirResolve = 'hold';
  const expandPromise = subRow2.onclick();
  await new Promise(r => setTimeout(r, 10));
  const releaseStale = pendingSubdirResolve;
  pendingSubdirResolve = null;
  await fb.refreshTree(); // increments treeReqSeq!
  releaseStale();
  await expandPromise;
  assert.notEqual(subChildren2.dataset.loaded, '1', 'BUG-08: stale in-flight toggleDir after refreshTree must be discarded by seqGuard');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createT3Adapter } from '../lib/sources/t3-adapter.mjs';
import { createArchiveViewerServer } from '../lib/server.mjs';

function buildFixtureT3Db(dir) {
  const dbPath = path.join(dir, 'statev2.sqlite');
  const attDir = path.join(dir, 'attachments');
  const projDir = path.join(dir, 'demo-project');
  fs.mkdirSync(attDir, { recursive: true });
  fs.mkdirSync(projDir, { recursive: true });
  fs.writeFileSync(path.join(projDir, 'PLAN.md'), '# Demo Plan\n\nSee [Notes](./NOTES.md).\n');
  fs.writeFileSync(path.join(attDir, 'tid1-att1-md.md'), '# Attached Audit Report\n\nAll clear.\n');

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
      updated_at TEXT,
      streaming INTEGER DEFAULT 0,
      payload_json TEXT
    );
    CREATE VIRTUAL TABLE orchestration_v2_message_search USING fts5(text, tokenize='trigram');
  `);

  db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, NULL)').run('p1', 'DemoProj', projDir);
  db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(
    '11111111-2222-4333-8444-555555555555',
    'p1',
    'Plan Vector Search Engine',
    'antigravity',
    '2026-11-26T10:00:00Z',
    '2026-11-26T11:00:00Z',
    JSON.stringify({}),
  );
  // Subagent thread should be filtered out
  db.prepare('INSERT INTO orchestration_v2_projection_threads VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, ?)').run(
    '99999999-2222-4333-8444-555555555555',
    'p1',
    'Subagent Hidden Thread',
    'antigravity',
    '2026-11-26T10:05:00Z',
    '2026-11-26T10:06:00Z',
    JSON.stringify({ lineage: { relationshipToParent: 'subagent' } }),
  );

  const userPayload = {
    createdBy: 'user',
    text: 'Please review [audit.md](t3-context://v1/file/file_ctx_1) and check 中文短词 搜索。',
    context: {
      version: 1,
      records: [{ kind: 'file', contextId: 'file_ctx_1', attachmentId: 'tid1-att1-md', name: 'audit.md' }],
    },
  };
  const asstPayload = {
    text: `Updated [PLAN.md](file://${path.join(projDir, 'PLAN.md')}) with HybridVectorEngine support.`,
  };

  db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, 0, ?)').run(
    'm1', '11111111-2222-4333-8444-555555555555', 'user', '2026-11-26T10:00:01Z', '2026-11-26T10:00:01Z', JSON.stringify(userPayload),
  );
  db.prepare('INSERT INTO orchestration_v2_message_search(rowid, text) VALUES (1, ?)').run(userPayload.text);

  db.prepare('INSERT INTO orchestration_v2_projection_messages VALUES (?, ?, ?, ?, ?, 0, ?)').run(
    'm2', '11111111-2222-4333-8444-555555555555', 'assistant', '2026-11-26T10:01:00Z', '2026-11-26T10:01:00Z', JSON.stringify(asstPayload),
  );
  db.prepare('INSERT INTO orchestration_v2_message_search(rowid, text) VALUES (2, ?)').run(asstPayload.text);
  db.close();

  return { dbPath, attDir, projDir };
}

test('T3 Adapter: FTS5, 2-char CJK fallback, regex, t3-context:// resolution, export, and API', async t => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-t3-'));
  let t3Srv = null;
  t.after(() => {
    if (t3Srv) t3Srv.close();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  const { dbPath, attDir, projDir } = buildFixtureT3Db(tmp);
  const adapter = createT3Adapter({ dbPath, includeBrain: false });

  assert.equal(adapter.isAvailable(), true);
  assert.equal(adapter.health().count, 1); // subagent excluded

  // FTS5 trigram search
  const fts = adapter.searchSessions({ q: 'HybridVectorEngine' });
  assert.equal(fts.engine, 'fts5');
  assert.equal(fts.items.length, 1);

  // 2-char CJK fallback to like-scan
  const cjk = adapter.searchSessions({ q: '搜索' });
  assert.equal(cjk.engine, 'like-scan');
  assert.equal(cjk.items.length, 1);

  // Detail resolves t3-context:// to real attachment file:// URL
  const detail = adapter.getSessionDetail('11111111-2222-4333-8444-555555555555');
  assert.equal(detail.messages.length, 2);
  assert.match(detail.messages[0].text, /file:\/\/\/.*tid1-att1-md\.md/);

  // End-to-end HTTP server verification
  const { server } = createArchiveViewerServer({
    host: '127.0.0.1',
    port: 0,
    disableAutoDiscovery: true,
    t3Db: dbPath,
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  t3Srv = server;
  const base = `http://127.0.0.1:${server.address().port}`;

  // Open attachment .md via /api/fs/file
  const attRes = await fetch(`${base}/api/fs/file?path=${encodeURIComponent(path.join(attDir, 'tid1-att1-md.md'))}`).then(r => r.json());
  assert.equal(attRes.ok, true);
  assert.equal(attRes.isMarkdown, true);
  assert.match(attRes.content, /Attached Audit Report/);

  // DB itself in parent dir MUST remain blocked (403)
  const dbBlocked = await fetch(`${base}/api/fs/file?path=${encodeURIComponent(dbPath)}`);
  assert.equal(dbBlocked.status, 403);

  // Export Markdown endpoint
  const expRes = await fetch(`${base}/api/sources/t3/sessions/11111111-2222-4333-8444-555555555555/export.md`);
  assert.equal(expRes.status, 200);
  const expText = await expRes.text();
  assert.match(expText, /source: "t3"/);
  assert.match(expText, /HybridVectorEngine/);

  // Project PLAN.md readable
  const planRes = await fetch(`${base}/api/fs/file?path=${encodeURIComponent(path.join(projDir, 'PLAN.md'))}`).then(r => r.json());
  assert.equal(planRes.ok, true);
  assert.match(planRes.content, /Demo Plan/);
});

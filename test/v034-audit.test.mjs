import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { buildAllowedRoots, readFileSafe } from '../lib/core/fs-browser.mjs';
import { createDshAdapter } from '../lib/sources/dsh-adapter.mjs';
import { createFileSearchWorkerPool } from '../lib/sources/file-search-worker.mjs';

test('N-04: truncated text preview omits the incomplete line and preserves complete lines', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-preview-boundary-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'preview.txt');
  const complete = 'ordinary line\n';
  const canary = 'synthetic-canary-' + '0123456789';
  fs.writeFileSync(file, complete + JSON.stringify({ api_key: canary }));
  const roots = buildAllowedRoots([dir]);

  const preview = readFileSafe(file, roots, { maxFileBytes: complete.length + 30 });
  assert.equal(preview.truncated, true);
  assert.equal(preview.content, complete);
  assert.equal(readFileSafe(file, roots, { maxFileBytes: 4 }).content, '');
  const full = readFileSafe(file, roots);
  assert.equal(full.truncated, false);
  assert.match(full.content, /\[REDACTED\]/);
  assert.ok(!full.content.includes(canary));
});

test('A-02: client expiry during inline synchronization leaves reusable progress', { skip: process.platform !== 'linux' }, async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-index-progress-'));
  const sessions = path.join(dir, 'sessions');
  const barrier = path.join(dir, 'barrier');
  const indexDbPath = path.join(dir, 'index.sqlite');
  fs.mkdirSync(sessions);
  fs.mkdirSync(barrier);
  fs.writeFileSync(path.join(sessions, 'session.md'), '## user\nIndexProgressCanary\n');
  const before = process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR;
  process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR = barrier;
  const config = {
    onlySources: ['markdown'],
    sources: { markdown: { dirs: [sessions] } },
    indexDbPath,
  };
  const makePool = opts => createFileSearchWorkerPool({ getConfig: () => config, maxWorkers: 1, ...opts });
  const first = makePool({ jobTimeoutMs: 2000, hardTimeoutMs: 8000 });
  const client = new AbortController();
  const search = assert.rejects(first.search('markdown', { q: 'IndexProgressCanary' }, {
    signal: client.signal,
  }), { name: 'AbortError' });
  t.after(async () => {
    fs.writeFileSync(path.join(barrier, 'release'), '');
    await first.close();
    if (before === undefined) delete process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR;
    else process.env.AAV_TEST_COLD_INDEX_BARRIER_DIR = before;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  });

  await waitFor(() => fs.existsSync(path.join(barrier, 'entered')));
  client.abort();
  await search;
  fs.writeFileSync(path.join(barrier, 'release'), '');
  await waitFor(() => {
    if (!fs.existsSync(indexDbPath)) return false;
    const db = new DatabaseSync(indexDbPath, { readOnly: true });
    try {
      return db.prepare('SELECT count(*) AS count FROM index_meta').get().count === 1;
    } catch (err) {
      if (/no such table|database is locked/.test(err.message)) return false;
      throw err;
    } finally {
      db.close();
    }
  });
  const successful = await first.search('markdown', { q: 'IndexProgressCanary' });
  assert.equal(successful.total, 1);
  assert.equal(successful.items.length, 1);
});

async function waitFor(predicate) {
  const end = Date.now() + 20_000;
  while (!predicate()) {
    assert.ok(Date.now() < end, 'Worker did not reach expected durable progress within 20 seconds');
    await new Promise(resolve => setTimeout(resolve, 10));
  }
}

test('A-01: bounded DSH CJK scan supplements original FTS prefix matches', t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-dsh-cjk-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 }));
  const state = path.join(root, 'state', '.dsh');
  const first = '11111111-0000-0000-0000-000000000001';
  const last = '22222222-0000-0000-0000-000000000002';
  for (const id of [first, last]) {
    const dir = path.join(state, 'sessions', 'workspace', 'session-' + id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'session.v4.jsonl.zstd'), 'Catalogue-only fixture');
  }
  const db = new DatabaseSync(path.join(state, 'session-query.sqlite'));
  try {
    db.exec("CREATE VIRTUAL TABLE persisted_docs USING fts5(text, session_id UNINDEXED, type UNINDEXED, tokenize='unicode61')");
    const insert = db.prepare('INSERT INTO persisted_docs VALUES (?, ?, ?)');
    db.exec('BEGIN');
    insert.run('数据库 existing prefix', first, 'user_message');
    for (let i = 0; i < 10_000; i++) insert.run('unrelated filler', last, 'user_message');
    insert.run('这个数据库很慢', last, 'assistant_message');
    db.exec('COMMIT');
  } finally {
    db.close();
  }
  const result = createDshAdapter({ root }).searchSessions({ q: '数据库' });
  assert.deepEqual(result.items.map(item => item.id).sort(), [first, last]);
  assert.equal(result.truncated, true);
});

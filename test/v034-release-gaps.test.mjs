// Primary-authored contract for Carbon's file-index capability reporting blocker.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createArchiveViewerServer } from '../lib/server.mjs';
import { createLocalSearchIndex, inspectDerivedIndexStatus } from '../lib/core/local-index.mjs';
import { createFileBackedSource } from '../lib/sources/file-source-core.mjs';
import { compileUserRegex } from '../lib/core/query-utils.mjs';

test('file source never advertises FTS without a positive availability probe', () => {
  const source = createFileBackedSource({
    id: 'markdown',
    label: 'Markdown',
    scopeRoots: ['/tmp/aav-release-gap'],
    localIndex: { searchSource() { throw new Error('must not be called'); } },
    scanCatalog: () => ({ items: [], byId: new Map(), skippedCount: 0, parseErrors: [], skippedPaths: [] }),
    parseSession: () => null,
  });
  assert.equal(source.capabilities.fts, false);
  assert.equal(source.capabilities.roleFilter, true);
});

test('invalid user regex errors stay generic and retain HTTP 400 status', () => {
  assert.throws(() => compileUserRegex('[unclosed'), err => {
    assert.equal(err.statusCode, 400);
    assert.match(err.message, /^Invalid regular expression syntax/);
    assert.equal(err.message, 'Invalid regular expression syntax; check brackets, groups, and escapes');
    return true;
  });
});

test('JSON body 413 identifies its own request limit', async t => {
  const ctx = createArchiveViewerServer({ host: '127.0.0.1', port: 0, disableAutoDiscovery: true, eagerConnect: false });
  await new Promise(resolve => ctx.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (typeof ctx.close === 'function') await ctx.close();
    else await new Promise(resolve => ctx.server.close(resolve));
  });
  const url = 'http://127.0.0.1:' + ctx.server.address().port + '/api/mcp/call';
  const response = await fetch(url, {
    method: 'POST', headers: { 'content-type': 'application/json', origin: 'http://127.0.0.1:' + ctx.server.address().port, 'x-archive-viewer-csrf': '1' }, body: JSON.stringify({ name: 'x', padding: 'x'.repeat(33_000) }),
  });
  assert.equal(response.status, 413);
  assert.match((await response.json()).error, /Request body exceeds the 32768-byte limit/);
});

test('file source reports FTS unavailable after an index degrades', () => {
  const source = createFileBackedSource({
    id: 'markdown',
    label: 'Markdown',
    scopeRoots: ['/tmp/aav-release-gap'],
    localIndex: { isAvailable: () => false, searchSource() { throw new Error('must not be called'); } },
    scanCatalog: () => ({ items: [], byId: new Map(), skippedCount: 0, parseErrors: [], skippedPaths: [] }),
    parseSession: () => null,
  });
  assert.equal(source.capabilities.fts, false);
  assert.equal(source.capabilities.roleFilter, true);
});

test('file source capability reads never invoke injected index availability methods', () => {
  let calls = 0;
  const source = createFileBackedSource({
    id: 'markdown', label: 'Markdown', scopeRoots: ['/tmp/aav-release-gap'],
    localIndex: { isAvailable() { calls++; return true; }, searchSource() { throw new Error('must not be called'); } },
    scanCatalog: () => ({ items: [], byId: new Map(), skippedCount: 0, parseErrors: [], skippedPaths: [] }),
    parseSession: () => null,
  });
  assert.equal(source.capabilities.fts, false);
  assert.equal(calls, 0);
});

test('capability reads do not open a lazy local SQLite index', { skip: process.platform !== 'linux' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-release-lazy-index-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const dbPath = path.join(root, 'cache', 'index.sqlite');
  const localIndex = createLocalSearchIndex({ dbPath });
  const source = createFileBackedSource({
    id: 'markdown', label: 'Markdown', scopeRoots: [root], localIndex,
    scanCatalog: () => ({ items: [], byId: new Map(), skippedCount: 0, parseErrors: [], skippedPaths: [] }),
    parseSession: () => null,
  });
  try {
    assert.equal(localIndex.peekState().openAttempts, 0);
    assert.equal(source.capabilities.fts, false);
    assert.equal(localIndex.peekState().openAttempts, 0);
    assert.equal(fs.existsSync(dbPath), false);
  } finally { localIndex.close(); }
});

test('index rejection diagnostics do not echo configured or canonical directory paths', { skip: process.platform !== 'linux' }, t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-release-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const indexDir = path.join(root, 'private-name');
  fs.mkdirSync(indexDir, { mode: 0o755 });
  fs.chmodSync(indexDir, 0o777);
  const dbPath = path.join(indexDir, 'index.sqlite');
  const idx = createLocalSearchIndex({ dbPath });
  try {
    const stats = idx.stats();
    assert.equal(stats.available, false);
    assert.equal(String(stats.degradedReason || '').includes(root), false);
    const status = inspectDerivedIndexStatus(dbPath);
    for (const value of [status.dbPath, status.degradedReason, status.component, status.fix]) {
      assert.ok(value === null || !String(value).includes(root), 'diagnostic exposed the configured index path');
    }
    const bin = new URL('../bin/archive-viewer.mjs', import.meta.url).pathname;
    for (const args of [
      ['index', 'status', '--index-db', dbPath, '--json'],
      ['doctor', '--index-db', dbPath, '--no-auto-discover', '--json'],
    ]) {
      const cli = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8' });
      assert.ok(cli.stdout);
      assert.equal(cli.stdout.includes(root), false, 'CLI diagnostics exposed the configured index path');
    }
    const alias = path.join(root, 'alias');
    fs.symlinkSync(indexDir, alias, 'dir');
    const linkedPath = path.join(alias, 'index.sqlite');
    const linked = createLocalSearchIndex({ dbPath: linkedPath });
    try {
      assert.equal(linked.stats().available, false);
      assert.equal(String(linked.stats().degradedReason || '').includes(indexDir), false);
      const linkedStatus = inspectDerivedIndexStatus(linkedPath);
      assert.equal(JSON.stringify(linkedStatus).includes(indexDir), false);
    } finally { linked.close(); }
  } finally { idx.close(); }
});

test('file browser directory errors do not return the canonical host path', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-release-browser-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const ctx = createArchiveViewerServer({ host: '127.0.0.1', port: 0, disableAutoDiscovery: true, eagerConnect: false, workspaceRoots: [root] });
  await new Promise(resolve => ctx.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (typeof ctx.close === 'function') await ctx.close();
    else await new Promise(resolve => ctx.server.close(resolve));
  });
  const url = 'http://127.0.0.1:' + ctx.server.address().port + '/api/fs/file?path=' + encodeURIComponent(root);
  const body = await (await fetch(url)).json();
  assert.equal(body.isDir, true);
  assert.equal(Object.hasOwn(body, 'path'), false);
  assert.equal(JSON.stringify(body).includes(root), false);
});

test('HTTP search fallback does not expose canonical host paths', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aav-release-http-path-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const sourceDir = path.join(root, 'sessions');
  const indexDir = path.join(root, 'index-private');
  fs.mkdirSync(sourceDir);
  fs.mkdirSync(indexDir, { mode: 0o755 });
  fs.writeFileSync(path.join(sourceDir, 'session.md'), '# Path Probe\n\nPathLeakNeedle77\n');
  const ctx = createArchiveViewerServer({
    host: '127.0.0.1', port: 0, disableAutoDiscovery: true, eagerConnect: false,
    workspaceRoots: [root], mdDirs: [sourceDir], indexDbPath: path.join(indexDir, 'index.sqlite'),
  });
  await new Promise(resolve => ctx.server.listen(0, '127.0.0.1', resolve));
  t.after(async () => {
    if (typeof ctx.close === 'function') await ctx.close();
    else await new Promise(resolve => ctx.server.close(resolve));
  });
  const base = 'http://127.0.0.1:' + ctx.server.address().port;
  const search = await (await fetch(base + '/api/search?q=PathLeakNeedle77')).json();
  assert.equal(search.results.find(x => x.source === 'markdown').count, 1);
  assert.equal(JSON.stringify(search).includes(indexDir), false, JSON.stringify(search).replaceAll(root, '<root>'));
});

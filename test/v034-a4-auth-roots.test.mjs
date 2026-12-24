// v0.3.4 A4 contract (AUD-034-05): BUG-13 display pruning must not shrink the
// file-browser authorization set. Written by the primary model; protected path.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createArchiveViewerServer } from '../lib/server.mjs';
import { resolveCanonicalPath } from '../lib/core/fs-browser.mjs';

const PNG_1x1 = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeT3Db(dbPath, projects) {
  const db = new DatabaseSync(dbPath);
  db.exec(`
    CREATE TABLE projection_projects (
      project_id TEXT PRIMARY KEY, title TEXT, workspace_root TEXT, deleted_at TEXT
    );
    CREATE TABLE orchestration_v2_projection_threads (
      thread_id TEXT PRIMARY KEY, project_id TEXT, title TEXT, default_provider TEXT,
      created_at TEXT, updated_at TEXT, deleted_at TEXT, archived_at TEXT, payload_json TEXT
    );
  `);
  const ins = db.prepare('INSERT INTO projection_projects VALUES (?, ?, ?, ?)');
  for (const p of projects) ins.run(p.id, p.title, p.root, p.deletedAt ?? null);
  db.close();
}

async function withServer(t, configObj, fn) {
  const dir = makeTempDir('aav-a4-cfg-');
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const cfgPath = path.join(dir, 'config.json');
  fs.writeFileSync(cfgPath, JSON.stringify({ host: '127.0.0.1', port: 0, disableAutoDiscovery: true, ...configObj }), 'utf8');
  const ctx = createArchiveViewerServer({ eagerConnect: false, configPath: cfgPath });
  await new Promise(r => ctx.server.listen(0, '127.0.0.1', r));
  try {
    const base = `http://127.0.0.1:${ctx.server.address().port}`;
    const get = async (route, p) => {
      const res = await fetch(`${base}${route}?path=${encodeURIComponent(p)}`);
      const body = Buffer.from(await res.arrayBuffer());
      return { status: res.status, body, text: body.toString('utf8') };
    };
    return await fn({ base, get });
  } finally {
    await new Promise(r => ctx.server.close(r));
  }
}

test('A4.1: T3 project root stays authorized when a nested workspaceRoot is configured, while /api/fs/roots keeps BUG-13 display pruning', async t => {
  const tmp = makeTempDir('aav-a4-t3-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const project = path.join(tmp, 'project');
  const nested = path.join(project, 'nested');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(project, 'outside-nested.txt'), 'A4ParentCanary\n');
  fs.writeFileSync(path.join(project, 'pixel.png'), PNG_1x1);
  fs.writeFileSync(path.join(nested, 'inside.txt'), 'A4NestedCanary\n');
  const dbPath = path.join(tmp, 'statev2.sqlite');
  writeT3Db(dbPath, [{ id: 'p1', title: 'Project', root: project }]);

  await withServer(t, { workspaceRoots: [nested], sources: { t3: { dbPath } } }, async ({ base, get }) => {
    const roots = await fetch(`${base}/api/fs/roots`).then(r => r.json());
    const listed = roots.roots.map(r => r.path);
    assert.ok(listed.includes(resolveCanonicalPath(nested)), 'configured nested root is listed');
    assert.equal(listed.includes(resolveCanonicalPath(project)), false, 'BUG-13 display pruning of the ancestor is kept');

    const file = await get('/api/fs/file', path.join(project, 'outside-nested.txt'));
    assert.equal(file.status, 200, `file under the T3 project root must stay readable: ${file.text}`);
    assert.match(file.text, /A4ParentCanary/);

    const tree = await get('/api/fs/tree', project);
    assert.equal(tree.status, 200, `T3 project root must stay listable: ${tree.text}`);
    assert.match(tree.text, /outside-nested\.txt/);

    const raw = await get('/api/fs/raw', path.join(project, 'pixel.png'));
    assert.equal(raw.status, 200, 'raw media under the T3 project root must stay readable');
    assert.deepEqual(raw.body, PNG_1x1);

    const inner = await get('/api/fs/file', path.join(nested, 'inside.txt'));
    assert.equal(inner.status, 200);
    assert.match(inner.text, /A4NestedCanary/);
  });
});

test('A4.2: Markdown archive root stays authorized when a nested workspaceRoot is configured', async t => {
  const tmp = makeTempDir('aav-a4-md-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const archive = path.join(tmp, 'archive');
  const nested = path.join(archive, 'sub');
  fs.mkdirSync(nested, { recursive: true });
  fs.writeFileSync(path.join(archive, 'session.md'), '## user\nA4ArchiveCanary\n');

  await withServer(t, {
    onlySources: ['markdown'],
    workspaceRoots: [nested],
    sources: { markdown: { dirs: [archive] } },
  }, async ({ get }) => {
    const file = await get('/api/fs/file', path.join(archive, 'session.md'));
    assert.equal(file.status, 200, `file under the archive root must stay readable: ${file.text}`);
    assert.match(file.text, /A4ArchiveCanary/);
    const tree = await get('/api/fs/tree', archive);
    assert.equal(tree.status, 200, `archive root must stay listable: ${tree.text}`);
  });
});

test('A4.3: authorization is not widened beyond the v0.3.2 root set', async t => {
  const tmp = makeTempDir('aav-a4-neg-');
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const project = path.join(tmp, 'project');
  const nested = path.join(project, 'nested');
  const deletedRoot = path.join(tmp, 'deleted-project');
  const outside = path.join(tmp, 'outside');
  fs.mkdirSync(nested, { recursive: true });
  fs.mkdirSync(deletedRoot, { recursive: true });
  fs.mkdirSync(outside, { recursive: true });
  fs.writeFileSync(path.join(outside, 'secret.txt'), 'A4OutsideCanary\n');
  fs.writeFileSync(path.join(deletedRoot, 'gone.txt'), 'A4DeletedCanary\n');
  fs.writeFileSync(path.join(project, '.env'), 'API_KEY=A4SensitiveCanary\n');
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(project, 'escape.txt'));
  const dbPath = path.join(tmp, 'statev2.sqlite');
  writeT3Db(dbPath, [
    { id: 'p1', title: 'Project', root: project },
    { id: 'p2', title: 'Deleted', root: deletedRoot, deletedAt: '2026-01-01T00:00:00Z' },
    { id: 'p3', title: 'Filesystem root', root: path.parse(tmp).root },
    { id: 'p4', title: 'Home', root: os.homedir() },
  ]);

  await withServer(t, { workspaceRoots: [nested], sources: { t3: { dbPath } } }, async ({ get }) => {
    const cases = [
      ['/api/fs/file', path.join(outside, 'secret.txt'), /A4OutsideCanary/],
      ['/api/fs/file', path.join(project, 'escape.txt'), /A4OutsideCanary/],
      ['/api/fs/file', path.join(deletedRoot, 'gone.txt'), /A4DeletedCanary/],
      ['/api/fs/file', path.join(project, '.env'), /A4SensitiveCanary/],
      ['/api/fs/tree', outside, /secret\.txt/],
      ['/api/fs/tree', path.parse(tmp).root, /"entries"/],
      ['/api/fs/tree', os.homedir(), /"entries"/],
    ];
    for (const [route, p, leak] of cases) {
      const res = await get(route, p);
      assert.notEqual(res.status, 200, `${route} ${p} must stay denied`);
      assert.ok(res.status >= 400 && res.status < 500, `${route} ${p} returned ${res.status}`);
      assert.doesNotMatch(res.text, leak, `${route} ${p} leaked content`);
    }
  });
});

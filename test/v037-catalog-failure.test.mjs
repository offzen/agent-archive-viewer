import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { createArchiveViewerServer } from '../lib/server.mjs';
import { createSourceRegistry } from '../lib/sources/index.mjs';

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'catalog-test-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function markdown(dir) {
  return createSourceRegistry({ sources: { markdown: { dirs: [dir], maxFiles: 1, ttlMs: 100 } } },
    { backgroundCatalogs: true }).get('markdown');
}

test('HTTP file authorization excludes failed sources without disabling healthy or configured roots', async t => {
  const [configured, healthy, stale] = [fixture(t), fixture(t), fixture(t)];
  for (const dir of [configured, healthy, stale]) fs.writeFileSync(path.join(dir, 'sample.txt'), 'sample');
  const { registry, server } = createArchiveViewerServer({ disableAutoDiscovery: true, eagerConnect: false,
    workspaceRoots: [configured], mdDirs: [healthy], indexDbPath: path.join(configured, 'index.sqlite') });
  registry.adapters.set('unavailable', {
    id: 'unavailable', freshCatalog: async () => { throw new Error('catalog unavailable'); },
    getWorkspaceRoots: () => [{ path: stale, kind: 'session' }],
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const base = `http://127.0.0.1:${server.address().port}`;
    const status = async dir => (await fetch(`${base}/api/fs/file?path=${encodeURIComponent(path.join(dir, 'sample.txt'))}`)).status;
    assert.deepEqual(await Promise.all([configured, healthy, stale].map(status)), [200, 200, 403]);
    assert.equal((await fetch(`${base}/api/fs/roots`)).status, 200);
    const reload = await fetch(`${base}/api/admin/reload`, { method: 'POST', headers: { 'X-Archive-Viewer-CSRF': '1' } });
    assert.equal(reload.status, 200);
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('invalidation terminates the active worker; disposal prevents new scans', async t => {
  const source = markdown(fixture(t));
  const stop = t.mock.method(Worker.prototype, 'terminate');
  const pending = source.freshCatalog();
  source.invalidateCache();
  await assert.rejects(pending);
  assert.equal(stop.mock.callCount(), 1);
  await source.freshCatalog();
  await source.disposeHealth();
  await assert.rejects(source.freshCatalog(), { code: 'CATALOG_DISPOSED' });
});

test('catalog deadline releases waiters, backs off exponentially and recovers', async t => {
  const dir = fixture(t);
  const source = markdown(dir);
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1700000000000 });
  for (const delay of [1000, 2000]) {
    const pending = source.freshCatalog();
    t.mock.timers.tick(60000);
    await assert.rejects(pending, { code: 'CATALOG_TIMEOUT', statusCode: 503 });
    t.mock.timers.tick(delay - 1);
    await assert.rejects(source.freshCatalog(), { code: 'CATALOG_BACKOFF' });
    t.mock.timers.tick(1);
  }
  fs.writeFileSync(path.join(dir, 'one.md'), '# one');
  fs.writeFileSync(path.join(dir, 'two.md'), '# two');
  assert.equal((await source.freshCatalog()).truncated, true);
  assert.equal((await source.listSessions()).items.length, 1);
  fs.rmSync(dir, { recursive: true });
  t.mock.timers.tick(200);
  await assert.rejects(source.freshCatalog(), { code: 'CATALOG_FAILED' });
  assert.equal((await source.listSessions()).items.length, 1);
  assert.equal(source.peekHealth().value.count, 1);
});

test('automatic source discovery and cold HTTP health do not walk files on the caller thread', async t => {
  const dir = fixture(t);
  const reads = t.mock.method(fs, 'readdirSync');
  const registry = createSourceRegistry({ sources: { gemini: { dir, autoDiscovered: true } } }, { backgroundCatalogs: true });
  registry.healthAll({ cachedOnly: true });
  for (const source of registry.list()) await source.disposeHealth();
  assert.equal(reads.mock.calls.filter(c => c.arguments[0] === dir).length, 0);
});

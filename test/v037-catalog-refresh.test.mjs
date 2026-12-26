import test from 'node:test';
import assert from 'node:assert/strict';
import { createSourceRegistry } from '../lib/sources/index.mjs';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

test('HTTP catalog: cold health, single flight, stale reads and invalidation', async t => {
  const dir = mkdtempSync(path.join(tmpdir(), 'catalog-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const add = name => writeFileSync(path.join(dir, name + '.md'), '# ' + name + '\n\nbody');
  add('first');
  const registry = createSourceRegistry({ sources: { markdown: { dirs: [dir], ttlMs: 100 } } },
    { backgroundCatalogs: true });
  const a = registry.get('markdown');
  assert.equal(registry.healthAll({ cachedOnly: true })[0].count, null);
  const batch = () => Promise.all(Array.from({ length: 10 }, () => a.listSessions()));
  for (const list of await batch()) assert.equal(list.items.length, 1);
  assert.equal(a.peekHealth().value.count, 1);
  const realNow = Date.now;
  let now = realNow() + 200;
  t.mock.method(Date, 'now', () => now);
  add('second');
  const starts = [];
  const onWorker = worker => starts.push(worker.threadId);
  process.on('worker', onWorker);
  t.after(() => process.off('worker', onWorker));
  for (const list of await batch()) assert.equal(list.items.length, 1);
  await a.refreshHealth({ maxAgeMs: 0 });
  assert.equal(starts.length, 1);
  assert.equal((await a.listSessions()).items.length, 2);
  now += 200;
  await a.listGroups();
  registry.invalidateAll();
  assert.equal(a.peekHealth(), null);
  rmSync(path.join(dir, 'first.md'));
  assert.equal((await a.listSessions()).items.length, 1);
  assert.equal(a.peekHealth().value.count, 1);
});
